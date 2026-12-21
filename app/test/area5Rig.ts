/** RS #426: the stateful Area 5 worker/engine rig shared by `MolArea5Conversation.test.tsx` and the RS #426 chat UX tests. */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, putFile, textOf, type FakeSystem } from "../gapFakes";

export const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
import { failure } from "../stores/core";
import {
  Categories,
  ConversationActions,
  ConversationNetwork,
  Conversations,
  Leads,
  Zalo,
} from "../stores/coreBridge";
import { CoreError } from "../stores/coreError";
import { parseChannelSelection } from "../stores/inboxFilter";
import { inboxCounts, type InboxRow } from "../stores/inboxPage";
import { backendFor, resetRoute, routed, setRouteAllForTests } from "../stores/coreRoute";
import { mapEngineError } from "../stores/engineBridge";
import { useEngineCaller } from "../stores/engineOps";
import { spoolDir } from "../stores/gapShims";
import { MEDIA_BRIDGE_KEYS } from "../stores/mediaBridge";
import { pickAndStageAttachments, type MediaDeps } from "../stores/mediaSpool";
import {
  CONV_ACCOUNT_KEYS,
  CONV_INBOX_KEYS,
  CONV_LINK_KEYS,
  CONV_PIN_KEYS,
  CONV_TIMELINE_KEYS,
  CONV_WRITE_KEYS,
  CRM_KEYS,
  ENGINE_BRIDGE_KEYS,
  LEADS_KEYS,
  NETWORK_KEYS,
  QUICK_KEYS,
  connectWorker,
  disconnectWorker,
  enableWorker,
} from "../stores/workerWire";
import type { WorkerCore } from "../worker/core";
import { WorkerError } from "../worker/errors";
import type { DbRef } from "../worker/pool";

// Valid 1x1 transparent PNG (magic bytes 89 50 4E 47 ...).
export const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
export const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

export type App = Awaited<ReturnType<typeof open>>;
export const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

export async function setText(app: App, selector: string, value: string): Promise<void> {
  await app.clear(selector);
  if (value !== "") await app.type(selector, value);
}

export interface RecordedCall {
  op: string;
  args: Record<string, unknown>;
}

export interface MolRpcFailure {
  workerCode: number | string;
  message: string;
  fatal?: boolean;
}

export class RpcThrow extends Error {
  readonly spec: MolRpcFailure;
  constructor(workerCode: number | string, message: string, fatal = false) {
    super(message);
    this.spec = { workerCode, message, fatal };
  }
}

