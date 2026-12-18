/**
 * RS #454 (Track 2 UI): every image tile of the chat (bubble, collage, info-drawer grid, lightbox filmstrip) shows a
 * <=320px thumbnail from `<dataDir>/thumbs` (worker op `conversationNetwork.attachmentThumbnail`) and never decodes the
 * full-size `remoteUrl`, on Zalo / WhatsApp / Messenger / Email. A pending thumb is a placeholder, a failed or `null`
 * answer falls back to the old path, a conversation switch clears the thumb cache, and the #451 lightbox invariants
 * (key={img.key}, 0 double-fade, fadeDuration 0, 150 ms, 80 ms settle, 0 download on a sharp remote) stay.
 * The real GTK4 window, the real worker and the installed binary's RSS are not covered here.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import {
  GALLERY_MAX_DECODE_HEIGHT,
  GALLERY_MAX_DECODE_WIDTH,
  GALLERY_STAGE_SETTLE_MS,
  thumbSrcOf,
} from "./components/conversation/ImageGalleryModal";
import { collectGalleryImages, needsLocalThumbnail, type GalleryImageItem } from "./stores/conversationAdv";
import {
  attachmentThumbnail,
  createThumbnailController,
  MAX_RESOLVED_THUMBS,
  THUMB_MAX_EDGE,
  THUMB_NAME,
  thumbsDir,
  type MediaDeps,
} from "./stores/mediaSpool";
import { MAX_DRAWER_THUMBS, sharedWantsThumb, toGalleryItem } from "./components/conversation/ConversationInfoDrawer";
import srcGallery from "./components/conversation/ImageGalleryModal.tsx?url";
import srcBubble from "./components/conversation/MessageBubble.tsx?url";
import srcDrawer from "./components/conversation/ConversationInfoDrawer.tsx?url";
import srcWallpaper from "./components/conversation/ChatWallpaper.tsx?url";
import srcConversationScreen from "./screens/ConversationScreen.tsx?url";
import srcMediaSpool from "./stores/mediaSpool.ts?url";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

interface Issue454Rig {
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
  /** RS #454: every `conversationNetwork.attachmentThumbnail` request the app sent, in order. */
  thumbCalls: Array<Record<string, unknown>>;
  /** What the fake media worker answers: a file in `<dataDir>/thumbs`, `null` (old worker) or an error. */
  thumbMode: "ok" | "null" | "throw";
}

function createRig(seedDir = `/tmp/rs-mol-454-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`): Issue454Rig {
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
    attachmentDownloads: new Proxy({} as Issue454Rig["attachmentDownloads"], {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) downloadCalls.push(Number(prop));
        return Reflect.get(target, prop, receiver);
      },
    }),
    downloadCalls,
    loadedPaths,
    thumbCalls: [],
    thumbMode: "ok",
  };
}

