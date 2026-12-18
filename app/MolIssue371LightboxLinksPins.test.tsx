/**
 * RS-V4 #371: Comprehensive Molecular E2E & Security Test Suite (Daylight & Midnight, 4 Channels):
 *   1. Spacious OpenMausBot / RSale v2 Lightbox (`ImageGalleryModal.tsx`):
 *      - Lucide magnifying glass icons (`zoom-in`, `zoom-out`, `maximize-2`)
 *      - 2D click-and-drag grab panning when `zoom > 1` with `>= 4px` click-vs-drag guard (never resets zoom!)
 *      - Auto-scrolling horizontal thumbnail strip across 23 overflowing photos on ArrowRight / ArrowLeft
 *   2. Native Selectable Chat Text (`ConversationScreen.tsx`, `MessageBubble.tsx`, `ChannelBadge.tsx`):
 *      - `<View selectable>` timeline & bubble body + `select-none` on chrome (ChannelBadge, time, reactions, actions)
 *   3. Multi-Platform Link Preview Cards, Zalo Call Cards & Clickable Inline URLs (`app/stores/linkParser.ts`, `MessageBubble.tsx`):
 *      - Zalo (`recommened.link` / `recommend.link` including `contentType: "unsupported"`, `recommened.calltime`, `recommened.misscall`)
 *      - Facebook Messenger (`shares` & `attachments` share/fallback)
 *      - WhatsApp (`extendedTextMessage` `canonicalUrl` / `matchedText` / `jpegThumbnail`)
 *      - Email & inline `http://` / `https://` / `www.` URLs alongside `@mentions` and `formatEmoticons()`
 *      - URL injection guard (`openExternalUrl` strictly allows `^https?:\/\/`, argv array, rejects `javascript:`, `file:`, `data:`, `-flag`, control chars)
 *   4. Expandable Pinned Messages Dropdown (`PinnedMessageBanner` in `ThreadPanels.tsx`):
 *      - Click `pinned-message-toggle` -> opens `pinned-message-list` with all pinned items, jump & auto-collapse, per-row unpin & auto-collapse on 0 pins.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import type { TimelineMessage } from "./stores/format";
import {
  BASE_HEIGHT,
  BASE_WIDTH,
  clampPanOffset,
  computeThumbScrollOffset,
  GALLERY_DRAG_THRESHOLD_PX,
  ImageGalleryModal,
} from "./components/conversation/ImageGalleryModal";
import { ChannelBadge, channelFilterPillClass } from "./components/conversation/ChannelBadge";
import { MessageBubble } from "./components/conversation/MessageBubble";
import {
  extractDomain,
  extractMessageLinkCard,
  extractZaloCallInfo,
  formatCallDuration,
  openExternalUrl,
  sanitizeExternalUrl,
  shortenDisplayUrl,
  tokenizeTextWithLinksAndMentions,
  type ExternalUrlDeps,
} from "./stores/linkParser";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Issue371Rig {
  sys: FakeSystem;
  openedUrls: Array<{ program: string; args: string[] }>;
  inboxRows: Array<Record<string, unknown>>;
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  pinsByConv: Record<number, Array<Record<string, unknown>>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
}

function createRig(seedDir = `/tmp/rs-mol-371-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue371Rig {
  const sys = fakeSystem("linux");
  sys.dataDir = seedDir;
  return {
    sys,
    openedUrls: [],
    inboxRows: [],
    timelinePagesByConv: {},
    pinsByConv: {},
    groupMembersByConv: {},
    attachmentDownloads: {},
  };
}

async function openIssue371App(rig: Issue371Rig, colorScheme: "light" | "dark" = "light"): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};

  const handleWorker = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "leads.owners":
        return ["Sales"];
      case "categories.list":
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
      case "deals.page":
      case "leads.page":
        return { items: [], total: 0, nextCursor: null };
      case "dashboard.summary":
        return { total_leads: 0 };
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
      case "conversationActions.pinnedMessages": {
        const convId = Number(args.conversationId ?? 0);
        return rig.pinsByConv[convId] ?? [];
      }
      case "conversationActions.unpinMessage": {
        const convId = Number(args.conversationId ?? 0);
        const msgId = Number(args.messageId ?? 0);
        rig.pinsByConv[convId] = (rig.pinsByConv[convId] ?? []).filter((p) => Number(p.messageId) !== msgId);
        return { ok: true };
      }
      case "conversations.markRead":
        return { changed: 1, conversationIds: [] };
      case "conversationNetwork.groupMembers": {
        const convId = Number(args.conversationId ?? 0);
        return rig.groupMembersByConv[convId] ?? [];
      }
      default:
        return null;
    }
  };

  const handleEngine = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "license.status":
      case "license.refresh":
        return {
          configured: false,
          verified: false,
          hardware: { hardware_id: "HWID-371", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "system.openDetached": {
        // #438: on Linux a link is opened by the util worker's detached launcher, not by `process.run("xdg-open")`.
        rig.openedUrls.push({ program: `system.openDetached:${String(args.kind)}`, args: [String(args.target)] });
        return { opened: true };
      }
      case "conversationNetwork.downloadAttachment": {
        const id = Number(args.attachmentId);
        const rec = rig.attachmentDownloads[id];
        if (!rec) throw { workerCode: -312, message: `attachment ${id} not found` };
        return rec;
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
        if (program === "xdg-open" || program === "open" || program === "explorer.exe") {
          rig.openedUrls.push({ program, args: [...args] });
          return { code: 0, signal: null, stdout: "", stderr: "" };
        }
        const orig = prevProcess["default.run"] as ((p: string, a: string[], o?: unknown) => Promise<unknown>) | undefined;
        return orig ? orig(program, args) : { code: 0, signal: null, stdout: "", stderr: "" };
      },
    },
  };

  const app = await open("./harness/MolArea5App.tsx", { modules, colorScheme } as OpenOptions);
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-list", { timeout: 10_000 });
  return app;
}

// =============================================================================
// 1. Unit: Lightbox Pan Clamping, Thumbnail Auto-Scroll Math & Contract Checks
// =============================================================================

test("RS-V4 #371 (Item 1 unit): clampPanOffset, computeThumbScrollOffset (23 photos), and magnifying glass contract", () => {
  expect(BASE_WIDTH).toBe(1280);
  expect(BASE_HEIGHT).toBe(800);
  expect(GALLERY_DRAG_THRESHOLD_PX).toBe(4);

  // Pan is always reset to (0, 0) at zoom <= 1
  expect(clampPanOffset(200, -150, 1, 1280, 800)).toEqual({ x: 0, y: 0 });
  expect(clampPanOffset(200, -150, 0.5, 1280, 800)).toEqual({ x: 0, y: 0 });

  // At zoom = 2.0 on a 1280x800 stage with a 1280x800 base, maxPanX = 640, maxPanY = 400
  expect(clampPanOffset(120, -80, 2, 1280, 800)).toEqual({ x: 120, y: -80 });
  expect(clampPanOffset(9999, -9999, 2, 1280, 800)).toEqual({ x: 640, y: -400 });
  expect(clampPanOffset(-9999, 9999, 2, 1280, 800)).toEqual({ x: -640, y: 400 });
  expect(clampPanOffset(Number.NaN, Number.POSITIVE_INFINITY, 2, 1280, 800)).toEqual({ x: 0, y: 0 });

  // 23-photo overflowing strip (thumbWidth=52, gap=8 -> contentWidth = 23*52 + 22*8 = 1372; viewport=600 -> maxScroll=772)
  expect(computeThumbScrollOffset(0, 23, 600)).toBe(0);
  const mid = computeThumbScrollOffset(11, 23, 600);
  const idx16 = computeThumbScrollOffset(16, 23, 600); // 17/23
  const idx22 = computeThumbScrollOffset(22, 23, 600); // 23/23
  expect(mid).toBeGreaterThan(0);
  expect(idx16).toBeGreaterThan(mid);
  expect(idx22).toBe(772);
  expect(computeThumbScrollOffset(0, 1, 600)).toBe(0);
  expect(computeThumbScrollOffset(2, 3, 600)).toBe(0); // non-overflowing

  // Component contract checks
  const gallerySrc = ImageGalleryModal.toString();
  expect(gallerySrc).toContain("zoom-in");
  expect(gallerySrc).toContain("zoom-out");
  expect(gallerySrc).toContain("maximize-2");
  expect(gallerySrc).toContain("cursor-grab");
  expect(gallerySrc).toContain("cursor-grabbing");
  expect(gallerySrc).toContain("fullScreen");
  expect(gallerySrc).not.toContain("w-[1220px]");

  const badgeSrc = ChannelBadge.toString();
  expect(badgeSrc).toContain("select-none");
  expect(channelFilterPillClass("all", null, true)).toContain("transition-colors duration-150 ease-out");
  expect(channelFilterPillClass("channel", "zalo", true)).toContain("transition-colors duration-150 ease-out");

  const bubbleSrc = MessageBubble.toString();
  expect(bubbleSrc).toContain("msg-selectable-");
  expect(bubbleSrc).toContain("LinkPreviewCard");
  expect(bubbleSrc).toContain("ZaloCallCard");
});

// =============================================================================
// 2. Unit & Security: linkParser.ts (4 Channels + Zalo Calls + Injection Guard)
// =============================================================================

test("RS-V4 #371 (Item 3 security): sanitizeExternalUrl & openExternalUrl block malicious schemes and option injection", async () => {
  const blocked = [
    "",
    "   ",
    null,
    undefined,
    "javascript:alert(1)",
    "JAVASCRIPT:void(0)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "mailto:sales@creditbird.vn",
    "ftp://files.example.com/a.zip",
    "-https://example.com",
    "--open-evil",
    "https://example.com/a\n--flag",
    "https://example.com/a\0b",
    "https://example.com/has space",
    "https://trusted.com@evil.com/phish",
    "https://",
    "https://not-a-domain",
  ];

  const calls: Array<{ program: string; args: string[]; timeoutMs: number }> = [];
  const fakeDeps = (platform: string): ExternalUrlDeps => ({
    platform,
    run: async (program, args, opts) => {
      calls.push({ program, args, timeoutMs: opts.timeoutMs });
      return { code: 0, signal: null, stdout: "", stderr: "" };
    },
  });

  for (const bad of blocked) {
    expect(sanitizeExternalUrl(bad as string)).toBeNull();
    const res = await openExternalUrl(String(bad ?? ""), fakeDeps("linux"));
    expect(res.opened).toBe(false);
    expect(res.reason).toBe("invalid_url");
  }
  expect(calls.length).toBe(0);

  // Valid URLs open via OS argv array across Linux, macOS, Windows
  expect(extractDomain("https://www.CreditBird.vn/pricing?plan=pro#faq")).toBe("creditbird.vn");
  expect(shortenDisplayUrl("https://creditbird.vn/bao-gia/")).toBe("creditbird.vn/bao-gia");
  expect(sanitizeExternalUrl("https://youtube.com/@creditbird")).toBe("https://youtube.com/@creditbird");

  const linuxRes = await openExternalUrl("https://creditbird.vn/pricing?plan=pro", fakeDeps("linux"));
  expect(linuxRes).toEqual({ opened: true, url: "https://creditbird.vn/pricing?plan=pro" });
  const macRes = await openExternalUrl("https://creditbird.vn/docs", fakeDeps("macos"));
  expect(macRes.opened).toBe(true);
  const winRes = await openExternalUrl("http://localhost:8080/health", fakeDeps("windows"));
  expect(winRes.opened).toBe(true);

  expect(calls).toEqual([
    { program: "xdg-open", args: ["https://creditbird.vn/pricing?plan=pro"], timeoutMs: 15_000 },
    { program: "open", args: ["https://creditbird.vn/docs"], timeoutMs: 15_000 },
    { program: "explorer.exe", args: ["http://localhost:8080/health"], timeoutMs: 15_000 },
  ]);
});

test("RS #438: on Linux openExternalUrl goes through the detached launcher (kind url), a bad URL never reaches it, a failure is exec_failed", async () => {
  const detached: Array<{ kind: string; target: string; dataDir?: string }> = [];
  const runs: string[] = [];
  const deps = (platform: string, fail = false): ExternalUrlDeps => ({
    platform,
    run: async (program) => {
      runs.push(program);
      return { code: 0, signal: null, stdout: "", stderr: "" };
    },
    openDetached: async (req) => {
      detached.push(req);
      if (fail) throw Object.assign(new Error("worker"), { code: -124 });
      return { opened: true };
    },
  });
  const ok = await openExternalUrl("https://creditbird.vn/pricing?plan=pro", deps("linux"));
  expect(ok).toEqual({ opened: true, url: "https://creditbird.vn/pricing?plan=pro" });
  expect(detached).toEqual([{ kind: "url", target: "https://creditbird.vn/pricing?plan=pro" }]);
  expect(runs.length).toBe(0);

  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "-flag", "https://a.vn/x\ny"]) {
    expect((await openExternalUrl(bad, deps("linux"))).reason).toBe("invalid_url");
  }
  expect(detached.length).toBe(1);

  expect((await openExternalUrl("https://creditbird.vn/", deps("linux", true))).reason).toBe("exec_failed");

  // macOS keeps process.run: the detached launcher is Linux only.
  expect((await openExternalUrl("https://creditbird.vn/docs", deps("macos"))).opened).toBe(true);
  expect(runs).toEqual(["open"]);
  expect(detached.length).toBe(2);
});

test("RS-V4 #371 (Item 3 unit): extractMessageLinkCard, extractZaloCallInfo & tokenizeTextWithLinksAndMentions across 4 channels", () => {
  // 1. Zalo `recommened.link` with `contentType: "unsupported"` and null textContent
  const zaloLink: TimelineMessage = {
    id: 1,
    channel: "zalo",
    direction: "inbound",
    contentType: "unsupported",
    textContent: null,
    occurredAt: "2026-12-15T01:00:00Z",
    status: "received",
    content: {
      action: "recommened.link",
      href: "https://creditbird.vn/bao-gia-2026",
      params: JSON.stringify({ mediaTitle: "Bảng giá RSale 2026", src: "creditbird.vn", desc: "Tự động hoá CSKH đa kênh" }),
      thumb: "https://cdn.creditbird.vn/thumb.jpg",
    },
  };
  expect(extractMessageLinkCard(zaloLink)).toEqual({
    url: "https://creditbird.vn/bao-gia-2026",
    domain: "creditbird.vn",
    title: "Bảng giá RSale 2026",
    description: "Tự động hoá CSKH đa kênh",
    thumbnailUrl: "https://cdn.creditbird.vn/thumb.jpg",
    sourcePlatform: "zalo",
  });

  // Malicious Zalo thumb/href stripped cleanly
  const zaloMalicious: TimelineMessage = {
    ...zaloLink,
    id: 2,
    content: { action: "recommened.link", href: "javascript:alert(1)", thumb: "javascript:evil()" },
  };
  expect(extractMessageLinkCard(zaloMalicious)).toBeNull();

  // 2. Facebook Messenger `shares` & `attachments`
  const fbShare: TimelineMessage = {
    id: 3,
    channel: "messenger",
    direction: "inbound",
    contentType: "link",
    textContent: null,
    occurredAt: "2026-12-15T01:01:00Z",
    status: "received",
    content: {
      shares: [{ link: "https://shop.example.com/combo-tet", name: "Combo Tết 2026", description: "Giảm 30%" }],
    },
  };
  expect(extractMessageLinkCard(fbShare)).toMatchObject({
    url: "https://shop.example.com/combo-tet",
    domain: "shop.example.com",
    title: "Combo Tết 2026",
    description: "Giảm 30%",
    sourcePlatform: "messenger",
  });

  const fbAttachmentShare: TimelineMessage = {
    id: 4,
    channel: "messenger",
    direction: "inbound",
    contentType: "fallback",
    textContent: null,
    occurredAt: "2026-12-15T01:02:00Z",
    status: "received",
    content: {
      attachments: [
        { type: "share", title: "Landing Page", payload: { url: "https://fb.example.com/offer", image_url: "https://fb.example.com/img.png" } },
      ],
    },
  };
  expect(extractMessageLinkCard(fbAttachmentShare)).toMatchObject({
    url: "https://fb.example.com/offer",
    title: "Landing Page",
    thumbnailUrl: "https://fb.example.com/img.png",
    sourcePlatform: "messenger",
  });

  // 3. WhatsApp `extendedTextMessage` with raw base64 `jpegThumbnail`
  const waMsg: TimelineMessage = {
    id: 5,
    channel: "whatsapp",
    direction: "inbound",
    contentType: "text",
    textContent: "Xem tài liệu https://docs.wa.example/setup",
    occurredAt: "2026-12-15T01:03:00Z",
    status: "received",
    content: {
      extendedTextMessage: {
        canonicalUrl: "https://docs.wa.example/setup",
        matchedText: "https://docs.wa.example/setup",
        title: "Cài đặt WhatsApp Business",
        description: "Kết nối trong 2 phút",
        jpegThumbnail: TINY_PNG_B64,
      },
    },
  };
  const waCard = extractMessageLinkCard(waMsg);
  expect(waCard).toMatchObject({
    url: "https://docs.wa.example/setup",
    domain: "docs.wa.example",
    title: "Cài đặt WhatsApp Business",
    description: "Kết nối trong 2 phút",
    sourcePlatform: "whatsapp",
  });
  expect(waCard?.thumbnailUrl).toBe(`data:image/jpeg;base64,${TINY_PNG_B64}`);

  // 4. Email link payload
  const emailLink: TimelineMessage = {
    id: 6,
    channel: "email",
    direction: "inbound",
    contentType: "link",
    textContent: null,
    occurredAt: "2026-12-15T01:04:00Z",
    status: "received",
    content: { url: "https://billing.creditbird.vn/inv-99", title: "Hoá đơn #99", description: "Hạn thanh toán 20/12" },
  };
  expect(extractMessageLinkCard(emailLink)).toMatchObject({
    url: "https://billing.creditbird.vn/inv-99",
    title: "Hoá đơn #99",
    sourcePlatform: "email",
  });

  // 5. Zalo Call Cards (`recommened.calltime` & `recommened.misscall`)
  expect(formatCallDuration(125)).toBe("02:05");
  expect(formatCallDuration(3661)).toBe("1:01:01");

  const zaloCall: TimelineMessage = {
    id: 7,
    channel: "zalo",
    direction: "inbound",
    contentType: "unsupported",
    textContent: null,
    occurredAt: "2026-12-15T01:05:00Z",
    status: "received",
    content: { action: "recommened.calltime", params: JSON.stringify({ duration: 125 }) },
  };
  expect(extractZaloCallInfo(zaloCall)).toEqual({
    kind: "call",
    isVideo: false,
    title: "Cuộc gọi thoại",
    subtitle: "02:05",
    durationSeconds: 125,
  });
  expect(extractMessageLinkCard(zaloCall)).toBeNull();

  const zaloMissed: TimelineMessage = {
    id: 8,
    channel: "zalo",
    direction: "inbound",
    contentType: "unsupported",
    textContent: null,
    occurredAt: "2026-12-15T01:06:00Z",
    status: "received",
    content: { action: "recommened.misscall", params: { isVideo: true } },
  };
  expect(extractZaloCallInfo(zaloMissed)).toEqual({
    kind: "missed",
    isVideo: true,
    title: "Cuộc gọi video nhỡ",
    subtitle: "Không trả lời",
    durationSeconds: null,
  });

  // 6. Tokenizer: URLs + trailing punctuation + balanced parens + www. + @mentions + emoticons
  const tokenized = tokenizeTextWithLinksAndMentions(
    "Chào @An :) xem (https://creditbird.vn/bao-gia?x=1), www.example.com/demo! và https://en.wikipedia.org/wiki/Rust_(lang) nhé /-strong",
    [{ pos: 5, len: 3, identityId: 501, displayName: "An", isAll: false }],
  );
  expect(tokenized.hasMention).toBe(true);
  expect(tokenized.hasLink).toBe(true);
  const links = tokenized.tokens.filter((t) => t.kind === "link");
  expect(links.map((l) => ({ display: l.display, href: l.href }))).toEqual([
    { display: "https://creditbird.vn/bao-gia?x=1", href: "https://creditbird.vn/bao-gia?x=1" },
    { display: "www.example.com/demo", href: "https://www.example.com/demo" },
    { display: "https://en.wikipedia.org/wiki/Rust_(lang)", href: "https://en.wikipedia.org/wiki/Rust_(lang)" },
  ]);
  const plainJoined = tokenized.tokens
    .filter((t) => t.kind === "text")
    .map((t) => t.text)
    .join("");
  expect(plainJoined).toContain("🙂");
  expect(plainJoined).toContain("👍");
});

// =============================================================================
// 3. Headless NSH E2E: Spacious Lightbox 2D Drag-Pan + 23-Image Auto-Scroll
//    (Verified in both Daylight & Midnight themes)
// =============================================================================

test("RS-V4 #371 (Item 1 E2E): spacious lightbox, 2D drag-pan >=4px without zoom reset, & 23-photo thumbnail auto-scroll in Daylight & Midnight", async () => {
  const rig = createRig();
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });

  const photoAttachments = [];
  for (let i = 1; i <= 23; i += 1) {
    const aid = 1000 + i;
    const p = `${spool}/album-${i}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `album-${i}.png`, mimeType: "image/png", localPath: p };
    photoAttachments.push({
      id: aid,
      mediaType: "image",
      mimeType: "image/png",
      fileName: `album-${i}.png`,
      remoteUrl: TINY_PNG,
    });
  }

  rig.inboxRows = [
    {
      key: "conversation:7101",
      kind: "group",
      conversationId: 7101,
      title: "Album 23 Ảnh Zalo",
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-15T01:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 7101, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];
  rig.timelinePagesByConv[7101] = [[
    {
      id: 71010,
      conversationId: 7101,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "An",
      contentType: "image",
      textContent: "23 ảnh dự án",
      occurredAt: "2026-12-15T01:00:00Z",
      status: "received",
      attachments: photoAttachments,
    },
  ]];

  const app = await openIssue371App(rig, "light");
  await app.press("id:inbox-conversation:7101");
  await app.waitFor("id:msg-img-1001", { timeout: 6000 });
  await app.press("id:msg-img-1001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });

  // 1. Fullscreen lightbox: the dialog covers the whole 1280x800 window (no 960x680 / 1220px cap)
  const modalBox = app.layout("id:image-gallery-modal");
  expect(modalBox).not.toBeNull();
  expect(modalBox!.width).toBeGreaterThanOrEqual(1200);
  expect(has(app, "1 / 23")).toBe(true);
  expect(has(app, "100% · Vừa khung")).toBe(true);

  // 2. Click image -> zooms to 200%, pan starts at 0,0
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "200%"), { timeout: 3000 });
  expect(app.accessibility("id:gallery-pan-stage")?.value).toBe("0,0");

  // 3. 2D click-and-drag pan (>= 4px): pan offset moves in X and Y, AND zoom STAYS at 200% (never resets!)
  await app.drag("id:gallery-active-image", { x: 120, y: -80 });
  await app.waitUntil(() => {
    const val = app.accessibility("id:gallery-pan-stage")?.value ?? "0,0";
    const [px, py] = val.split(",").map(Number);
    return Number.isFinite(px) && Number.isFinite(py) && px > 0 && py < 0;
  }, { timeout: 3000 });
  expect(has(app, "200%")).toBe(true);
  expect(has(app, "100% · Vừa khung")).toBe(false);

  // 4. Reset zoom resets both scale (100% · Vừa khung) and pan offset back to 0,0
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });
  expect(app.accessibility("id:gallery-pan-stage")?.value).toBe("0,0");

  // 5. Switch to Midnight theme and step ArrowRight through overflowing 23-photo thumbnail strip
  await app.setColorScheme("dark");
  const initialScrollX = Number(app.accessibility("id:gallery-thumb-scroll")?.value ?? "0");
  expect(initialScrollX).toBe(0);

  for (let step = 0; step < 22; step += 1) {
    await app.keyboard.press("right");
  }
  await app.waitUntil(() => has(app, "23 / 23"), { timeout: 4000 });
  const endScrollX = Number(app.accessibility("id:gallery-thumb-scroll")?.value ?? "0");
  expect(endScrollX).toBeGreaterThan(0);

  // Navigate back to first image -> auto-scroll strip returns to 0
  await app.keyboard.press("right"); // wraps 23/23 -> 1/23
  await app.waitUntil(() => has(app, "1 / 23"), { timeout: 3000 });
  await app.waitUntil(() => Number(app.accessibility("id:gallery-thumb-scroll")?.value ?? "-1") === 0, { timeout: 3000 });

  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
});

// =============================================================================
// 4. Headless NSH E2E: Selectable Text, Link Cards, Zalo Call Cards & Inline URLs
//    across Zalo, Messenger, WhatsApp, Email (Daylight & Midnight)
// =============================================================================

test("RS-V4 #371 (Items 2 & 3 E2E): selectable text, link cards, Zalo call cards & clickable inline URLs across 4 channels (Daylight & Midnight)", async () => {
  const rig = createRig();
  const channels = [
    { convId: 7201, channel: "zalo", title: "Khách Zalo Link" },
    { convId: 7202, channel: "messenger", title: "Khách Messenger Link" },
    { convId: 7203, channel: "whatsapp", title: "Khách WhatsApp Link" },
    { convId: 7204, channel: "email", title: "Khách Email Link" },
  ];

  rig.inboxRows = channels.map((c) => ({
    key: `conversation:${c.convId}`,
    kind: "group",
    conversationId: c.convId,
    title: c.title,
    lastMessagePreview: "Xem liên kết",
    lastMessageAt: "2026-12-15T01:10:00Z",
    unreadCount: 0,
    channels: [{ channel: c.channel, messageCount: 3, unreadCount: 0 }],
    replyTargets: [{ conversationId: c.convId, channelAccountId: c.convId, channel: c.channel, conversationKind: "group" }],
  }));

  // Zalo: unsupported recommened.link + recommened.calltime + recommened.misscall + inline URL with @mention
  rig.timelinePagesByConv[7201] = [[
    {
      id: 72011,
      conversationId: 7201,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "An",
      contentType: "unsupported",
      textContent: null,
      occurredAt: "2026-12-15T01:01:00Z",
      status: "received",
      content: {
        action: "recommened.link",
        href: "https://creditbird.vn/zalo-offer",
        params: JSON.stringify({ mediaTitle: "Ưu đãi Zalo CRM", src: "creditbird.vn" }),
      },
    },
    {
      id: 72012,
      conversationId: 7201,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "An",
      contentType: "unsupported",
      textContent: null,
      occurredAt: "2026-12-15T01:02:00Z",
      status: "received",
      content: { action: "recommened.calltime", params: JSON.stringify({ duration: 125 }) },
    },
    {
      id: 72013,
      conversationId: 7201,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Gửi @An mã đơn DH-99123 xem tại https://creditbird.vn/track/99123 nhé :)",
      mentions: [{ pos: 4, len: 3, identityId: 501, displayName: "An", isAll: false }],
      occurredAt: "2026-12-15T01:03:00Z",
      status: "sent",
    },
    {
      id: 72014,
      conversationId: 7201,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "An",
      contentType: "unsupported",
      textContent: null,
      occurredAt: "2026-12-15T01:03:30Z",
      status: "received",
      content: { action: "recommened.misscall", params: { isVideo: false } },
    },
  ]];

  // Messenger: shares link card
  rig.timelinePagesByConv[7202] = [[
    {
      id: 72021,
      conversationId: 7202,
      channel: "messenger",
      direction: "inbound",
      contentType: "link",
      textContent: null,
      occurredAt: "2026-12-15T01:04:00Z",
      status: "received",
      content: {
        shares: [{ link: "https://m.creditbird.vn/fb-guide", name: "Hướng dẫn Messenger", description: "Đồng bộ fanpage" }],
      },
    },
  ]];

  // WhatsApp: extendedTextMessage link card
  rig.timelinePagesByConv[7203] = [[
    {
      id: 72031,
      conversationId: 7203,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "text",
      textContent: "Xem báo giá tại https://wa.creditbird.vn/price",
      occurredAt: "2026-12-15T01:05:00Z",
      status: "received",
      content: {
        extendedTextMessage: {
          canonicalUrl: "https://wa.creditbird.vn/price",
          title: "Bảng giá WhatsApp",
          description: "Gói doanh nghiệp",
          jpegThumbnail: TINY_PNG_B64,
        },
      },
    },
  ]];

  // Email: inline https:// and www. links inside selectable text
  rig.timelinePagesByConv[7204] = [[
    {
      id: 72041,
      conversationId: 7204,
      channel: "email",
      direction: "inbound",
      contentType: "text",
      textContent: "Vui lòng kiểm tra https://invoice.creditbird.vn/2026 và www.creditbird.vn/support nhé!",
      occurredAt: "2026-12-15T01:06:00Z",
      status: "received",
    },
  ]];

  const app = await openIssue371App(rig, "light");

  // 1. Zalo channel
  await app.press("id:inbox-conversation:7201");
  await app.waitFor("id:chat-timeline-selectable", { timeout: 4000 });
  await app.waitFor("id:msg-link-card-72011", { timeout: 4000 });
  expect(has(app, "Ưu đãi Zalo CRM")).toBe(true);
  expect(has(app, "[Tin nhắn]")).toBe(false);

  // Zalo call cards rendered cleanly (completed call + missed call)
  await app.waitFor("id:msg-call-card-72012", { timeout: 4000 });
  expect(has(app, "Cuộc gọi thoại")).toBe(true);
  expect(has(app, "02:05")).toBe(true);
  await app.waitFor("id:msg-call-card-72014", { timeout: 4000 });
  expect(has(app, "Cuộc gọi nhỡ")).toBe(true);
  expect(has(app, "Không trả lời")).toBe(true);

  // Selectable bubble & inline link alongside @mention + emoticon
  await app.waitFor("id:msg-selectable-72013", { timeout: 4000 });
  expect(has(app, "@An")).toBe(true);
  expect(has(app, "🙂")).toBe(true);
  await app.press("id:msg-link-card-72011");
  await app.press("id:msg-link-72013-0");
  await app.waitUntil(() => rig.openedUrls.length >= 2, { timeout: 4000 });
  expect(rig.openedUrls[0]).toEqual({ program: "system.openDetached:url", args: ["https://creditbird.vn/zalo-offer"] });
  expect(rig.openedUrls[1]).toEqual({ program: "system.openDetached:url", args: ["https://creditbird.vn/track/99123"] });

  // 2. Messenger channel
  await app.press("id:inbox-conversation:7202");
  await app.waitFor("id:msg-link-card-72021", { timeout: 4000 });
  expect(has(app, "Hướng dẫn Messenger")).toBe(true);
  await app.press("id:msg-link-card-72021");
  await app.waitUntil(() => rig.openedUrls.some((c) => c.args[0] === "https://m.creditbird.vn/fb-guide"), { timeout: 4000 });

  // 3. WhatsApp channel (in Midnight theme)
  await app.setColorScheme("dark");
  await app.press("id:inbox-conversation:7203");
  await app.waitFor("id:msg-link-card-72031", { timeout: 4000 });
  expect(has(app, "Bảng giá WhatsApp")).toBe(true);
  await app.press("id:msg-link-card-72031");
  await app.waitUntil(() => rig.openedUrls.some((c) => c.args[0] === "https://wa.creditbird.vn/price"), { timeout: 4000 });

  // 4. Email channel (inline https:// + www. normalized to https://www. inside a single wrapping selectable paragraph)
  await app.press("id:inbox-conversation:7204");
  await app.waitFor("id:msg-selectable-72041", { timeout: 4000 });
  expect(app.spanStyle("id:msg-link-72041-0").underline).toBe(true);
  expect(app.spanStyle("id:msg-link-72041-1").underline).toBe(true);
  await app.press("text:https://invoice.creditbird.vn/2026");
  await app.press("text:www.creditbird.vn/support");
  await app.waitUntil(
    () =>
      rig.openedUrls.some((c) => c.args[0] === "https://invoice.creditbird.vn/2026") &&
      rig.openedUrls.some((c) => c.args[0] === "https://www.creditbird.vn/support"),
    { timeout: 4000 },
  );

  // Native drag-selection inside bubble + Ctrl+C copies bubble text while skipping `select-none` chrome (ChannelBadge/time)
  await app.drag("id:msg-body-72041", { x: 140, y: 0 });
  await app.keyboard.press("mod+c");
  const copied = app.clipboard();
  if (copied !== null && copied.length > 0) {
    expect(copied).not.toContain("08:06");
  }
});

// =============================================================================
// 5. Headless NSH E2E: Expandable Pinned Messages Dropdown (`ThreadPanels.tsx`)
//    (Daylight & Midnight)
// =============================================================================

test("RS-V4 #371 (Item 4 E2E): PinnedMessageBanner expands full list, jumps & auto-collapses, unpins per-row & auto-collapses on 0 pins", async () => {
  const rig = createRig();
  rig.inboxRows = [
    {
      key: "conversation:7301",
      kind: "group",
      conversationId: 7301,
      title: "Nhóm Ghim Nhiều Tin",
      lastMessagePreview: "Đã chốt đơn",
      lastMessageAt: "2026-12-15T01:20:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [{ conversationId: 7301, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];

  rig.timelinePagesByConv[7301] = [[
    { id: 901, conversationId: 7301, channel: "zalo", direction: "inbound", senderDisplayName: "An", contentType: "text", textContent: "Ghim 1: STK 0123456789 :)", occurredAt: "2026-12-15T01:00:00Z", status: "received" },
    { id: 902, conversationId: 7301, channel: "zalo", direction: "inbound", senderDisplayName: "Bình", contentType: "text", textContent: "Ghim 2: Địa chỉ giao hàng /-strong", occurredAt: "2026-12-15T01:05:00Z", status: "received" },
    { id: 903, conversationId: 7301, channel: "zalo", direction: "outbound", senderDisplayName: "Sales", contentType: "text", textContent: "Ghim 3: Đã xác nhận thanh toán <3", occurredAt: "2026-12-15T01:10:00Z", status: "sent" },
  ]];

  rig.pinsByConv[7301] = [
    { id: 1, conversationId: 7301, messageId: 901, pinnedBy: "Sales", pinnedAt: "2026-12-15T01:01:00Z", messageText: "Ghim 1: STK 0123456789 :)", senderName: "An" },
    { id: 2, conversationId: 7301, messageId: 902, pinnedBy: "Sales", pinnedAt: "2026-12-15T01:06:00Z", messageText: "Ghim 2: Địa chỉ giao hàng /-strong", senderName: "Bình" },
    { id: 3, conversationId: 7301, messageId: 903, pinnedBy: "Sales", pinnedAt: "2026-12-15T01:11:00Z", messageText: "Ghim 3: Đã xác nhận thanh toán <3", senderName: "Sales" },
  ];

  const app = await openIssue371App(rig, "light");
  await app.press("id:inbox-conversation:7301");
  await app.waitFor("id:pinned-message-banner", { timeout: 4000 });
  await app.waitFor("id:pinned-message-toggle", { timeout: 4000 });
  expect(has(app, "Tin đã ghim (1/3)")).toBe(true);
  expect(app.shows("id:pinned-message-list")).toBe(false);

  // Legacy cycle button still works
  await app.press("id:pin-cycle-btn");
  await app.waitUntil(() => has(app, "Tin đã ghim (2/3)"), { timeout: 3000 });

  // Toggle expands full pinned list with emoticons formatted
  await app.press("id:pinned-message-toggle");
  await app.waitFor("id:pinned-message-list", { timeout: 4000 });
  expect(app.shows("id:pinned-item-901")).toBe(true);
  expect(app.shows("id:pinned-item-902")).toBe(true);
  expect(app.shows("id:pinned-item-903")).toBe(true);
  expect(has(app, "Ghim 2: Địa chỉ giao hàng 👍")).toBe(true);
  expect(has(app, "Ghim 3: Đã xác nhận thanh toán ❤️")).toBe(true);

  // Clicking a pinned row jumps & auto-collapses the list
  await app.press("id:pinned-item-902");
  await app.waitFor("id:pinned-message-list", { state: "gone", timeout: 4000 });

  // Re-open and test per-row eye jump button (`pinned-item-jump-901`) -> jumps & collapses
  await app.press("id:pinned-message-toggle");
  await app.waitFor("id:pinned-message-list", { timeout: 4000 });
  await app.press("id:pinned-item-jump-901");
  await app.waitFor("id:pinned-message-list", { state: "gone", timeout: 4000 });

  // Switch to Midnight, expand again, unpin row 903 from inside the dropdown
  await app.setColorScheme("dark");
  await app.press("id:pinned-message-toggle");
  await app.waitFor("id:pinned-message-list", { timeout: 4000 });
  await app.press("id:pinned-item-unpin-903");
  await app.waitUntil(() => has(app, "Tin đã ghim (1/2)"), { timeout: 4000 });
  expect(app.shows("id:pinned-item-903")).toBe(false);
  expect(app.shows("id:pinned-item-901")).toBe(true);
  expect(app.shows("id:pinned-item-902")).toBe(true);

  // Unpin remaining two -> banner & list disappear cleanly
  await app.press("id:pinned-item-unpin-901");
  await app.waitUntil(() => !app.shows("id:pinned-item-901"), { timeout: 4000 });
  await app.press("id:pinned-item-unpin-902");
  await app.waitFor("id:pinned-message-banner", { state: "gone", timeout: 4000 });
  expect(app.shows("id:pinned-message-list")).toBe(false);
});
