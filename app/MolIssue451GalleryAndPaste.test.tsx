/**
 * RS #451 (Track B): first open of the lightbox no longer jitters or loads twice, and Ctrl+V pastes an image.
 *   Gallery: a valid sharp `remoteUrl` is never re-fetched on open (0 download, 0 stat) on all 4 channels, `needsFullMedia`
 *     ignores `thumbnailUrl === remoteUrl`, the slide key is stable (`img.key`, no `src`), the old double fade
 *     (opacity 0 + 350 ms timer) is gone, motion is 150 ms, and the decode box stays <= 1440x1080 and constant.
 *   Paste: X11/Wayland screenshot tools give an EMPTY PasteEvent -> `onPasteImage`; text/HTML/files never read the clipboard image.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import { GALLERY_MAX_DECODE_HEIGHT, GALLERY_MAX_DECODE_WIDTH, GALLERY_STAGE_SETTLE_MS } from "./components/conversation/ImageGalleryModal";
import { routeComposerPaste } from "./components/conversation/ComposerBox";
import { collectGalleryImages, type GalleryImageItem } from "./stores/conversationAdv";
import srcGallery from "./components/conversation/ImageGalleryModal.tsx?url";
import srcConversationScreen from "./screens/ConversationScreen.tsx?url";
import srcMediaSpool from "./stores/mediaSpool.ts?url";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Issue451Rig {
  sys: FakeSystem;
  openedUrls: Array<{ program: string; args: string[] }>;
  inboxRows: Array<Record<string, unknown>>;
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  pinsByConv: Record<number, Array<Record<string, unknown>>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  /** Every attachment id the app asked the engine to download (proves who loads the full-size file, and when). */
  downloadCalls: number[];
  /** Every file path the app stat-ed to resolve a full-size image (a `localPath` load never calls the engine). */
  loadedPaths: string[];
}

function createRig(seedDir = `/tmp/rs-mol-451-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue451Rig {
  const sys = fakeSystem("linux");
  sys.dataDir = seedDir;
  const downloadCalls: number[] = [];
  const loadedPaths: string[] = [];
  const origLstat = sys.deps.fs.lstat.bind(sys.deps.fs);
  sys.deps.fs.lstat = async (path: string) => {
    loadedPaths.push(path);
    return origLstat(path);
  };
  return {
    sys,
    openedUrls: [],
    inboxRows: [],
    timelinePagesByConv: {},
    pinsByConv: {},
    groupMembersByConv: {},
    attachmentDownloads: new Proxy({} as Issue451Rig["attachmentDownloads"], {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) downloadCalls.push(Number(prop));
        return Reflect.get(target, prop, receiver);
      },
    }),
    downloadCalls,
    loadedPaths,
  };
}

async function openIssue451App(
  rig: Issue451Rig,
  colorScheme: "light" | "dark" = "light",
  desktop = false,
): Promise<App> {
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
          hardware: { hardware_id: "HWID-451", hostname: "test", os_info: "linux" },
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

  const app = await open("./harness/MolArea5App.tsx", { modules, colorScheme, ...(desktop ? { platform: "linux" } : {}) } as OpenOptions);
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-list", { timeout: 10_000 });
  return app;
}

// =============================================================================
// Shared seed: one Zalo conversation holding `n` photos
// =============================================================================

interface AlbumOptions {
  /** `thumbnailUrl` of each photo (default none). */
  thumbnailUrl?: string;
  /** `remoteUrl` of each photo (default a decodable PNG). `null` = no remote URL at all. */
  remoteUrl?: string | null;
  /** Give each photo a spooled `localPath` (the full-size file the engine can hand back). */
  withLocalPath?: boolean;
  /** Channel of the conversation (default zalo). */
  channel?: "zalo" | "whatsapp" | "messenger" | "email";
  /** One message per photo, 10 minutes apart (no collage coalescing), instead of one album message. */
  perMessage?: boolean;
}

function seedAlbum(rig: Issue451Rig, n: number, opts: AlbumOptions = {}, convId = 7401): void {
  const channel = opts.channel ?? "zalo";
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  const photos = [];
  for (let i = 1; i <= n; i += 1) {
    const aid = 4000 + i;
    const p = `${spool}/album451-${i}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `album451-${i}.png`, mimeType: "image/png", localPath: p };
    const att: Record<string, unknown> = { id: aid, mediaType: "image", mimeType: "image/png", fileName: `album451-${i}.png` };
    const remote = opts.remoteUrl === undefined ? TINY_PNG : opts.remoteUrl;
    if (remote !== null) att.remoteUrl = remote;
    if (opts.thumbnailUrl) att.thumbnailUrl = opts.thumbnailUrl;
    if (opts.withLocalPath) att.localPath = p;
    photos.push(att);
  }
  rig.inboxRows = [
    {
      key: `conversation:${convId}`,
      kind: "group",
      conversationId: convId,
      title: "Album 451",
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-17T01:00:00Z",
      unreadCount: 0,
      channels: [{ channel, messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: convId, channelAccountId: 1, channel, conversationKind: "group" }],
    },
  ];
  rig.timelinePagesByConv[convId] = [
    opts.perMessage
      ? photos.map((ph, i) => ({
          id: convId * 100 + i,
          conversationId: convId,
          channel,
          direction: "inbound",
          senderDisplayName: "An",
          contentType: "image",
          textContent: `Ảnh số ${i + 1}`,
          occurredAt: new Date(Date.UTC(2026, 11, 17, 1, i * 10)).toISOString(),
          status: "received",
          attachments: [ph],
        }))
      : [
          {
            id: convId * 10,
            conversationId: convId,
            channel,
            direction: "inbound",
            senderDisplayName: "An",
            contentType: "image",
            textContent: `${n} ảnh`,
            occurredAt: "2026-12-17T01:00:00Z",
            status: "received",
            attachments: photos,
          },
        ],
  ];
}

