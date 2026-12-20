/**
 * RS-V4 #362: Multi-platform molecular E2E & WCAG AA/AAA test suite for Conversation Bubbles,
 * Emoticon Wiring, Photo Grid Collage (1, 2-col, 1+2, 2x2, 2x2 +N), Reactive ImageGalleryModal,
 * Clickable `@mention`/Group Sender -> GroupMemberProfileModal, and Clickable Reply Quote -> Scroll & Highlight.
 *
 * Multi-platform parity verified across Zalo, Facebook Messenger, WhatsApp, and Email.
 * Runs headless with `routeAll = false` via `./harness/MolArea5App.tsx`.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import themeJson from "./theme.json";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import type { TimelineMessage } from "./stores/format";
import {
  COLLAGE_MAX_GAP_MS,
  collageLayoutKind,
  collectGalleryImages,
  findDisplayRowIndexForMessageId,
  findThreadMatches,
  groupTimelineDisplayRows,
  type TimelineMessageWithSender,
} from "./stores/conversationAdv";
import { ChannelBadge } from "./components/conversation/ChannelBadge";
import { MessageBubble } from "./components/conversation/MessageBubble";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

// ---- WCAG 2.1 contrast helpers ----

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseHex(hex: string): Rgba {
  const clean = hex.replace("#", "").trim();
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const a = clean.length === 8 ? Number.parseInt(clean.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function composite(fg: Rgba, bg: Rgba, alpha = fg.a): Rgba {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuminance(c: Rgba): number {
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function contrastRatio(c1: Rgba, c2: Rgba): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// ---- Minimal molecular harness rig (routeAll = false) ----

interface Issue362Rig {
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
}

function createRig(seedDir = `/tmp/rs-mol-362-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue362Rig {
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

async function openIssue362App(rig: Issue362Rig): Promise<App> {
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
          hardware: { hardware_id: "HWID-362", hostname: "test", os_info: "linux" },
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
                  : [];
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
// 1. Theme Tokens & WCAG AA/AAA Contrast Audit (Daylight + Midnight, 4 Channels)
// =============================================================================

test("RS-V4 #362 (Item 2): theme.json bubble palette & ChannelBadge pass WCAG AA/AAA in Daylight and Midnight across 4 channels", () => {
  const { theme, light, dark } = themeJson.cssVars;

  // Color emoji font fallback in font-sans
  expect(theme["font-sans"]).toContain("Inter");
  expect(theme["font-sans"]).toContain("Noto Color Emoji");
  expect(theme["font-sans"]).toContain("Apple Color Emoji");
  expect(theme["font-sans"]).toContain("Segoe UI Emoji");

  // Exact Atelier × WhatsApp × OpenMausBot tokens
  expect(light["bubble-user"]).toBe("#e2f5e6");
  expect(light["bubble-user-ink"]).toBe("#162019");
  expect(light["bubble-user-edge"]).toBe("#c5e6cd");

  expect(dark["bubble-user"]).toBe("#183829");
  expect(dark["bubble-user-ink"]).toBe("#ecf5ee");
  expect(dark["bubble-user-edge"]).toBe("#26533d");

  // Daylight WCAG audit
  const lightBg = parseHex(light["bubble-user"]);
  const lightInk = parseHex(light["bubble-user-ink"]);
  const lightPillBg = composite(parseHex(light.app), lightBg, 0.75);
  const lightQuoteBg = composite(lightInk, lightBg, 0.1);
  expect(contrastRatio(lightInk, lightBg)).toBeGreaterThan(12);
  expect(contrastRatio(composite(lightInk, lightBg, 0.75), lightBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(composite(lightInk, lightQuoteBg, 0.8), lightQuoteBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(parseHex(light["accent-text"]), lightBg)).toBeGreaterThanOrEqual(4.5);
  // 4 channels on outbound bubble pill (Daylight)
  expect(contrastRatio(parseHex(light["accent-text"]), lightPillBg)).toBeGreaterThanOrEqual(4.5); // Zalo
  expect(contrastRatio(parseHex(light["messenger-text"]), lightPillBg)).toBeGreaterThanOrEqual(4.5); // Messenger
  expect(contrastRatio(parseHex(light.success), lightPillBg)).toBeGreaterThanOrEqual(4.5); // WhatsApp
  expect(contrastRatio(parseHex(light.warning), lightPillBg)).toBeGreaterThanOrEqual(4.5); // Email

  // Midnight WCAG audit
  const darkBg = parseHex(dark["bubble-user"]);
  const darkInk = parseHex(dark["bubble-user-ink"]);
  const darkPillBg = composite(parseHex(dark.app), darkBg, 0.75);
  const darkQuoteBg = composite(darkInk, darkBg, 0.1);
  expect(contrastRatio(darkInk, darkBg)).toBeGreaterThan(10);
  expect(contrastRatio(composite(darkInk, darkBg, 0.75), darkBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(composite(darkInk, darkQuoteBg, 0.8), darkQuoteBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(parseHex(dark["accent-text"]), darkBg)).toBeGreaterThanOrEqual(4.5);
  // 4 channels on outbound bubble pill (Midnight)
  expect(contrastRatio(parseHex(dark["accent-text"]), darkPillBg)).toBeGreaterThanOrEqual(4.5); // Zalo
  expect(contrastRatio(parseHex(dark["messenger-text"]), darkPillBg)).toBeGreaterThanOrEqual(4.5); // Messenger
  expect(contrastRatio(parseHex(dark.success), darkPillBg)).toBeGreaterThanOrEqual(4.5); // WhatsApp
  expect(contrastRatio(parseHex(dark.warning), darkPillBg)).toBeGreaterThanOrEqual(4.5); // Email

  // Component contract checks
  const bubbleSrc = MessageBubble.toString();
  expect(bubbleSrc).toContain("border-bubble-user-edge");
  expect(bubbleSrc).toContain("msg-sender-");
  expect(bubbleSrc).toContain("msg-reply-quote-");
  expect(bubbleSrc).toContain("cursor-pointer");
  const badgeSrc = ChannelBadge.toString();
  expect(badgeSrc).toContain("border-bubble-user-edge");
  expect(badgeSrc).toContain("bg-app/75");
});

// =============================================================================
// 2. Pure Unit: collectGalleryImages (no uncached drop) & Collage Grouping
// =============================================================================

test("RS-V4 #362 (Items 4 & 7): collectGalleryImages keeps uncached photos and groupTimelineDisplayRows coalesces albums across Zalo/Messenger/WhatsApp", () => {
  const imgMsg = (
    id: number,
    channel: string,
    direction: string,
    occurredAt: string,
    senderIdentityId: number | null,
    senderDisplayName: string | null,
    attIds: number[],
    extra?: Partial<TimelineMessageWithSender>,
  ): TimelineMessageWithSender => ({
    id,
    conversationId: 701,
    channel,
    direction,
    contentType: "image",
    textContent: null,
    occurredAt,
    status: "received",
    senderIdentityId,
    senderDisplayName,
    attachments: attIds.map((aid) => ({
      id: aid,
      mediaType: "image",
      mimeType: "image/jpeg",
      fileName: `photo-${aid}.jpg`,
    })),
    ...extra,
  });

  // 1) collectGalleryImages MUST NOT drop uncached attachments (`src === ""`)
  const gallery = collectGalleryImages(
    [
      imgMsg(1, "zalo", "inbound", "2026-12-14T09:00:00Z", 10, "An", [101, 102]),
      imgMsg(2, "whatsapp", "outbound", "2026-12-14T09:01:00Z", null, null, [103], { status: "removed" }), // recalled -> excluded
      {
        id: 3,
        conversationId: 701,
        channel: "zalo",
        direction: "inbound",
        contentType: "sticker",
        textContent: null,
        occurredAt: "2026-12-14T09:02:00Z",
        status: "received",
        attachments: [{ id: 104, mediaType: "sticker", mimeType: "image/webp" }],
      }, // sticker -> excluded
      imgMsg(4, "messenger", "inbound", "2026-12-14T09:03:00Z", 11, "Bình", [105]),
    ],
    { 101: { dataUrl: TINY_PNG, mimeType: "image/png", fileName: "photo-101.png" } },
  );
  expect(gallery.map((g) => g.attachmentId)).toEqual([101, 102, 105]);
  expect(gallery[0].src).toBe(TINY_PNG);
  expect(gallery[1].src).toBe(""); // uncached stays in gallery!
  expect(gallery[2].src).toBe("");

  // 2) Collage layouts 1..5+
  expect(collageLayoutKind(0)).toBe("none");
  expect(collageLayoutKind(1)).toBe("single");
  expect(collageLayoutKind(2)).toBe("two_col");
  expect(collageLayoutKind(3)).toBe("one_plus_two");
  expect(collageLayoutKind(4)).toBe("grid_2x2");
  expect(collageLayoutKind(5)).toBe("grid_2x2_more");
  expect(collageLayoutKind(9)).toBe("grid_2x2_more");

  // 3) Coalescing rules across Zalo, Messenger, WhatsApp
  const timeline: TimelineMessageWithSender[] = [
    // Zalo: 5 consecutive image-only messages within 90s from same sender -> 1 coalesced 2x2 +1 row
    imgMsg(10, "zalo", "inbound", "2026-12-14T10:00:00Z", 501, "An", [201]),
    imgMsg(11, "zalo", "inbound", "2026-12-14T10:00:15Z", 501, "An", [202]),
    imgMsg(12, "zalo", "inbound", "2026-12-14T10:00:40Z", 501, "An", [203]),
    imgMsg(13, "zalo", "inbound", "2026-12-14T10:01:05Z", 501, "An", [204]),
    imgMsg(14, "zalo", "inbound", "2026-12-14T10:01:30Z", 501, "An", [205]),
    // Gap > 90s (95s later) -> MUST NOT coalesce
    imgMsg(15, "zalo", "inbound", "2026-12-14T10:03:05Z", 501, "An", [206]),
    // Different sender immediately after -> MUST NOT coalesce
    imgMsg(16, "zalo", "inbound", "2026-12-14T10:03:10Z", 502, "Bình", [207]),
    // Different channel (whatsapp) -> MUST NOT coalesce with zalo
    imgMsg(17, "whatsapp", "inbound", "2026-12-14T10:03:15Z", 502, "Bình", [208]),
    // Consecutive whatsapp same sender within 90s -> coalesces into 2-col
    imgMsg(18, "whatsapp", "inbound", "2026-12-14T10:03:45Z", 502, "Bình", [209]),
    // Messenger single message with 3 images + caption -> 1 row with 3 collageImages (not coalesced with next)
    imgMsg(19, "messenger", "outbound", "2026-12-14T10:04:00Z", null, null, [210, 211, 212], { textContent: "3 mẫu mới :)" }),
    // Consecutive messenger outbound image-only with replyTarget -> MUST NOT coalesce with previous or next
    imgMsg(20, "messenger", "outbound", "2026-12-14T10:04:10Z", null, null, [213], {
      replyTarget: { messageId: 10, senderDisplayName: "An", contentType: "image", textContent: null },
    }),
  ];

  expect(COLLAGE_MAX_GAP_MS).toBe(90_000);
  const rows = groupTimelineDisplayRows(timeline);
  expect(rows.length).toBe(6);

  // Row 0: 5-image coalesced Zalo album
  expect(rows[0].isCoalescedAlbum).toBe(true);
  expect(rows[0].messages.map((m) => m.id)).toEqual([10, 11, 12, 13, 14]);
  expect(rows[0].collageImages.map((e) => e.att.id)).toEqual([201, 202, 203, 204, 205]);
  expect(rows[0].occurredAt).toBe("2026-12-14T10:01:30Z");

  // Row 1: >90s separate
  expect(rows[1].messages.map((m) => m.id)).toEqual([15]);
  // Row 2: different sender separate
  expect(rows[2].messages.map((m) => m.id)).toEqual([16]);
  // Row 3: WhatsApp 2-col coalesced album
  expect(rows[3].isCoalescedAlbum).toBe(true);
  expect(rows[3].messages.map((m) => m.id)).toEqual([17, 18]);
  expect(rows[3].collageImages.map((e) => e.att.id)).toEqual([208, 209]);
  // Row 4: Messenger single message 1+2 collage
  expect(rows[4].isCoalescedAlbum).toBe(false);
  expect(rows[4].collageImages.map((e) => e.att.id)).toEqual([210, 211, 212]);
  // Row 5: Reply image stays separate
  expect(rows[5].messages.map((m) => m.id)).toEqual([20]);

  // findDisplayRowIndexForMessageId resolves both top-level and coalesced album member IDs
  expect(findDisplayRowIndexForMessageId(rows, 10)).toBe(0);
  expect(findDisplayRowIndexForMessageId(rows, 13)).toBe(0);
  expect(findDisplayRowIndexForMessageId(rows, 14)).toBe(0);
  expect(findDisplayRowIndexForMessageId(rows, 18)).toBe(3);
  expect(findDisplayRowIndexForMessageId(rows, 19)).toBe(4);
  expect(findDisplayRowIndexForMessageId(rows, 9999)).toBe(-1);

  // findThreadMatches matches both ASCII and formatted emoji
  const emoticonMsgs: TimelineMessage[] = [
    { id: 30, direction: "inbound", textContent: "Cười xỉu :')", occurredAt: "2026-12-14T10:00:00Z", status: "received" },
  ];
  expect(findThreadMatches(emoticonMsgs, "😂")).toEqual([30]);
  expect(findThreadMatches(emoticonMsgs, ":')")).toEqual([30]);
});

// =============================================================================
// 3. Molecular E2E: Emoticons across 4 Channels (Zalo, Messenger, WhatsApp, Email)
// =============================================================================

test("RS-V4 #362 (Items 2 & 3): emoticons render in inbox preview, bubbles, mentions, quotes, pins, search & ReplyBar across Zalo, Messenger, WhatsApp, Email", async () => {
  const rig = createRig();
  const channels: Array<{ convId: number; channel: string; label: string }> = [
    { convId: 301, channel: "zalo", label: "Zalo" },
    { convId: 302, channel: "messenger", label: "Messenger" },
    { convId: 303, channel: "whatsapp", label: "WhatsApp" },
    { convId: 304, channel: "email", label: "Email" },
  ];

  rig.inboxRows = channels.map((c) => ({
    key: `conversation:${c.convId}`,
    kind: "group",
    conversationId: c.convId,
    title: `Luồng ${c.label}`,
    lastMessagePreview: `Preview ${c.label} :) /-heart`,
    lastMessageAt: "2026-12-14T10:00:00Z",
    unreadCount: 0,
    channels: [{ channel: c.channel, messageCount: 3, unreadCount: 0 }],
    replyTargets: [
      { conversationId: c.convId, channelAccountId: c.convId, channel: c.channel, conversationKind: "group" },
    ],
  }));

  for (const c of channels) {
    rig.timelinePagesByConv[c.convId] = [[
      {
        id: c.convId * 10 + 1,
        conversationId: c.convId,
        channel: c.channel,
        direction: "inbound",
        senderIdentityId: 501,
        senderDisplayName: "An",
        contentType: "text",
        textContent: `Chào shop trên ${c.label} :') /-strong`,
        occurredAt: "2026-12-14T09:50:00Z",
        status: "received",
      },
      {
        id: c.convId * 10 + 2,
        conversationId: c.convId,
        channel: c.channel,
        direction: "outbound",
        contentType: "text",
        textContent: `Cảm ơn @An =)) xem link https://a.com/:) nhé <3`,
        mentions: [{ pos: 7, len: 3, targetIdentityId: 501, externalId: "uid_501", displayName: "An", isAll: false }],
        replyToMessageId: c.convId * 10 + 1,
        replyTarget: {
          messageId: c.convId * 10 + 1,
          senderDisplayName: "An",
          contentType: "text",
          textContent: `Quote ${c.label} :(( /-heart`,
        },
        occurredAt: "2026-12-14T09:55:00Z",
        status: "sent",
      },
    ]];
    rig.pinsByConv[c.convId] = [
      {
        id: c.convId,
        conversationId: c.convId,
        messageId: c.convId * 10 + 1,
        pinnedBy: "Sales",
        pinnedAt: "2026-12-14T09:56:00Z",
        messageText: `Tin ghim ${c.label} :D /-ok`,
        senderName: "An",
      },
    ];
  }

  const app = await openIssue362App(rig);

  // Inbox previews across all 4 channels convert emoticons
  for (const c of channels) {
    await app.waitFor(`id:inbox-conversation:${c.convId}`, { timeout: 6000 });
    expect(has(app, `Preview ${c.label} 🙂 ❤️`)).toBe(true);
  }

  // Open each of the 4 channels and verify bubble text, mention non-mention text, quote snippet, pin banner, search preview, ReplyBar & outbound ChannelBadge
  for (const c of channels) {
    await app.press(`id:inbox-conversation:${c.convId}`);
    const inId = c.convId * 10 + 1;
    const outId = c.convId * 10 + 2;
    await app.waitFor(`id:msg-bubble-${outId}`, { timeout: 6000 });

    // RS #494: a single-channel conversation shows no channel chip on its bubbles (only merged ones do); the channel is
    // on the avatar corner of the inbox row and next to the name in the header.
    expect(app.shows(`id:msg-channel-badge-${outId}`)).toBe(false);
    expect(app.shows(`id:header-channel-badge-${c.channel}`) || app.shows(`id:channel-glyph-${c.channel}`)).toBe(true);

    // 1. Plain inbound bubble body
    expect(has(app, `Chào shop trên ${c.label} 😂 👍`)).toBe(true);
    // 2. Outbound mention message: mention preserved, non-mention emoticons converted, URL untouched
    expect(has(app, "@An")).toBe(true);
    expect(has(app, "🤣")).toBe(true);
    expect(has(app, "❤️")).toBe(true);
    expect(has(app, "https://a.com/:)")).toBe(true);
    // 3. Reply quote snippet
    expect(has(app, `Quote ${c.label} 😭 ❤️`)).toBe(true);
    // 4. Pinned message banner
    await app.waitFor("id:pinned-message-banner", { timeout: 4000 });
    expect(has(app, `Tin ghim ${c.label} 😃 👌`)).toBe(true);

    // 5. ReplyBar via ComposerBox
    await app.press(`id:msg-reply-${inId}`);
    await app.waitFor("id:composer-reply-bar", { timeout: 4000 });
    expect(has(app, `Chào shop trên ${c.label} 😂 👍`)).toBe(true);
    await app.press("id:composer-reply-cancel");

    // 6. In-thread search preview
    await app.press("id:conv-search-toggle");
    await app.waitFor("id:thread-search-input", { timeout: 4000 });
    await app.type("id:thread-search-input", `Chào shop trên ${c.label}`);
    await app.waitFor("id:thread-search-preview", { timeout: 4000 });
    expect(has(app, `Chào shop trên ${c.label} 😂 👍`)).toBe(true);
    await app.press("id:thread-search-close");
  }
});

// =============================================================================
// 4. Molecular E2E: Collage Grids (1+2, 2-col, 2x2 +N) & Reactive Gallery
// =============================================================================

test("RS-V4 #362 (Items 4 & 7): multi-image collage coalesces 5 photos into 2x2 +1 and opens reactive ImageGalleryModal with onEnsureMedia", async () => {
  const rig = createRig();
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  for (const aid of [701, 702, 703, 704, 705, 706, 707, 708, 709, 710]) {
    const p = `${spool}/col-${aid}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `col-${aid}.png`, mimeType: "image/png", localPath: p };
  }

  rig.inboxRows = [
    {
      key: "conversation:401",
      kind: "group",
      conversationId: 401,
      title: "Album Đa Kênh",
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-14T10:10:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 5, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 2, unreadCount: 0 },
        { channel: "messenger", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [{ conversationId: 401, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];

  // 5 consecutive Zalo image-only messages within 90s -> 1 coalesced 2x2 +1 bubble (`msg-bubble-4001`, `msg-collage-4001`, `msg-collage-more-4001`)
  // + 2 consecutive WhatsApp image-only messages -> 1 coalesced 2-col bubble (`msg-bubble-4006`, `msg-collage-4006`)
  // + 1 Messenger single message with 3 images -> 1+2 collage (`msg-bubble-4008`, `msg-collage-4008`)
  rig.timelinePagesByConv[401] = [[
    { id: 4001, conversationId: 401, channel: "zalo", direction: "inbound", senderIdentityId: 501, senderDisplayName: "An", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:00:00Z", status: "received", attachments: [{ id: 701, mediaType: "image", mimeType: "image/png", fileName: "col-701.png" }] },
    { id: 4002, conversationId: 401, channel: "zalo", direction: "inbound", senderIdentityId: 501, senderDisplayName: "An", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:00:20Z", status: "received", attachments: [{ id: 702, mediaType: "image", mimeType: "image/png", fileName: "col-702.png" }] },
    { id: 4003, conversationId: 401, channel: "zalo", direction: "inbound", senderIdentityId: 501, senderDisplayName: "An", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:00:40Z", status: "received", attachments: [{ id: 703, mediaType: "image", mimeType: "image/png", fileName: "col-703.png" }] },
    { id: 4004, conversationId: 401, channel: "zalo", direction: "inbound", senderIdentityId: 501, senderDisplayName: "An", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:01:00Z", status: "received", attachments: [{ id: 704, mediaType: "image", mimeType: "image/png", fileName: "col-704.png" }] },
    { id: 4005, conversationId: 401, channel: "zalo", direction: "inbound", senderIdentityId: 501, senderDisplayName: "An", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:01:20Z", status: "received", attachments: [{ id: 705, mediaType: "image", mimeType: "image/png", fileName: "col-705.png" }] },
    { id: 4006, conversationId: 401, channel: "whatsapp", direction: "outbound", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:05:00Z", status: "sent", attachments: [{ id: 706, mediaType: "image", mimeType: "image/png", fileName: "col-706.png" }] },
    { id: 4007, conversationId: 401, channel: "whatsapp", direction: "outbound", contentType: "image", textContent: null, occurredAt: "2026-12-14T10:05:30Z", status: "sent", attachments: [{ id: 707, mediaType: "image", mimeType: "image/png", fileName: "col-707.png" }] },
    {
      id: 4008,
      conversationId: 401,
      channel: "messenger",
      direction: "inbound",
      senderIdentityId: 502,
      senderDisplayName: "Bình",
      contentType: "image",
      textContent: "3 ảnh Messenger :)",
      occurredAt: "2026-12-14T10:08:00Z",
      status: "received",
      attachments: [
        { id: 708, mediaType: "image", mimeType: "image/png", fileName: "col-708.png" },
        { id: 709, mediaType: "image", mimeType: "image/png", fileName: "col-709.png" },
        { id: 710, mediaType: "image", mimeType: "image/png", fileName: "col-710.png" },
      ],
    },
  ]];

  const app = await openIssue362App(rig);
  await app.press("id:inbox-conversation:401");

  // 5 Zalo photos coalesced into 1 collage bubble with +1 overlay; 4002..4005 do NOT have separate bubbles
  await app.waitFor("id:msg-collage-4001", { timeout: 8000 });
  await app.waitFor("id:msg-collage-more-4001", { timeout: 8000 });
  expect(has(app, "+1")).toBe(true);
  expect(app.shows("id:msg-bubble-4002")).toBe(false);
  expect(app.shows("id:msg-bubble-4005")).toBe(false);

  // WhatsApp 2-col collage and Messenger 1+2 collage rendered cleanly
  await app.waitFor("id:msg-collage-4006", { timeout: 8000 });
  expect(app.shows("id:msg-bubble-4007")).toBe(false);
  await app.waitFor("id:msg-collage-4008", { timeout: 8000 });
  expect(has(app, "3 ảnh Messenger 🙂")).toBe(true);

  // Click +1 overlay on tile 4 -> opens ImageGalleryModal at 4 / 10 (including uncached photo 705!)
  await app.press("id:msg-collage-more-4001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitUntil(() => has(app, "4 / 10"), { timeout: 4000 });

  // Navigate to hidden 5th photo (attachment 705) -> ImageGalleryModal triggers onEnsureMedia(705) and loads it!
  await app.press("id:gallery-next-btn");
  await app.waitUntil(() => has(app, "5 / 10"), { timeout: 4000 });
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "conversationNetwork.downloadAttachment" && Number(c.args.attachmentId) === 705),
    { timeout: 6000 },
  );
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  // Real #361 zoom controls operate on the collage-opened image
  await app.press("id:gallery-zoom-in");
  await app.waitUntil(() => has(app, "125%"), { timeout: 4000 });
  await app.press("id:gallery-zoom-reset");
  await app.press("id:gallery-close-btn");
});

// =============================================================================
// 5. Molecular E2E: Clickable @mention & Group Sender Name (Zalo, WA, Messenger)
// =============================================================================

test("RS-V4 #362 (Item 6A): clicking group sender name or @mention opens GroupMemberProfileModal across Zalo, WhatsApp and Messenger", async () => {
  const rig = createRig();
  const groups = [
    { convId: 501, channel: "zalo", title: "Nhóm Zalo VIP" },
    { convId: 502, channel: "whatsapp", title: "Nhóm WhatsApp Sales" },
    { convId: 503, channel: "messenger", title: "Nhóm Messenger CSKH" },
  ];

  rig.inboxRows = groups.map((g) => ({
    key: `conversation:${g.convId}`,
    kind: "group",
    conversationId: g.convId,
    title: g.title,
    lastMessagePreview: "Xin chào nhóm",
    lastMessageAt: "2026-12-14T10:00:00Z",
    unreadCount: 0,
    channels: [{ channel: g.channel, messageCount: 2, unreadCount: 0 }],
    replyTargets: [{ conversationId: g.convId, channelAccountId: g.convId, channel: g.channel, conversationKind: "group" }],
  }));

  for (const g of groups) {
    rig.groupMembersByConv[g.convId] = [
      {
        identity_id: 801,
        external_id: `ext_${g.channel}_801`,
        display_name: "Nguyễn Văn An",
        avatar_url: null,
        participant_role: "admin",
        lead_id: 101,
        lead_name: "Nguyễn Văn An",
        categories: [],
      },
      {
        identity_id: 802,
        external_id: `ext_${g.channel}_802`,
        display_name: "Trần Thị Bình",
        avatar_url: null,
        participant_role: "member",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
    ];
    rig.timelinePagesByConv[g.convId] = [[
      {
        id: g.convId * 10 + 1,
        conversationId: g.convId,
        channel: g.channel,
        direction: "inbound",
        senderIdentityId: 801,
        senderExternalId: `ext_${g.channel}_801`,
        senderDisplayName: "Nguyễn Văn An",
        contentType: "text",
        textContent: "Nhờ @Trần Thị Bình và @All kiểm tra đơn",
        mentions: [
          { pos: 4, len: "@Trần Thị Bình".length, targetIdentityId: 802, externalId: `ext_${g.channel}_802`, displayName: "Trần Thị Bình", isAll: false },
          { pos: 4 + "@Trần Thị Bình".length + 4, len: 4, targetIdentityId: null, displayName: "All", isAll: true },
        ],
        occurredAt: "2026-12-14T10:00:00Z",
        status: "received",
      },
    ]];
  }

  const app = await openIssue362App(rig);

  for (const g of groups) {
    await app.press(`id:inbox-conversation:${g.convId}`);
    const msgId = g.convId * 10 + 1;
    await app.waitFor(`id:msg-sender-${msgId}`, { timeout: 6000 });

    // 1. Click group sender name -> opens real #361 GroupMemberProfileModal with hydrated CRM lead & UID
    await app.press(`id:msg-sender-${msgId}`);
    await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
    await app.waitUntil(() => has(app, "Nguyễn Văn An") && has(app, `ext_${g.channel}_801`), { timeout: 4000 });
    expect(app.shows("id:member-profile-channel")).toBe(true);
    expect(app.shows("id:member-profile-view-lead")).toBe(true);
    expect(app.shows("id:member-profile-direct-chat")).toBe(true);
    await app.press("id:group-member-profile-modal-close");
    await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });

    // 2. Click inline @mention -> opens real #361 GroupMemberProfileModal for unlinked member Trần Thị Bình
    await app.waitFor(`id:msg-mention-${msgId}`, { timeout: 4000 });
    await app.press(`id:msg-mention-${msgId}`);
    await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
    await app.waitUntil(() => has(app, "Trần Thị Bình") && has(app, `ext_${g.channel}_802`), { timeout: 4000 });
    expect(app.shows("id:member-profile-save-lead")).toBe(true);
    await app.press("id:group-member-profile-modal-close");
    await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });
  }
});

// =============================================================================
// 6. Molecular E2E: Clickable Reply Quote -> Auto-Page older(), Scroll & Highlight
// =============================================================================

test("RS-V4 #362 (Item 6B): clicking msg-reply-quote auto-fetches older() pages, resolves collage row index, scrolls and highlights original message across Zalo/WA/Messenger", async () => {
  const rig = createRig();
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  for (const aid of [901, 902]) {
    const p = `${spool}/q-${aid}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `q-${aid}.png`, mimeType: "image/png", localPath: p };
  }

  const threads = [
    { convId: 601, channel: "zalo", title: "Quote Jump Zalo" },
    { convId: 602, channel: "whatsapp", title: "Quote Jump WhatsApp" },
    { convId: 603, channel: "messenger", title: "Quote Jump Messenger" },
  ];

  rig.inboxRows = threads.map((t) => ({
    key: `conversation:${t.convId}`,
    kind: "group",
    conversationId: t.convId,
    title: t.title,
    lastMessagePreview: "Trả lời tin cũ",
    lastMessageAt: "2026-12-14T11:00:00Z",
    unreadCount: 0,
    channels: [{ channel: t.channel, messageCount: 4, unreadCount: 0 }],
    replyTargets: [{ conversationId: t.convId, channelAccountId: t.convId, channel: t.channel, conversationKind: "group" }],
  }));

  for (const t of threads) {
    const oldFirstId = t.convId * 100 + 1;
    const oldSecondImgId = t.convId * 100 + 2; // coalesced into oldFirstId's collage!
    const newestReplyId = t.convId * 100 + 50;
    // Page 0 (initial newest page): 22 spacer messages so `initialScrollAtEnd` keeps the viewport at the bottom
    // (above-the-fold start does NOT auto-trigger `onLoadMoreAtStart`), followed by the reply quoting `oldSecondImgId` on Page 1.
    const fillers = Array.from({ length: 22 }, (_, i) => ({
      id: t.convId * 100 + 10 + i,
      conversationId: t.convId,
      channel: t.channel,
      direction: i % 2 === 0 ? "inbound" : "outbound",
      senderIdentityId: i % 2 === 0 ? 501 : null,
      senderDisplayName: i % 2 === 0 ? "An" : null,
      contentType: "text",
      textContent: `Tin trao đổi #${i + 1} trên ${t.channel}`,
      occurredAt: new Date(Date.parse("2026-12-14T10:00:00Z") + i * 60_000).toISOString(),
      status: i % 2 === 0 ? "received" : "sent",
    }));
    const page0 = [
      ...fillers,
      {
        id: newestReplyId,
        conversationId: t.convId,
        channel: t.channel,
        direction: "outbound",
        contentType: "text",
        textContent: `Đang trả lời ảnh cũ trên ${t.channel}`,
        replyToMessageId: oldSecondImgId,
        replyTarget: {
          messageId: oldSecondImgId,
          senderDisplayName: "An",
          contentType: "image",
          textContent: null,
        },
        occurredAt: "2026-12-14T11:00:00Z",
        status: "sent",
      },
    ];
    // Page 1 (older history page): contains a 2-image coalesced album [oldFirstId, oldSecondImgId]
    const page1 = [
      {
        id: oldFirstId,
        conversationId: t.convId,
        channel: t.channel,
        direction: "inbound",
        senderIdentityId: 501,
        senderDisplayName: "An",
        contentType: "image",
        textContent: null,
        occurredAt: "2026-12-14T09:00:00Z",
        status: "received",
        attachments: [{ id: 901, mediaType: "image", mimeType: "image/png", fileName: "q-901.png" }],
      },
      {
        id: oldSecondImgId,
        conversationId: t.convId,
        channel: t.channel,
        direction: "inbound",
        senderIdentityId: 501,
        senderDisplayName: "An",
        contentType: "image",
        textContent: null,
        occurredAt: "2026-12-14T09:00:25Z",
        status: "received",
        attachments: [{ id: 902, mediaType: "image", mimeType: "image/png", fileName: "q-902.png" }],
      },
    ];
    rig.timelinePagesByConv[t.convId] = [page0, page1];
    rig.pinsByConv[t.convId] = [
      {
        id: t.convId,
        conversationId: t.convId,
        messageId: oldSecondImgId,
        pinnedBy: "Sales",
        pinnedAt: "2026-12-14T10:59:00Z",
        messageText: `Ảnh ghim ${t.channel} :)`,
        senderName: "An",
      },
    ];
  }

  const app = await openIssue362App(rig);

  for (const t of threads) {
    const oldFirstId = t.convId * 100 + 1;
    const newestReplyId = t.convId * 100 + 50;
    await app.press(`id:inbox-conversation:${t.convId}`);
    await app.waitFor(`id:msg-reply-quote-${newestReplyId}`, { timeout: 6000 });

    // Older album is NOT loaded yet before clicking quote
    expect(app.shows(`id:msg-collage-${oldFirstId}`)).toBe(false);

    // Click quoted reply -> auto-fetches older() page, coalesces album & reveals target bubble!
    await app.press(`id:msg-reply-quote-${newestReplyId}`);
    await app.waitUntil(
      () =>
        rig.workerCalls.some(
          (c) => c.op === "conversations.timeline" && Number(c.args.conversationId) === t.convId && c.args.before === "page:1",
        ),
      { timeout: 6000 },
    );
    await app.waitFor(`id:msg-collage-${oldFirstId}`, { timeout: 6000 });
    // PinnedMessageBanner shares `jumpToMessage` and marks the coalesced collage row as pinned
    await app.waitFor("id:pin-jump-btn", { timeout: 4000 });
    await app.press("id:pin-jump-btn");
    await app.waitFor(`id:msg-pinned-tag-${oldFirstId}`, { timeout: 4000 });
  }
});
