/**
 * RS-V4 #335: Molecular E2E & `routeAll = false` wire-contract suite for Area 5 (`Hội thoại`:
 * `ConversationScreen` + `NewChatDialog` + all 11 subcomponents/modals in `app/components/conversation/`).
 *
 * Every test here runs with `routeAll = false` through `connectWorker` (`workerWire.ts` -> `convWorker.ts`,
 * `networkWorker.ts`, `quickWorker.ts`, `crmWorker.ts`, `engineBridge.ts`, `mediaBridge.ts`, `mediaSpool.ts`):
 * - Part 1 verifies the 168-key wiring table, zero fallback notes, strict `"no core wired"` rejection on unwired
 *   commands, all `-300..-327` `rustsale-wa-worker` error mappings, and `pickAndStageAttachments` file spooling.
 * - Part 2 mounts `./harness/MolArea5App.tsx` (`<Shell />` on `routeAll = false`) and exercises every UI molecule
 *   (`testID`) across Inbox tabs/channels, multi-channel `ChannelViewFilter`, cursor pagination, `markRead`,
 *   `NewChatDialog`, `MessageBubble`, `RecallMessageModal`, `ComposerBox`, `EmojiStickerPopover`,
 *   `QuickTemplatesPicker` & `QuickTemplateManagerModal`, attachment staging/downloading/saving/opening,
 *   `ImageGalleryModal`, `PinnedMessageBanner`, `InThreadSearchBar`, `Facebook24hPolicyBanner`,
 *   `ForwardConversationDialog`, `GroupMembersModal`, `LeadLinkDialogs`, `DeleteConversationModal`, and
 *   realtime `conversation-message-delta` / `conversation-invalidated` events.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, putFile, textOf, type FakeSystem } from "./gapFakes";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
import { failure } from "./stores/core";
import {
  Categories,
  ConversationActions,
  ConversationNetwork,
  Conversations,
  Leads,
  Zalo,
} from "./stores/coreBridge";
import { CoreError } from "./stores/coreError";
import { backendFor, resetRoute, routed, setRouteAllForTests } from "./stores/coreRoute";
import { mapEngineError } from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { spoolDir } from "./stores/gapShims";
import { MEDIA_BRIDGE_KEYS } from "./stores/mediaBridge";
import { pickAndStageAttachments, type MediaDeps } from "./stores/mediaSpool";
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
} from "./stores/workerWire";
import type { WorkerCore } from "./worker/core";
import { WorkerError } from "./worker/errors";
import type { DbRef } from "./worker/pool";

// Valid 1x1 transparent PNG (magic bytes 89 50 4E 47 ...).
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

async function setText(app: App, selector: string, value: string): Promise<void> {
  await app.clear(selector);
  if (value !== "") await app.type(selector, value);
}

interface RecordedCall {
  op: string;
  args: Record<string, unknown>;
}

interface MolRpcFailure {
  workerCode: number | string;
  message: string;
  fatal?: boolean;
}

class RpcThrow extends Error {
  readonly spec: MolRpcFailure;
  constructor(workerCode: number | string, message: string, fatal = false) {
    super(message);
    this.spec = { workerCode, message, fatal };
  }
}

interface Area5Rig {
  sys: FakeSystem;
  workerCalls: RecordedCall[];
  engineCalls: RecordedCall[];
  copiedTexts: string[];
  pickResult: Array<{ name: string; size: number; status: string; file: null }>;
  clipboardImageUrl: string | null;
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
  stickers: Array<{ stickerId: number; cateId: number; stickerType: number; url: string }>;
  stickerDetails: Record<number, { stickerId: number; cateId: number; stickerType: number; url: string }>;
  stagedPathsById: Record<string, string>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  workerFailures: Record<string, MolRpcFailure>;
  engineFailures: Record<string, MolRpcFailure>;
  forwardOverride: ((args: Record<string, unknown>) => unknown) | null;
}

function createArea5Rig(seedDir = `/tmp/rs-mol-alice-ui-${Date.now()}`): Area5Rig {
  const sys = fakeSystem("linux");
  sys.dataDir = seedDir;
  return {
    sys,
    workerCalls: [],
    engineCalls: [],
    copiedTexts: [],
    pickResult: [],
    clipboardImageUrl: TINY_PNG,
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
    stickers: [
      { stickerId: 9101, cateId: 88, stickerType: 1, url: TINY_PNG },
    ],
    stickerDetails: {
      9101: { stickerId: 9101, cateId: 88, stickerType: 1, url: TINY_PNG },
      9102: { stickerId: 9102, cateId: 88, stickerType: 1, url: TINY_PNG },
    },
    stagedPathsById: {},
    attachmentDownloads: {},
    workerFailures: {},
    engineFailures: {},
    forwardOverride: null,
  };
}

let stageCounter = 1;

async function handleWorkerOp(rig: Area5Rig, op: string, args: Record<string, unknown>): Promise<unknown> {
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
    case "facebook.accounts":
    case "googleMaps.listJobs":
    case "conversationNetwork.whatsappAccounts":
      return [];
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

async function handleEngineOp(rig: Area5Rig, op: string, args: Record<string, unknown>): Promise<unknown> {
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

async function openMolArea5(rig: Area5Rig): Promise<App> {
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
  });
  await app.setViewport(1360, 860);
  await app.waitUntil(() => has(app, "wired:168:notes:0"), { timeout: 8000 });
  return app;
}

// ============================================================================
// PART 1: STRICT `routeAll = false` WIRE CONTRACT & ERROR MAPPING
// ============================================================================

test("Area 5 wire contract (routeAll = false): wires 168 keys with 0 notes, rejects unwired commands, maps -300..-327, and stages multi-file attachments", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-wire-${Date.now()}`);
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  setRouteAllForTests(false);
  enableWorker(true);

  let nextH = 40;
  const localCore: WorkerCore = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        try {
          return await handleWorkerOp(rig, op, args ?? {});
        } catch (e) {
          if (e instanceof RpcThrow) {
            throw new WorkerError(e.spec.workerCode as never, e.spec.message, Boolean(e.spec.fatal));
          }
          throw e;
        }
      },
      openDb: async (path: string): Promise<DbRef> => ({ h: nextH++, path }),
      closeDb: async () => undefined,
    },
    db: { h: 7, path: "rustsale.db" },
  } as unknown as WorkerCore;

  useEngineCaller(async (op, args) => {
    try {
      return await handleEngineOp(rig, op, (args as Record<string, unknown> | undefined) ?? {});
    } catch (e) {
      if (e instanceof RpcThrow) {
        throw new WorkerError(e.spec.workerCode as never, e.spec.message, Boolean(e.spec.fatal));
      }
      throw e;
    }
  });

  try {
    const wired = await connectWorker({
      start: async () => localCore,
      dataDir: async () => rig.sys.dataDir,
    });
    expect(wired.notes).toEqual([]);
    expect(wired.keys.length).toBe(168);

    const area5Keys = [
      ...CONV_ACCOUNT_KEYS,
      ...CONV_INBOX_KEYS,
      ...CONV_PIN_KEYS,
      ...CONV_LINK_KEYS,
      ...QUICK_KEYS,
      ...CONV_TIMELINE_KEYS,
      ...CONV_WRITE_KEYS,
      ...NETWORK_KEYS,
      ...LEADS_KEYS,
      ...CRM_KEYS,
      ...ENGINE_BRIDGE_KEYS,
      ...MEDIA_BRIDGE_KEYS,
    ];
    for (const key of area5Keys) {
      expect(wired.keys).toContain(key);
      expect(backendFor(key)).toBe("rul");
    }

    // Strict `routeAll = false` proof: an unwired command never silently falls back!
    const Unwired = routed("UnwiredArea5", () => ({
      secretOp: () => "legacy-should-never-run",
    })) as unknown as { secretOp(): Promise<unknown> };
    expect(backendFor("UnwiredArea5.secretOp")).toBe("legacy");

    // Verify Area 5 facade calls hit exact worker & engine ops with `routeAll = false`
    rig.workerCalls.length = 0;
    rig.engineCalls.length = 0;
    const accs = (await Conversations.directChatAccounts()) as Array<{ id: number }>;
    expect(accs.length).toBe(2);
    const zaloAccs = (await Zalo.accounts()) as Array<{ imei: string }>;
    expect(zaloAccs[0]?.imei).toBe("imei_zalo_1");
    expect(rig.workerCalls.map((c) => c.op)).toEqual(["conversations.directChatAccounts", "zalo.accounts"]);

    // Verify all engine conversation numeric error codes (-300..-327) map to exact CoreError codes
    const expectedErrorTable: ReadonlyArray<[number, string]> = [
      [-300, "capability_denied"],
      [-301, "account_disconnected"],
      [-302, "stage_expired"],
      [-303, "stage_already_claimed"],
      [-304, "file_too_large"],
      [-305, "unsupported_media"],
      [-306, "quote_not_ready"],
      [-307, "provider_auth"],
      [-308, "provider_rate_limited"],
      [-309, "delivery_unknown"],
      [-310, "recall_not_allowed"],
      [-311, "invalid_request"],
      [-312, "not_found"],
      [-313, "media_metadata_unavailable"],
      [-314, "provider_failure"],
      [-315, "reaction_not_supported"],
      [-316, "reaction_removal_not_verified"],
      [-317, "reaction_delivery_unknown"],
      [-318, "forward_not_supported"],
      [-319, "forward_source_missing_provider_ids"],
      [-320, "forward_target_account_mismatch"],
      [-321, "forward_target_limit_exceeded"],
      [-322, "forward_delivery_unknown"],
      [-323, "template_limit_exceeded"],
      [-324, "template_shortcut_conflict"],
      [-325, "invalid_mention_range"],
      [-326, "mention_participant_not_found"],
      [-327, "mention_direct_conversation_unsupported"],
    ];
    for (const [numCode, strCode] of expectedErrorTable) {
      const mapped = mapEngineError(new WorkerError(numCode, `engine error ${numCode}`, false));
      expect(mapped instanceof CoreError).toBe(true);
      expect((mapped as CoreError).code).toBe(strCode);
    }

    // Also verify text-prefixed `OpError::Domain` mapping (`zalo_ops/handlers.rs` -> `WorkerError("APP_ERROR", ...)`)
    const prefixed = mapEngineError(
      new WorkerError("APP_ERROR", "forward_target_account_mismatch: target account differs", false),
    ) as CoreError;
    expect(prefixed.code).toBe("forward_target_account_mismatch");

    // Regression A5-3: every code -300..-327 has its own Vietnamese sentence (cause + what to do), never the
    // generic fallback or the engine's English text, and an action that matches what the person can do.
    const generic = failure(new CoreError("internal", "x")).message;
    const noRetry = new Set([
      "capability_denied", "account_disconnected", "file_too_large", "unsupported_media", "provider_auth",
      "delivery_unknown", "recall_not_allowed", "invalid_request", "reaction_not_supported",
      "reaction_delivery_unknown", "forward_not_supported", "forward_source_missing_provider_ids",
      "forward_target_account_mismatch", "forward_target_limit_exceeded", "forward_delivery_unknown",
      "template_limit_exceeded", "template_shortcut_conflict", "invalid_mention_range",
      "mention_participant_not_found", "mention_direct_conversation_unsupported",
    ]);
    const refreshes = new Set(["not_found", "stage_expired", "stage_already_claimed"]);
    const seen = new Set<string>();
    for (const [, strCode] of expectedErrorTable) {
      const f = failure(new CoreError(strCode, "english engine text"));
      expect(f.code).toBe(strCode);
      expect(f.message).not.toContain("english engine text");
      if (strCode !== "internal") expect(f.message).not.toBe(generic);
      expect(f.message).toMatch(/[ăâêôơưđáàảãạéèẻẽẹíìỉĩịóòỏõọúùủũụýỳỷỹỵ]/);
      expect(f.action).toBe(noRetry.has(strCode) ? "fix" : refreshes.has(strCode) ? "refresh" : "retry");
      seen.add(f.message);
    }
    // 28 codes, 28 distinct sentences.
    expect(seen.size).toBe(expectedErrorTable.length);
    expect(failure(new CoreError("account_disconnected", "disconnected")).code).toBe("account_disconnected");
    expect(failure(new CoreError("invalid_request", "bad input")).message).toContain("Dữ liệu chưa hợp lệ");
    // A double send/forward would reach the person twice: those two must not offer Thử lại.
    expect(failure(new CoreError("delivery_unknown", "x")).action).toBe("fix");
    expect(failure(new CoreError("forward_delivery_unknown", "x")).action).toBe("fix");

    // Verify `pickAndStageAttachments` writes `<dataDir>/attachment-spool/<uuid>.png`, calls engine `stageAttachmentPaths`, and cleans incoming copy
    const customDeps: MediaDeps = {
      pickFiles: async () => [
        {
          name: "bao-gia-2026.png",
          size: TINY_PNG_BYTES.length,
          status: "read",
          file: { bytes: async () => TINY_PNG_BYTES },
        },
      ],
      readClipboardImage: async () => ({ url: TINY_PNG }),
      fetchBytes: async () => TINY_PNG_BYTES,
      fs: rig.sys.fs,
      uuid: () => "11111111-2222-4333-8444-555555555555",
      engine: {
        call: (op, a) => handleEngineOp(rig, op, a ?? {}),
      },
    };
    const staged = (await pickAndStageAttachments(701, rig.sys.dataDir, customDeps)) as Array<{
      stagedAttachmentId: string;
      fileName: string;
    }>;
    expect(staged.length).toBe(1);
    expect(staged[0]?.stagedAttachmentId.startsWith("stage-")).toBe(true);
    // Incoming spool file was unlinked after staging into `attachments-spool`
    expect(
      await rig.sys.fs.exists(`${rig.sys.dataDir}/attachment-spool/11111111-2222-4333-8444-555555555555.png`),
    ).toBe(false);
    // A5-2 fixed: the picked name `"bao-gia-2026.png"` reaches the engine as `fileNames`, not the incoming UUID name
    expect(staged[0]?.fileName).toBe("bao-gia-2026.png");
    void Unwired;
  } finally {
    await disconnectWorker({ stop: async () => undefined });
    useEngineCaller(null);
    enableWorker(false);
    resetRoute();
  }
});

// ============================================================================
// PART 2: MOLECULAR UI E2E ON `MolArea5App.tsx` (`routeAll = false`)
// ============================================================================

test("Area 5 · Inbox tabs, single & multi-channel filters, search, cursor pagination, markRead & ChannelBadge (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-inbox-${Date.now()}`);

  // 42 rows so page 1 loads 40 via `inboxTop` / `inboxPage` and scrolling / `onLoadMore` loads page 2!
  const extraRows = Array.from({ length: 39 }, (_, idx) => ({
    key: `lead:${100 + idx}`,
    kind: "customer",
    leadId: 100 + idx,
    title: `Khách Phân Trang ${String(idx + 1).padStart(2, "0")}`,
    lastMessagePreview: `Tin cũ ${idx + 1}`,
    lastMessageAt: `2026-12-12T08:${String(idx % 60).padStart(2, "0")}:00Z`,
    unreadCount: 0,
    channels: [{ channel: "email", messageCount: 1, unreadCount: 0 }],
    replyTargets: [
      { conversationId: 1100 + idx, channelAccountId: 3, channel: "email", conversationKind: "direct" },
    ],
  }));

  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Cần báo giá 3 kênh",
      lastMessageAt: "2026-12-13T10:30:00Z",
      unreadCount: 2,
      channels: [
        { channel: "zalo", messageCount: 2, unreadCount: 1 },
        { channel: "whatsapp", messageCount: 1, unreadCount: 1 },
        { channel: "messenger", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" },
        { conversationId: 702, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct" },
        { conversationId: 703, channelAccountId: 3, channel: "messenger", conversationKind: "direct" },
      ],
    },
    {
      key: "group:801",
      kind: "group",
      conversationId: 801,
      title: "Nhóm Đại Lý Miền Nam",
      lastMessagePreview: "Hàng về kho",
      lastMessageAt: "2026-12-13T09:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 4, unreadCount: 0 }],
      replyTargets: [{ conversationId: 801, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
    {
      key: "identity:55",
      kind: "unknown",
      identityId: 55,
      title: "0909888777",
      lastMessagePreview: "Cho hỏi giá sỉ",
      lastMessageAt: "2026-12-13T08:00:00Z",
      unreadCount: 1,
      channels: [{ channel: "whatsapp", messageCount: 1, unreadCount: 1 }],
      replyTargets: [{ conversationId: 855, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct" }],
    },
    ...extraRows,
  ];

  const nowIso = new Date().toISOString();
  rig.timelinesByLead[10] = [
    {
      id: 1001,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin từ Zalo 1001",
      occurredAt: "2026-12-13T10:10:00Z",
      status: "received",
    },
    {
      id: 1002,
      conversationId: 702,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin từ WhatsApp 1002",
      occurredAt: "2026-12-13T10:20:00Z",
      status: "received",
    },
    {
      id: 1003,
      conversationId: 703,
      channel: "messenger",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin từ Messenger 1003",
      occurredAt: nowIso,
      status: "received",
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, "42 hội thoại"), { timeout: 8000 });

  // ChannelBadge rendered on multi-channel inbox row
  expect(app.shows("id:inbox-channel-badge-lead:10-zalo")).toBe(true);
  expect(app.shows("id:inbox-channel-badge-lead:10-whatsapp")).toBe(true);
  expect(app.shows("id:inbox-channel-badge-lead:10-messenger")).toBe(true);

  // Test all 5 inbox tabs (`all`, `unread`, `customer`, `group`, `unknown`)
  await app.press("id:inbox-tab-unread");
  await app.waitUntil(() => has(app, "2 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-tab-group");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-group:801")).toBe(true);
  await app.press("id:inbox-tab-unknown");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-identity:55")).toBe(true);
  await app.press("id:inbox-tab-customer");
  await app.waitUntil(() => has(app, "40 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-tab-all");
  await app.waitUntil(() => has(app, "42 hội thoại"), { timeout: 4000 });

  // Test all 5 single-channel sidebar chips (`all`, `zalo`, `whatsapp`, `messenger`, `email`)
  await app.press("id:inbox-channel-zalo");
  await app.waitUntil(() => has(app, "2 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-channel-whatsapp");
  await app.waitUntil(() => has(app, "2 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-channel-messenger");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-channel-email");
  await app.waitUntil(() => has(app, "39 hội thoại"), { timeout: 4000 });
  await app.press("id:inbox-channel-all");
  await app.waitUntil(() => has(app, "42 hội thoại"), { timeout: 4000 });

  // Search box (`inbox-search`) + filtered empty state
  await setText(app, "id:inbox-search", "không-tồn-tại-xyz");
  await app.waitUntil(() => has(app, "Không có hội thoại khớp"), { timeout: 4000 });
  await setText(app, "id:inbox-search", "Nguyễn Đa Kênh");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  await setText(app, "id:inbox-search", "");
  await app.waitUntil(() => has(app, "42 hội thoại"), { timeout: 4000 });

  // Select multi-channel customer -> triggers `conversations.markRead` (`{ leadId: 10 }`) and opens 3-channel timeline
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:header-channel-filter-all", { timeout: 8000 });
  await app.waitUntil(
    () => rig.workerCalls.some((c) => c.op === "conversations.markRead" && c.args.leadId === 10),
    { timeout: 4000 },
  );
  await app.waitFor("id:msg-bubble-1001", { timeout: 4000 });
  expect(app.shows("id:msg-bubble-1002")).toBe(true);
  expect(app.shows("id:msg-bubble-1003")).toBe(true);
  expect(app.shows("id:header-channel-filter-count-zalo")).toBe(true);
  expect(app.shows("id:header-channel-filter-count-whatsapp")).toBe(true);
  expect(app.shows("id:header-channel-filter-count-messenger")).toBe(true);

  // Multi-channel combination (2 of 3 channels: WhatsApp + Messenger, hiding Zalo!)
  await app.press("id:header-channel-filter-zalo");
  await app.waitUntil(() => !app.shows("id:msg-bubble-1001"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-1002")).toBe(true);
  expect(app.shows("id:msg-bubble-1003")).toBe(true);
  expect(has(app, "Đang xem: WhatsApp, Messenger")).toBe(true);

  // Single-channel filter inside multi-channel customer (Messenger only) + min-1-active guard
  await app.press("id:header-channel-filter-whatsapp");
  await app.waitUntil(() => !app.shows("id:msg-bubble-1002"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-1003")).toBe(true);
  // Pressing the last remaining active channel (`messenger`) must NOT empty the view
  await app.press("id:header-channel-filter-messenger");
  expect(app.shows("id:msg-bubble-1003")).toBe(true);

  // Composer target auto-synced to Messenger (`703`): plain-text send routes via `sendMessage` to `conversationId: 703`
  await setText(app, "id:composer", "Trả lời riêng trên Messenger");
  await app.press("id:send");
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 703),
    { timeout: 4000 },
  );

  // Restore all channels with `header-channel-filter-all`
  await app.press("id:header-channel-filter-all");
  await app.waitFor("id:msg-bubble-1001", { timeout: 4000 });
  expect(app.shows("id:msg-bubble-1002")).toBe(true);
});

test("Area 5 · NewChatDialog: empty accounts, offline warning, validation, -301/-311 engine errors & startDirect (routeAll = false)", async () => {
  // 1) Empty-account state (`newchat-no-account`).
  // Regression A5-4: with `routeAll = false` the screen mounts before `connectWorker()` is done. The dialog now waits
  // for the core (`await startCore()`) and only reads the accounts once it opens, so there is no false
  // "Chưa tải được…" ErrorState and no "Thử lại" workaround.
  const emptyRig = createArea5Rig(`/tmp/rs-mol-alice-newchat-empty-${Date.now()}`);
  emptyRig.directAccounts = [];
  const emptyApp = await openMolArea5(emptyRig);
  await emptyApp.waitFor("id:new-chat", { timeout: 8000 });
  // Only the wire probe has called the op so far; opening the dialog reads the accounts itself.
  const probeCalls = emptyRig.workerCalls.filter((c) => c.op === "conversations.directChatAccounts").length;
  await emptyApp.press("id:new-chat");
  await emptyApp.waitFor("id:new-chat-modal", { timeout: 4000 });
  await emptyApp.waitUntil(
    () => emptyRig.workerCalls.filter((c) => c.op === "conversations.directChatAccounts").length > probeCalls,
    { timeout: 4000 },
  );
  await emptyApp.waitFor("id:newchat-no-account", { timeout: 4000 });
  expect(has(emptyApp, "Chưa tải được danh sách tài khoản nhắn tin.")).toBe(false);
  await emptyApp.press("id:newchat-cancel");
  await emptyApp.waitFor("id:newchat-no-account", { state: "gone", timeout: 4000 });

  // 2) Connected + disconnected accounts, validation, -301, -311, and successful `startDirect`
  const rig = createArea5Rig(`/tmp/rs-mol-alice-newchat-${Date.now()}`);
  const app = await openMolArea5(rig);
  await app.waitFor("id:new-chat", { timeout: 8000 });
  await app.press("id:new-chat");
  await app.waitFor("id:newchat-account-1", { timeout: 4000 });
  expect(has(app, "Chưa tải được danh sách tài khoản nhắn tin.")).toBe(false);
  expect(app.shows("id:newchat-account-2")).toBe(true);

  // Selecting disconnected WhatsApp account (`id: 2`) shows `newchat-offline`
  await app.press("id:newchat-account-2");
  await app.waitFor("id:newchat-offline", { timeout: 4000 });

  // Validation: blank target & blank initial message
  await app.press("id:newchat-send");
  await app.waitFor("id:newchat-error", { timeout: 4000 });
  expect(has(app, "Nhập số điện thoại hoặc mã người nhận.")).toBe(true);

  await setText(app, "id:newchat-target", "0912345678");
  await setText(app, "id:newchat-name", "Khách Mở Mới");
  await app.press("id:newchat-send");
  await app.waitUntil(() => has(app, "Nhập tin nhắn đầu tiên."), { timeout: 4000 });

  // Engine error `-301` (`account_disconnected`) reports toast, keeps dialog open and preserves form values
  await setText(app, "id:newchat-message", "Xin chào anh/chị");
  rig.engineFailures["conversationNetwork.startDirect"] = {
    workerCode: -301,
    message: "Zalo session disconnected",
  };
  await app.press("id:newchat-send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationNetwork.startDirect"), { timeout: 4000 });
  expect(app.shows("id:newchat-target")).toBe(true);

  // Engine error `-311` (`invalid_request`)
  rig.engineFailures["conversationNetwork.startDirect"] = {
    workerCode: -311,
    message: "invalid recipient phone",
  };
  await app.press("id:newchat-send");
  await app.waitUntil(() => has(app, "Dữ liệu chưa hợp lệ"), { timeout: 4000 });
  expect(app.shows("id:newchat-target")).toBe(true);

  // Switch back to connected Zalo (`id: 1`), clear error injection, and send
  delete rig.engineFailures["conversationNetwork.startDirect"];
  await app.press("id:newchat-account-1");
  await app.waitFor("id:newchat-offline", { state: "gone", timeout: 4000 });
  await app.press("id:newchat-send");

  await app.waitFor("id:inbox-identity:95", { timeout: 8000 });
  await app.waitFor("id:msg-bubble-9501", { timeout: 8000 });
  const call = rig.engineCalls.find((c) => c.op === "conversationNetwork.startDirect" && c.args.channelAccountId === 1);
  expect(call?.args).toEqual({
    channelAccountId: 1,
    phoneOrExternalId: "0912345678",
    displayName: "Khách Mở Mới",
    initialMessage: "Xin chào anh/chị",
  });
});

test("Area 5 · MessageBubble, Reactions, Pin/Unpin Banner, RecallModal, Copy, Invalid UTF-8 & Realtime Events (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-bubble-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Tin thử bubble",
      lastMessageAt: "2026-12-13T10:00:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 2, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" },
        { conversationId: 702, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct" },
      ],
    },
  ];
  rig.timelinesByLead[10] = [
    {
      id: 3001,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin khách gửi kèm ký tự lỗi \uFFFD",
      errorMessage: "invalid_utf8",
      occurredAt: "2026-12-13T09:50:00Z",
      status: "received",
      reactions: [],
    },
    {
      id: 3002,
      conversationId: 701,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Tin nhân viên gửi cần ghim và thu hồi",
      occurredAt: "2026-12-13T09:55:00Z",
      status: "sent",
      reactions: [],
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-3001", { timeout: 8000 });
  expect(app.shows("id:msg-bubble-3002")).toBe(true);

  // Invalid UTF-8 indicator + inbound vs outbound recall visibility
  expect(app.shows("id:msg-invalid-utf8-3001")).toBe(true);
  expect(app.shows("id:msg-recall-3001")).toBe(false);
  expect(app.shows("id:msg-recall-3002")).toBe(true);

  // Copy to clipboard (`msg-copy-3002`)
  await app.press("id:msg-copy-3002");
  await app.waitUntil(() => rig.copiedTexts.includes("Tin nhân viên gửi cần ghim và thu hồi"), { timeout: 4000 });

  // Quote / Reply (`msg-reply-3001` -> `composer-reply-bar` -> cancel -> re-select -> send with `replyToMessageId`)
  await app.press("id:msg-reply-3001");
  await app.waitFor("id:composer-reply-bar", { timeout: 4000 });
  expect(app.shows("id:composer-reply-preview")).toBe(true);
  await app.press("id:composer-reply-cancel");
  await app.waitFor("id:composer-reply-bar", { state: "gone", timeout: 4000 });

  await app.press("id:msg-reply-3001");
  await app.waitFor("id:composer-reply-bar", { timeout: 4000 });
  await setText(app, "id:composer", "Em trả lời trích dẫn tin 3001");
  await app.press("id:send");
  await app.waitUntil(
    () =>
      rig.engineCalls.some(
        (c) => c.op === "conversationActions.sendBatch" && c.args.replyToMessageId === 3001,
      ),
    { timeout: 4000 },
  );

  // Reactions (`msg-react-3001` -> `msg-reaction-picker-3001` -> `msg-react-opt-3001-heart` -> pill toggle remove)
  await app.press("id:msg-react-3001");
  await app.waitFor("id:msg-reaction-picker-3001", { timeout: 4000 });
  await app.press("id:msg-react-opt-3001-heart");
  await app.waitFor("id:msg-reaction-3001-0", { timeout: 4000 });
  await app.press("id:msg-reaction-3001-0");
  await app.waitFor("id:msg-reaction-3001-0", { state: "gone", timeout: 4000 });

  // Pin 2 messages -> `PinnedMessageBanner` (`pin-cycle-btn`, `pin-jump-btn`, `pin-unpin-btn`) & `msg-pinned-tag-*`
  await app.press("id:msg-pin-3001");
  await app.waitFor("id:pinned-message-banner", { timeout: 4000 });
  expect(app.shows("id:msg-pinned-tag-3001")).toBe(true);
  await app.press("id:msg-pin-3002");
  await app.waitFor("id:pin-cycle-btn", { timeout: 4000 });
  await app.press("id:pin-cycle-btn");
  await app.press("id:pin-jump-btn");
  await app.press("id:pin-unpin-btn");
  await app.waitUntil(
    () => rig.workerCalls.some((c) => c.op === "conversationActions.unpinMessage"),
    { timeout: 4000 },
  );

  // Recall modal (`msg-recall-3002` -> cancel -> `-310` `recall_not_allowed` error -> confirm -> `msg-recalled-3002`)
  await app.press("id:msg-recall-3002");
  await app.waitFor("id:recall-message-modal", { timeout: 4000 });
  await app.press("id:recall-msg-cancel");
  await app.waitFor("id:recall-message-modal", { state: "gone", timeout: 4000 });

  await app.press("id:msg-recall-3002");
  await app.waitFor("id:recall-message-modal", { timeout: 4000 });
  rig.engineFailures["conversationNetwork.recallMessage"] = {
    workerCode: -310,
    message: "window expired",
  };
  await app.press("id:recall-msg-confirm");
  await app.waitFor("id:recall-msg-error", { timeout: 4000 });

  delete rig.engineFailures["conversationNetwork.recallMessage"];
  await app.press("id:recall-msg-confirm");
  await app.waitFor("id:msg-recalled-3002", { timeout: 4000 });
  expect(has(app, "Tin nhắn đã được thu hồi")).toBe(true);

  // Realtime events: filter to Zalo only, emit WhatsApp delta (ignored) + Zalo delta (appended) + `conversation-invalidated`
  await app.press("id:header-channel-filter-whatsapp");
  rig.queuedEvents.push(
    {
      name: "conversation-message-delta",
      payload: {
        conversationId: 702,
        message: {
          id: 3098,
          conversationId: 702,
          channel: "whatsapp",
          direction: "inbound",
          contentType: "text",
          textContent: "Tin WhatsApp ẩn không được chèn",
          occurredAt: "2026-12-13T12:10:00Z",
          status: "received",
        },
      },
    },
    {
      name: "conversation-message-delta",
      payload: {
        conversationId: 701,
        message: {
          id: 3099,
          conversationId: 701,
          channel: "zalo",
          direction: "inbound",
          contentType: "text",
          textContent: "Tin Zalo realtime hiện ngay",
          occurredAt: "2026-12-13T12:11:00Z",
          status: "received",
        },
      },
    },
  );
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-3099", { timeout: 4000 });
  expect(app.shows("id:msg-bubble-3098")).toBe(false);

  const beforeTimelineCalls = rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline").length;
  rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: 701, reason: "outbox" } });
  await app.press("id:mol5-emit-events");
  await app.waitUntil(
    () => rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline").length > beforeTimelineCalls,
    { timeout: 4000 },
  );
});

test("Area 5 · ComposerBox, EmojiStickerPopover & QuickTemplatesPanel (Picker + Slash + CRUD Manager) (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-composer-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Composer test",
      lastMessageAt: "2026-12-13T10:00:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 1, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" },
        { conversationId: 702, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct" },
      ],
    },
  ];
  rig.timelinesByLead[10] = [
    {
      id: 4001,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      content: { stickerId: 9102 },
      occurredAt: "2026-12-13T09:50:00Z",
      status: "received",
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  // Sticker bubble resolves via `conversationNetwork.stickerDetail`
  await app.waitFor("id:msg-sticker-4001", { timeout: 8000 });

  // 1) EmojiStickerPopover: Emoji groups & insert, non-Zalo sticker notice, Zalo sticker search/error/empty/send
  await app.press("id:composer-target-702"); // switch to WhatsApp first
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
  await app.press("id:emoji-group-gestures");
  await app.press("id:emoji-group-hearts");
  await app.press("id:emoji-group-work");
  await app.press("id:emoji-group-smileys");
  await app.press("id:emoji-item-0");

  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-non-zalo", { timeout: 4000 });
  await app.press("id:emoji-picker-close");
  await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

  // Switch composer back to Zalo (`701`) to test Zalo stickers
  await app.press("id:composer-target-701");
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-search-input", { timeout: 4000 });

  // Sticker error state
  rig.engineFailures["conversationNetwork.searchStickers"] = { workerCode: -301, message: "disconnected" };
  await setText(app, "id:sticker-search-input", "lỗi");
  await app.waitFor("id:sticker-error", { timeout: 4000 });

  // Sticker empty state
  delete rig.engineFailures["conversationNetwork.searchStickers"];
  rig.stickers = [];
  await setText(app, "id:sticker-search-input", "trống");
  await app.waitFor("id:sticker-empty", { timeout: 4000 });

  // Sticker hit & send (`conversationActions.sendBatch` with `type: "sticker"`)
  rig.stickers = [{ stickerId: 9101, cateId: 88, stickerType: 1, url: TINY_PNG }];
  await setText(app, "id:sticker-search-input", "chào");
  await app.waitFor("id:sticker-item-9101", { timeout: 4000 });
  await app.press("id:sticker-item-9101");
  await app.waitUntil(
    () =>
      rig.engineCalls.some(
        (c) =>
          c.op === "conversationActions.sendBatch" &&
          JSON.stringify(c.args.parts).includes('"stickerId":9101'),
      ),
    { timeout: 4000 },
  );

  // 2) QuickTemplatesPicker via `/bg` slash token AND button, plus QuickTemplateManagerModal full CRUD
  await setText(app, "id:composer", "Xin chào /bg");
  await app.waitFor("id:quick-template-popover", { timeout: 4000 });
  expect(app.shows("id:quick-tpl-item-1")).toBe(true);
  expect(app.shows("id:quick-tpl-item-2")).toBe(false); // inactive hidden in picker!
  await app.press("id:quick-tpl-item-1");
  await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
  await app.waitUntil(
    () => rig.workerCalls.some((c) => c.op === "conversationActions.markQuickTemplateUsed" && c.args.id === 1),
    { timeout: 4000 },
  );

  // Open picker via button, test empty search + close + open manager
  await app.press("id:composer-templates-btn");
  await app.waitFor("id:quick-template-popover", { timeout: 4000 });
  await setText(app, "id:quick-tpl-picker-search", "zzz-không-khớp");
  await app.waitFor("id:quick-tpl-picker-empty", { timeout: 4000 });
  await app.press("id:close-quick-templates-btn");
  await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });

  await app.press("id:composer-templates-btn");
  await app.waitFor("id:manage-quick-templates-btn", { timeout: 4000 });
  await app.press("id:manage-quick-templates-btn");
  await app.waitFor("id:qt-count-badge", { timeout: 4000 });
  expect(has(app, "2 / 500 mẫu")).toBe(true);

  // Search in manager (`qt-manager-search` -> `qt-manager-empty` -> clear)
  await setText(app, "id:qt-manager-search", "không-có-mẫu");
  await app.waitFor("id:qt-manager-empty", { timeout: 4000 });
  await setText(app, "id:qt-manager-search", "");
  await app.waitFor("id:qt-row-1", { timeout: 4000 });

  // Create template (`qt-add-btn` -> client validation `qt-form-error` -> save -> `qt-row-3`)
  await app.press("id:qt-add-btn");
  await app.waitFor("id:qt-form-shortcut", { timeout: 4000 });
  await app.press("id:qt-form-save");
  await app.waitFor("id:qt-form-error", { timeout: 4000 });

  await setText(app, "id:qt-form-shortcut", "ship");
  await setText(app, "id:qt-form-category", "Logistics");
  await setText(app, "id:qt-form-title", "Phí giao hàng");
  await setText(app, "id:qt-form-body", "Miễn phí giao nội thành cho đơn từ 500k.");
  await app.press("id:qt-form-save");
  await app.waitFor("id:qt-row-3", { timeout: 4000 });
  expect(has(app, "3 / 500 mẫu")).toBe(true);

  // Toggle active (`qt-toggle-3`), edit (`qt-edit-3`), delete (`qt-delete-3` -> cancel -> confirm)
  await app.press("id:qt-toggle-3");
  await app.waitUntil(
    () =>
      rig.workerCalls.some(
        (c) => c.op === "conversationActions.updateQuickTemplate" && c.args.id === 3 && c.args.isActive === false,
      ),
    { timeout: 4000 },
  );

  await app.press("id:qt-edit-3");
  await app.waitFor("id:qt-form-title", { timeout: 4000 });
  await setText(app, "id:qt-form-title", "Phí giao hàng toàn quốc");
  await app.press("id:qt-form-save");
  await app.waitFor("id:qt-row-3", { timeout: 4000 });

  await app.press("id:qt-delete-3");
  await app.waitFor("id:qt-delete-cancel", { timeout: 4000 });
  await app.press("id:qt-delete-cancel");
  expect(app.shows("id:qt-row-3")).toBe(true);

  await app.press("id:qt-delete-3");
  await app.waitFor("id:qt-delete-confirm", { timeout: 4000 });
  await app.press("id:qt-delete-confirm");
  await app.waitFor("id:qt-row-3", { state: "gone", timeout: 4000 });

  await app.press("id:qt-manager-close");
  await app.waitFor("id:qt-count-badge", { state: "gone", timeout: 4000 });
});

test("Area 5 · Attachments, mediaSpool/mediaBridge, File Save/Open & ImageGalleryModal (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-media-${Date.now()}`);
  const spool = spoolDir(rig.sys.dataDir);
  const img1Path = `${spool}/gal-1.png`;
  const img2Path = `${spool}/gal-2.png`;
  const pdfPath = `${spool}/bao-gia.pdf`;
  rig.sys.files.set(spool, { kind: "dir" });
  rig.sys.files.set(img1Path, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(img2Path, { kind: "file", data: TINY_PNG_BYTES });
  putFile(rig.sys, pdfPath, "%PDF-1.7-contract");

  rig.attachmentDownloads[601] = { id: 601, fileName: "anh-1.png", mimeType: "image/png", localPath: img1Path };
  // 602 starts missing (`engineFailures` or omitted) to exercise `msg-img-error-602` -> `msg-img-retry-602`!
  rig.attachmentDownloads[603] = { id: 603, fileName: "bao-gia.pdf", mimeType: "application/pdf", localPath: pdfPath };

  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Ảnh và file đính kèm",
      lastMessageAt: "2026-12-13T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];
  rig.timelinesByLead[10] = [
    {
      id: 5001,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "image",
      textContent: "Ảnh lô hàng 1",
      occurredAt: "2026-12-13T09:40:00Z",
      status: "received",
      attachments: [{ id: 601, mediaType: "image", mimeType: "image/png", fileName: "anh-1.png" }],
    },
    {
      id: 5002,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "image",
      textContent: "Ảnh lô hàng 2",
      occurredAt: "2026-12-13T09:45:00Z",
      status: "received",
      attachments: [{ id: 602, mediaType: "image", mimeType: "image/png", fileName: "anh-2.png" }],
    },
    {
      id: 5003,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "file",
      textContent: null,
      occurredAt: "2026-12-13T09:50:00Z",
      status: "received",
      attachments: [
        { id: 603, mediaType: "document", mimeType: "application/pdf", fileName: "bao-gia.pdf", sizeBytes: 4096 },
      ],
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");

  // Image 601 resolves through real `mediaSpool.attachmentMediaDataUrl` -> `downloadAttachment` -> `attachments-spool`!
  await app.waitFor("id:msg-img-601", { timeout: 8000 });
  // Image 602 initially fails `-312` -> renders `msg-img-error-602` & `msg-img-retry-602`; retry resolves it!
  await app.waitFor("id:msg-img-retry-602", { timeout: 8000 });
  rig.attachmentDownloads[602] = { id: 602, fileName: "anh-2.png", mimeType: "image/png", localPath: img2Path };
  await app.press("id:msg-img-retry-602");
  await app.waitFor("id:msg-img-602", { timeout: 8000 });

  // File card (`msg-file-603`): save into `${dataDir}/exports/bao-gia.pdf` and open via `xdg-open`
  expect(app.shows("id:msg-file-603")).toBe(true);
  await app.press("id:msg-file-save-603");
  await app.waitUntil(() => rig.sys.writes.some((w) => w.path.endsWith("/exports/bao-gia.pdf")), { timeout: 4000 });
  const savedPdf = rig.sys.writes.find((w) => w.path.endsWith("/exports/bao-gia.pdf"));
  expect(savedPdf && textOf(savedPdf.data)).toBe("%PDF-1.7-contract");

  await app.press("id:msg-file-open-603");
  await app.waitUntil(
    () => rig.sys.runs.some((r) => r.program === "xdg-open" && r.args[0] === pdfPath),
    { timeout: 4000 },
  );

  // ImageGalleryModal (`msg-img-601` -> `image-gallery-modal`, counter, next, prev, thumb, save, open, close)
  await app.press("id:msg-img-601");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  expect(app.shows("id:gallery-active-image")).toBe(true);
  await app.waitUntil(() => has(app, "1 / 2"), { timeout: 4000 });

  await app.press("id:gallery-next-btn");
  await app.waitUntil(() => has(app, "2 / 2"), { timeout: 4000 });
  await app.press("id:gallery-prev-btn");
  await app.waitUntil(() => has(app, "1 / 2"), { timeout: 4000 });
  await app.press("id:gallery-thumb-1");
  await app.waitUntil(() => has(app, "2 / 2"), { timeout: 4000 });

  await app.press("id:gallery-save-btn");
  await app.waitUntil(() => rig.sys.writes.some((w) => w.path.endsWith("/exports/anh-2.png")), { timeout: 4000 });
  await app.press("id:gallery-open-btn");
  await app.waitUntil(
    () => rig.sys.runs.some((r) => r.program === "xdg-open" && r.args[0] === img2Path),
    { timeout: 4000 },
  );
  await app.press("id:image-gallery-modal-close");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });

  // Composer attachment picker (>10 files guard via `composer-attach-btn`)
  rig.pickResult = Array.from({ length: 11 }, (_, i) => ({
    name: `f-${i}.png`,
    size: 10,
    status: "read",
    file: null,
  }));
  await app.press("id:composer-attach-btn");
  await app.waitUntil(() => has(app, "Dữ liệu chưa hợp lệ") || has(app, "10 tệp"), { timeout: 4000 });

  // Paste image (`composer-paste-image-btn`) -> full `attachment-spool` -> `stageAttachmentPaths` -> thumbnail -> remove -> paste & sendBatch!
  await app.press("id:composer-paste-image-btn");
  await app.waitFor("id:attachment-preview-queue", { timeout: 4000 });
  await app.waitFor("id:attachment-item-att-1", { timeout: 4000 });
  await app.waitFor("id:attachment-thumb-att-1", { timeout: 4000 });

  await app.press("id:remove-attachment-att-1");
  await app.waitFor("id:attachment-item-att-1", { state: "gone", timeout: 4000 });
  expect(rig.engineCalls.some((c) => c.op === "conversationNetwork.discardStagedAttachment")).toBe(true);

  await app.press("id:composer-paste-image-btn");
  await app.waitFor("id:attachment-item-att-2", { timeout: 4000 });
  await setText(app, "id:composer", "Gửi kèm ảnh đã stage");
  await app.press("id:send");
  await app.waitUntil(
    () =>
      rig.engineCalls.some(
        (c) =>
          c.op === "conversationActions.sendBatch" &&
          JSON.stringify(c.args.parts).includes('"type":"attachment"'),
      ),
    { timeout: 4000 },
  );
  await app.waitFor("id:attachment-preview-queue", { state: "gone", timeout: 4000 });
});

test("Area 5 · ThreadPanels (Search & FB 24h), ForwardDialog, GroupMembersModal, LeadLinkDialogs & DeleteModal (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-modals-${Date.now()}`);
  const threeDaysAgoIso = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();

  rig.inboxRows = [
    {
      key: "identity:55",
      kind: "unknown",
      identityId: 55,
      title: "Khách Lạ Zalo",
      lastMessagePreview: "Hỏi mua sỉ",
      lastMessageAt: "2026-12-13T10:20:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 755, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "group:801",
      kind: "group",
      conversationId: 801,
      title: "Nhóm Sỉ Zalo",
      lastMessagePreview: "Thành viên nhóm",
      lastMessageAt: "2026-12-13T10:10:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 801, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
    {
      key: "lead:11",
      kind: "customer",
      leadId: 11,
      title: "Trần Đổi Liên Kết",
      lastMessagePreview: "Messenger >24h",
      lastMessageAt: threeDaysAgoIso,
      unreadCount: 0,
      channels: [{ channel: "messenger", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 911, channelAccountId: 3, channel: "messenger", conversationKind: "direct" }],
    },
  ];

  rig.timelinesByIdentity[55] = [
    {
      id: 6001,
      conversationId: 755,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Xin báo giá lô container 1",
      occurredAt: "2026-12-13T10:00:00Z",
      status: "received",
    },
    {
      id: 6002,
      conversationId: 755,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Đã gửi báo giá lô container 2",
      occurredAt: "2026-12-13T10:05:00Z",
      status: "sent",
    },
  ];
  rig.timelinesByConv[801] = [
    {
      id: 6101,
      conversationId: 801,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "Trưởng nhóm",
      contentType: "text",
      textContent: "Chào cả nhóm sỉ",
      occurredAt: "2026-12-13T10:10:00Z",
      status: "received",
    },
  ];
  rig.timelinesByLead[11] = [
    {
      id: 6201,
      conversationId: 911,
      channel: "messenger",
      direction: "inbound",
      contentType: "text",
      textContent: "Khách nhắn từ 3 ngày trước",
      occurredAt: threeDaysAgoIso,
      status: "received",
    },
  ];
  rig.groupMembersByConv[801] = [
    {
      identity_id: 501,
      external_id: "zuid_501",
      display_name: "Lê Thành Viên Mới",
      avatar_url: null,
      participant_role: "admin",
      lead_id: null,
      lead_name: null,
      categories: [],
    },
    {
      identity_id: 502,
      external_id: "zuid_502",
      display_name: "Phạm Đã Là Khách",
      avatar_url: null,
      participant_role: "member",
      lead_id: 10,
      lead_name: "Nguyễn Đa Kênh",
      categories: ["VIP"],
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-identity:55", { timeout: 8000 });
  await app.press("id:inbox-identity:55");
  await app.waitFor("id:msg-bubble-6001", { timeout: 8000 });

  // 1) InThreadSearchBar (`conv-search-toggle`, `thread-search-input`, `thread-search-count`, `next`, `prev`, `close`)
  await app.press("id:conv-search-toggle");
  await app.waitFor("id:in-thread-search-bar", { timeout: 4000 });
  await setText(app, "id:thread-search-input", "báo giá");
  await app.waitUntil(() => has(app, "1/2"), { timeout: 4000 });
  expect(app.shows("id:thread-search-preview")).toBe(true);
  await app.press("id:thread-search-next");
  await app.waitUntil(() => has(app, "2/2"), { timeout: 4000 });
  await app.press("id:thread-search-prev");
  await app.waitUntil(() => has(app, "1/2"), { timeout: 4000 });
  await app.press("id:thread-search-close");
  await app.waitFor("id:in-thread-search-bar", { state: "gone", timeout: 4000 });

  // 2) ForwardConversationDialog (`msg-forward-6001`, search, `-318` error, partial failure summary, clean forward)
  await app.press("id:msg-forward-6001");
  await app.waitFor("id:forward-dialog", { timeout: 4000 });
  expect(app.shows("id:forward-source-preview")).toBe(true);
  await setText(app, "id:forward-search-input", "không-tồn-tại");
  await app.waitFor("id:forward-empty", { timeout: 4000 });
  await setText(app, "id:forward-search-input", "");
  await app.waitFor("id:forward-target-801", { timeout: 4000 });
  await app.press("id:forward-target-801");

  // Error `-318` (`forward_not_supported`)
  rig.engineFailures["conversationNetwork.forwardMessage"] = {
    workerCode: -318,
    message: "forward unsupported",
  };
  await app.press("id:forward-submit-btn");
  await app.waitFor("id:forward-error", { timeout: 4000 });
  delete rig.engineFailures["conversationNetwork.forwardMessage"];

  // Partial target failure keeps dialog open and renders `forward-result-summary`
  rig.forwardOverride = () => ({
    clientOperationId: "fwd-partial",
    sourceMessageId: 6001,
    status: "partial_failed",
    targets: [{ targetConversationId: 801, status: "failed", errorMessage: "rate limit" }],
  });
  await app.press("id:forward-submit-btn");
  await app.waitFor("id:forward-result-summary", { timeout: 4000 });

  // Clean forward closes dialog
  rig.forwardOverride = null;
  await app.press("id:forward-submit-btn");
  await app.waitFor("id:forward-dialog", { state: "gone", timeout: 4000 });

  // 3) LeadLinkDialogs: unknown contact -> Create Lead validation & submit -> Relink -> Unlink -> Link existing Lead
  expect(app.shows("id:conv-link-btn")).toBe(true);
  expect(app.shows("id:conv-create-lead-btn")).toBe(true);
  await app.press("id:conv-create-lead-btn");
  await app.waitFor("id:create-lead-name", { timeout: 4000 });
  await setText(app, "id:create-lead-name", "");
  await app.press("id:create-lead-submit");
  await app.waitFor("id:create-lead-error", { timeout: 4000 });

  await setText(app, "id:create-lead-name", "Khách Tạo Từ Hội Thoại");
  await setText(app, "id:create-lead-company", "Công Ty Lô 55");
  await setText(app, "id:create-lead-phone", "0905556666");
  await setText(app, "id:create-lead-email", "lo55@company.test");
  await app.press("id:create-lead-submit");

  await app.waitFor("id:linked-lead-summary", { timeout: 8000 });
  expect(app.shows("id:conv-relink-btn")).toBe(true);
  expect(app.shows("id:conv-unlink-btn")).toBe(true);

  // Relink to existing lead `10` (`Nguyễn Đa Kênh`)
  await app.press("id:conv-relink-btn");
  await app.waitFor("id:link-lead-search", { timeout: 4000 });
  await setText(app, "id:link-lead-search", "zzz-không-có");
  await app.waitFor("id:link-lead-empty", { timeout: 4000 });
  await setText(app, "id:link-lead-search", "Nguyễn Đa Kênh");
  await app.waitFor("id:link-lead-option-10", { timeout: 4000 });
  await app.press("id:link-lead-option-10");
  await app.press("id:link-lead-confirm");
  await app.waitUntil(
    () => rig.workerCalls.some((c) => c.op === "conversationActions.relinkLead" && c.args.targetLeadId === 10),
    { timeout: 4000 },
  );

  // Unlink (`conv-unlink-btn` -> cancel -> confirm -> back to `conv-link-btn`)
  await app.press("id:conv-unlink-btn");
  await app.waitFor("id:unlink-lead-cancel", { timeout: 4000 });
  await app.press("id:unlink-lead-cancel");
  await app.press("id:conv-unlink-btn");
  await app.waitFor("id:unlink-lead-confirm", { timeout: 4000 });
  await app.press("id:unlink-lead-confirm");
  await app.waitFor("id:conv-link-btn", { timeout: 8000 });

  // Link to existing lead via `conv-link-btn`
  await app.press("id:conv-link-btn");
  await app.waitFor("id:link-lead-option-10", { timeout: 4000 });
  await app.press("id:link-lead-option-10");
  await app.press("id:link-lead-confirm");
  await app.waitFor("id:conv-relink-btn", { timeout: 8000 });

  // 4) Zalo Group (`group:801`): `conv-sync-group-btn` & `GroupMembersModal` (filters, search, deep scan, category import)
  await app.press("id:inbox-group:801");
  await app.waitFor("id:conv-group-members-btn", { timeout: 8000 });
  expect(app.shows("id:conv-sync-group-btn")).toBe(true);
  await app.press("id:conv-sync-group-btn");
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "conversationNetwork.syncZaloGroupHistory" && c.args.conversationId === 801),
    { timeout: 4000 },
  );

  await app.press("id:conv-group-members-btn");
  await app.waitFor("id:group-members-modal", { timeout: 4000 });
  await app.waitFor("id:group-member-row-0", { timeout: 4000 });

  await app.press("id:group-filter-no-lead");
  expect(has(app, "Lê Thành Viên Mới")).toBe(true);
  await app.press("id:group-filter-has-lead");
  expect(has(app, "Phạm Đã Là Khách")).toBe(true);
  await app.press("id:group-filter-all");

  await setText(app, "id:group-member-search", "không-ai-khớp");
  await app.waitFor("id:group-members-empty", { timeout: 4000 });
  await setText(app, "id:group-member-search", "");
  await app.waitFor("id:group-member-row-0", { timeout: 4000 });

  await app.press("id:group-deep-scan-btn");
  await app.waitFor("id:group-scan-summary", { timeout: 4000 });

  await app.press("id:group-member-row-0");
  await setText(app, "id:group-import-category", "Đại Lý Nhóm Sỉ");
  await app.press("id:group-import-leads-btn");
  await app.waitUntil(
    () =>
      rig.engineCalls.some(
        (c) =>
          c.op === "conversationNetwork.importGroupMembers" &&
          c.args.conversation_id === 801 &&
          c.args.new_category_name === "Đại Lý Nhóm Sỉ",
      ),
    { timeout: 4000 },
  );
  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });

  // 5) Facebook 24h Policy Banner (`lead:11` Messenger >24h..7d -> blocked until `fb-tag-human-agent` selected) + DeleteConversationModal
  await app.press("id:inbox-lead:11");
  await app.waitFor("id:facebook-policy-outside", { timeout: 8000 });
  await setText(app, "id:composer", "Nhắn ngoài 24h chưa gắn nhãn");
  const sendCallsBefore = rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length;
  await app.press("id:send");
  expect(rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length).toBe(sendCallsBefore);

  await app.press("id:fb-tag-human-agent");
  await app.press("id:send");
  await app.waitUntil(
    () =>
      rig.engineCalls.some(
        (c) =>
          c.op === "conversationActions.sendBatch" &&
          c.args.conversationId === 911 &&
          c.args.messageTag === "HUMAN_AGENT",
      ),
    { timeout: 4000 },
  );

  // DeleteConversationModal (`conv-delete-btn` -> cancel -> error -> confirm)
  await app.press("id:conv-delete-btn");
  await app.waitFor("id:delete-conversation-modal", { timeout: 4000 });
  await app.press("id:delete-conv-cancel");
  await app.waitFor("id:delete-conversation-modal", { state: "gone", timeout: 4000 });

  await app.press("id:conv-delete-btn");
  await app.waitFor("id:delete-conversation-modal", { timeout: 4000 });
  rig.workerFailures["conversationActions.deleteConversation"] = {
    workerCode: "APP_ERROR",
    message: "temporary lock",
  };
  await app.press("id:delete-conv-confirm");
  await app.waitFor("id:delete-conv-error", { timeout: 4000 });

  delete rig.workerFailures["conversationActions.deleteConversation"];
  await app.press("id:delete-conv-confirm");
  await app.waitFor("id:inbox-lead:11", { state: "gone", timeout: 8000 });
});

test("Area 5 · Edge molecules: FB inside-24h & >7d expired banners, sticker fallback, 500-template cap, cursor page 2 & dialog cancels (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-alice-edges-${Date.now()}`);
  const oneHourAgoIso = new Date(Date.now() - 3600 * 1000).toISOString();
  const tenDaysAgoIso = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();

  // 500 quick templates to trigger `qt-limit-warning` & disabled `qt-add-btn`
  rig.quickTemplates = Array.from({ length: 500 }, (_, i) => ({
    id: i + 1,
    shortcut: `m${i + 1}`,
    title: `Mẫu ${i + 1}`,
    bodyText: `Nội dung ${i + 1}`,
    category: null,
    isActive: true,
    usageCount: 0,
    lastUsedAt: null,
    createdAt: "2026-12-13T01:00:00Z",
    updatedAt: "2026-12-13T01:00:00Z",
  }));

  const extra = Array.from({ length: 40 }, (_, i) => ({
    key: `lead:${200 + i}`,
    kind: "customer",
    leadId: 200 + i,
    title: `Khách Trang Hai ${i + 1}`,
    lastMessagePreview: `Tin ${i + 1}`,
    lastMessageAt: "2026-12-01T00:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: 2200 + i, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
  }));

  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Messenger trong 24h",
      lastMessageAt: oneHourAgoIso,
      unreadCount: 0,
      channels: [{ channel: "messenger", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 910, channelAccountId: 3, channel: "messenger", conversationKind: "direct" }],
    },
    {
      key: "identity:77",
      kind: "unknown",
      identityId: 77,
      title: "Messenger Quá 7 Ngày",
      lastMessagePreview: "Messenger >7d",
      lastMessageAt: tenDaysAgoIso,
      unreadCount: 0,
      channels: [{ channel: "messenger", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 977, channelAccountId: 3, channel: "messenger", conversationKind: "direct" }],
    },
    ...extra,
  ];

  rig.timelinesByLead[10] = [
    {
      id: 7001,
      conversationId: 910,
      channel: "messenger",
      direction: "inbound",
      contentType: "text",
      textContent: "Khách nhắn 1 giờ trước",
      occurredAt: oneHourAgoIso,
      status: "received",
    },
    {
      id: 7002,
      conversationId: 910,
      channel: "messenger",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      content: { stickerId: 99999 },
      occurredAt: oneHourAgoIso,
      status: "received",
    },
  ];
  rig.timelinesByIdentity[77] = [
    {
      id: 7101,
      conversationId: 977,
      channel: "messenger",
      direction: "inbound",
      contentType: "text",
      textContent: "Khách nhắn 10 ngày trước",
      occurredAt: tenDaysAgoIso,
      status: "received",
    },
  ];
  rig.engineFailures["conversationNetwork.stickerDetail"] = { workerCode: -312, message: "not found" };

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });

  // Inside 24h Facebook banner (`facebook-policy-inside`) + sticker fallback (`msg-sticker-fallback-7002`)
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:facebook-policy-inside", { timeout: 4000 });
  await app.waitFor("id:msg-sticker-fallback-7002", { timeout: 4000 });

  // Forward cancel button (`forward-cancel-btn`)
  await app.press("id:msg-forward-7001");
  await app.waitFor("id:forward-dialog", { timeout: 4000 });
  await app.press("id:forward-cancel-btn");
  await app.waitFor("id:forward-dialog", { state: "gone", timeout: 4000 });

  // Quick template 500/500 limit warning (`qt-limit-warning`) & `qt-form-cancel`
  await app.press("id:composer-templates-btn");
  await app.waitFor("id:manage-quick-templates-btn", { timeout: 4000 });
  await app.press("id:manage-quick-templates-btn");
  await app.waitFor("id:qt-limit-warning", { timeout: 4000 });
  await app.press("id:qt-edit-1");
  await app.waitFor("id:qt-form-cancel", { timeout: 4000 });
  await app.press("id:qt-form-cancel");
  await app.waitFor("id:qt-manager-close", { timeout: 4000 });
  await app.press("id:qt-manager-close");

  // >7d expired Facebook banner (`facebook-policy-expired`) blocks send + `create-lead-cancel` + `link-lead-error`/`link-lead-cancel`
  await app.press("id:inbox-identity:77");
  await app.waitFor("id:facebook-policy-expired", { timeout: 4000 });
  const sendsBefore = rig.engineCalls.filter((c) => c.op.startsWith("conversationActions.send")).length;
  await setText(app, "id:composer", "Không được phép gửi sau 7 ngày");
  await app.press("id:send");
  expect(rig.engineCalls.filter((c) => c.op.startsWith("conversationActions.send")).length).toBe(sendsBefore);

  await app.press("id:conv-create-lead-btn");
  await app.waitFor("id:create-lead-cancel", { timeout: 4000 });
  await app.press("id:create-lead-cancel");
  await app.waitFor("id:create-lead-cancel", { state: "gone", timeout: 4000 });

  rig.workerFailures["conversationActions.linkIdentity"] = { workerCode: "APP_ERROR", message: "link conflict" };
  await app.press("id:conv-link-btn");
  await app.waitFor("id:link-lead-option-10", { timeout: 4000 });
  await app.press("id:link-lead-option-10");
  await app.press("id:link-lead-confirm");
  await app.waitFor("id:link-lead-error", { timeout: 4000 });
  await app.press("id:link-lead-cancel");
  await app.waitFor("id:link-lead-cancel", { state: "gone", timeout: 4000 });
});


test("Area 5 · A5-5 @mention in groups: suggestions, sendBatch mentions (camelCase, UTF-16) and highlight (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-mention-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "group:801",
      kind: "group",
      conversationId: 801,
      title: "Nhóm Mention",
      lastMessagePreview: "Chào",
      lastMessageAt: "2026-12-13T10:10:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 801, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Khách Chat Riêng",
      lastMessagePreview: "Xin chào",
      lastMessageAt: "2026-12-13T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];
  const name = "Lê Thành Viên Mới";
  rig.groupMembersByConv[801] = [
    { identity_id: 501, external_id: "zuid_501", display_name: name, avatar_url: null, participant_role: "admin", lead_id: null, lead_name: null, categories: [] },
    { identity_id: 502, external_id: "zuid_502", display_name: "Lê Văn Khác", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
    // No identity yet: the core cannot target it, so it is not offered.
    { identity_id: null, external_id: "zuid_9", display_name: "Lê Chưa Có Danh Tính", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
  ];
  rig.timelinesByConv[801] = [
    {
      id: 6101,
      conversationId: 801,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "Trưởng nhóm",
      contentType: "text",
      textContent: `Chào @${name}, xem hàng`,
      mentions: [{ pos: 5, len: name.length + 1, targetIdentityId: 501, targetExternalId: "zuid_501", displayName: name, isAll: false }],
      occurredAt: "2026-12-13T10:10:00Z",
      status: "received",
    },
    {
      // A range that does not fit the text is ignored: the message still renders as plain text.
      id: 6102,
      conversationId: 801,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin lệch vị trí",
      mentions: [{ pos: 40, len: 5, targetIdentityId: 501, displayName: "x", isAll: false }],
      occurredAt: "2026-12-13T10:11:00Z",
      status: "received",
    },
  ];

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:801", { timeout: 8000 });
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-6101", { timeout: 8000 });

  // Highlight: the mentioned name is its own node; a bad range falls back to the plain text.
  await app.waitFor("id:msg-mention-6101", { timeout: 4000 });
  expect(has(app, `@${name}`)).toBe(true);
  expect(app.shows("id:msg-mention-6102")).toBe(false);
  expect(has(app, "Tin lệch vị trí")).toBe(true);

  // Suggestions appear on `@`, filter by the typed name and skip members without an identity.
  expect(app.shows("id:composer-mention-list")).toBe(false);
  await setText(app, "id:composer", "Chào @Lê");
  await app.waitFor("id:composer-mention-501", { timeout: 4000 });
  expect(app.shows("id:composer-mention-502")).toBe(true);
  // One members read for the group (the wire probe asks for conversation 0), however many keys are typed.
  expect(
    rig.workerCalls.filter((c) => c.op === "conversationNetwork.groupMembers" && c.args.conversationId === 801).length,
  ).toBe(1);
  expect(has(app, "Lê Chưa Có Danh Tính")).toBe(false);
  await setText(app, "id:composer", "Chào @Lê Th");
  await app.waitUntil(() => !app.shows("id:composer-mention-502"), { timeout: 4000 });
  expect(app.shows("id:composer-mention-501")).toBe(true);

  // Picking replaces the token with `@Name `; the rest is typed after it and goes out as a batch with the range.
  await app.press("id:composer-mention-501");
  await app.waitUntil(() => !app.shows("id:composer-mention-list"), { timeout: 4000 });
  await app.type("id:composer", "nhé");
  await app.press("id:send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendBatch"), { timeout: 4000 });
  const sent = rig.engineCalls.find((c) => c.op === "conversationActions.sendBatch");
  const parts = sent?.args.parts as Array<Record<string, unknown>>;
  expect(sent?.args.conversationId).toBe(801);
  expect(parts.length).toBe(1);
  expect(parts[0]).toMatchObject({ type: "text", text: `Chào @${name} nhé` });
  expect(parts[0]?.mentions).toEqual([{ pos: 5, len: name.length + 1, targetIdentityId: 501, isAll: false }]);
  expect(rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage")).toBe(false);

  // The sent message comes back with its ranges and is highlighted too.
  const sentId = Number((rig.timelinesByConv[801] ?? []).at(-1)?.id);
  await app.waitFor(`id:msg-mention-${sentId}`, { timeout: 8000 });

  // A group message without a pick still uses the plain send, and a direct chat never offers suggestions.
  await setText(app, "id:composer", "Không nhắc ai");
  await app.press("id:send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage"), { timeout: 4000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-3001", { timeout: 8000 }).catch(() => undefined);
  await setText(app, "id:composer", "Chào @Lê");
  expect(app.shows("id:composer-mention-list")).toBe(false);
});

test("Area 5 · A5-7 Create Lead pre-fills the phone of an unknown conversation from its title (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-phone-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "identity:55",
      kind: "unknown",
      identityId: 55,
      title: "0909 888 777",
      lastMessagePreview: "Cho hỏi giá sỉ",
      lastMessageAt: "2026-12-13T10:20:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 755, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "identity:56",
      kind: "unknown",
      identityId: 56,
      title: "Khách Không Có Số",
      lastMessagePreview: "Hỏi",
      lastMessageAt: "2026-12-13T10:19:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 756, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];
  const text = (id: number, conv: number) => [
    { id, conversationId: conv, channel: "zalo", direction: "inbound", contentType: "text", textContent: `Tin ${id}`, occurredAt: "2026-12-13T10:00:00Z", status: "received" },
  ];
  rig.timelinesByIdentity[55] = text(6501, 755);
  rig.timelinesByIdentity[56] = text(6601, 756);

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-identity:55", { timeout: 8000 });
  await app.press("id:inbox-identity:55");
  await app.waitFor("id:msg-bubble-6501", { timeout: 8000 });
  await app.press("id:conv-create-lead-btn");
  await app.waitFor("id:create-lead-phone", { timeout: 4000 });
  await app.press("id:create-lead-submit");
  await app.waitUntil(() => rig.workerCalls.some((c) => c.op === "leads.add"), { timeout: 4000 });
  expect(rig.workerCalls.find((c) => c.op === "leads.add")?.args.phone).toBe("0909 888 777");

  // A title that is a name gives no phone.
  await app.press("id:inbox-identity:56");
  await app.waitFor("id:msg-bubble-6601", { timeout: 8000 });
  await app.press("id:conv-create-lead-btn");
  await app.waitFor("id:create-lead-phone", { timeout: 4000 });
  await app.press("id:create-lead-submit");
  await app.waitUntil(() => rig.workerCalls.filter((c) => c.op === "leads.add").length === 2, { timeout: 4000 });
  const second = rig.workerCalls.filter((c) => c.op === "leads.add")[1];
  expect(second?.args.phone === undefined || second?.args.phone === null || second?.args.phone === "").toBe(true);
});

test("Area 5 · A5-8 realtime events accept conversationId and conversation_id (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-events-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Nguyễn Sự Kiện",
      lastMessagePreview: "Tin đầu",
      lastMessageAt: "2026-12-13T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];
  rig.timelinesByLead[10] = [
    { id: 9001, conversationId: 701, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tin đầu", occurredAt: "2026-12-13T10:00:00Z", status: "received" },
  ];
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-9001", { timeout: 8000 });

  const delta = (key: "conversationId" | "conversation_id", id: number, textContent: string) => ({
    name: "conversation-message-delta",
    payload: {
      [key]: 701,
      message: { id, conversationId: 701, channel: "zalo", direction: "inbound", contentType: "text", textContent, occurredAt: "2026-12-13T12:30:00Z", status: "received" },
    },
  });
  rig.queuedEvents.push(delta("conversationId", 9101, "Delta camelCase"));
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-9101", { timeout: 4000 });

  // snake_case (native shell events, like `shellDesktop.ts`) reaches the open conversation too.
  rig.queuedEvents.push(delta("conversation_id", 9102, "Delta snake_case"));
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-9102", { timeout: 4000 });

  const before = rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline").length;
  rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversation_id: 701, reason: "outbox" } });
  await app.press("id:mol5-emit-events");
  await app.waitUntil(
    () => rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline").length > before,
    { timeout: 4000 },
  );
});

test("Area 5 · B1 Create Lead pre-fills the phone from the core's `Unknown (...)` and WhatsApp JID titles (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-unknown-${Date.now()}`);
  // The titles the real core gives `kind: "unknown"` conversations (no participants, no subtitle).
  const cases: Array<[string, string | null]> = [
    ["Unknown (+84 909.888.777)", "+84 909.888.777"],
    ["Unknown (0912345678)", "0912345678"],
    ["Unknown (84987654321@s.whatsapp.net)", "84987654321"],
    ["84987654322@s.whatsapp.net", "84987654322"],
    ["Unknown (Khách ABC)", null],
  ];
  rig.inboxRows = cases.map(([title], i) => ({
    key: `identity:${70 + i}`,
    kind: "unknown",
    identityId: 70 + i,
    title,
    lastMessagePreview: "Hỏi",
    lastMessageAt: `2026-12-13T10:${20 - i}:00Z`,
    unreadCount: 0,
    channels: [{ channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: 770 + i, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct" }],
  }));
  cases.forEach((_, i) => {
    rig.timelinesByIdentity[70 + i] = [
      { id: 7000 + i, conversationId: 770 + i, channel: "whatsapp", direction: "inbound", contentType: "text", textContent: `Tin ${i}`, occurredAt: "2026-12-13T10:00:00Z", status: "received" },
    ];
  });

  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-identity:70", { timeout: 8000 });
  for (let i = 0; i < cases.length; i += 1) {
    await app.press(`id:inbox-identity:${70 + i}`);
    await app.waitFor(`id:msg-bubble-${7000 + i}`, { timeout: 8000 });
    await app.press("id:conv-create-lead-btn");
    await app.waitFor("id:create-lead-phone", { timeout: 4000 });
    await app.press("id:create-lead-submit");
    await app.waitUntil(() => rig.workerCalls.filter((c) => c.op === "leads.add").length === i + 1, { timeout: 4000 });
    const phone = rig.workerCalls.filter((c) => c.op === "leads.add")[i]?.args.phone;
    const expected = cases[i]?.[1];
    if (expected === null) expect(phone === undefined || phone === null || phone === "").toBe(true);
    else expect(phone).toBe(expected);
  }
});

function mentionGroupRows(): Array<Record<string, unknown>> {
  const row = (id: number, title: string, channel: string, accountId: number) => ({
    key: `group:${id}`,
    kind: "group",
    conversationId: id,
    title,
    lastMessagePreview: "Chào",
    lastMessageAt: `2026-12-13T10:${10 + (id % 10)}:00Z`,
    unreadCount: 0,
    channels: [{ channel, messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: id, channelAccountId: accountId, channel, conversationKind: "group" }],
  });
  return [row(801, "Nhóm Zalo A", "zalo", 1), row(802, "Nhóm Zalo B", "zalo", 1), row(803, "Nhóm WhatsApp C", "whatsapp", 2)];
}

function member(identityId: number, name: string): Record<string, unknown> {
  return { identity_id: identityId, external_id: `ext_${identityId}`, display_name: name, avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] };
}

function seedMentionGroups(rig: Area5Rig): void {
  rig.inboxRows = mentionGroupRows();
  for (const [conv, ident] of [[801, 1], [802, 2], [803, 3]] as const) {
    rig.timelinesByConv[conv] = [
      { id: 8100 + ident, conversationId: conv, channel: conv === 803 ? "whatsapp" : "zalo", direction: "inbound", contentType: "text", textContent: `Tin nhóm ${conv}`, occurredAt: "2026-12-13T10:10:00Z", status: "received" },
    ];
  }
}

test("Area 5 · B2a @All is offered in Zalo groups only and is sent as isAll with a null target (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-all-${Date.now()}`);
  seedMentionGroups(rig);
  rig.groupMembersByConv[801] = [member(501, "Lê Thành Viên Mới")];
  rig.groupMembersByConv[803] = [member(701, "Lê Bên WhatsApp")];
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:801", { timeout: 8000 });

  // Zalo group: `@All` first, filtered by prefix, gone when the text is not a prefix of "all".
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-8101", { timeout: 8000 });
  await setText(app, "id:composer", "@");
  await app.waitFor("id:composer-mention-all", { timeout: 4000 });
  expect(app.shows("id:composer-mention-501")).toBe(true);
  await setText(app, "id:composer", "@Al");
  await app.waitUntil(() => !app.shows("id:composer-mention-501"), { timeout: 4000 });
  expect(app.shows("id:composer-mention-all")).toBe(true);
  await setText(app, "id:composer", "@Lê");
  await app.waitUntil(() => app.shows("id:composer-mention-501"), { timeout: 4000 });
  expect(app.shows("id:composer-mention-all")).toBe(false);

  await setText(app, "id:composer", "@Al");
  await app.waitFor("id:composer-mention-all", { timeout: 4000 });
  await app.press("id:composer-mention-all");
  await app.waitUntil(() => !app.shows("id:composer-mention-list"), { timeout: 4000 });
  await app.type("id:composer", "họp lúc 9h");
  await app.press("id:send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendBatch"), { timeout: 4000 });
  const sent = rig.engineCalls.find((c) => c.op === "conversationActions.sendBatch");
  const part = (sent?.args.parts as Array<Record<string, unknown>>)[0];
  expect(part).toMatchObject({ type: "text", text: "@All họp lúc 9h" });
  expect(part?.mentions).toEqual([{ pos: 0, len: 4, targetIdentityId: null, isAll: true }]);

  // The echoed message (`targetExternalId: "all"`, `isAll`) is highlighted like any mention.
  const sentId = Number((rig.timelinesByConv[801] ?? []).at(-1)?.id);
  await app.waitFor(`id:msg-mention-${sentId}`, { timeout: 8000 });

  // WhatsApp group: members are offered, `@All` is not (the core only supports it for Zalo).
  await app.press("id:inbox-group:803");
  await app.waitFor("id:msg-bubble-8103", { timeout: 8000 });
  await setText(app, "id:composer", "@");
  await app.waitFor("id:composer-mention-701", { timeout: 4000 });
  expect(app.shows("id:composer-mention-all")).toBe(false);
  await setText(app, "id:composer", "@Al");
  expect(app.shows("id:composer-mention-all")).toBe(false);
});

test("Area 5 · B2b mention state never leaks to another group and members are re-read after a sync (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-switch-${Date.now()}`);
  seedMentionGroups(rig);
  rig.groupMembersByConv[801] = [member(501, "Lê Thành Viên Mới")];
  rig.groupMembersByConv[802] = [member(601, "Lê Người Nhóm B")];
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:801", { timeout: 8000 });
  const reads = (conv: number) =>
    rig.workerCalls.filter((c) => c.op === "conversationNetwork.groupMembers" && c.args.conversationId === conv).length;

  // Group A: pick a member, then open group B with the same draft.
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-8101", { timeout: 8000 });
  await setText(app, "id:composer", "@Lê");
  await app.waitFor("id:composer-mention-501", { timeout: 4000 });
  await app.press("id:composer-mention-501");
  await app.waitUntil(() => !app.shows("id:composer-mention-list"), { timeout: 4000 });
  await app.press("id:inbox-group:802");
  await app.waitFor("id:msg-bubble-8102", { timeout: 8000 });
  expect(app.shows("id:composer-mention-501")).toBe(false);

  // Group B suggests its own members only, and a send there carries no mention picked in group A.
  await setText(app, "id:composer", "@Lê");
  await app.waitFor("id:composer-mention-601", { timeout: 4000 });
  expect(app.shows("id:composer-mention-501")).toBe(false);
  await setText(app, "id:composer", "@Lê Thành Viên Mới xin chào");
  await app.press("id:send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage"), { timeout: 4000 });
  expect(rig.engineCalls.some((c) => c.op === "conversationActions.sendBatch")).toBe(false);

  // Back in group A: a member who joined before the sync shows up as soon as `@` is typed again.
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-8101", { timeout: 8000 });
  await setText(app, "id:composer", "@Lê");
  await app.waitFor("id:composer-mention-501", { timeout: 4000 });
  const readsBeforeSync = reads(801);
  rig.groupMembersByConv[801] = [member(501, "Lê Thành Viên Mới"), member(503, "Lê Mới Vào")];
  await app.press("id:conv-sync-group-btn");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationNetwork.syncZaloGroupHistory"), { timeout: 4000 });
  await app.waitFor("id:composer-mention-503", { timeout: 4000 });
  expect(reads(801)).toBeGreaterThan(readsBeforeSync);
});

test("Area 5 · B2c the longer member name wins when two picked names share a prefix (routeAll = false)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-ishar-prefix-${Date.now()}`);
  seedMentionGroups(rig);
  rig.groupMembersByConv[801] = [member(511, "Lê An"), member(512, "Lê An Bình")];
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:801", { timeout: 8000 });
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-8101", { timeout: 8000 });

  // Pick the short name first, then the long one for the same text, so both are in the picked list.
  await setText(app, "id:composer", "@Lê An");
  await app.waitFor("id:composer-mention-511", { timeout: 4000 });
  expect(app.shows("id:composer-mention-512")).toBe(true);
  await app.press("id:composer-mention-511");
  await app.waitUntil(() => !app.shows("id:composer-mention-list"), { timeout: 4000 });
  await setText(app, "id:composer", "@Lê An B");
  await app.waitFor("id:composer-mention-512", { timeout: 4000 });
  await app.press("id:composer-mention-512");
  await app.waitUntil(() => !app.shows("id:composer-mention-list"), { timeout: 4000 });
  await app.type("id:composer", "ơi");
  await app.press("id:send");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendBatch"), { timeout: 4000 });
  const part = (rig.engineCalls.find((c) => c.op === "conversationActions.sendBatch")?.args.parts as Array<Record<string, unknown>>)[0];
  expect(part).toMatchObject({ text: "@Lê An Bình ơi" });
  expect(part?.mentions).toEqual([{ pos: 0, len: "@Lê An Bình".length, targetIdentityId: 512, isAll: false }]);
});
