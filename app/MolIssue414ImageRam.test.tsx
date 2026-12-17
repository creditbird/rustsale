/**
 * RS-V4 #414 (Mũi 1 + Mũi 2): deep RAM optimisation of the image paths, headless NSH E2E + unit.
 *   Mũi 1 (`ImageGalleryModal.tsx`): the active `<Image>` has ONE fixed decode box (<= 1440x1080) that never changes on
 *     load / zoom / rotate (zoom + rotate-fit run on the GPU through `gallery-zoom-layer`), the dialog content is
 *     unmounted on close, the filmstrip mounts thumbnails only within +-8 of the active slide, and only the viewed slide is
 *     preloaded.
 *   Mũi 2: `MAX_RESOLVED_MEDIA = 8`, bubble previews use `thumbnailUrl` first (no full-size load), the lightbox loads the
 *     sharp copy.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import {
  computeContainBox,
  computeRotateFitScale,
  GALLERY_MAX_DECODE_HEIGHT,
  GALLERY_MAX_DECODE_WIDTH,
  GALLERY_THUMB_WINDOW,
  galleryPreloadTargets,
  isPressOutsidePaintedImage,
  thumbSrcOf,
} from "./components/conversation/ImageGalleryModal";
import { collectGalleryImages, type GalleryImageItem } from "./stores/conversationAdv";
import { MAX_GALLERY_RESOLVED_MEDIA, MAX_RESOLVED_MEDIA } from "./stores/mediaSpool";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Issue414Rig {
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

function createRig(seedDir = `/tmp/rs-mol-414-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue414Rig {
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
    attachmentDownloads: new Proxy({} as Issue414Rig["attachmentDownloads"], {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) downloadCalls.push(Number(prop));
        return Reflect.get(target, prop, receiver);
      },
    }),
    downloadCalls,
    loadedPaths,
  };
}

async function openIssue414App(
  rig: Issue414Rig,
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
          hardware: { hardware_id: "HWID-414", hostname: "test", os_info: "linux" },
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
  /** One message per photo, 10 minutes apart (no collage coalescing), instead of one album message. */
  perMessage?: boolean;
}