async function openIssue454App(
  rig: Issue454Rig,
  colorScheme: "light" | "dark" = "light",
  desktop = false,
): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};

  const handleWorker = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "conversationActions.sharedMedia": {
        const kind = typeof args.kind === "string" ? args.kind : "media";
        const ids = Array.isArray(args.conversationIds) ? (args.conversationIds as unknown[]).map(Number) : [];
        const items: Record<string, unknown>[] = [];
        for (const cid of ids) {
          for (const m of (rig.timelinePagesByConv[cid] ?? []).flat()) {
            for (const a of (Array.isArray(m.attachments) ? m.attachments : []) as Record<string, unknown>[]) {
              if (kind !== "media") continue;
              items.push({
                id: a.id, attachmentId: a.id, messageId: m.id, kind, fileName: a.fileName ?? null, mimeType: a.mimeType ?? null,
                remoteUrl: a.remoteUrl ?? null, thumbnailUrl: a.thumbnailUrl ?? null, localPath: a.localPath ?? null, occurredAt: m.occurredAt,
              });
            }
          }
        }
        return { kind, items, total: items.length, hasMore: false, nextOffset: items.length };
      }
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

  const handleEngine = async (op: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (op) {
      case "license.status":
      case "license.refresh":
        return {
          configured: false,
          verified: false,
          hardware: { hardware_id: "HWID-454", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "conversationNetwork.attachmentThumbnail": {
        rig.thumbCalls.push({ ...args });
        if (rig.thumbMode === "throw") throw { workerCode: -312, message: "thumbnail failed" };
        if (rig.thumbMode === "null") return null;
        const id = Number(args.attachmentId);
        const dir = `${rig.sys.dataDir}/thumbs`;
        const p = `${dir}/${id.toString(16).padStart(64, "0")}_${String(args.maxEdge)}.jpg`;
        rig.sys.files.set(dir, { kind: "dir" });
        rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
        return { thumbPath: p, mimeType: "image/jpeg", width: 320, height: id % 2 === 0 ? 240 : 320, bytes: TINY_PNG_BYTES.length, cached: false };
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
                  ? await handleEngine(req.op, req.args ?? {})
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

function seedAlbum(rig: Issue454Rig, n: number, opts: AlbumOptions = {}, convId = 7401): void {
  const channel = opts.channel ?? "zalo";
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  const photos = [];
  for (let i = 1; i <= n; i += 1) {
    const aid = 4000 + i;
    const p = `${spool}/album454-${i}.png`;
    rig.sys.files.set(p, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[aid] = { id: aid, fileName: `album454-${i}.png`, mimeType: "image/png", localPath: p };
    const att: Record<string, unknown> = { id: aid, mediaType: "image", mimeType: "image/png", fileName: `album454-${i}.png` };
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
      title: "Album 454",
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

// =============================================================================
// Fixtures: the real-DB shape (`thumbnailUrl === remoteUrl`, 2048x2048 and 1920x2560 originals)
// =============================================================================

const REAL_ORIGINAL = "https://cdn.example/chat/2048x2048-original.jpg";
const REAL_PORTRAIT = "https://cdn.example/chat/1920x2560-original.jpg";
const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;

const gItem = (over: Partial<GalleryImageItem> & { attachmentId: number }): GalleryImageItem => ({
  key: `k-${over.attachmentId}`,
  messageId: 1,
  src: "",
  localPath: null,
  remoteUrl: null,
  fileName: "x.jpg",
  caption: null,
  timestamp: "2026-12-18T01:00:00Z",
  ...over,
});

const gmsg = (attachments: Array<Record<string, unknown>>, channel = "zalo") =>
  [{
    id: 1,
    conversationId: 1,
    channel,
    direction: "inbound",
    contentType: "image",
    textContent: "",
    occurredAt: "2026-12-18T01:00:00Z",
    status: "received",
    attachments,
  }] as never;
const abase = { mediaType: "image", mimeType: "image/jpeg", fileName: "a.jpg" };

const countFor = (rig: Issue454Rig, id: number) => rig.thumbCalls.filter((c) => c.attachmentId === id).length;
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

// =============================================================================
// 1. Unit: which attachments need a local thumbnail, and what the collector hands the UI
// =============================================================================

test("RS #454 (unit): needsLocalThumbnail is true for the original-used-as-thumbnail shape and for bare originals, false otherwise", () => {
  const d = { thumbnailUrl: null, remoteUrl: null, localPath: null };
  expect(needsLocalThumbnail({ id: 1, ...d, thumbnailUrl: REAL_ORIGINAL, remoteUrl: REAL_ORIGINAL })).toBe(true);
  expect(needsLocalThumbnail({ id: 2, ...d, remoteUrl: REAL_PORTRAIT })).toBe(true);
  expect(needsLocalThumbnail({ id: 3, ...d, localPath: "/x/3.png" })).toBe(true);
  // A distinct small thumbnail stays as is: nothing to ask the worker.
  expect(needsLocalThumbnail({ id: 4, ...d, thumbnailUrl: "https://cdn.example/t.jpg", remoteUrl: REAL_ORIGINAL })).toBe(false);
  // Nothing to show / unsaved row / unsafe URL.
  expect(needsLocalThumbnail({ id: 5, ...d })).toBe(false);
  expect(needsLocalThumbnail({ id: 0, ...d, remoteUrl: REAL_ORIGINAL })).toBe(false);
  expect(needsLocalThumbnail({ id: -3, ...d, remoteUrl: REAL_ORIGINAL })).toBe(false);
  expect(needsLocalThumbnail({ id: 6, ...d, remoteUrl: "javascript:alert(1)" })).toBe(false);
});

test("RS #454 (unit): collectGalleryImages never hands the original as the filmstrip thumbnail: pending -> null + thumbPending, resolved -> file://, failed -> legacy", () => {
  const att = { ...abase, id: 11, remoteUrl: REAL_ORIGINAL, thumbnailUrl: REAL_ORIGINAL, localPath: "/x/11.png" };
  const [legacy] = collectGalleryImages(gmsg([att]), {});
  expect(legacy.thumbnailSrc).toBe(REAL_ORIGINAL); // no thumbnail state passed = the #451 behaviour
  const [pending] = collectGalleryImages(gmsg([att]), {}, { resolved: {}, failed: new Set() });
  expect(pending.thumbnailSrc).toBeNull();
  expect(pending.thumbPending).toBe(true);
  expect(thumbSrcOf(pending)).toBe(""); // the filmstrip shows the placeholder, never the original
  const [done] = collectGalleryImages(gmsg([att]), {}, { resolved: { 11: { dataUrl: "file:///data/thumbs/t_320.jpg" } }, failed: new Set() });
  expect(done.thumbnailSrc).toBe("file:///data/thumbs/t_320.jpg");
  expect(done.thumbPending).not.toBe(true);
  expect(thumbSrcOf(done)).toBe("file:///data/thumbs/t_320.jpg");
  const [failed] = collectGalleryImages(gmsg([att]), {}, { resolved: {}, failed: new Set([11]) });
  expect(failed.thumbnailSrc).toBe(REAL_ORIGINAL);
  expect(failed.thumbPending).not.toBe(true);
  // #451: the main slide's src / needsFullMedia / key never depend on the thumbnail state.
  for (const it of [legacy, pending, done, failed]) {
    expect(it.src).toBe(REAL_ORIGINAL);
    expect(it.needsFullMedia).toBe(false);
  }
  expect(new Set([legacy.key, pending.key, done.key, failed.key]).size).toBe(1);
});

test("RS #454 (unit): drawer shared items - sharedWantsThumb, toGalleryItem keep src and only swap the filmstrip thumbnail", () => {
  const img = { id: 21, attachmentId: 21, kind: "media", mimeType: "image/jpeg", fileName: "p.jpg", remoteUrl: REAL_ORIGINAL, thumbnailUrl: REAL_ORIGINAL } as never;
  const vid = { id: 22, attachmentId: 22, kind: "media", mimeType: "video/mp4", fileName: "v.mp4", remoteUrl: REAL_ORIGINAL, thumbnailUrl: REAL_ORIGINAL } as never;
  const small = { id: 23, attachmentId: 23, kind: "media", mimeType: "image/jpeg", fileName: "s.jpg", remoteUrl: REAL_ORIGINAL, thumbnailUrl: "https://cdn.example/s.jpg" } as never;
  expect(sharedWantsThumb(img)).toBe(true);
  expect(sharedWantsThumb(vid)).toBe(false);
  expect(sharedWantsThumb(small)).toBe(false);
  const pending = toGalleryItem(img, null, { resolved: {}, failed: new Set() });
  expect(pending.thumbPending).toBe(true);
  expect(pending.thumbnailSrc).toBeNull();
  expect(pending.src).toBe(REAL_ORIGINAL);
  const done = toGalleryItem(img, null, { resolved: { 21: { dataUrl: "file:///data/thumbs/t_320.jpg" } }, failed: new Set() });
  expect(done.thumbnailSrc).toBe("file:///data/thumbs/t_320.jpg");
  expect(done.src).toBe(REAL_ORIGINAL);
  expect(toGalleryItem(img, null).thumbnailSrc).toBe(REAL_ORIGINAL); // old callers: unchanged
  expect(MAX_DRAWER_THUMBS).toBeGreaterThanOrEqual(120);
});

// =============================================================================
// 2. Unit: the wire contract of attachmentThumbnail
// =============================================================================

const DATA = "/data/rustsale";
const HASH = "ab".repeat(32);
const GOOD = `${thumbsDir(DATA)}/${HASH}_320.jpg`;

interface FakeEntry {
  kind: "file" | "symlink" | "dir";
}

function thumbRig(reply: (args: Record<string, unknown>) => unknown, files: Record<string, FakeEntry> = { [GOOD]: { kind: "file" } }) {
  const calls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const reads: string[] = [];
  const deps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fs: {
      lstat: async (p: string) => {
        const e = files[p];
        if (e === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return { isFile: () => e.kind === "file", isSymbolicLink: () => e.kind === "symlink", size: 1234 };
      },
      readFile: async (p: string) => {
        reads.push(p);
        return new Uint8Array();
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      exists: async () => true,
      unlink: async () => undefined,
    },
    uuid: () => "00000000-0000-4000-8000-000000000000",
    engine: {
      call: async (op: string, args?: Record<string, unknown>) => {
        calls.push({ op, args });
        const r = reply(args ?? {});
        if (r instanceof Error) throw r;
        return r;
      },
    },
  } as unknown as MediaDeps;
  return { deps, calls, reads };
}

const okReply = (thumbPath: string) => ({ thumbPath, mimeType: "image/jpeg", width: 320, height: 240, bytes: 9000, cached: true });

test("RS #454 (unit): attachmentThumbnail sends the contract's args, answers a file:// URL and reads 0 image bytes", async () => {
  const r = thumbRig(() => okReply(GOOD));
  const t = await attachmentThumbnail(77, DATA, r.deps, { localPath: "/data/rustsale/attachment-spool/x.jpg", url: REAL_ORIGINAL });
  expect(r.calls).toEqual([{ op: "conversationNetwork.attachmentThumbnail", args: { attachmentId: 77, maxEdge: 320, localPath: "/data/rustsale/attachment-spool/x.jpg", url: REAL_ORIGINAL } }]);
  expect(t).not.toBeNull();
  expect(t!.dataUrl).toBe(`file://${GOOD}`);
  expect([t!.width, t!.height, t!.bytes, t!.cached]).toEqual([320, 240, 9000, true]);
  expect(r.reads).toEqual([]); // 0 image bytes in the QuickJS heap
  expect(THUMB_MAX_EDGE).toBe(320);
});

test("RS #454 (unit): attachmentThumbnail clamps maxEdge to 16..320 and refuses a non-positive id", async () => {
  for (const [asked, sent] of [[999, 320], [5, 16], [200.7, 200], [Number.NaN, 320]] as const) {
    const r = thumbRig(() => okReply(GOOD));
    await attachmentThumbnail(1, DATA, r.deps, { maxEdge: asked });
    expect(r.calls[0]!.args!.maxEdge).toBe(sent);
  }
  const r = thumbRig(() => okReply(GOOD));
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    let code = "";
    try {
      await attachmentThumbnail(bad, DATA, r.deps);
    } catch (e) {
      code = (e as { code?: string }).code ?? "thrown";
    }
    expect(code).not.toBe("");
  }
  expect(r.calls).toEqual([]);
});

test("RS #454 (unit): a path outside <dataDir>/thumbs, a bad name, a traversal, a symlink or a missing file answers null", async () => {
  const hostile: Array<[string, string, Record<string, FakeEntry>?]> = [
    ["outside the thumbs folder", `${DATA}/attachment-spool/${HASH}_320.jpg`, { [`${DATA}/attachment-spool/${HASH}_320.jpg`]: { kind: "file" } }],
    ["a sibling thumbs-2 folder", `${DATA}/thumbs-2/${HASH}_320.jpg`, { [`${DATA}/thumbs-2/${HASH}_320.jpg`]: { kind: "file" } }],
    ["a sub folder", `${DATA}/thumbs/sub/${HASH}_320.jpg`, { [`${DATA}/thumbs/sub/${HASH}_320.jpg`]: { kind: "file" } }],
    ["a traversal", `${DATA}/thumbs/../${HASH}_320.jpg`, { [`${DATA}/${HASH}_320.jpg`]: { kind: "file" } }],
    ["an uppercase hash", `${DATA}/thumbs/${HASH.toUpperCase()}_320.jpg`, { [`${DATA}/thumbs/${HASH.toUpperCase()}_320.jpg`]: { kind: "file" } }],
    ["a gif", `${DATA}/thumbs/${HASH}_320.gif`, { [`${DATA}/thumbs/${HASH}_320.gif`]: { kind: "file" } }],
    ["a 1 digit edge", `${DATA}/thumbs/${HASH}_5.jpg`, { [`${DATA}/thumbs/${HASH}_5.jpg`]: { kind: "file" } }],
    ["a relative path", `thumbs/${HASH}_320.jpg`, {}],
    ["a symlink", GOOD, { [GOOD]: { kind: "symlink" } }],
    ["a directory", GOOD, { [GOOD]: { kind: "dir" } }],
    ["a missing file", GOOD, {}],
  ];
  for (const [label, path, files] of hostile) {
    const r = thumbRig(() => okReply(path), files);
    expect(await attachmentThumbnail(3, DATA, r.deps)).toBeNull();
    expect(r.reads).toEqual([]);
    expect(label).not.toBe("");
  }
  for (const reply of [null, undefined, "x", 5, {}, { thumbPath: 5 }, { thumbPath: "" }, { thumbPath: `${GOOD}\0` }]) {
    expect(await attachmentThumbnail(3, DATA, thumbRig(() => reply).deps)).toBeNull();
  }
});

test("RS #454 (unit): a worker error (old binary, locked db, -312) answers null instead of throwing", async () => {
  const r = thumbRig(() => new Error("unknown op conversationNetwork.attachmentThumbnail"));
  expect(await attachmentThumbnail(3, DATA, r.deps)).toBeNull();
  expect(THUMB_NAME.test(`${HASH}_320.jpg`)).toBe(true);
  expect(THUMB_NAME.test(`${HASH}_96.png`)).toBe(true);
  expect(THUMB_NAME.test(`${HASH}_3200.jpg`)).toBe(false);
});

test("RS #454 (unit): the thumbnail controller is an epoch-fenced LRU of MAX_RESOLVED_THUMBS, reports a null as failed, and clear() drops a late answer", async () => {
  expect(MAX_RESOLVED_THUMBS).toBe(48);
  const resolved: Array<Record<number, unknown>> = [];
  const failed: Array<Set<number>> = [];
  let release: ((v: null | { dataUrl: string; mimeType: string; width: number; height: number; bytes: number; cached: boolean }) => void) | null = null;
  const c = createThumbnailController({
    fetchThumb: (id) =>
      id === 999
        ? new Promise((res) => {
            release = res;
          })
        : Promise.resolve(id === 13 ? null : { dataUrl: `file:///t/${id}.jpg`, mimeType: "image/jpeg", width: 1, height: 1, bytes: 1, cached: true }),
    onResolvedChange: (e) => resolved.push({ ...e }),
    onFailedChange: (f) => failed.push(new Set(f)),
    maxEntries: 3,
  });
  for (const id of [1, 2, 3, 4]) await c.ensure(id);
  expect(c.size()).toBe(3);
  expect(c.get(1)).toBeUndefined(); // the oldest went
  await c.ensure(13);
  expect(failed.some((s) => s.has(13))).toBe(true);
  const late = c.ensure(999);
  c.clear();
  release!({ dataUrl: "file:///t/999.jpg", mimeType: "image/jpeg", width: 1, height: 1, bytes: 1, cached: true });
  await late;
  expect(c.size()).toBe(0);
  expect(c.get(999)).toBeUndefined();
});

// =============================================================================
// 3. Static: the #451 lightbox invariants stay, tiles never fall back to the original, the wallpaper cannot loop
// =============================================================================

async function textOf(url: string): Promise<string> {
  const res = await fetch(url);
  expect(res.ok).toBe(true);
  return res.text();
}

test("RS #454 (static): the #451 lightbox invariants are intact (key=img.key, 0 double fade, fadeDuration 0, 150 ms, settle <= 200 ms)", async () => {
  const s = await textOf(srcGallery);
  expect(s).not.toContain("imageShown");
  expect(s).not.toMatch(/setTimeout\([^)]*350/);
  expect(s).toContain("key={(img) => img.key}");
  expect(s).not.toMatch(/key=\{\(img\)\s*=>[^}]*img\.src/);
  expect(s).toContain("duration-150");
  expect(s).not.toMatch(/duration-(2[0-9]{2}|[3-9][0-9]{2}|[0-9]{4,})/);
  expect(s).toContain("fadeDuration={0}");
  expect(GALLERY_STAGE_SETTLE_MS).toBeGreaterThan(0);
  expect(GALLERY_STAGE_SETTLE_MS).toBeLessThanOrEqual(200);
  expect(GALLERY_MAX_DECODE_WIDTH).toBe(1440);
  expect(GALLERY_MAX_DECODE_HEIGHT).toBe(1080);
  // The thumbnail request is a separate effect over the window around the active slide; it never touches the main slide.
  expect(s).toContain("onEnsureThumb");
  expect(s).toContain("GALLERY_THUMB_WINDOW");
});

test("RS #454 (static): the bubble opens the lightbox with the full source, never the thumbnail, and falls back on a thumbnail load error", async () => {
  const b = await textOf(srcBubble);
  expect(b).toContain("needsLocalThumbnail");
  expect(b).toContain("ensureAttachmentThumb");
  expect(b).toContain("thumbFileError");
  expect(b).not.toMatch(/\bfetch\(/);
  const d = await textOf(srcDrawer);
  expect(d).toContain("cleanup(() => thumbCache.clear())");
  expect(d).toContain("createThumbnailController");
  const c = await textOf(srcConversationScreen);
  expect(c).toContain("thumbCache.clear()");
  expect(c).toContain("createThumbnailController");
  expect(c).not.toMatch(/\bfetch\(/);
  const m = await textOf(srcMediaSpool);
  expect(m).not.toMatch(/\bfetch\(/);
  expect(m).toContain("conversationNetwork.attachmentThumbnail");
});

test("RS #454 (static): the chat wallpaper redraws only for a theme or size change - the paint runs untracked and is counted", async () => {
  const w = await textOf(srcWallpaper);
  expect(w).toContain("untracked(");
  expect(w).toContain("chatWallpaperDrawCount");
});

// =============================================================================
// 4. Headless E2E, 4 channels: bubble / collage / lightbox never touch the original
// =============================================================================

for (const channel of CHANNELS) {
  test(`RS #454 (E2E ${channel}): a collage of originals-as-thumbnails asks the worker for one validated 320px thumb each, downloads nothing, and the lightbox keeps its #451 stability`, async () => {
    const rig = createRig();
    seedAlbum(rig, 3, { channel, thumbnailUrl: REAL_ORIGINAL, remoteUrl: REAL_ORIGINAL, withLocalPath: true });
    const app = await openIssue454App(rig, "light");
    await openConversation(app);
    await app.waitUntil(() => [4001, 4002, 4003].every((id) => countFor(rig, id) >= 1), { timeout: 6000 });
    await settle();
    for (const id of [4001, 4002, 4003]) expect(countFor(rig, id)).toBe(1);
    for (const c of rig.thumbCalls) expect(Number(c.maxEdge)).toBeLessThanOrEqual(320);
    expect(rig.downloadCalls).toEqual([]);
    expect(rig.loadedPaths.some((p) => p.includes("/thumbs/"))).toBe(true); // the thumbnails were validated
    for (const id of [4001, 4002, 4003]) expect(app.shows(`id:msg-img-${id}`)).toBe(true);

    await app.press("id:msg-img-4002");
    await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
    await app.waitFor("id:gallery-active-image", { timeout: 4000 });
    await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 4000 });
    await settle(GALLERY_STAGE_SETTLE_MS * 3 + 250);
    expect(rig.downloadCalls).toEqual([]);
    for (const id of [4001, 4002, 4003]) expect(countFor(rig, id)).toBe(1); // the filmstrip reuses the bubbles' thumbs
    const box0 = app.layout("id:gallery-active-image");
    expect(box0).not.toBeNull();
    expect(box0!.width).toBeLessThanOrEqual(GALLERY_MAX_DECODE_WIDTH + 0.5);
    expect(box0!.height).toBeLessThanOrEqual(GALLERY_MAX_DECODE_HEIGHT + 0.5);
    for (let i = 0; i < 5; i += 1) {
      await settle(60);
      expect(app.shows("id:gallery-active-image")).toBe(true);
      const b = app.layout("id:gallery-active-image");
      expect(b !== null && Math.abs(b.width - box0!.width) < 0.5 && Math.abs(b.height - box0!.height) < 0.5).toBe(true);
    }
  });
}

for (const mode of ["null", "throw"] as const) {
  test(`RS #454 (E2E): a worker that answers ${mode} falls back to the old path - bubbles stay, the lightbox opens, nothing is re-requested in a loop`, async () => {
    const rig = createRig();
    rig.thumbMode = mode;
    seedAlbum(rig, 2, { thumbnailUrl: TINY_PNG, remoteUrl: TINY_PNG, withLocalPath: true, channel: "zalo" });
    const app = await openIssue454App(rig, "light");
    await openConversation(app);
    await app.waitUntil(() => countFor(rig, 4001) >= 1, { timeout: 6000 });
    await settle(600);
    expect(countFor(rig, 4001)).toBe(1);
    expect(countFor(rig, 4002)).toBe(1);
    expect(app.shows("id:msg-img-4001")).toBe(true);
    await app.press("id:msg-img-4001");
    await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
    await app.waitFor("id:gallery-active-image", { timeout: 4000 });
    await settle(GALLERY_STAGE_SETTLE_MS * 3 + 250);
    expect(app.shows("id:gallery-active-image")).toBe(true);
    expect(countFor(rig, 4001)).toBe(1); // a failed id is not asked again while the thread stays open
    expect(rig.downloadCalls).toEqual([]);
  });
}

test("RS #454 (E2E): the info drawer grid asks one thumb per shared photo (<=320px) and never downloads the original", async () => {
  const rig = createRig();
  seedAlbum(rig, 4, { channel: "whatsapp", thumbnailUrl: REAL_ORIGINAL, remoteUrl: REAL_ORIGINAL, withLocalPath: true });
  const app = await openIssue454App(rig, "light", true);
  await openConversation(app);
  await app.waitUntil(() => countFor(rig, 4004) >= 1, { timeout: 6000 });
  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  await app.waitFor("id:drawer-shared-grid", { timeout: 6000 });
  await app.waitFor("id:drawer-shared-media-4001", { timeout: 4000 });
  await settle(600);
  for (const id of [4001, 4002, 4003, 4004]) {
    // the bubble's request + at most one more for the drawer's own (larger) cache
    expect(countFor(rig, id)).toBeGreaterThanOrEqual(1);
    expect(countFor(rig, id)).toBeLessThanOrEqual(2);
  }
  for (const c of rig.thumbCalls) expect(Number(c.maxEdge)).toBeLessThanOrEqual(320);
  expect(rig.downloadCalls).toEqual([]);
  await app.press("id:conv-info-drawer-close");
  await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });
});

test("RS #454 (E2E): switching conversation clears the thumbnail cache - coming back asks the worker again instead of keeping old rows", async () => {
  const rig = createRig();
  seedAlbum(rig, 2, { thumbnailUrl: REAL_ORIGINAL, remoteUrl: REAL_ORIGINAL, withLocalPath: true }, 7401);
  const rowsA = rig.inboxRows;
  seedAlbum(rig, 2, { thumbnailUrl: REAL_PORTRAIT, remoteUrl: REAL_PORTRAIT, withLocalPath: true, channel: "email" }, 7402);
  rig.inboxRows = [...rowsA, ...rig.inboxRows];
  const app = await openIssue454App(rig, "light");
  await openConversation(app, 7401);
  await app.waitUntil(() => countFor(rig, 4001) >= 1, { timeout: 6000 });
  await settle();
  const first = countFor(rig, 4001);
  expect(first).toBe(1);
  await app.press("id:inbox-conversation:7402");
  await app.waitUntil(() => countFor(rig, 4001) >= first + 1, { timeout: 6000 });
  await app.press("id:inbox-conversation:7401");
  await app.waitUntil(() => countFor(rig, 4001) >= first + 2, { timeout: 6000 });
  await settle();
  expect(countFor(rig, 4001)).toBe(first + 2);
  expect(rig.downloadCalls).toEqual([]);
});
