/**
 * RS-V4 #398 (Mũi 2 UI + Mũi 3, #402): channel registry, Zalo-style avatars (1:1, group collage, sender) and chat UX
 * (date separators, 3-minute clustering, outbound status, scroll-to-bottom button + "N tin mới" badge, auto-scroll on send)
 * across Zalo, WhatsApp, Messenger, Email and Telegram.
 *
 * Pure helpers run directly; the screen runs headless through `./harness/MolArea5App.tsx` (routeAll = false).
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import themeJson from "./theme.json";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import {
  countNewInboundMessages,
  formatUnreadBelow,
  groupTimelineDisplayRows,
  normalizeChannelKey,
  outboundStatusKind,
  type TimelineMessageWithSender,
} from "./stores/conversationAdv";
import {
  CHANNEL_IDS,
  CHANNEL_REGISTRY,
  FILTERABLE_CHANNEL_IDS,
  channelLabel,
  channelSpec,
  inboxChannelOptions,
  normalizeChannel,
} from "./stores/channelRegistry";
import { dateSeparatorLabel, localDateKey } from "./stores/format";
import {
  avatarInitials,
  avatarToneIndex,
  groupAvatarLayout,
  isAvatarFailed,
  markAvatarFailed,
  resetFailedAvatars,
  usableAvatarUrl,
} from "./components/conversation/ConversationAvatar";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";

type App = Awaited<ReturnType<typeof open>>;

const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Rig398 {
  sys: FakeSystem;
  workerCalls: Array<{ op: string; args: Record<string, unknown> }>;
  engineCalls: Array<{ op: string; args: Record<string, unknown> }>;
  inboxRows: Array<Record<string, unknown>>;
  /** Paged timelines: key = `${convId}` -> array of pages `[newestPage, olderPage1, ...]` */
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  pinsByConv: Record<number, Array<Record<string, unknown>>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  leads: Array<Record<string, unknown>>;
  queuedEvents: Array<{ name: string; payload: unknown }>;
}

