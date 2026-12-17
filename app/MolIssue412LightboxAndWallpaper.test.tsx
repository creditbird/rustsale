/**
 * RS-V4 #412: Conversation UI/UX upgrade, headless NSH E2E + unit (Daylight & Midnight):
 *   1. Fullscreen Lightbox (`ImageGalleryModal.tsx`): `Dialog presentation="fullScreen"`, contain box from the natural
 *      size, zoom 50..500%, click-to-toggle 100/200%, drag-pan (4px guard), rotate 90 degrees (`r`), OS fullscreen (`f`),
 *      click on the empty dark stage closes while click on the image / a drag never does, glass filmstrip.
 *   2. B2B wallpaper (`ChatWallpaper.tsx`) under the whole chat area (>= 30 motifs, semantic `chat-wall-*` tokens), incoming
 *      bubble `bg-menu`, date pill `bg-menu/90`, empty state card.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { Path2D } from "nsh";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import {
  BASE_HEIGHT,
  BASE_WIDTH,
  clampPanOffset,
  computeContainBox,
  GALLERY_STAGE_PADDING,
  ImageGalleryModal,
  rotationSwapsAxes,
  ZOOM_MAX,
  ZOOM_MIN,
} from "./components/conversation/ImageGalleryModal";
import {
  CHAT_WALLPAPER_MOTIFS,
  CHAT_WALLPAPER_TILE,
  paintChatWallpaper,
} from "./components/conversation/ChatWallpaper";
import { MessageBubble } from "./components/conversation/MessageBubble";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Issue412Rig {
  sys: FakeSystem;
  openedUrls: Array<{ program: string; args: string[] }>;
  inboxRows: Array<Record<string, unknown>>;
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  pinsByConv: Record<number, Array<Record<string, unknown>>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
  attachmentDownloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
}

function createRig(seedDir = `/tmp/rs-mol-412-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue412Rig {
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

async function openIssue412App(
  rig: Issue412Rig,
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
          hardware: { hardware_id: "HWID-412", hostname: "test", os_info: "linux" },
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

function seedAlbum(rig: Issue412Rig, n: number, convId = 7401): void {
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  const photos = [];
  for (let i = 1; i <= n; i += 1) {
    const aid = 4000 + i;
    const p = `${spool}/album412-${i}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `album412-${i}.png`, mimeType: "image/png", localPath: p };
    photos.push({ id: aid, mediaType: "image", mimeType: "image/png", fileName: `album412-${i}.png`, remoteUrl: TINY_PNG });
  }
  rig.inboxRows = [
    {
      key: `conversation:${convId}`,
      kind: "group",
      conversationId: convId,
      title: "Album 412",
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-17T01:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: convId, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];
  rig.timelinePagesByConv[convId] = [[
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
  ]];
}

async function openAlbum(app: App, convId = 7401): Promise<void> {
  await app.press(`id:inbox-conversation:${convId}`);
  await app.waitFor("id:msg-img-4001", { timeout: 6000 });
  await app.press("id:msg-img-4001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
}

// =============================================================================
// 1. Pure helpers (Mũi 1)
// =============================================================================

test("RS-V4 #412 (unit): lightbox contract constants, contain box, rotation axes and stage-based pan clamp", () => {
  expect(ZOOM_MIN).toBe(0.5);
  expect(ZOOM_MAX).toBe(5);
  expect(BASE_WIDTH).toBe(1280);
  expect(BASE_HEIGHT).toBe(800);
  expect(GALLERY_STAGE_PADDING).toBe(24);

  // The lightbox is a fullscreen Dialog, not the old 1220px Modal.
  const src = ImageGalleryModal.toString();
  expect(src).toContain("fullScreen");
  expect(src).not.toContain("w-[1220px]");

  expect(rotationSwapsAxes(0)).toBe(false);
  expect(rotationSwapsAxes(90)).toBe(true);
  expect(rotationSwapsAxes(180)).toBe(false);
  expect(rotationSwapsAxes(270)).toBe(true);
  expect(rotationSwapsAxes(360)).toBe(false);
  expect(rotationSwapsAxes(-90)).toBe(true);

  // No natural size yet -> the fit box itself.
  expect(computeContainBox(null, 1000, 700)).toEqual({ width: 1000, height: 700 });
  // Wide 2:1 photo in a 1000x700 box -> 1000x500.
  expect(computeContainBox({ width: 2000, height: 1000 }, 1000, 700)).toEqual({ width: 1000, height: 500 });
  // A small image is scaled UP to fill the stage (fullscreen viewer, not 1:1).
  expect(computeContainBox({ width: 100, height: 50 }, 1000, 700)).toEqual({ width: 1000, height: 500 });
  // Rotated 90: axes swap, the same photo becomes a tall 350x700 box.
  expect(computeContainBox({ width: 2000, height: 1000 }, 1000, 700, 90)).toEqual({ width: 350, height: 700 });
  expect(computeContainBox({ width: 2000, height: 1000 }, 1000, 700, 180)).toEqual({ width: 1000, height: 500 });

  // Pan clamp: nothing at zoom <= 1.
  expect(clampPanOffset(500, -500, 1, 1000, 600, 1000, 500)).toEqual({ x: 0, y: 0 });
  // zoom 2: overflow = (base*zoom - stage)/2 -> x 500, y 200.
  expect(clampPanOffset(9999, -9999, 2, 1000, 600, 1000, 500)).toEqual({ x: 500, y: -200 });
  expect(clampPanOffset(40, -30, 2, 1000, 600, 1000, 500)).toEqual({ x: 40, y: -30 });
  // An image smaller than the stage on one axis cannot pan on it.
  expect(clampPanOffset(80, 80, 1.5, 1000, 900, 1000, 400)).toEqual({ x: 80, y: 0 });
  expect(clampPanOffset(Number.NaN, Number.POSITIVE_INFINITY, 3, 1000, 600, 1000, 500)).toEqual({ x: 0, y: 0 });
});

// =============================================================================
// 2. Pure helpers (Mũi 2): B2B wallpaper
// =============================================================================

test("RS-V4 #412 (unit): wallpaper has >= 30 distinct, drawable B2B motifs and paints with semantic colours only", () => {
  expect(CHAT_WALLPAPER_MOTIFS.length).toBeGreaterThanOrEqual(30);
  const ids = new Set(CHAT_WALLPAPER_MOTIFS.map((m) => m.id));
  expect(ids.size).toBe(CHAT_WALLPAPER_MOTIFS.length);
  const groups = new Set(CHAT_WALLPAPER_MOTIFS.map((m) => m.group));
  expect(groups.has("tech")).toBe(true);
  expect(groups.has("sales")).toBe(true);
  expect(groups.has("industry")).toBe(true);
  expect(CHAT_WALLPAPER_MOTIFS.some((m) => m.accent === true)).toBe(true);
  for (const motif of CHAT_WALLPAPER_MOTIFS) {
    expect(motif.d.trim().length).toBeGreaterThan(8);
    // Never a pet / toy motif: the owner asked for business, technology and industry only.
    expect(/pet|dog|cat|toy|teddy|bear/i.test(motif.id)).toBe(false);
    expect(() => new Path2D(motif.d)).not.toThrow();
  }

  // Paint against a recording context: one gradient + one fillRect, every motif stroked with ink or accent.
  const calls: string[] = [];
  const strokeStyles = new Set<unknown>();
  const stops: Array<[number, string]> = [];
  let currentStroke: unknown = null;
  let strokes = 0;
  const fakeCx = {
    set strokeStyle(v: unknown) { currentStroke = v; },
    get strokeStyle() { return currentStroke; },
    set fillStyle(_v: unknown) { calls.push("fillStyle"); },
    set lineWidth(_v: number) { calls.push("lineWidth"); },
    set lineCap(_v: string) { calls.push("lineCap"); },
    set lineJoin(_v: string) { calls.push("lineJoin"); },
    createLinearGradient: () => ({ addColorStop: (o: number, c: string) => stops.push([o, c]) }),
    fillRect: (x: number, y: number, w: number, h: number) => calls.push(`fillRect:${x},${y},${w},${h}`),
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    translate: () => undefined,
    rotate: () => undefined,
    scale: () => undefined,
    stroke: () => { strokes += 1; strokeStyles.add(currentStroke); },
  };
  const colors = { start: "S", mid: "M", end: "E", ink: "INK", accent: "ACC" };
  const drawn = paintChatWallpaper(fakeCx as never, 1280, 800, colors);
  expect(drawn).toBeGreaterThan(40);
  expect(strokes).toBe(drawn);
  expect(calls.filter((c) => c.startsWith("fillRect"))).toEqual(["fillRect:0,0,1280,800"]);
  expect(stops).toEqual([[0, "S"], [0.5, "M"], [1, "E"]]);
  expect([...strokeStyles].sort()).toEqual(["ACC", "INK"]);
  expect(calls.filter((c) => c === "save").length).toBe(calls.filter((c) => c === "restore").length);

  // Tile culling: a bigger viewport paints more, a tiny one paints fewer, never zero for a real area.
  const small = paintChatWallpaper(fakeCx as never, CHAT_WALLPAPER_TILE, CHAT_WALLPAPER_TILE, colors);
  const big = paintChatWallpaper(fakeCx as never, 2560, 1600, colors);
  expect(small).toBeGreaterThan(0);
  expect(big).toBeGreaterThan(drawn);

  // Incoming bubble moved to the menu surface so it reads on top of the wallpaper.
  const bubbleSrc = MessageBubble.toString();
  expect(bubbleSrc).toContain("bg-menu");
});

// =============================================================================
// 3. Headless E2E: fullscreen lightbox (Daylight & Midnight)
// =============================================================================

test("RS-V4 #412 (Mũi 1 E2E): fullscreen lightbox, rotate, zoom 50..500, click vs drag vs empty-area close (Daylight & Midnight)", async () => {
  const rig = createRig();
  seedAlbum(rig, 5);
  const app = await openIssue412App(rig, "light");
  await openAlbum(app);

  // 1. Fullscreen: the dialog covers the whole window, the stage and the image are large.
  const modalBox = app.layout("id:image-gallery-modal");
  expect(modalBox).not.toBeNull();
  expect(modalBox!.width).toBeGreaterThanOrEqual(1270);
  expect(modalBox!.height).toBeGreaterThanOrEqual(800);
  const stageBox = app.layout("id:gallery-pan-stage");
  expect(stageBox).not.toBeNull();
  expect(stageBox!.width).toBeGreaterThanOrEqual(1200);
  expect(stageBox!.height).toBeGreaterThan(560);
  const imgBox = app.layout("id:gallery-active-image");
  expect(imgBox).not.toBeNull();
  // The old small modal showed a 960x680 box; the fullscreen image is bigger on at least the vertical axis.
  expect(imgBox!.height).toBeGreaterThan(560);
  expect(imgBox!.width).toBeLessThanOrEqual(stageBox!.width - GALLERY_STAGE_PADDING + 1);
  expect(imgBox!.height).toBeLessThanOrEqual(stageBox!.height - GALLERY_STAGE_PADDING + 1);

  // 2. Toolbar contract (old testIDs kept, 3 new ones added).
  for (const id of [
    "gallery-counter",
    "gallery-toolbar",
    "gallery-zoom-in",
    "gallery-zoom-out",
    "gallery-zoom-reset",
    "gallery-rotate-btn",
    "gallery-open-btn",
    "gallery-save-btn",
    "gallery-close-btn",
    "gallery-prev-btn",
    "gallery-next-btn",
    "gallery-thumb-0",
  ]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  expect(has(app, "1 / 5")).toBe(true);
  // No desktop window under the default headless platform -> no dead OS-fullscreen button.
  expect(app.shows("id:gallery-fullscreen-btn")).toBe(false);

  // 3. Rotate by button, by key `r`; a full turn returns to 0; changing image resets it.
  expect(app.accessibility("id:gallery-rotate-layer")?.value ?? "0").toBe("0");
  await app.press("id:gallery-rotate-btn");
  await app.waitUntil(() => app.accessibility("id:gallery-rotate-layer")?.value === "90", { timeout: 3000 });
  await app.keyboard.press("r");
  await app.waitUntil(() => app.accessibility("id:gallery-rotate-layer")?.value === "180", { timeout: 3000 });
  await app.keyboard.press("r");
  await app.keyboard.press("r");
  await app.waitUntil(() => {
    const v = app.accessibility("id:gallery-rotate-layer")?.value ?? "0";
    return v === "0" || v === "360";
  }, { timeout: 3000 });
  await app.keyboard.press("r");
  await app.waitUntil(() => app.accessibility("id:gallery-rotate-layer")?.value === "90" || app.accessibility("id:gallery-rotate-layer")?.value === "450", { timeout: 3000 });
  await app.keyboard.press("right");
  await app.waitUntil(() => has(app, "2 / 5"), { timeout: 3000 });
  await app.waitUntil(() => {
    const v = app.accessibility("id:gallery-rotate-layer")?.value ?? "0";
    return v === "0";
  }, { timeout: 3000 });

  // 4. Zoom 50..500 via the buttons: out clamps at 50%, in clamps at 500%.
  for (let i = 0; i < 6 && app.enabled("id:gallery-zoom-out"); i += 1) await app.press("id:gallery-zoom-out");
  expect(app.enabled("id:gallery-zoom-out")).toBe(false);
  await app.waitUntil(() => has(app, "50%"), { timeout: 3000 });
  expect(has(app, "40%")).toBe(false);
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });
  for (let i = 0; i < 24 && app.enabled("id:gallery-zoom-in"); i += 1) await app.press("id:gallery-zoom-in");
  expect(app.enabled("id:gallery-zoom-in")).toBe(false);
  await app.waitUntil(() => has(app, "500%"), { timeout: 3000 });
  expect(has(app, "525%")).toBe(false);
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // 5. Click on the image toggles 100 <-> 200% and NEVER closes the lightbox.
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "200%"), { timeout: 3000 });
  expect(app.shows("id:image-gallery-modal")).toBe(true);
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });
  expect(app.shows("id:image-gallery-modal")).toBe(true);

  // 6. A drag-pan at 200% keeps the zoom and never closes the lightbox.
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "200%"), { timeout: 3000 });
  await app.drag("id:gallery-active-image", { x: 90, y: -60 });
  await app.waitUntil(() => {
    const [px, py] = (app.accessibility("id:gallery-pan-stage")?.value ?? "0,0").split(",").map(Number);
    return px > 0 && py < 0;
  }, { timeout: 3000 });
  expect(has(app, "200%")).toBe(true);
  expect(app.shows("id:image-gallery-modal")).toBe(true);
  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // 7. Midnight: same surface, then click the EMPTY dark stage corner -> closes (Telegram / Discord behaviour).
  await app.setColorScheme("dark");
  expect(app.shows("id:image-gallery-modal")).toBe(true);
  expect(has(app, "2 / 5")).toBe(true);
  await app.press("id:gallery-pan-stage", { position: { x: 8, y: 8 } });
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });

  // 8. Re-open: state starts fresh (100%, rotation 0), Escape closes.
  await app.press("id:msg-img-4001");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  expect(has(app, "100% · Vừa khung")).toBe(true);
  expect(app.accessibility("id:gallery-rotate-layer")?.value ?? "0").toBe("0");
  await app.keyboard.press("escape");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
});

test("RS-V4 #412 (Mũi 1 E2E): OS fullscreen toggle (f / button) restores the window mode on every close path", async () => {
  const rig = createRig();
  seedAlbum(rig, 3);
  const app = await openIssue412App(rig, "light", true);
  const winIds = app.windowIds();
  await openAlbum(app);

  expect(winIds.length).toBeGreaterThan(0);
  expect(app.shows("id:gallery-fullscreen-btn")).toBe(true);

  const win = app.window(winIds[0]);
  const before = win.state()?.mode ?? "normal";
  await app.press("id:gallery-fullscreen-btn");
  await app.waitUntil(() => win.state()?.mode === "fullScreen", { timeout: 3000 });
  // `f` toggles back to what it was.
  await app.keyboard.press("f");
  await app.waitUntil(() => win.state()?.mode === before, { timeout: 3000 });
  await app.keyboard.press("f");
  await app.waitUntil(() => win.state()?.mode === "fullScreen", { timeout: 3000 });
  // Closing while in OS fullscreen restores the window.
  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
  await app.waitUntil(() => win.state()?.mode === before, { timeout: 3000 });
});

// =============================================================================
// 4. Headless E2E: B2B wallpaper under the chat area (5 channels, Daylight & Midnight)
// =============================================================================

test("RS-V4 #412 (Mũi 2 E2E): B2B wallpaper under populated & empty chats on 5 channels, bubbles stay readable (Daylight & Midnight)", async () => {
  const rig = createRig();
  const channels = [
    { convId: 7501, channel: "zalo", title: "Khách Zalo 412" },
    { convId: 7502, channel: "whatsapp", title: "Khách WhatsApp 412" },
    { convId: 7503, channel: "messenger", title: "Khách Messenger 412" },
    { convId: 7504, channel: "email", title: "Khách Email 412" },
    { convId: 7505, channel: "telegram", title: "Khách Telegram 412" },
    { convId: 7506, channel: "zalo", title: "Khách Trống 412" },
  ];
  rig.inboxRows = channels.map((c) => ({
    key: `conversation:${c.convId}`,
    kind: "direct",
    conversationId: c.convId,
    title: c.title,
    lastMessagePreview: "Chào",
    lastMessageAt: "2026-12-17T01:00:00Z",
    unreadCount: 0,
    channels: [{ channel: c.channel, messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: c.convId, channelAccountId: 1, channel: c.channel, conversationKind: "direct" }],
  }));
  for (const c of channels.slice(0, 5)) {
    rig.timelinePagesByConv[c.convId] = [[
      {
        id: c.convId * 10,
        conversationId: c.convId,
        channel: c.channel,
        direction: "inbound",
        senderDisplayName: "Khách",
        contentType: "text",
        textContent: `Xin chào ${c.channel} B2B 412`,
        occurredAt: "2026-12-17T01:00:00Z",
        status: "received",
      },
      {
        id: c.convId * 10 + 1,
        conversationId: c.convId,
        channel: c.channel,
        direction: "outbound",
        senderDisplayName: "Sales",
        contentType: "text",
        textContent: `Báo giá gửi ${c.channel}`,
        occurredAt: "2026-12-17T01:01:00Z",
        status: "sent",
      },
    ]];
  }
  rig.timelinePagesByConv[7506] = [[]];

  const app = await openIssue412App(rig, "light");
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    for (const c of channels.slice(0, 5)) {
      await app.press(`id:inbox-conversation:${c.convId}`);
      await app.waitUntil(() => has(app, `Xin chào ${c.channel} B2B 412`), { timeout: 6000 });
      expect(app.shows("id:chat-b2b-wallpaper")).toBe(true);
      expect(app.shows("id:chat-area")).toBe(true);
      const wall = app.layout("id:chat-b2b-wallpaper");
      const area = app.layout("id:chat-area");
      expect(wall).not.toBeNull();
      expect(area).not.toBeNull();
      // The canvas fills the whole chat area (messages + composer sit on top of it).
      expect(wall!.width).toBeGreaterThanOrEqual(area!.width - 1);
      expect(wall!.height).toBeGreaterThanOrEqual(area!.height - 1);
      expect(has(app, `Báo giá gửi ${c.channel}`)).toBe(true);
    }
    // Empty conversation: wallpaper + the empty state wrapped in a readable card.
    await app.press("id:inbox-conversation:7506");
    await app.waitFor("id:chat-empty-card", { timeout: 6000 });
    expect(app.shows("id:chat-b2b-wallpaper")).toBe(true);
    expect(app.shows("id:empty-state")).toBe(true);
  }
});