export interface Area5Rig {
  sys: FakeSystem;
  workerCalls: RecordedCall[];
  engineCalls: RecordedCall[];
  /** `system.openDetached` of the util worker (#438): what the app asked the detached launcher to open. */
  openDetached: Array<{ kind: string; target: string; dataDir?: string }>;
  copiedTexts: string[];
  /** The app's key-value store (nsh Storage): hand the same Map to a second rig to model a restart. */
  storage: Map<string, string>;
  pickResult: Array<{ name: string; size: number; status: string; file: null }>;
  clipboardImageUrl: string | null;
  /** RS #446: what `conversationNetwork.stageClipboardImage` (the media worker reading the clipboard itself) answers: a file name to stage, or `null` for an empty clipboard. */
  engineClipboardImageName: string | null;
  queuedEvents: Array<{ name: string; payload: unknown }>;
  directAccounts: Array<{
    id: number;
    channel: string;
    accountKey: string;
    displayName: string;
    connectionStatus: string;
  }>;
  zaloAccounts: Array<{
    imei: string;
    name: string;
    phone: string | null;
    isActive: boolean;
    connectionState: string;
  }>;
  inboxRows: Array<Record<string, unknown>>;
  /** RS #517: answer `conversations.inboxCounts` like the worker does (`channels` filtered, `filtered: 1`); off = `-104`, the older binary. */
  inboxCountsOp: boolean;
  /** RS #488: `templates.smtpAccounts` / `facebook.accounts` answers (configured-but-not-connected channels). */
  smtpAccounts: Array<Record<string, unknown>>;
  facebookAccounts: Array<Record<string, unknown>>;
  timelinesByConv: Record<number, Array<Record<string, unknown>>>;
  timelinesByLead: Record<number, Array<Record<string, unknown>>>;
  timelinesByIdentity: Record<number, Array<Record<string, unknown>>>;
  pinsByConv: Record<number, Array<Record<string, unknown>>>;
  quickTemplates: Array<{
    id: number;
    shortcut: string;
    title: string;
    bodyText: string;
    category: string | null;
    isActive: boolean;
    usageCount: number;
    lastUsedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  leads: Array<{
    id: number;
    name: string;
    company: string;
    status: string;
    value: number;
    last_activity: string;
    owner: string;
    phone: string | null;
    email: string | null;
  }>;
  leadCategories: Record<number, Array<{ id: number; name: string; created_at: string }>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
  /** RS #443: what the Zalo worker answers to a deep scan of that conversation (default: every known member, complete). */
  deepScanByConv: Record<number, Record<string, unknown>>;
  stickers: Array<{ stickerId: number; cateId: number; stickerType: number; url: string }>;
  stickerDetails: Record<number, { stickerId: number; cateId: number; stickerType: number; url: string }>;
  stagedPathsById: Record<string, string>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  /** RS #529: optional overrides for `conversationNetwork.downloadWhatsappMedia` (falls back to `attachmentDownloads`). */
  whatsappMediaDownloads: Record<number, { localPath?: string; mimeType?: string | null; sizeBytes?: number }>;
  workerFailures: Record<string, MolRpcFailure>;
  engineFailures: Record<string, MolRpcFailure>;
  forwardOverride: ((args: Record<string, unknown>) => unknown) | null;
}

export function createArea5Rig(seedDir = `/tmp/rs-mol-alice-ui-${Date.now()}`): Area5Rig {
  const sys = fakeSystem("linux");
  sys.dataDir = seedDir;
  return {
    sys,
    workerCalls: [],
    engineCalls: [],
    openDetached: [],
    copiedTexts: [],
    storage: new Map<string, string>(),
    pickResult: [],
    clipboardImageUrl: TINY_PNG,
    engineClipboardImageName: null,
    queuedEvents: [],
    directAccounts: [
      {
        id: 1,
        channel: "zalo",
        accountKey: "imei_zalo_1",
        displayName: "Zalo Sales Official",
        connectionStatus: "connected",
      },
      {
        id: 2,
        channel: "whatsapp",
        accountKey: "wa_device_2",
        displayName: "WhatsApp Tuyến 2",
        connectionStatus: "disconnected",
      },
    ],
    zaloAccounts: [
      {
        imei: "imei_zalo_1",
        name: "Zalo Sales Official",
        phone: "0901234567",
        isActive: true,
        connectionState: "connected",
      },
    ],
    inboxRows: [],
    inboxCountsOp: false,
    smtpAccounts: [],
    facebookAccounts: [],
    timelinesByConv: {},
    timelinesByLead: {},
    timelinesByIdentity: {},
    pinsByConv: {},
    quickTemplates: [
      {
        id: 1,
        shortcut: "bg",
        title: "Báo giá nhanh",
        bodyText: "Dạ em gửi bảng báo giá chi tiết ạ.",
        category: "Sales",
        isActive: true,
        usageCount: 3,
        lastUsedAt: null,
        createdAt: "2026-12-13T01:00:00Z",
        updatedAt: "2026-12-13T01:00:00Z",
      },
      {
        id: 2,
        shortcut: "an",
        title: "Mẫu tạm ẩn",
        bodyText: "Không hiện trong picker",
        category: "Internal",
        isActive: false,
        usageCount: 1,
        lastUsedAt: null,
        createdAt: "2026-12-13T01:00:00Z",
        updatedAt: "2026-12-13T01:00:00Z",
      },
    ],
    leads: [
      {
        id: 10,
        name: "Nguyễn Đa Kênh",
        company: "CreditBird",
        status: "Qualified",
        value: 50_000_000,
        last_activity: "2026-12-13",
        owner: "Alice",
        phone: "0901112222",
        email: "nguyen@creditbird.test",
      },
      {
        id: 11,
        name: "Trần Đổi Liên Kết",
        company: "MausTech",
        status: "New",
        value: 20_000_000,
        last_activity: "2026-12-13",
        owner: "Alice",
        phone: "0903334444",
        email: "tran@maustech.test",
      },
    ],
    leadCategories: {
      10: [{ id: 1, name: "VIP", created_at: "2026-12-01" }],
      11: [],
    },
    groupMembersByConv: {},
    deepScanByConv: {},
    stickers: [
      { stickerId: 9101, cateId: 88, stickerType: 1, url: TINY_PNG },
    ],
    stickerDetails: {
      9101: { stickerId: 9101, cateId: 88, stickerType: 1, url: TINY_PNG },
      9102: { stickerId: 9102, cateId: 88, stickerType: 1, url: TINY_PNG },
    },
    stagedPathsById: {},
    attachmentDownloads: {},
    whatsappMediaDownloads: {},
    workerFailures: {},
    engineFailures: {},
    forwardOverride: null,
  };
}

let stageCounter = 1;

/** Whether an inbox row is the one a `{ leadId | identityId | conversationId }` target names. */
export function rowMatches(r: Record<string, unknown>, t: Record<string, unknown>): boolean {
  if (typeof t.conversationId === "number" && r.conversationId === t.conversationId) return true;
  if (typeof t.leadId === "number" && r.leadId === t.leadId) return true;
  if (typeof t.identityId === "number" && r.identityId === t.identityId) return true;
  return false;
}

export async function handleWorkerOp(rig: Area5Rig, op: string, args: Record<string, unknown>): Promise<unknown> {
  rig.workerCalls.push({ op, args });
  const forced = rig.workerFailures[op];
  if (forced !== undefined) {
    throw new RpcThrow(forced.workerCode, forced.message, Boolean(forced.fatal));
  }

  switch (op) {
    // Startup probes from `workerWire.ts`
    case "leads.owners":
      return ["Alice"];
    case "categories.list":
      return [{ id: 1, name: "VIP", created_at: "2026-12-01" }];
    case "deals.page":
      return { items: [], total: 0, nextCursor: null };
    case "leads.byIds":
      return [];
    case "dashboard.summary":
      return { total_leads: rig.leads.length };
    case "templates.folders":
    case "campaigns.unifiedCampaigns":
    case "ai.proposals":
    case "googleMaps.listJobs":
    case "conversationNetwork.whatsappAccounts":
      return [];
    case "facebook.accounts":
      return rig.facebookAccounts;
    case "templates.smtpAccounts":
      return rig.smtpAccounts;
    case "settings.currency":
      return "VND";
    case "settings.tray":
      return { close_to_tray: true, start_minimized: false };
    case "googleMapsMore.countryStatus":
      return { country_code: "VN", state: "not_loaded", record_count: 0 };

    // Area 5 worker ops
    case "conversations.directChatAccounts":
      return rig.directAccounts;
    case "zalo.accounts":
      return rig.zaloAccounts;
    case "conversations.inboxTop": {
      const lim = typeof args.limit === "number" && args.limit > 0 ? args.limit : 40;
      const sorted = [...rig.inboxRows];
      return { items: sorted.slice(0, lim), total: sorted.length };
    }
    case "conversations.inboxCounts": {
      if (!rig.inboxCountsOp) throw new RpcThrow(-104, "unsupported op", true);
      const only = parseChannelSelection(args.channels);
      const out = inboxCounts(rig.inboxRows as unknown as InboxRow[], typeof args.readKey === "string" ? args.readKey : null, only);
      return only.length > 0 ? { ...out, filtered: 1 } : out;
    }
    case "conversations.inboxPage": {
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" ? args.limit : 250;
      return rig.inboxRows.slice(offset, offset + limit);
    }
    case "conversations.timeline": {
      const convId = Number(args.conversationId ?? 0);
      if (convId === 0) return { items: [], nextBefore: null };
      return { items: rig.timelinesByConv[convId] ?? [], nextBefore: null };
    }
    case "conversationActions.contactTimeline": {
      const leadId = Number(args.leadId ?? 0);
      const channels = Array.isArray(args.channels) ? (args.channels as string[]).map((c) => c.toLowerCase()) : null;
      const all = rig.timelinesByLead[leadId] ?? [];
      const items =
        channels && channels.length > 0
          ? all.filter((m) => channels.includes(String(m.channel ?? "").toLowerCase()))
          : all;
      return { items, nextBefore: null };
    }
    case "conversationActions.identityTimeline": {
      const identityId = Number(args.identityId ?? 0);
      return { items: rig.timelinesByIdentity[identityId] ?? [], nextBefore: null };
    }
    case "conversationActions.pinnedMessages": {
      const convId = Number(args.conversationId ?? 0);
      if (convId === 0) return [];
      return rig.pinsByConv[convId] ?? [];
    }
    case "conversationActions.pinMessage": {
      const convId = Number(args.conversationId);
      const msgId = Number(args.messageId);
      const list = rig.pinsByConv[convId] ?? [];
      const foundMsg =
        (rig.timelinesByConv[convId] ?? []).find((m) => m.id === msgId) ??
        Object.values(rig.timelinesByLead).flat().find((m) => m.id === msgId);
      const pin = {
        conversationId: convId,
        messageId: msgId,
        pinnedBy: typeof args.pinnedBy === "string" ? args.pinnedBy : "Bạn",
        pinnedAt: "2026-12-13T10:00:00Z",
        textPreview: typeof foundMsg?.textContent === "string" ? foundMsg.textContent : `Tin #${msgId}`,
        contentType: typeof foundMsg?.contentType === "string" ? foundMsg.contentType : "text",
      };
      rig.pinsByConv[convId] = [...list.filter((p) => p.messageId !== msgId), pin];
      return pin;
    }
    case "conversationActions.unpinMessage": {
      const convId = Number(args.conversationId);
      const msgId = Number(args.messageId);
      rig.pinsByConv[convId] = (rig.pinsByConv[convId] ?? []).filter((p) => p.messageId !== msgId);
      return true;
    }
    case "conversations.markRead": {
      if (args.leadId === undefined && args.identityId === undefined && args.conversationId === undefined) {
        return { changed: 0, conversationIds: [] };
      }
      const touched: number[] = [];
      for (const r of rig.inboxRows) {
        if (
          (typeof args.leadId === "number" && r.leadId === args.leadId) ||
          (typeof args.identityId === "number" && r.identityId === args.identityId) ||
          (typeof args.conversationId === "number" && r.conversationId === args.conversationId)
        ) {
          r.unreadCount = 0;
          const targets = (r.replyTargets as Array<{ conversationId: number }> | undefined) ?? [];
          for (const t of targets) touched.push(t.conversationId);
        }
      }
      return { changed: touched.length > 0 ? 1 : 0, conversationIds: touched };
    }
    // RS #426: pin / mute / mark unread / batch / shared media. `sharedMedia` with no conversation is the empty probe read.
    case "conversationActions.sharedMedia": {
      const kind = typeof args.kind === "string" ? args.kind : "media";
      const ids = Array.isArray(args.conversationIds) ? (args.conversationIds as unknown[]).map(Number) : [];
      const items: Record<string, unknown>[] = [];
      for (const cid of ids) {
        for (const m of [...(rig.timelinesByConv[cid] ?? [])].reverse() as Record<string, unknown>[]) {
          if (kind === "link") {
            for (const url of String(m.textContent ?? "").match(/https?:\/\/[^\s<>"')]+/giu) ?? []) {
              items.push({ id: `${String(m.id)}:${items.length}`, messageId: m.id, kind, url, title: url, occurredAt: m.occurredAt });
            }
            continue;
          }
          for (const a of (Array.isArray(m.attachments) ? m.attachments : []) as Record<string, unknown>[]) {
            const isMedia = String(a.mimeType ?? "").startsWith("image") || String(a.mimeType ?? "").startsWith("video");
            if ((kind === "media") !== isMedia) continue;
            items.push({ id: a.id, attachmentId: a.id, messageId: m.id, kind, fileName: a.fileName ?? null, sizeBytes: a.sizeBytes ?? null, mimeType: a.mimeType ?? null, occurredAt: m.occurredAt });
          }
        }
      }
      return { kind, items, total: items.length, hasMore: false, nextOffset: items.length };
    }
    case "conversationActions.setConversationPinned": {
      const hit = rig.inboxRows.filter((r) => rowMatches(r, args));
      for (const r of hit) {
        r.isPinned = args.pinned === true;
        r.pinnedAt = args.pinned === true ? "2026-12-17T10:00:00Z" : null;
      }
      return { conversationIds: hit.map((r) => Number(r.conversationId ?? 0)), isPinned: args.pinned === true, pinnedAt: args.pinned === true ? "2026-12-17T10:00:00Z" : null };
    }
    case "conversationActions.setConversationMuted": {
      const hit = rig.inboxRows.filter((r) => rowMatches(r, args));
      for (const r of hit) {
        r.isMuted = args.muted === true;
        r.mutedUntil = typeof args.mutedUntil === "string" ? args.mutedUntil : null;
      }
      return { conversationIds: hit.map((r) => Number(r.conversationId ?? 0)), isMuted: args.muted === true, mutedUntil: typeof args.mutedUntil === "string" ? args.mutedUntil : null };
    }
    case "conversations.markUnread": {
      const hit = rig.inboxRows.filter((r) => rowMatches(r, args));
      for (const r of hit) r.unreadCount = Math.max(1, Number(r.unreadCount ?? 0));
      return { changed: hit.length, conversationIds: hit.map((r) => Number(r.conversationId ?? 0)) };
    }
    case "conversationActions.batchMarkRead": {
      const targets = Array.isArray(args.targets) ? (args.targets as Array<Record<string, unknown>>) : [];
      const hit = rig.inboxRows.filter((r) => targets.some((t) => rowMatches(r, t)));
      for (const r of hit) r.unreadCount = 0;
      return { changed: hit.length, conversationIds: hit.map((r) => Number(r.conversationId ?? 0)) };
    }
    case "conversationActions.batchSetPinned": {
      const targets = Array.isArray(args.targets) ? (args.targets as Array<Record<string, unknown>>) : [];
      const hit = rig.inboxRows.filter((r) => targets.some((t) => rowMatches(r, t)));
      for (const r of hit) {
        r.isPinned = args.pinned === true;
        r.pinnedAt = args.pinned === true ? "2026-12-17T10:00:00Z" : null;
      }
      return { updatedCount: hit.length, conversationIds: hit.map((r) => Number(r.conversationId ?? 0)), isPinned: args.pinned === true, pinnedAt: args.pinned === true ? "2026-12-17T10:00:00Z" : null };
    }
    case "conversationActions.batchDeleteConversations": {
      const targets = Array.isArray(args.targets) ? (args.targets as Array<Record<string, unknown>>) : [];
      const before = rig.inboxRows.length;
      const gone = rig.inboxRows.filter((r) => targets.some((t) => rowMatches(r, t)));
      rig.inboxRows = rig.inboxRows.filter((r) => !gone.includes(r));
      return { deletedCount: before - rig.inboxRows.length, conversationIds: gone.map((r) => Number(r.conversationId ?? 0)), paths: [], pathsTotal: 0 };
    }
    case "conversationActions.deleteConversation": {
      const beforeCount = rig.inboxRows.length;
      rig.inboxRows = rig.inboxRows.filter((r) => {
        if (typeof args.leadId === "number" && r.leadId === args.leadId) return false;
        if (typeof args.identityId === "number" && r.identityId === args.identityId) return false;
        if (typeof args.conversationId === "number" && r.conversationId === args.conversationId) return false;
        return true;
      });
      return { deleted: rig.inboxRows.length < beforeCount ? 1 : 0, conversationIds: [999] };
    }
    case "conversationActions.quickTemplates": {
      const includeInactive = args.includeInactive === true;
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 40;
      const list = includeInactive ? rig.quickTemplates : rig.quickTemplates.filter((t) => t.isActive);
      return list.slice(offset, offset + limit);
    }
    case "conversationActions.createQuickTemplate": {
      const sc = String(args.shortcut ?? "");
      if (rig.quickTemplates.some((t) => t.shortcut === sc)) {
        throw new RpcThrow("APP_ERROR", "Shortcut already in use by another template");
      }
      const created = {
        id: rig.quickTemplates.reduce((m, r) => Math.max(m, r.id), 0) + 1,
        shortcut: sc,
        title: String(args.title ?? ""),
        bodyText: String(args.bodyText ?? ""),
        category: typeof args.category === "string" && args.category !== "" ? args.category : null,
        isActive: true,
        usageCount: 0,
        lastUsedAt: null,
        createdAt: "2026-12-13T11:00:00Z",
        updatedAt: "2026-12-13T11:00:00Z",
      };
      rig.quickTemplates = [...rig.quickTemplates, created];
      return created;
    }
    case "conversationActions.updateQuickTemplate": {
      const id = Number(args.id);
      const found = rig.quickTemplates.find((t) => t.id === id);
      if (!found) throw new RpcThrow("APP_ERROR", "Template not found");
      if (typeof args.shortcut === "string") found.shortcut = args.shortcut;
      if (typeof args.title === "string") found.title = args.title;
      if (typeof args.bodyText === "string") found.bodyText = args.bodyText;
      if ("category" in args) found.category = typeof args.category === "string" && args.category !== "" ? args.category : null;
      if (typeof args.isActive === "boolean") found.isActive = args.isActive;
      found.updatedAt = "2026-12-13T11:05:00Z";
      return { ...found };
    }
    case "conversationActions.deleteQuickTemplate": {
      const id = Number(args.id);
      rig.quickTemplates = rig.quickTemplates.filter((t) => t.id !== id);
      return true;
    }
    case "conversationActions.markQuickTemplateUsed": {
      const id = Number(args.id);
      const found = rig.quickTemplates.find((t) => t.id === id);
      if (found) found.usageCount += 1;
      return true;
    }
    case "conversationActions.linkIdentity": {
      const identityId = Number(args.identityId ?? 0);
      if (identityId === 0) {
        // Exact real Rul worker probe response expected by `workerWire.ts:250`!
        throw new RpcThrow("APP_ERROR", "identity 0 not found");
      }
      const leadId = Number(args.leadId);
      const lead = rig.leads.find((l) => l.id === leadId);
      const row = rig.inboxRows.find((r) => r.identityId === identityId);
      if (row && lead) {
        row.key = `lead:${lead.id}`;
        row.kind = "customer";
        row.leadId = lead.id;
        row.title = lead.name;
        const msgs = rig.timelinesByIdentity[identityId] ?? [];
        rig.timelinesByLead[lead.id] = msgs;
      }
      return 701;
    }
    case "conversationActions.unlinkIdentity":
      return 701;
    case "conversationActions.relinkLead": {
      const src = Number(args.sourceLeadId);
      const dst = Number(args.targetLeadId);
      const lead = rig.leads.find((l) => l.id === dst);
      const row = rig.inboxRows.find((r) => r.leadId === src);
      if (row && lead) {
        row.key = `lead:${lead.id}`;
        row.leadId = lead.id;
        row.title = lead.name;
        rig.timelinesByLead[lead.id] = rig.timelinesByLead[src] ?? [];
      }
      return 701;
    }
    case "conversationActions.unlinkLead": {
      const leadId = Number(args.leadId);
      const row = rig.inboxRows.find((r) => r.leadId === leadId);
      if (row) {
        const idId = typeof row.identityId === "number" ? row.identityId : 55;
        row.key = `identity:${idId}`;
        row.kind = "unknown";
        row.leadId = null;
        row.identityId = idId;
        row.title = "Khách chưa liên kết";
        rig.timelinesByIdentity[idId] = rig.timelinesByLead[leadId] ?? [];
      }
      return 701;
    }
    case "conversationNetwork.groupMembers": {
      const convId = Number(args.conversationId ?? 0);
      if (convId === 0) return [];
      return rig.groupMembersByConv[convId] ?? [];
    }
    case "leads.details": {
      const id = Number(args.id);
      return rig.leads.find((l) => l.id === id) ?? null;
    }
    case "categories.forLead": {
      const id = Number(args.leadId ?? args.lead_id);
      return rig.leadCategories[id] ?? [];
    }
    case "leads.page": {
      const q = (args.query ?? {}) as { search?: string };
      const needle = (q.search ?? "").trim().toLowerCase();
      const filtered = needle
        ? rig.leads.filter(
            (l) =>
              l.name.toLowerCase().includes(needle) ||
              l.company.toLowerCase().includes(needle) ||
              (l.phone ?? "").toLowerCase().includes(needle),
          )
        : rig.leads;
      return { items: filtered, total: filtered.length, nextCursor: null };
    }
    case "leads.add": {
      const newLead = {
        id: rig.leads.reduce((m, l) => Math.max(m, l.id), 0) + 1,
        name: String(args.name ?? ""),
        company: String(args.company ?? ""),
        status: String(args.status ?? "New"),
        value: 0,
        last_activity: "2026-12-13",
        owner: "Alice",
        phone: typeof args.phone === "string" ? args.phone : null,
        email: typeof args.email === "string" ? args.email : null,
      };
      rig.leads = [...rig.leads, newLead];
      return newLead.id;
    }
    default:
      throw new RpcThrow(-104, `unhandled worker op in Area 5 rig: ${op}`);
  }
}

export async function handleEngineOp(rig: Area5Rig, op: string, args: Record<string, unknown>): Promise<unknown> {
  rig.engineCalls.push({ op, args });
  const forced = rig.engineFailures[op];
  if (forced !== undefined) {
    throw new RpcThrow(forced.workerCode, forced.message, Boolean(forced.fatal));
  }

  switch (op) {
    case "license.status":
    case "license.refresh":
      return {
        configured: false,
        verified: false,
        hardware: { hardware_id: "HWID-MOL5-0001", hostname: "mol5-sandbox", os_info: "linux" },
        user: null,
        verification: { allowed: true, reason: "unconfigured" },
        devices: [],
        active_payment: null,
        polling: false,
      };
    case "system.openDetached": {
      const dataDir = typeof args.dataDir === "string" ? args.dataDir : undefined;
      rig.openDetached.push({ kind: String(args.kind), target: String(args.target), ...(dataDir === undefined ? {} : { dataDir }) });
      return { opened: true };
    }
    case "conversationNetwork.startDirect": {
      const convId = 950;
      rig.inboxRows = [
        {
          key: "identity:95",
          kind: "unknown",
          identityId: 95,
          title: String(args.displayName || args.phoneOrExternalId || "Khách mới"),
          lastMessagePreview: String(args.initialMessage ?? ""),
          lastMessageAt: "2026-12-13T12:00:00Z",
          unreadCount: 0,
          channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
          replyTargets: [
            {
              conversationId: convId,
              channelAccountId: Number(args.channelAccountId ?? 1),
              channel: "zalo",
              conversationKind: "direct",
            },
          ],
        },
        ...rig.inboxRows,
      ];
      rig.timelinesByIdentity[95] = [
        {
          id: 9501,
          conversationId: convId,
          channel: "zalo",
          direction: "outbound",
          contentType: "text",
          textContent: String(args.initialMessage ?? ""),
          occurredAt: "2026-12-13T12:00:00Z",
          status: "sent",
        },
      ];
      return { id: 9501, conversationId: convId };
    }
    case "conversationActions.sendMessage": {
      const convId = Number(args.conversationId ?? 701);
      const created = {
        id: 8000 + rig.engineCalls.length,
        conversationId: convId,
        channel: "zalo",
        direction: "outbound",
        contentType: "text",
        textContent: String(args.text ?? ""),
        occurredAt: "2026-12-13T12:01:00Z",
        status: "sent",
        replyTo: args.replyToMessageId
          ? { messageId: Number(args.replyToMessageId), textPreview: "Tin gốc được trích dẫn" }
          : undefined,
      };
      if (rig.timelinesByConv[convId]) rig.timelinesByConv[convId] = [...rig.timelinesByConv[convId], created];
      for (const leadId of Object.keys(rig.timelinesByLead)) {
        rig.timelinesByLead[Number(leadId)] = [...rig.timelinesByLead[Number(leadId)], created];
      }
      return created;
    }
    case "conversationActions.sendBatch": {
      const convId = Number(args.conversationId ?? 701);
      const parts = (args.parts as Array<Record<string, unknown>> | undefined) ?? [];
      const firstText = parts.find((p) => (p.content as { kind?: string } | undefined)?.kind === "text");
      const typedText = parts.find((p) => p.type === "text");
      const textVal =
        (firstText?.content as { text?: string } | undefined)?.text ?? (typedText?.text as string | undefined) ?? "[Đính kèm/Sticker]";
      const created = {
        id: 8500 + rig.engineCalls.length,
        conversationId: convId,
        channel: "zalo",
        direction: "outbound",
        contentType: "text",
        textContent: textVal,
        // The core echoes the stored mention ranges back on the message (`ConversationMessage.mentions`).
        mentions: (typedText?.mentions as unknown[] | undefined)?.map((m) => ({
          ...(m as Record<string, unknown>),
          displayName: textVal.slice(Number((m as { pos: number }).pos) + 1, Number((m as { pos: number }).pos) + Number((m as { len: number }).len)),
        })),
        occurredAt: "2026-12-13T12:02:00Z",
        status: "sent",
        replyTo: args.replyToMessageId
          ? { messageId: Number(args.replyToMessageId), textPreview: "Tin gốc được trích dẫn" }
          : undefined,
      };
      if (rig.timelinesByConv[convId]) rig.timelinesByConv[convId] = [...rig.timelinesByConv[convId], created];
      for (const leadId of Object.keys(rig.timelinesByLead)) {
        rig.timelinesByLead[Number(leadId)] = [...rig.timelinesByLead[Number(leadId)], created];
      }
      return { batchId: String(args.clientBatchId ?? "b-1"), messages: [created] };
    }
    case "conversationNetwork.stageAttachmentPaths": {
      const paths = (args.paths as string[] | undefined) ?? [];
      const staged = [];
      for (const incomingPath of paths) {
        // Verify `mediaSpool.ts` really wrote the file into `<dataDir>/attachment-spool/<uuid>.<ext>`!
        const data = await rig.sys.fs.readFile(incomingPath);
        const hex = String(stageCounter++).padStart(32, "0");
        const stageId = `stage-${hex}`;
        const picked = (args.fileNames as string[] | undefined)?.[paths.indexOf(incomingPath)];
        const fileName = picked ?? incomingPath.slice(incomingPath.lastIndexOf("/") + 1);
        const destPath = `${spoolDir(rig.sys.dataDir)}/${stageId}-${fileName}`;
        await rig.sys.fs.mkdir(spoolDir(rig.sys.dataDir), { recursive: true });
        await rig.sys.fs.writeFile(destPath, data);
        await rig.sys.fs.unlink(incomingPath).catch(() => undefined);
        rig.stagedPathsById[stageId] = destPath;
        staged.push({
          stagedAttachmentId: stageId,
          conversationId: Number(args.conversationId),
          fileName,
          mediaType: "image",
          mimeType: "image/png",
          fileSizeBytes: data.length,
          expiresAt: "2026-12-14T00:00:00Z",
        });
      }
      return staged;
    }
    case "conversationNetwork.stageClipboardImage": {
      if (rig.engineClipboardImageName === null) throw new RpcThrow(-312, "clipboard holds no image");
      const hex = String(stageCounter++).padStart(32, "0");
      const stageId = `stage-${hex}`;
      const destPath = `${spoolDir(rig.sys.dataDir)}/${stageId}-${rig.engineClipboardImageName}`;
      await rig.sys.fs.mkdir(spoolDir(rig.sys.dataDir), { recursive: true });
      await rig.sys.fs.writeFile(destPath, TINY_PNG_BYTES);
      rig.stagedPathsById[stageId] = destPath;
      return [
        {
          stagedAttachmentId: stageId,
          conversationId: Number(args.conversationId),
          fileName: rig.engineClipboardImageName,
          mediaType: "image",
          mimeType: "image/png",
          fileSizeBytes: TINY_PNG_BYTES.length,
          expiresAt: "2026-12-14T00:00:00Z",
        },
      ];
    }
    case "conversationNetwork.stagedAttachmentInfo": {
      const id = String(args.stagedAttachmentId ?? "");
      const localPath = rig.stagedPathsById[id];
      if (!localPath) throw new RpcThrow(-312, "staged attachment not found");
      return { stagedAttachmentId: id, localPath };
    }
    case "conversationNetwork.discardStagedAttachment": {
      const id = String(args.stagedAttachmentId ?? "");
      delete rig.stagedPathsById[id];
      return true;
    }
    case "conversationNetwork.downloadAttachment": {
      const id = Number(args.attachmentId);
      const rec = rig.attachmentDownloads[id];
      if (!rec) throw new RpcThrow(-312, `attachment ${id} not found`);
      return rec;
    }
    case "telegram.downloadMedia": {
      const id = Number(args.attachmentId);
      const rec = rig.attachmentDownloads[id];
      if (!rec || !rec.localPath) {
        throw new RpcThrow("APP_ERROR", "Không tìm thấy tệp đính kèm Telegram này.");
      }
      return {
        attachmentId: id,
        localPath: rec.localPath,
        mimeType: rec.mimeType ?? null,
        fileName: rec.fileName ?? null,
      };
    }
    case "conversationNetwork.downloadWhatsappMedia": {
      const id = Number(args.attachmentId);
      const wa = rig.whatsappMediaDownloads[id];
      const rec = wa ?? rig.attachmentDownloads[id];
      if (!rec || !rec.localPath) {
        throw new RpcThrow("APP_ERROR", "wa_media:not_found: Không tìm thấy tệp đính kèm WhatsApp này.");
      }
      return {
        localPath: rec.localPath,
        mimeType: rec.mimeType ?? null,
        sizeBytes: wa?.sizeBytes ?? 0,
      };
    }
    case "conversationNetwork.setReaction": {
      const active = Boolean(args.active);
      const code = String(args.reaction ?? "heart");
      const icon = code === "heart" ? "❤️" : "👍";
      return {
        reactions: active ? [{ reactionIcon: icon, count: 1, includesMe: true, actors: [] }] : [],
      };
    }
    case "conversationNetwork.recallMessage": {
      const msgId = Number(args.messageId);
      return {
        id: msgId,
        status: "removed",
        removedAt: "2026-12-13T12:05:00Z",
        textContent: null,
      };
    }
    case "conversationNetwork.forwardMessage": {
      if (rig.forwardOverride !== null) return rig.forwardOverride(args);
      const targets = ((args.targetConversationIds as number[] | undefined) ?? []).map((id) => ({
        targetConversationId: id,
        status: "sent",
      }));
      return {
        clientOperationId: String(args.clientOperationId ?? "fwd-1"),
        sourceMessageId: Number(args.sourceMessageId),
        status: "sent",
        targets,
      };
    }
    case "conversationNetwork.searchStickers":
      return rig.stickers;
    case "conversationNetwork.stickerDetail": {
      const id = Number(args.stickerId);
      return rig.stickerDetails[id] ?? { stickerId: id, cateId: 88, stickerType: 1, url: TINY_PNG };
    }
    case "conversationNetwork.deepScanGroupMembers": {
      const convId = Number(args.conversationId);
      const forcedScan = rig.deepScanByConv[convId];
      if (forcedScan !== undefined) return forcedScan;
      const members = rig.groupMembersByConv[convId] ?? [];
      return {
        members,
        discovered_count: members.length,
        profile_hydrated_count: members.length,
        membership_complete: true,
      };
    }
    case "conversationNetwork.syncZaloGroupHistory":
      return 5;
    case "conversationNetwork.importGroupMembers": {
      const members = (args.members as unknown[] | undefined) ?? [];
      return {
        imported_count: members.length,
        updated_count: 0,
        skipped_count: 0,
        assigned_category_ids: args.new_category_name ? [99] : [],
      };
    }
    default:
      throw new RpcThrow(-104, `unhandled engine op in Area 5 rig: ${op}`);
  }
}

export async function openMolArea5(rig: Area5Rig, opts: { platform?: "linux" | "macos" | "windows" | "web" } = {}): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};
  const prevNsh = gap.nsh ?? {};

  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
    nsh: {
      ...prevNsh,
      "Clipboard.writeText": async (text: string) => {
        rig.copiedTexts.push(text);
        return null;
      },
      "Storage.getItem": async (key: string) => rig.storage.get(key) ?? null,
      "Storage.setItem": async (key: string, value: string) => {
        rig.storage.set(key, value);
        return null;
      },
      "Storage.removeItem": async (key: string) => {
        rig.storage.delete(key);
        return null;
      },
      "Clipboard.readImage": async () =>
        rig.clipboardImageUrl === null ? null : { url: rig.clipboardImageUrl },
      "Picker.pickFiles": async () => rig.pickResult,
    },
    process: {
      ...prevProcess,
      "default.dataDir": rig.sys.dataDir,
      "default.platform": "linux",
      "default.run": async (program: string, args: string[], runOpts: { timeoutMs: number }) => {
        if (program === MOL_AREA5_RPC) {
          const req = JSON.parse(args[0] ?? "{}") as {
            bus: "worker" | "engine" | "event";
            op: string;
            args: Record<string, unknown>;
          };
          try {
            let value: unknown = null;
            if (req.bus === "worker") {
              value = await handleWorkerOp(rig, req.op, req.args ?? {});
            } else if (req.bus === "engine") {
              value = await handleEngineOp(rig, req.op, req.args ?? {});
            } else if (req.bus === "event") {
              value = rig.queuedEvents.splice(0, rig.queuedEvents.length);
            }
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }),
              stderr: "",
            };
          } catch (e) {
            const spec: MolRpcFailure =
              e instanceof RpcThrow
                ? e.spec
                : { workerCode: "APP_ERROR", message: e instanceof Error ? e.message : String(e) };
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({
                ok: false,
                workerCode: spec.workerCode,
                message: spec.message,
                fatal: Boolean(spec.fatal),
              }),
              stderr: "",
            };
          }
        }
        return rig.sys.deps.run(program, args, runOpts ?? { timeoutMs: 5000 });
      },
    },
  };

  const app = await open("./harness/MolArea5App.tsx", {
    modules: modules as OpenOptions["modules"],
    ...(opts.platform ? { platform: opts.platform } : {}),
  });
  await app.setViewport(1360, 860);
  await app.waitUntil(() => has(app, "wired:195:notes:0"), { timeout: 8000 });
  return app;
}