function createRig(seedDir = `/tmp/rs-mol-398-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Rig398 {
  const sys = fakeSystem("linux");
  sys.dataDir = seedDir;
  return {
    sys,
    workerCalls: [],
    engineCalls: [],
    inboxRows: [],
    timelinePagesByConv: {},
    pinsByConv: {},
    groupMembersByConv: {},
    attachmentDownloads: {},
    queuedEvents: [],
    leads: [
      {
        id: 101,
        name: "Nguyễn Văn An",
        company: "CreditBird",
        status: "Qualified",
        value: 30_000_000,
        last_activity: "2026-12-14",
        owner: "Sales",
        phone: "0901112222",
        email: "an@creditbird.test",
      },
    ],
  };
}

async function openIssue398App(rig: Rig398): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};

  const handleWorker = (op: string, args: Record<string, unknown>): unknown => {
    rig.workerCalls.push({ op, args });
    switch (op) {
      case "leads.owners":
        return ["Sales"];
      case "categories.list":
        return [];
      case "deals.page":
        return { items: [], total: 0, nextCursor: null };
      case "leads.byIds":
      case "templates.folders":
      case "campaigns.unifiedCampaigns":
      case "ai.proposals":
      case "facebook.accounts":
      case "googleMaps.listJobs":
      case "conversationNetwork.whatsappAccounts":
      case "zalo.accounts":
      case "conversations.directChatAccounts":
      case "conversationActions.quickTemplates":
      case "categories.forLead":
        return [];
      case "dashboard.summary":
        return { total_leads: rig.leads.length };
      case "settings.currency":
        return "VND";
      case "settings.tray":
        return { close_to_tray: true, start_minimized: false };
      case "googleMapsMore.countryStatus":
        return { country_code: "VN", state: "not_loaded", record_count: 0 };
      case "conversations.inboxTop": {
        const lim = typeof args.limit === "number" && args.limit > 0 ? args.limit : 40;
        return { items: rig.inboxRows.slice(0, lim), total: rig.inboxRows.length };
      }
      case "conversations.inboxPage": {
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const limit = typeof args.limit === "number" ? args.limit : 250;
        return rig.inboxRows.slice(offset, offset + limit);
      }
      case "conversations.timeline": {
        const convId = Number(args.conversationId ?? 0);
        const pages = rig.timelinePagesByConv[convId] ?? [[]];
        const before = args.before;
        let pageIdx = 0;
        if (typeof before === "number" && before > 0) pageIdx = before;
        else if (typeof before === "string" && /^page:\d+$/.test(before)) pageIdx = Number(before.slice(5));
        const items = pages[pageIdx] ?? [];
        const nextBefore = pageIdx + 1 < pages.length ? `page:${pageIdx + 1}` : null;
        return { items, nextBefore };
      }
      case "conversationActions.contactTimeline": {
        const leadId = Number(args.leadId ?? 0);
        const pages = rig.timelinePagesByConv[leadId] ?? [[]];
        return { items: pages[0] ?? [], nextBefore: null };
      }
      case "conversationActions.identityTimeline": {
        const identityId = Number(args.identityId ?? 0);
        const pages = rig.timelinePagesByConv[identityId] ?? [[]];
        return { items: pages[0] ?? [], nextBefore: null };
      }
      case "conversationActions.pinnedMessages": {
        const convId = Number(args.conversationId ?? 0);
        return rig.pinsByConv[convId] ?? [];
      }
      case "conversations.markRead":
        return { changed: 1, conversationIds: [] };
      case "conversationNetwork.groupMembers": {
        const convId = Number(args.conversationId ?? 0);
        return rig.groupMembersByConv[convId] ?? [];
      }
      case "leads.details": {
        const id = Number(args.id);
        return rig.leads.find((l) => l.id === id) ?? null;
      }
      case "leads.page":
        return { items: rig.leads, total: rig.leads.length, nextCursor: null };
      case "leads.add": {
        const nextId = rig.leads.length + 200;
        rig.leads.push({ id: nextId, name: String(args.name ?? ""), company: String(args.company ?? ""), status: "New" });
        return nextId;
      }
      case "conversationActions.linkIdentity": {
        const identityId = Number(args.identityId ?? 0);
        if (identityId === 0) throw { workerCode: "APP_ERROR", message: "identity 0 not found" };
        return 701;
      }
      default:
        return null;
    }
  };

  const handleEngine = (op: string, args: Record<string, unknown>): unknown => {
    rig.engineCalls.push({ op, args });
    switch (op) {
      case "license.status":
      case "license.refresh":
        return {
          configured: false,
          verified: false,
          hardware: { hardware_id: "HWID-398", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "conversationNetwork.downloadAttachment": {
        const id = Number(args.attachmentId);
        const rec = rig.attachmentDownloads[id];
        if (!rec) throw { workerCode: -312, message: `attachment ${id} not found` };
        return rec;
      }
      case "conversationActions.sendMessage": {
        const convId = Number(args.conversationId ?? 0);
        const pages = rig.timelinePagesByConv[convId] ?? [[]];
        const created = {
          id: 90_000 + rig.engineCalls.length,
          conversationId: convId,
          channel: rig.timelinePagesByConv[convId]?.[0]?.[0]?.channel ?? "zalo",
          direction: "outbound",
          contentType: "text",
          textContent: String(args.text ?? ""),
          occurredAt: new Date().toISOString(),
          status: "sent",
        };
        pages[0] = [...(pages[0] ?? []), created];
        rig.timelinePagesByConv[convId] = pages;
        return created;
      }
      case "conversationNetwork.startDirect": {
        const convId = 9901;
        rig.inboxRows = [
          {
            key: `conversation:${convId}`,
            kind: "unknown",
            conversationId: convId,
            identityId: 9901,
            title: String(args.displayName ?? "Chat 1-1"),
            lastMessagePreview: "Mở chat 1-1",
            lastMessageAt: "2026-12-14T10:30:00Z",
            unreadCount: 0,
            channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
            replyTargets: [{ conversationId: convId, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
          },
          ...rig.inboxRows,
        ];
        rig.timelinePagesByConv[convId] = [[
          {
            id: 99010,
            conversationId: convId,
            channel: "zalo",
            direction: "outbound",
            contentType: "text",
            textContent: "Xin chào :)",
            occurredAt: "2026-12-14T10:30:00Z",
            status: "sent",
          },
        ]];
        return { id: 99010, conversationId: convId };
      }
      default:
        return null;
    }
  };

  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
    process: {
      ...prevProcess,
      "default.dataDir": rig.sys.dataDir,
      "default.platform": "linux",
      "default.run": async (program: string, args: string[]) => {
        if (program === MOL_AREA5_RPC) {
          const req = JSON.parse(args[0] ?? "{}") as { bus: "worker" | "engine" | "event"; op: string; args: Record<string, unknown> };
          try {
            const value =
              req.bus === "worker"
                ? handleWorker(req.op, req.args ?? {})
                : req.bus === "engine"
                  ? handleEngine(req.op, req.args ?? {})
                  : rig.queuedEvents.splice(0, rig.queuedEvents.length);
            return { code: 0, signal: null, stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }), stderr: "" };
          } catch (e) {
            const err = e as { workerCode?: number | string; message?: string };
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ ok: false, workerCode: err.workerCode ?? "APP_ERROR", message: err.message ?? String(e), fatal: false }),
              stderr: "",
            };
          }
        }
        const orig = prevProcess["default.run"] as ((p: string, a: string[], o?: unknown) => Promise<unknown>) | undefined;
        return orig ? orig(program, args) : { code: 0, signal: null, stdout: "", stderr: "" };
      },
    },
  };

  const app = await open("./harness/MolArea5App.tsx", { modules } as OpenOptions);
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-list", { timeout: 10_000 });
  return app;
}


// =============================================================================
// Fixtures
// =============================================================================

const CHANNELS = ["zalo", "whatsapp", "messenger", "email", "telegram"] as const;
const DAY = "2026-12-14";
const at = (minute: number, base = `${DAY}T10:00:00Z`) => new Date(Date.parse(base) + minute * 60_000).toISOString();

function msg(id: number, conv: number, channel: string, minute: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    conversationId: conv,
    channel,
    direction: "inbound",
    contentType: "text",
    textContent: `Tin ${id}`,
    occurredAt: at(minute),
    status: "received",
    ...extra,
  };
}

function tm(id: number, minute: number, extra: Partial<TimelineMessageWithSender> = {}): TimelineMessageWithSender {
  return {
    id,
    conversationId: 1,
    channel: "zalo",
    direction: "inbound",
    contentType: "text",
    textContent: `m${id}`,
    occurredAt: at(minute),
    status: "received",
    senderIdentityId: 5,
    senderDisplayName: "An",
    ...extra,
  } as TimelineMessageWithSender;
}

function groupRow(convId: number, channel: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `conversation:${convId}`,
    kind: "group",
    conversationId: convId,
    title,
    lastMessagePreview: "Tin cuối",
    lastMessageAt: at(30),
    unreadCount: 0,
    channels: [{ channel, messageCount: 5, unreadCount: 0 }],
    replyTargets: [{ conversationId: convId, channelAccountId: convId, channel, conversationKind: "group" }],
    ...extra,
  };
}

const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// =============================================================================
// 1. Channel registry & theme tokens
// =============================================================================

test("RS-V4 #398 (A): registry covers zalo/whatsapp/messenger/email/telegram/other with aliases and drives labels and filters", () => {
  expect([...CHANNEL_IDS]).toEqual(["zalo", "whatsapp", "messenger", "email", "telegram", "other"]);
  expect([...FILTERABLE_CHANNEL_IDS]).toEqual(["zalo", "whatsapp", "messenger", "email", "telegram"]);
  const aliases: Array<[string, string]> = [
    ["fb", "messenger"], ["facebook", "messenger"], ["Facebook", "messenger"], ["wa", "whatsapp"], ["tg", "telegram"],
    ["mail", "email"], ["ZALO", "zalo"], ["telegram", "telegram"], ["sms", "other"], ["", "other"],
  ];
  for (const [raw, id] of aliases) expect(normalizeChannel(raw)).toBe(id);
  expect(normalizeChannelKey("tg")).toBe("telegram");
  expect(channelLabel("telegram")).toBe("Telegram");
  expect(channelLabel("sms")).toBe("sms");
  expect(inboxChannelOptions().map((o) => o.id)).toEqual(["all", ...FILTERABLE_CHANNEL_IDS]);
  for (const id of CHANNEL_IDS) {
    const spec = channelSpec(id);
    expect(spec).toBe(CHANNEL_REGISTRY[id]);
    expect(spec.badge.pill.includes("#")).toBe(false);
    expect(spec.filter.activePill.includes("#")).toBe(false);
  }
});

test("RS-V4 #398 (A): theme.json has telegram + avatar-1..6 tokens in Daylight and Midnight, avatar text passes WCAG AA", () => {
  const vars = (themeJson as { cssVars: { light: Record<string, string>; dark: Record<string, string> } }).cssVars;
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const lum = (hex: string) => {
    const h = hex.replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => lin(Number.parseInt(h.slice(i, i + 2), 16) / 255));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  for (const mode of ["light", "dark"] as const) {
    const t = vars[mode];
    for (const k of ["telegram", "telegram-text", "telegram-ink"]) expect(typeof t[k]).toBe("string");
    for (let i = 1; i <= 6; i += 1) {
      expect(typeof t[`avatar-${i}-bg`]).toBe("string");
      expect(typeof t[`avatar-${i}-fg`]).toBe("string");
      expect(ratio(t[`avatar-${i}-bg`], t[`avatar-${i}-fg`])).toBeGreaterThan(4.5);
    }
    expect(ratio(t["telegram"], t["telegram-ink"])).toBeGreaterThan(4.5);
    // Floating "N tin mới" pill: dedicated tokens (the dark accent with white is only 3.65, below AA)
    expect(typeof t["unread-pill"]).toBe("string");
    expect(typeof t["unread-pill-ink"]).toBe("string");
    expect(ratio(t["unread-pill"], t["unread-pill-ink"])).toBeGreaterThanOrEqual(4.5);
  }
});

// =============================================================================
// 2. Avatars: initials, group layout, recycle-safe failed state
// =============================================================================

test("RS-V4 #398 (B): initials, deterministic tone, group layouts 0/1/2/3/4/>4 with +N and the recycle-safe failed-URL set", () => {
  expect(avatarInitials("Nguyễn Văn An")).toBe("NA");
  expect(avatarInitials("an")).toBe("A");
  expect(avatarInitials("  ")).toBe("?");
  expect(avatarInitials(null)).toBe("?");
  expect(avatarToneIndex("Lan")).toBe(avatarToneIndex("Lan"));
  expect(avatarToneIndex("Lan")).toBeGreaterThanOrEqual(0);
  expect(avatarToneIndex("Lan")).toBeLessThan(6);

  const m = (n: number) => Array.from({ length: n }, (_, i) => ({ displayName: `Thành viên ${i + 1}`, avatarUrl: null }));
  expect(groupAvatarLayout([], 0).kind).toBe("initials");
  expect(groupAvatarLayout(m(1), 1).kind).toBe("single");
  expect(groupAvatarLayout(m(2), 2).kind).toBe("pair");
  expect(groupAvatarLayout(m(3), 3).kind).toBe("grid");
  expect(groupAvatarLayout(m(4), 4).cells.length).toBe(4);
  const more = groupAvatarLayout(m(4), 12);
  expect(more.kind).toBe("grid_more");
  expect(more.cells.length).toBe(3);
  expect(more.extra).toBe(9);

  resetFailedAvatars();
  expect(usableAvatarUrl("https://cdn.test/a.png")).toBe("https://cdn.test/a.png");
  expect(usableAvatarUrl("")).toBeNull();
  markAvatarFailed("https://cdn.test/a.png");
  expect(isAvatarFailed("https://cdn.test/a.png")).toBe(true);
  expect(usableAvatarUrl("https://cdn.test/a.png")).toBeNull();
  expect(usableAvatarUrl("https://cdn.test/b.png")).toBe("https://cdn.test/b.png");
  resetFailedAvatars();
  expect(isAvatarFailed("https://cdn.test/a.png")).toBe(false);
});

// =============================================================================
// 3. Timeline rows: date separators, 3-minute clustering, outbound status, unread counting
// =============================================================================

test("RS-V4 #398 (C1): date separators are opt-in, labelled Hôm nay / Hôm qua / dd/MM/yyyy, and cluster only inside 3 minutes", () => {
  const now = Date.parse(`${DAY}T12:00:00`);
  const dayBefore = `${localDateKey(now - 86_400_000)}T09:00:00`;
  const rows = [
    tm(1, 0, { occurredAt: new Date(now - 2 * 86_400_000).toISOString() }),
    tm(2, 0, { occurredAt: new Date(now - 86_400_000).toISOString() }),
    tm(3, 0, { occurredAt: new Date(now - 60_000).toISOString() }),
    tm(4, 0, { occurredAt: new Date(now - 60_000 + 120_000).toISOString() }),
    tm(5, 0, { occurredAt: new Date(now - 60_000 + 120_000 + 200_000).toISOString() }),
    tm(6, 0, { occurredAt: new Date(now - 60_000 + 120_000 + 200_000 + 30_000).toISOString(), senderIdentityId: 9, senderDisplayName: "Bình" }),
  ];
  expect(dayBefore.length).toBeGreaterThan(0);
  // Without `nowMs` there are no separators (the existing row indexes stay put).
  expect(groupTimelineDisplayRows(rows).every((r) => r.kind === "message")).toBe(true);

  const display = groupTimelineDisplayRows(rows, { nowMs: now });
  const seps = display.filter((r) => r.kind === "date_separator");
  expect(seps.length).toBe(3);
  expect(seps.map((s) => s.dateLabel)).toEqual([dateSeparatorLabel(rows[0].occurredAt as string, now), "Hôm qua", "Hôm nay"]);
  expect(seps[0].dateKey).toBe(localDateKey(Date.parse(rows[0].occurredAt as string)));

  const msgs = display.filter((r) => r.kind === "message");
  expect(msgs.map((r) => r.isClusterContinuation)).toEqual([false, false, false, true, false, false]);
  expect(msgs[2].isClusterStart).toBe(true);
  expect(msgs[3].isClusterStart).toBe(false);
  // another sender, or a gap above 3 minutes, starts a new cluster
  expect(msgs[4].isClusterContinuation).toBe(false);
  expect(msgs[5].isClusterContinuation).toBe(false);
});

test("RS-V4 #398 (C1): outbound status kinds, unread counting and the 99+ label", () => {
  const out = (status: string) => ({ direction: "outbound", status }) as never;
  expect(outboundStatusKind(out("sending"))).toBe("sending");
  expect(outboundStatusKind(out("queued"))).toBe("sending");
  expect(outboundStatusKind(out("pending"))).toBe("sending");
  expect(outboundStatusKind(out("sent"))).toBe("sent");
  expect(outboundStatusKind(out("delivered"))).toBe("delivered");
  expect(outboundStatusKind(out("read"))).toBe("delivered");
  expect(outboundStatusKind(out("failed"))).toBe("failed");
  expect(outboundStatusKind({ direction: "inbound", status: "received" } as never)).toBeNull();

  const known = [tm(1, 0), tm(2, 1)];
  const incoming = [tm(2, 1), tm(3, 2), tm(4, 3, { direction: "outbound" }), tm(3, 2)];
  expect(countNewInboundMessages(known, incoming)).toBe(1);
  expect(formatUnreadBelow(1)).toBe("1 tin mới");
  expect(formatUnreadBelow(99)).toBe("99 tin mới");
  expect(formatUnreadBelow(120)).toBe("99+ tin mới");
});

// =============================================================================
// 4. Screen: avatars in the inbox and header, per channel
// =============================================================================

test("RS-V4 #398 (B): inbox rows and the header show a 1:1 avatar with initials on zalo/whatsapp/messenger/email/telegram", async () => {
  const rig = createRig();
  rig.inboxRows = CHANNELS.map((ch, i) => ({
    key: `conversation:${800 + i}`,
    kind: "unknown",
    conversationId: 800 + i,
    title: `Khách ${ch}`,
    lastMessagePreview: "Xin chào",
    lastMessageAt: at(30 - i),
    unreadCount: 0,
    channels: [{ channel: ch, messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: 800 + i, channelAccountId: 1, channel: ch, conversationKind: "direct" }],
  }));
  CHANNELS.forEach((ch, i) => { rig.timelinePagesByConv[800 + i] = [[msg(8000 + i, 800 + i, ch, 0)]]; });
  const app = await openIssue398App(rig);
  for (let i = 0; i < CHANNELS.length; i += 1) {
    await app.waitFor(`id:inbox-conversation:${800 + i}`, { timeout: 8000 });
    expect(app.shows(`id:inbox-avatar-conversation:${800 + i}-main-initials`)).toBe(true);
  }
  await app.press("id:inbox-conversation:804");
  await app.waitFor("id:msg-bubble-8004", { timeout: 8000 });
  expect(app.shows("id:chat-header-avatar-main-initials")).toBe(true);
});

test("RS-V4 #398 (B): a group row shows own-member collage (2 = pair, 4 = 2x2, >4 = 3 cells + +N) and a failed photo falls back to initials", async () => {
  const rig = createRig();
  const members = (n: number) => Array.from({ length: n }, (_, i) => ({ displayName: `Bạn ${i + 1}`, avatarUrl: i === 0 ? TINY_PNG : null }));
  rig.inboxRows = [
    groupRow(811, "zalo", "Nhóm đôi", { memberAvatars: members(2), memberCount: 2 }),
    groupRow(812, "whatsapp", "Nhóm bốn", { memberAvatars: members(4), memberCount: 4 }),
    groupRow(813, "telegram", "Nhóm đông", { memberAvatars: members(4), memberCount: 12 }),
    groupRow(814, "messenger", "Nhóm trống"),
  ];
  const app = await openIssue398App(rig);
  await app.waitFor("id:inbox-conversation:813", { timeout: 8000 });
  expect(app.shows("id:inbox-avatar-conversation:811-pair")).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:812-grid")).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:812-cell-3")).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:813-grid")).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:813-more")).toBe(true);
  expect(app.texts().some((t) => t === "+9")).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:814-main-initials")).toBe(true);
});

test("RS-V4 #398 (B): a 3-member group draws exactly 3 circles (1 on top, 2 below) with no '?' placeholder cell", async () => {
  const m = (n: number) => Array.from({ length: n }, (_, i) => ({ displayName: `Bạn ${i + 1}`, avatarUrl: i === 0 ? TINY_PNG : null }));
  const layout = groupAvatarLayout(m(3), 3);
  expect(layout.kind).toBe("grid");
  expect(layout.cells.length).toBe(3);

  const rig = createRig();
  rig.inboxRows = [
    groupRow(815, "zalo", "Nhóm ba", { memberAvatars: m(3), memberCount: 3 }),
    groupRow(816, "whatsapp", "Nhóm bốn", { memberAvatars: m(4), memberCount: 4 }),
  ];
  const app = await openIssue398App(rig);
  await app.waitFor("id:inbox-conversation:816", { timeout: 8000 });
  expect(app.shows("id:inbox-avatar-conversation:815-grid")).toBe(true);
  for (const i of [0, 1, 2]) expect(app.shows(`id:inbox-avatar-conversation:815-cell-${i}`)).toBe(true);
  expect(app.shows("id:inbox-avatar-conversation:815-cell-3")).toBe(false);
  expect(app.shows("id:inbox-avatar-conversation:815-more")).toBe(false);
  // 4 members keep the 2x2 grid with its 4th circle
  expect(app.shows("id:inbox-avatar-conversation:816-cell-3")).toBe(true);
});

// =============================================================================
// 5. Screen: bubbles (sender avatar, clustering, separators, status) per channel
// =============================================================================

test("RS-V4 #398 (B+C1): group bubbles show a 28px sender avatar that opens the profile, cluster inside 3 minutes, and separate days across 5 channels", async () => {
  const rig = createRig();
  rig.inboxRows = CHANNELS.map((ch, i) => groupRow(820 + i, ch, `Nhóm ${ch}`));
  CHANNELS.forEach((ch, i) => {
    const conv = 820 + i;
    const base = conv * 10;
    rig.timelinePagesByConv[conv] = [[
      msg(base + 1, conv, ch, 0, { senderIdentityId: 51, senderDisplayName: "An", occurredAt: "2026-12-13T09:00:00Z" }),
      msg(base + 2, conv, ch, 0, { senderIdentityId: 51, senderDisplayName: "An", senderAvatarUrl: TINY_PNG, occurredAt: "2026-12-14T09:00:00Z" }),
      msg(base + 3, conv, ch, 0, { senderIdentityId: 51, senderDisplayName: "An", senderAvatarUrl: TINY_PNG, occurredAt: "2026-12-14T09:01:00Z" }),
      msg(base + 4, conv, ch, 0, { senderIdentityId: 51, senderDisplayName: "An", senderAvatarUrl: TINY_PNG, occurredAt: "2026-12-14T09:10:00Z" }),
      msg(base + 5, conv, ch, 0, { direction: "outbound", status: "sending", occurredAt: "2026-12-14T09:11:00Z" }),
      msg(base + 6, conv, ch, 0, { direction: "outbound", status: "sent", occurredAt: "2026-12-14T09:12:00Z" }),
      msg(base + 7, conv, ch, 0, { direction: "outbound", status: "delivered", occurredAt: "2026-12-14T09:13:00Z" }),
      msg(base + 8, conv, ch, 0, { direction: "outbound", status: "failed", errorMessage: "Mất kết nối", occurredAt: "2026-12-14T09:14:00Z" }),
    ]];
  });
  const app = await openIssue398App(rig);
  for (let i = 0; i < CHANNELS.length; i += 1) {
    const conv = 820 + i;
    const base = conv * 10;
    await app.waitFor(`id:inbox-conversation:${conv}`, { timeout: 8000 });
    await app.press(`id:inbox-conversation:${conv}`);
    await app.waitFor(`id:msg-bubble-${base + 8}`, { timeout: 8000 });
    // Day separators: a (local) day key per day, rendered once
    expect(app.shows("id:chat-date-sep-2026-12-14")).toBe(true);
    // First of a cluster: avatar + name. Continuation (+1 min): neither. After a gap > 3 min: both again.
    expect(app.shows(`id:msg-sender-avatar-${base + 2}`)).toBe(true);
    expect(app.shows(`id:msg-sender-${base + 2}`)).toBe(true);
    expect(app.shows(`id:msg-sender-avatar-${base + 3}`)).toBe(false);
    expect(app.shows(`id:msg-sender-${base + 3}`)).toBe(false);
    expect(app.shows(`id:msg-sender-avatar-${base + 4}`)).toBe(true);
    // The 28px column stays on continuation rows so bubbles stay aligned
    expect(app.shows(`id:msg-avatar-col-${base + 3}`)).toBe(true);
    // Outbound footers
    for (const k of [5, 6, 7, 8]) expect(app.shows(`id:msg-status-${base + k}`)).toBe(true);
    expect(has(app, "Đang gửi…")).toBe(true);
    expect(has(app, "Lỗi gửi")).toBe(true);
  }
  // Clicking the avatar opens the same profile the sender name does
  await app.press(`id:msg-sender-avatar-${824 * 10 + 2}`);
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  expect(has(app, "An")).toBe(true);
});

// =============================================================================
// 6. Screen: scroll-to-bottom button, "N tin mới" badge, auto-scroll on send
// =============================================================================

function longThread(rig: Rig398, conv: number, channel: string, count = 60): number {
  rig.inboxRows = [groupRow(conv, channel, `Nhóm dài ${channel}`, { unreadCount: 0 })];
  const page = Array.from({ length: count }, (_, i) =>
    msg(conv * 100 + i, conv, channel, i, { senderIdentityId: 61 + (i % 2), senderDisplayName: i % 2 === 0 ? "An" : "Bình", textContent: `Tin trao đổi số ${i + 1}` }),
  );
  rig.timelinePagesByConv[conv] = [page];
  return conv * 100 + count - 1;
}

const delta = (conv: number, channel: string, id: number, extra: Record<string, unknown> = {}) => ({
  name: "conversation-message-delta",
  payload: { conversationId: conv, message: msg(id, conv, channel, 90, { senderIdentityId: 62, senderDisplayName: "Bình", ...extra }) },
});

test("RS-V4 #398 (C2/C3): scrolled up, a new message shows the floating button with 'N tin mới' (no jump); the click scrolls to the newest and marks it read", async () => {
  const rig = createRig();
  const last = longThread(rig, 831, "zalo");
  const app = await openIssue398App(rig);
  await app.waitFor("id:inbox-conversation:831", { timeout: 8000 });
  await app.press("id:inbox-conversation:831");
  await app.waitFor(`id:msg-bubble-${last}`, { timeout: 8000 });
  // At the bottom: no button
  expect(app.shows("id:chat-scroll-bottom-btn")).toBe(false);

  await app.scroll("id:chat-list", -4000);
  await app.waitFor("id:chat-scroll-bottom-btn", { timeout: 4000 });
  expect(app.shows("id:chat-scroll-bottom-badge")).toBe(false);

  // Two new inbound messages while scrolled up: the list stays where it is, the badge counts them
  rig.queuedEvents.push(delta(831, "zalo", 83_901));
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:chat-scroll-bottom-badge", { timeout: 4000 });
  expect(has(app, "1 tin mới")).toBe(true);
  rig.queuedEvents.push(delta(831, "zalo", 83_902));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => has(app, "2 tin mới"), { timeout: 4000 });
  expect(app.shows(`id:msg-bubble-${last}`)).toBe(false);

  const marks = rig.workerCalls.filter((c) => c.op === "conversations.markRead").length;
  await app.press("id:chat-scroll-bottom-btn");
  await app.waitUntil(() => !app.shows("id:chat-scroll-bottom-btn"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-83902")).toBe(true);
  await app.waitUntil(() => rig.workerCalls.filter((c) => c.op === "conversations.markRead").length > marks, { timeout: 4000 });
});

test("RS-V4 #398 (C2): at the bottom a new message follows the end with no badge; my own message never counts", async () => {
  const rig = createRig();
  const last = longThread(rig, 832, "telegram");
  const app = await openIssue398App(rig);
  await app.waitFor("id:inbox-conversation:832", { timeout: 8000 });
  await app.press("id:inbox-conversation:832");
  await app.waitFor(`id:msg-bubble-${last}`, { timeout: 8000 });
  rig.queuedEvents.push(delta(832, "telegram", 83_201));
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-83201", { timeout: 4000 });
  expect(app.shows("id:chat-scroll-bottom-badge")).toBe(false);

  await app.scroll("id:chat-list", -4000);
  await app.waitFor("id:chat-scroll-bottom-btn", { timeout: 4000 });
  rig.queuedEvents.push(delta(832, "telegram", 83_202, { direction: "outbound", status: "sent", senderDisplayName: null }));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => rig.workerCalls.length > 0, { timeout: 1000 });
  expect(app.shows("id:chat-scroll-bottom-badge")).toBe(false);
});

test("RS-V4 #398 (C2): Send scrolls to the newest message even when the list was scrolled up (whatsapp, email)", async () => {
  for (const [conv, channel] of [[833, "whatsapp"], [834, "email"]] as const) {
    const rig = createRig();
    const last = longThread(rig, conv, channel);
    const app = await openIssue398App(rig);
    await app.waitFor(`id:inbox-conversation:${conv}`, { timeout: 8000 });
    await app.press(`id:inbox-conversation:${conv}`);
    await app.waitFor(`id:msg-bubble-${last}`, { timeout: 8000 });
    await app.scroll("id:chat-list", -4000);
    await app.waitFor("id:chat-scroll-bottom-btn", { timeout: 4000 });

    await app.clear("id:composer");
    await app.type("id:composer", `Trả lời ${channel}`);
    await app.press("id:send");
    await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === conv), { timeout: 4000 });
    await app.waitUntil(() => !app.shows("id:chat-scroll-bottom-btn"), { timeout: 4000 });
    expect(has(app, `Trả lời ${channel}`)).toBe(true);
  }
});

test("RS-V4 #398 (C2): pressing Enter (submit) in the composer while scrolled up sends, scrolls to the newest and clears the unread badge", async () => {
  const rig = createRig();
  const last = longThread(rig, 835, "zalo");
  const app = await openIssue398App(rig);
  await app.waitFor("id:inbox-conversation:835", { timeout: 8000 });
  await app.press("id:inbox-conversation:835");
  await app.waitFor(`id:msg-bubble-${last}`, { timeout: 8000 });
  await app.scroll("id:chat-list", -4000);
  await app.waitFor("id:chat-scroll-bottom-btn", { timeout: 4000 });
  rig.queuedEvents.push(delta(835, "zalo", 89_501));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => has(app, "1 tin mới"), { timeout: 4000 });
  expect(app.shows(`id:msg-bubble-${last}`)).toBe(false);

  await app.clear("id:composer");
  await app.type("id:composer", "Gửi bằng Enter");
  await app.submit("id:composer");
  await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 835), { timeout: 4000 });
  await app.waitUntil(() => !app.shows("id:chat-scroll-bottom-btn"), { timeout: 4000 });
  expect(app.shows("id:chat-scroll-bottom-badge")).toBe(false);
  expect(has(app, "tin mới")).toBe(false);
  expect(has(app, "Gửi bằng Enter")).toBe(true);
});