async function openConversation(app: App, convId = 7401): Promise<void> {
  await app.press(`id:inbox-conversation:${convId}`);
  await app.waitFor("id:msg-img-4001", { timeout: 6000 });
}

async function openAlbum(app: App, convId = 7401): Promise<void> {
  await openConversation(app, convId);
  await app.press("id:msg-img-4001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
}

const item = (over: Partial<GalleryImageItem> & { attachmentId: number }): GalleryImageItem => ({
  key: `k-${over.attachmentId}`,
  messageId: 1,
  src: "",
  localPath: null,
  remoteUrl: null,
  fileName: "x.jpg",
  caption: null,
  timestamp: "2026-12-17T01:00:00Z",
  ...over,
});

// =============================================================================
// 1. Pure helpers

// =============================================================================
// 1. Unit: needsFullMedia / routeComposerPaste
// =============================================================================

const msg = (attachments: Array<Record<string, unknown>>, channel = "zalo") =>
  [{
    id: 1,
    conversationId: 1,
    channel,
    direction: "inbound",
    contentType: "image",
    textContent: "",
    occurredAt: "2026-12-17T01:00:00Z",
    status: "received",
    attachments,
  }] as never;
const base = { mediaType: "image", mimeType: "image/png", fileName: "a.png" };
const SAME = "https://cdn.example/same.jpg";
const THUMB = "https://cdn.example/t.jpg";
const FULL = "https://cdn.example/f.jpg";

test("RS #451 (unit): a valid remoteUrl never needs a full-size load, even when thumbnailUrl === remoteUrl", () => {
  const [same] = collectGalleryImages(msg([{ ...base, id: 1, remoteUrl: SAME, thumbnailUrl: SAME, localPath: "/x/1.png" }]), {});
  expect(same.src).toBe(SAME);
  expect(same.needsFullMedia).toBe(false);
  expect(same.remoteUrl).toBe(SAME);
  const [diff] = collectGalleryImages(msg([{ ...base, id: 2, remoteUrl: FULL, thumbnailUrl: THUMB, localPath: "/x/2.png" }]), {});
  expect(diff.src).toBe(FULL);
  expect(diff.needsFullMedia).toBe(false);
  const [cached] = collectGalleryImages(msg([{ ...base, id: 3, thumbnailUrl: THUMB, localPath: "/x/3.png" }]), {
    3: { dataUrl: "file:///x/3.png", mimeType: "image/png", localPath: "/x/3.png" } as never,
  });
  expect(cached.src).toBe("file:///x/3.png");
  expect(cached.needsFullMedia).toBe(false);
});

test("RS #451 (unit): a thumbnail-only photo with a spooled file still upgrades; an unsafe remoteUrl is dropped", () => {
  const [thumbOnly] = collectGalleryImages(msg([{ ...base, id: 4, thumbnailUrl: THUMB, localPath: "/x/4.png" }]), {});
  expect(thumbOnly.src).toBe(THUMB);
  expect(thumbOnly.needsFullMedia).toBe(true);
  const [bare] = collectGalleryImages(msg([{ ...base, id: 5, localPath: "/x/5.png" }]), {});
  expect(bare.src).toBe("");
  expect(bare.needsFullMedia).toBe(true);
  const [unsafe] = collectGalleryImages(msg([{ ...base, id: 6, remoteUrl: "javascript:alert(1)", thumbnailUrl: THUMB, localPath: "/x/6.png" }]), {});
  expect(unsafe.remoteUrl).toBeNull();
  expect(unsafe.needsFullMedia).toBe(true);
});

test("RS #451 (unit): item keys are stable per message+attachment and do not depend on src", () => {
  const [a] = collectGalleryImages(msg([{ ...base, id: 7, thumbnailUrl: THUMB, localPath: "/x/7.png" }]), {});
  const [b] = collectGalleryImages(msg([{ ...base, id: 7, thumbnailUrl: THUMB, localPath: "/x/7.png" }]), {
    7: { dataUrl: "file:///x/7.png", mimeType: "image/png", localPath: "/x/7.png" } as never,
  });
  expect(a.src).not.toBe(b.src);
  expect(a.key).toBe(b.key);
});

const emptyPaste = { text: "", html: "", files: [], tooLarge: [], uris: [] } as never;

test("RS #451 (unit): an EMPTY paste (X11/Wayland screenshot tools) reads the clipboard image; files go to onPasteFiles", () => {
  const calls: string[] = [];
  const onFiles = () => calls.push("files");
  const onImage = () => calls.push("image");
  routeComposerPaste(emptyPaste, onFiles, onImage);
  expect(calls).toEqual(["image"]);
  calls.length = 0;
  routeComposerPaste({ ...(emptyPaste as object), files: [{ name: "a.png" }] } as never, onFiles, onImage);
  expect(calls).toEqual(["files"]);
  calls.length = 0;
  routeComposerPaste({ ...(emptyPaste as object), uris: ["file:///a.png"] } as never, onFiles, onImage);
  expect(calls).toEqual(["files"]);
  calls.length = 0;
  routeComposerPaste({ ...(emptyPaste as object), tooLarge: [{ name: "big.mp4", type: "video/mp4", size: 99 }] } as never, onFiles, onImage);
  expect(calls).toEqual(["files"]);
  // No handler wired: never throws.
  routeComposerPaste(emptyPaste, undefined, undefined);
});

test("RS #451 (unit): plain text or HTML paste never calls onPasteImage (the input keeps it)", () => {
  const calls: string[] = [];
  routeComposerPaste({ ...(emptyPaste as object), text: "xin chào" } as never, () => calls.push("files"), () => calls.push("image"));
  routeComposerPaste({ ...(emptyPaste as object), html: "<b>x</b>" } as never, () => calls.push("files"), () => calls.push("image"));
  routeComposerPaste({ ...(emptyPaste as object), text: "a", html: "<i>a</i>" } as never, () => calls.push("files"), () => calls.push("image"));
  expect(calls).toEqual([]);
});

// =============================================================================
// 2. Static guard on the sources that carried the jitter
// =============================================================================

async function textOf(url: string): Promise<string> {
  const res = await fetch(url);
  expect(res.ok).toBe(true);
  return res.text();
}

test("RS #451 (static): no double fade, stable <Each key>, 150 ms motion, one settled stage layout in ImageGalleryModal", async () => {
  const s = await textOf(srcGallery);
  expect(s).not.toContain("imageShown");
  expect(s).not.toMatch(/setTimeout\([^)]*350/);
  expect(s).not.toMatch(/opacity:\s*imageShown|opacity:\s*0\b/);
  expect(s).toContain("key={(img) => img.key}");
  expect(s).not.toMatch(/key=\{\(img\)\s*=>[^}]*img\.src/);
  expect(s).toContain("duration-150");
  expect(s).not.toMatch(/duration-(2[0-9]{2}|[3-9][0-9]{2}|[0-9]{4,})/);
  expect(s).toContain("fadeDuration={0}");
  expect(GALLERY_STAGE_SETTLE_MS).toBeGreaterThan(0);
  expect(GALLERY_STAGE_SETTLE_MS).toBeLessThanOrEqual(200);
  expect(GALLERY_MAX_DECODE_WIDTH).toBe(1440);
  expect(GALLERY_MAX_DECODE_HEIGHT).toBe(1080);
});

test("RS #451 (static): openGallery loads the full copy only when the target needs it; the paste pre-warm is wired; 0 fetch( outside tests", async () => {
  const c = await textOf(srcConversationScreen);
  expect(c).toMatch(/target\.src === ""\s*\|\|\s*target\.needsFullMedia/);
  expect(c).toContain("mediaCache.touch");
  const m = await textOf(srcMediaSpool);
  expect(m).toContain("ensureWorkerReady");
  expect(m).not.toMatch(/\bfetch\(/);
  expect(c).not.toMatch(/\bfetch\(/);
});

// =============================================================================
// 3. Headless E2E, 4 channels: opening a sharp-remote photo loads nothing extra
// =============================================================================

for (const channel of ["zalo", "whatsapp", "messenger", "email"] as const) {
  test(`RS #451 (E2E ${channel}): first open of a photo with a sharp remoteUrl = 0 download, 0 stat, one stable fixed-size image`, async () => {
    const rig = createRig();
    seedAlbum(rig, 3, { channel, withLocalPath: true, thumbnailUrl: TINY_PNG });
    const app = await openIssue451App(rig, "light");
    await openConversation(app);
    await app.press("id:msg-img-4002");
    await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
    await app.waitFor("id:gallery-active-image", { timeout: 4000 });
    await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 4000 });
    // Let the stage settle (first layout + GTK double layout) and any stray background load show up.
    await new Promise((r) => setTimeout(r, GALLERY_STAGE_SETTLE_MS * 3 + 250));
    expect(rig.downloadCalls).toEqual([]);
    expect(rig.loadedPaths.filter((p) => p.includes("album451-"))).toEqual([]);
    const box0 = app.layout("id:gallery-active-image");
    expect(box0).not.toBeNull();
    expect(box0!.width).toBeLessThanOrEqual(GALLERY_MAX_DECODE_WIDTH + 0.5);
    expect(box0!.height).toBeLessThanOrEqual(GALLERY_MAX_DECODE_HEIGHT + 0.5);
    // The image never leaves the screen and never changes box while idle on the first slide.
    for (let i = 0; i < 5; i += 1) {
      await new Promise((r) => setTimeout(r, 60));
      expect(app.shows("id:gallery-active-image")).toBe(true);
      const b = app.layout("id:gallery-active-image");
      expect(b !== null && Math.abs(b.width - box0!.width) < 0.5 && Math.abs(b.height - box0!.height) < 0.5).toBe(true);
    }
  });
}

test("RS #451 (E2E): a thumbnail-only photo upgrades to its sharp copy once, without the image disappearing or changing its box", async () => {
  const rig = createRig();
  seedAlbum(rig, 2, { thumbnailUrl: TINY_PNG, remoteUrl: null, withLocalPath: true });
  const app = await openIssue451App(rig, "light");
  await openConversation(app);
  await app.press("id:msg-img-4001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  let first: { width: number; height: number } | null = null;
  const t0 = Date.now();
  let loaded = false;
  while (Date.now() - t0 < 3000) {
    expect(app.shows("id:gallery-active-image")).toBe(true);
    const b = app.layout("id:gallery-active-image");
    if (b !== null && first === null && b.width > 0) first = { width: b.width, height: b.height };
    if (first !== null && b !== null) {
      expect(Math.abs(b.width - first.width) < 0.5 && Math.abs(b.height - first.height) < 0.5).toBe(true);
    }
    if (rig.loadedPaths.some((p) => p.includes("album451-1.png"))) loaded = true;
    if (loaded && Date.now() - t0 > 600) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  expect(loaded).toBe(true);
  expect(rig.loadedPaths.filter((p) => p.includes("album451-2.png"))).toEqual([]);
  expect(first).not.toBeNull();
  expect(first!.width).toBeLessThanOrEqual(GALLERY_MAX_DECODE_WIDTH + 0.5);
  expect(first!.height).toBeLessThanOrEqual(GALLERY_MAX_DECODE_HEIGHT + 0.5);
});