function seedAlbum(rig: Issue414Rig, n: number, opts: AlbumOptions = {}, convId = 7401): void {
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  const photos = [];
  for (let i = 1; i <= n; i += 1) {
    const aid = 4000 + i;
    const p = `${spool}/album414-${i}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `album414-${i}.png`, mimeType: "image/png", localPath: p };
    const att: Record<string, unknown> = { id: aid, mediaType: "image", mimeType: "image/png", fileName: `album414-${i}.png` };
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
      title: "Album 414",
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-17T01:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: convId, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];
  rig.timelinePagesByConv[convId] = [
    opts.perMessage
      ? photos.map((ph, i) => ({
          id: convId * 100 + i,
          conversationId: convId,
          channel: "zalo",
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
            channel: "zalo",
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

test("RS-V4 #414 (unit): decode-box constants, LRU cap 8 and the rotate-fit scale", () => {
  expect(GALLERY_MAX_DECODE_WIDTH).toBe(1440);
  expect(GALLERY_MAX_DECODE_HEIGHT).toBe(1080);
  expect(GALLERY_THUMB_WINDOW).toBe(8);
  expect(MAX_RESOLVED_MEDIA).toBe(8);
  expect(MAX_GALLERY_RESOLVED_MEDIA).toBe(2);

  // 0 / 180 degrees never need a correction.
  expect(computeRotateFitScale({ width: 2000, height: 1000 }, 1000, 700, 1000, 700, 0)).toBe(1);
  expect(computeRotateFitScale({ width: 2000, height: 1000 }, 1000, 700, 1000, 700, 180)).toBe(1);
  // 2:1 photo painted 1000x500; turned 90 degrees it must fit 1000x700 by its 500 side vs 700 and 1000 side vs 1000 -> 1.
  // painted.height(500) -> fitW/500 = 2, painted.width(1000) -> fitH/1000 = 0.7 -> min = 0.7
  expect(Math.abs(computeRotateFitScale({ width: 2000, height: 1000 }, 1000, 700, 1000, 700, 90) - 0.7)).toBeLessThan(1e-6);
  expect(Math.abs(computeRotateFitScale({ width: 2000, height: 1000 }, 1000, 700, 1000, 700, 270) - 0.7)).toBeLessThan(1e-6);
  // A tall photo turned 90 degrees becomes wide: it may scale UP but never to a bitmap re-decode (pure GPU scale).
  const tall = computeRotateFitScale({ width: 1000, height: 2000 }, 1000, 700, 1000, 700, 90);
  expect(tall).toBeGreaterThan(0);
  expect(Number.isFinite(tall)).toBe(true);
  // Unknown natural size -> no correction.
  expect(computeRotateFitScale(null, 1000, 700, 1000, 700, 90)).toBeGreaterThan(0);

  // The painted (contain) box inside the fixed decode box keeps the photo ratio.
  expect(computeContainBox({ width: 4000, height: 3000 }, 1440, 1080, 0)).toEqual({ width: 1440, height: 1080 });
});

test("RS-V4 #414 (unit): galleryPreloadTargets loads only the viewed slide, and only when it has no sharp copy", () => {
  const list = [
    item({ attachmentId: 10, src: "" }),
    item({ attachmentId: 11, src: "" }),
    item({ attachmentId: 12, src: "data:image/png;base64,AAAA" }),
    item({ attachmentId: 13, src: "https://x/thumb.jpg", thumbnailSrc: "https://x/thumb.jpg", needsFullMedia: true }),
    item({ attachmentId: 0, src: "" }),
  ];
  expect(galleryPreloadTargets(list, 0)).toEqual([10]); // no neighbour (11) any more
  expect(galleryPreloadTargets(list, 1)).toEqual([11]);
  expect(galleryPreloadTargets(list, 2)).toEqual([]);
  expect(galleryPreloadTargets(list, 3)).toEqual([13]); // only a thumbnail so far -> fetch the sharp copy
  expect(galleryPreloadTargets(list, 4)).toEqual([]); // invalid id
  expect(galleryPreloadTargets([], 0)).toEqual([]);
});

test("RS-V4 #414 (unit): collectGalleryImages orders src (cached > remote > thumbnail), exposes thumbnailSrc/needsFullMedia", () => {
  const msg = (attachments: Array<Record<string, unknown>>) =>
    [{
      id: 1,
      conversationId: 1,
      channel: "zalo",
      direction: "inbound",
      contentType: "image",
      textContent: "",
      occurredAt: "2026-12-17T01:00:00Z",
      status: "received",
      attachments,
    }] as never;
  const base = { mediaType: "image", mimeType: "image/png", fileName: "a.png" };
  const THUMB = "https://cdn.example/t.jpg";
  const FULL = "https://cdn.example/f.jpg";

  const [cachedItem] = collectGalleryImages(
    msg([{ ...base, id: 1, remoteUrl: FULL, thumbnailUrl: THUMB, localPath: "/x/1.png" }]),
    { 1: { dataUrl: "file:///x/1.png", mimeType: "image/png", localPath: "/x/1.png" } as never },
  );
  expect(cachedItem.src).toBe("file:///x/1.png");
  expect(cachedItem.thumbnailSrc).toBe(THUMB);
  expect(cachedItem.needsFullMedia).toBe(false);

  const [remoteItem] = collectGalleryImages(msg([{ ...base, id: 2, remoteUrl: FULL, thumbnailUrl: THUMB }]), {});
  expect(remoteItem.src).toBe(FULL);
  expect(remoteItem.thumbnailSrc).toBe(THUMB);
  expect(remoteItem.needsFullMedia).toBe(false);

  const [thumbOnly] = collectGalleryImages(msg([{ ...base, id: 3, thumbnailUrl: THUMB, localPath: "/x/3.png" }]), {});
  expect(thumbOnly.src).toBe(THUMB);
  expect(thumbOnly.needsFullMedia).toBe(true); // has a spooled file but only the thumbnail on screen

  const [thumbNoFile] = collectGalleryImages(msg([{ ...base, id: 4, thumbnailUrl: THUMB }]), {});
  expect(thumbNoFile.src).toBe(THUMB);
  expect(thumbNoFile.needsFullMedia).toBe(false); // nothing better to load

  const [bare] = collectGalleryImages(msg([{ ...base, id: 5, localPath: "/x/5.png" }]), {});
  expect(bare.src).toBe("");
  expect(bare.thumbnailSrc).toBeNull();
  expect(bare.needsFullMedia).toBe(true);

  // Unsafe schemes never become a thumbnail.
  const [unsafe] = collectGalleryImages(msg([{ ...base, id: 6, thumbnailUrl: "javascript:alert(1)" }]), {});
  expect(unsafe.thumbnailSrc).toBeNull();
  expect(unsafe.src).toBe("");

  // Filmstrip thumb prefers the small copy, falls back to src.
  expect(thumbSrcOf(item({ attachmentId: 1, src: FULL, thumbnailSrc: THUMB }))).toBe(THUMB);
  expect(thumbSrcOf(item({ attachmentId: 1, src: FULL, thumbnailSrc: null }))).toBe(FULL);
  expect(thumbSrcOf(item({ attachmentId: 1, src: FULL, thumbnailSrc: "" }))).toBe(FULL);
});

// =============================================================================
// 2. Headless E2E: fixed decode box, GPU zoom/rotate, unmount on close
// =============================================================================

test("RS-V4 #414 (Mũi 1 E2E): the active <Image> box never changes on load / zoom 50..500% / rotate; closing unmounts the stage", async () => {
  const rig = createRig();
  seedAlbum(rig, 4);
  const app = await openIssue414App(rig, "light");
  await openAlbum(app);

  // Wait until onLoad has fired (natural size known) -> the counter / zoom label are live.
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 4000 });
  const box0 = app.layout("id:gallery-active-image");
  expect(box0).not.toBeNull();
  expect(box0!.width).toBeLessThanOrEqual(GALLERY_MAX_DECODE_WIDTH + 0.5);
  expect(box0!.height).toBeLessThanOrEqual(GALLERY_MAX_DECODE_HEIGHT + 0.5);
  const sameBox = () => {
    const b = app.layout("id:gallery-active-image");
    return b !== null && Math.abs(b.width - box0!.width) < 0.5 && Math.abs(b.height - box0!.height) < 0.5;
  };
  expect(sameBox()).toBe(true);

  // The zoom layer carries the zoom as a GPU scale; its a11y value mirrors it.
  expect(app.accessibility("id:gallery-zoom-layer")?.value).toBe("1");

  // Zoom out to 50%.
  for (let i = 0; i < 6 && app.enabled("id:gallery-zoom-out"); i += 1) {
    await app.press("id:gallery-zoom-out");
    expect(sameBox()).toBe(true);
  }
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "0.5", { timeout: 3000 });
  expect(sameBox()).toBe(true);

  // Zoom in to 500%.
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "1", { timeout: 3000 });
  for (let i = 0; i < 24 && app.enabled("id:gallery-zoom-in"); i += 1) {
    await app.press("id:gallery-zoom-in");
    expect(sameBox()).toBe(true);
  }
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "5", { timeout: 3000 });
  expect(sameBox()).toBe(true);
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "1", { timeout: 3000 });

  // Rotate 90 / 180 / 270: bitmap box untouched (the rotate-fit scale lives on the zoom layer).
  for (const deg of ["90", "180", "270"]) {
    await app.keyboard.press("r");
    await app.waitUntil(() => app.accessibility("id:gallery-rotate-layer")?.value === deg, { timeout: 3000 });
    expect(sameBox()).toBe(true);
  }
  await app.keyboard.press("r");
  await app.waitUntil(() => (app.accessibility("id:gallery-rotate-layer")?.value ?? "0") === "0" || app.accessibility("id:gallery-rotate-layer")?.value === "360", { timeout: 3000 });
  expect(sameBox()).toBe(true);

  // Moving to the next slide keeps the same fixed box too.
  await app.keyboard.press("right");
  await app.waitUntil(() => has(app, "2 / 4"), { timeout: 3000 });
  expect(sameBox()).toBe(true);

  // Close -> the whole dialog content (stage, bitmaps, filmstrip) is unmounted.
  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
  expect(app.shows("id:gallery-active-image")).toBe(false);
  expect(app.shows("id:gallery-pan-stage")).toBe(false);
  expect(app.count("id:gallery-thumb-0")).toBe(0);

  // Re-open: fresh stage, fresh state, still the same fixed box.
  await app.press("id:msg-img-4001");
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(app.accessibility("id:gallery-zoom-layer")?.value).toBe("1");
  expect(has(app, "1 / 4")).toBe(true);
});

test("RS-V4 #414 (unit): a press outside the painted contain rect (letterbox) at <= 100% counts as an outside click", () => {
  const nat = { width: 1000, height: 500 };
  const painted = { width: 1000, height: 500 }; // 2:1 photo in a 1000x700 decode box -> 100px letterbox top and bottom
  const out = (pos: { x: number; y: number } | undefined, z = 1, n: typeof nat | null = nat) =>
    isPressOutsidePaintedImage(pos, n, z, 1000, 700, painted);
  expect(out({ x: 500, y: 350 })).toBe(false); // centre of the photo
  expect(out({ x: 2, y: 2 })).toBe(true); // top letterbox
  expect(out({ x: 500, y: 690 })).toBe(true); // bottom letterbox
  expect(out({ x: 500, y: 100 })).toBe(false); // exactly on the photo edge
  expect(out({ x: 500, y: 99 })).toBe(true);
  expect(out({ x: 500, y: 600 })).toBe(false); // exactly on the bottom edge
  expect(out({ x: 500, y: 601 })).toBe(true);
  // Never an outside click when: zoomed in, natural size unknown, or the press has no local position.
  expect(out({ x: 2, y: 2 }, 2)).toBe(false);
  expect(out({ x: 2, y: 2 }, 1, null)).toBe(false);
  expect(out(undefined)).toBe(false);
  expect(out({ x: Number.NaN, y: 2 })).toBe(false);
  // Zoom out (50%) still closes from the letterbox.
  expect(out({ x: 2, y: 2 }, 0.5)).toBe(true);
});

test("RS-V4 #414 (Mũi 1 E2E): click on the photo toggles 100/200% and never closes the lightbox", async () => {
  const rig = createRig();
  seedAlbum(rig, 3);
  const app = await openIssue414App(rig, "light");
  await openAlbum(app);
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 4000 });

  await app.press("id:gallery-active-image");
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "2", { timeout: 3000 });
  expect(app.shows("id:image-gallery-modal")).toBe(true);
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => app.accessibility("id:gallery-zoom-layer")?.value === "1", { timeout: 3000 });
  expect(app.shows("id:image-gallery-modal")).toBe(true);

  // The empty dark stage still closes (and the box was never touched by any of it).
  await app.press("id:gallery-pan-stage", { position: { x: 8, y: 8 } });
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
});

// =============================================================================
// 3. Headless E2E: filmstrip windowing +-8 (25 photos)
// =============================================================================

test("RS-V4 #414 (Mũi 1 E2E): filmstrip mounts <Image> only within +-8 of the active slide; buttons outside keep their testID and jump", async () => {
  const rig = createRig();
  const N = 25;
  seedAlbum(rig, N);
  const app = await openIssue414App(rig, "light");
  await openAlbum(app);
  await app.waitUntil(() => has(app, `1 / ${N}`), { timeout: 4000 });

  const mountedThumbs = () => {
    const out: number[] = [];
    for (let i = 0; i < N; i += 1) if (app.count(`id:gallery-thumb-img-${i}`) > 0) out.push(i);
    return out;
  };
  const placeholders = () => {
    const out: number[] = [];
    for (let i = 0; i < N; i += 1) if (app.count(`id:gallery-thumb-ph-${i}`) > 0) out.push(i);
    return out;
  };

  // Active = 0 -> images 0..8 mounted, 9..24 are placeholders; every button exists.
  expect(mountedThumbs()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  expect(placeholders()).toEqual(Array.from({ length: N - 9 }, (_, k) => k + 9));
  for (let i = 0; i < N; i += 1) expect(app.count(`id:gallery-thumb-${i}`)).toBe(1);
  // Button geometry is unchanged by the windowing (52x52).
  const b0 = app.layout("id:gallery-thumb-0");
  const b20 = app.layout("id:gallery-thumb-20");
  expect(b0).not.toBeNull();
  expect(b20).not.toBeNull();
  expect(Math.round(b0!.width)).toBe(Math.round(b20!.width));
  expect(Math.round(b0!.height)).toBe(Math.round(b20!.height));

  // Jump to slide 20 through a placeholder-backed button: window slides to 12..24.
  await app.press("id:gallery-thumb-20");
  await app.waitUntil(() => has(app, `21 / ${N}`), { timeout: 3000 });
  await app.waitUntil(() => mountedThumbs().join(",") === "12,13,14,15,16,17,18,19,20,21,22,23,24", { timeout: 3000 });
  expect(app.count("id:gallery-thumb-img-3")).toBe(0);
  expect(app.count("id:gallery-thumb-ph-3")).toBe(1);
  // The mounted count is bounded by 2*window+1 whatever the album size.
  expect(mountedThumbs().length).toBeLessThanOrEqual(2 * GALLERY_THUMB_WINDOW + 1);

  // Middle of the strip: exactly 17 mounted.
  await app.press("id:gallery-thumb-12");
  await app.waitUntil(() => has(app, `13 / ${N}`), { timeout: 3000 });
  await app.waitUntil(() => mountedThumbs().length === 2 * GALLERY_THUMB_WINDOW + 1, { timeout: 3000 });
  expect(mountedThumbs()[0]).toBe(4);
  expect(mountedThumbs()[16]).toBe(20);
});

// =============================================================================
// 4. Headless E2E: bubble previews use the thumbnail (Mũi 2)
// =============================================================================

test("RS-V4 #414 (Mũi 2 E2E): a bubble with a valid thumbnailUrl never loads the full-size file; the lightbox loads only the viewed sharp copy", async () => {
  const rig = createRig();
  seedAlbum(rig, 3, { thumbnailUrl: TINY_PNG, remoteUrl: null, withLocalPath: true });
  const app = await openIssue414App(rig, "light");
  await openConversation(app);

  // Thumbnails are on screen, and nothing resolved a full-size file (no stat, no engine download).
  for (const id of [4001, 4002, 4003]) expect(app.shows(`id:msg-img-${id}`)).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  const fullLoads = () => rig.loadedPaths.filter((p) => p.includes("album414-"));
  expect(fullLoads()).toEqual([]);
  expect(rig.downloadCalls).toEqual([]);

  // Opening the lightbox fetches the viewed slide's sharp copy and NOT the neighbours.
  await app.press("id:msg-img-4002");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitUntil(() => fullLoads().some((p) => p.includes("album414-2.png")), { timeout: 4000 });
  expect(fullLoads().some((p) => p.includes("album414-1.png") || p.includes("album414-3.png"))).toBe(false);

  // Next slide -> its sharp copy is fetched on demand, one at a time; slide 1 is still untouched.
  await app.keyboard.press("right");
  await app.waitUntil(() => fullLoads().some((p) => p.includes("album414-3.png")), { timeout: 4000 });
  expect(fullLoads().some((p) => p.includes("album414-1.png"))).toBe(false);
});

test("RS-V4 #414 (Mũi 2 E2E): an undecodable thumbnail never leaves the bubble on an error tile (fallback to the full-size file)", async () => {
  const rig = createRig();
  // A data:image URL that is not a decodable image -> thumbnail onError -> fallback to the spooled file.
  seedAlbum(rig, 2, { thumbnailUrl: "data:image/png;base64,AAAA", remoteUrl: null, withLocalPath: true });
  const app = await openIssue414App(rig, "light");
  await openConversation(app);
  await new Promise((r) => setTimeout(r, 500));
  const fullLoads = rig.loadedPaths.filter((p) => p.includes("album414-"));
  // Either the headless decoder reported the error (full-size loaded) or it accepted the bytes (nothing loaded):
  // in both cases the bubble must not be stuck on an error tile.
  expect(app.shows("id:msg-img-error-4001")).toBe(false);
  expect(app.shows("id:msg-img-4001") || fullLoads.length > 0).toBe(true);
});

test("RS-V4 #414 (Mũi 2 E2E): a bubble without thumbnailUrl keeps the old path (remote preview, no regression)", async () => {
  const rig = createRig();
  seedAlbum(rig, 2);
  const app = await openIssue414App(rig, "light");
  await openConversation(app);
  expect(app.shows("id:msg-img-4001")).toBe(true);
  expect(app.shows("id:msg-img-4002")).toBe(true);
  expect(app.shows("id:msg-img-error-4001")).toBe(false);
  await app.press("id:msg-img-4001");
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(app.shows("id:image-gallery-modal")).toBe(true);
});

// =============================================================================
// 5. B1 regression: paging the lightbox must not evict the bubbles' images (Lightbox LRU-2)
// =============================================================================

test("RS-V4 #414 B1 (E2E): browsing >= 10 no-thumbnail photos in the lightbox and closing leaves 0 stuck `Đang tải ảnh…` bubbles", async () => {
  const rig = createRig();
  const N = 12;
  seedAlbum(rig, N, { remoteUrl: null, withLocalPath: true, perMessage: true });
  // The list mounts the 9 newest rows. Two tall trailing text rows keep the mounted image bubbles under the LRU-8 cap,
  // so every mounted bubble is expected to be resolved (more image rows than the cap is a different, older limit).
  for (let k = 0; k < 2; k += 1) {
    rig.timelinePagesByConv[7401][0].push({
      id: 740100 + 50 + k,
      conversationId: 7401,
      channel: "zalo",
      direction: "outbound",
      senderDisplayName: "Sales",
      contentType: "text",
      textContent: Array.from({ length: 14 }, (_, ln) => `Đã nhận ảnh ${k + 1} dòng ${ln + 1}`).join("\n"),
      occurredAt: new Date(Date.UTC(2026, 11, 17, 4, k)).toISOString(),
      status: "sent",
    });
  }
  const app = await openIssue414App(rig, "light");
  await app.press("id:inbox-conversation:7401");

  const visibleBubbles = () => {
    const ids: number[] = [];
    for (let i = 1; i <= N; i += 1) if (app.count(`id:msg-img-${4000 + i}`) > 0) ids.push(4000 + i);
    return ids;
  };
  const loadingBubbles = () => {
    const ids: number[] = [];
    for (let i = 1; i <= N; i += 1) if (app.count(`id:msg-img-loading-${4000 + i}`) > 0) ids.push(4000 + i);
    return ids;
  };

  // Every mounted bubble resolved its image through the bubble cache.
  await app.waitUntil(() => visibleBubbles().length > 0 && loadingBubbles().length === 0, { timeout: 6000 });
  const before = visibleBubbles();
  expect(before.length).toBeGreaterThan(0);
  expect(before.length).toBeLessThanOrEqual(MAX_RESOLVED_MEDIA);

  // Open on the first visible photo, then page through every slide (more than the bubble LRU and the gallery LRU).
  const first = before[0];
  await app.press(`id:msg-img-${first}`);
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  const startSlide = first - 4000;
  for (let step = 0; step < N; step += 1) {
    await app.keyboard.press("right");
    await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  }
  // Jump back to slide 1 after the 2-entry gallery cache evicted it: it must reload.
  await app.press("id:gallery-thumb-0");
  await app.waitUntil(() => has(app, `1 / ${N}`), { timeout: 3000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(startSlide).toBeGreaterThan(0);

  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });

  // The bubbles that were on screen are still there and none is stuck loading.
  await new Promise((r) => setTimeout(r, 1500));
  expect(loadingBubbles()).toEqual([]);
  const after = visibleBubbles();
  for (const id of before) expect(after.includes(id)).toBe(true);
});
