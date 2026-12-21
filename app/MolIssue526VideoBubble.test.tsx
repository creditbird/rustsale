/**
 * RS #526: a video message (Zalo `chat.video.msg`, WhatsApp `videoMessage`, Messenger `video_data`, Telegram once ingested)
 * renders as a video bubble (poster, play disc, duration, size) and never as the grey "Tệp đính kèm" file card; a click
 * opens the in-app viewer (play/pause, seek, volume, fullscreen, save, open externally) fed by a `file://` URL of the
 * media worker's spool copy. 0 video bytes enter QuickJS. WhatsApp inbound media is end-to-end encrypted: the viewer
 * says so instead of playing ciphertext. The real GStreamer playback, the real worker and the real channels are not
 * covered here.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import {
  formatDuration,
  isEncryptedRemoteVideo,
  isVideoAttachment,
  videoBubbleBox,
  videoMetaOf,
  videoSummary,
  VIDEO_BUBBLE_MAX_H,
  VIDEO_BUBBLE_MAX_W,
  VIDEO_BUBBLE_MIN_EDGE,
  WHATSAPP_VIDEO_BLOCKED_MESSAGE,
} from "./stores/videoAttachment";
import { attachmentVideoFile, type MediaDeps } from "./stores/mediaSpool";
import { clampSeek, clampVolume, VIDEO_SEEK_STEP_S, VIDEO_VOLUME_STEP } from "./components/conversation/VideoViewerModal";
import srcBubble from "./components/conversation/VideoBubble.tsx?url";
import srcViewer from "./components/conversation/VideoViewerModal.tsx?url";
import srcMessageBubble from "./components/conversation/MessageBubble.tsx?url";
import srcMediaSpool from "./stores/mediaSpool.ts?url";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const MP4_BYTES = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d]);
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// =============================================================================
// 1. Unit: what is a video, how long, how big
// =============================================================================

test("RS #526 (unit): isVideoAttachment recognises every channel's shape, and a file row that is video/mp4", () => {
  expect(isVideoAttachment({ mediaType: "video", mimeType: "" })).toBe(true);
  expect(isVideoAttachment({ mediaType: "file", mimeType: "video/mp4" })).toBe(true); // the real-DB `file/video/mp4` row
  expect(isVideoAttachment({ mediaType: "file", mimeType: "VIDEO/QuickTime" })).toBe(true);
  expect(isVideoAttachment({ mediaType: "file", mimeType: "", attachmentType: "video" })).toBe(true);
  expect(isVideoAttachment({ mediaType: "file", mimeType: "", attachment_type: " Video " })).toBe(true);
  expect(isVideoAttachment({ mediaType: "image", mimeType: "image/png" })).toBe(false);
  expect(isVideoAttachment({ mediaType: "file", mimeType: "application/pdf" })).toBe(false);
  expect(isVideoAttachment({ mediaType: "audio", mimeType: "audio/mp4" })).toBe(false);
  expect(isVideoAttachment({ mediaType: "", mimeType: "" })).toBe(false);
});

// The exact shape of message 8130 / attachment 2223 in the real (read-only) database: size_bytes NULL, duration in ms.
const ZALO_CONTENT = {
  msgType: "chat.video.msg",
  params: JSON.stringify({ fileSize: 2205360, video_height: 1280, video_width: 720, isHD: 1, video_rotation: 0, duration: 18000 }),
};

test("RS #526 (unit): videoMetaOf reads the Zalo params (duration in ms -> s, fileSize, portrait 720x1280) when the row has nothing", () => {
  const meta = videoMetaOf({ durationSeconds: null, sizeBytes: null, width: null, height: null }, ZALO_CONTENT);
  expect(meta).toEqual({ durationSeconds: 18, sizeBytes: 2205360, width: 720, height: 1280 });
  // The row's own fields win over the message.
  const own = videoMetaOf({ durationSeconds: 7, sizeBytes: 100, width: 10, height: 20 }, ZALO_CONTENT);
  expect(own).toEqual({ durationSeconds: 7, sizeBytes: 100, width: 10, height: 20 });
  // A 90/270 degree rotation swaps the dimensions.
  const rotated = videoMetaOf(
    { durationSeconds: null, sizeBytes: null, width: null, height: null },
    { params: JSON.stringify({ video_width: 1280, video_height: 720, video_rotation: 90 }) },
  );
  expect([rotated.width, rotated.height]).toEqual([720, 1280]);
});

test("RS #526 (unit): videoMetaOf never throws on a missing, null, malformed or hostile content (WhatsApp rows have no duration)", () => {
  const empty = { durationSeconds: null, sizeBytes: null, width: null, height: null };
  const none = { durationSeconds: null, sizeBytes: null, width: null, height: null };
  for (const content of [undefined, null, {}, { params: "" }, { params: "{not json" }, { params: "[1,2]" }, { params: 5 }, { params: { duration: "x" } }]) {
    expect(videoMetaOf(empty, content as never)).toEqual(none);
  }
  expect(videoMetaOf({ durationSeconds: -3, sizeBytes: 0, width: Number.NaN, height: Infinity }, { params: '{"duration":0}' })).toEqual(none);
  // An already-parsed params object works too.
  expect(videoMetaOf(empty, { params: { duration: 2500, fileSize: "42" } as never }).durationSeconds).toBe(2.5);
});

test("RS #526 (unit): formatDuration is m:ss, h:mm:ss from an hour and empty when unknown", () => {
  expect(formatDuration(18)).toBe("0:18");
  expect(formatDuration(0.4)).toBe("0:00");
  expect(formatDuration(75)).toBe("1:15");
  expect(formatDuration(3599.6)).toBe("1:00:00");
  expect(formatDuration(3725)).toBe("1:02:05");
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) expect(formatDuration(bad as never)).toBe("");
});

test("RS #526 (unit): videoBubbleBox keeps the aspect ratio inside 240x300, never below 140 and falls back to 240x160", () => {
  expect(videoBubbleBox({ width: 720, height: 1280 })).toEqual({ width: 169, height: 300 });
  expect(videoBubbleBox({ width: 1920, height: 1080 })).toEqual({ width: 240, height: 140 }); // 240x135 is below the 140 floor
  for (const [w, h] of [[10, 4000], [4000, 10], [1, 1], [640, 480], [480, 640], [9999, 9999]] as const) {
    const b = videoBubbleBox({ width: w, height: h });
    expect(b.width).toBeLessThanOrEqual(VIDEO_BUBBLE_MAX_W);
    expect(b.height).toBeLessThanOrEqual(VIDEO_BUBBLE_MAX_H);
    expect(b.width).toBeGreaterThanOrEqual(VIDEO_BUBBLE_MIN_EDGE);
    expect(b.height).toBeGreaterThanOrEqual(VIDEO_BUBBLE_MIN_EDGE);
  }
  for (const bad of [{ width: null, height: null }, { width: 0, height: 10 }, { width: 10, height: Number.NaN }]) {
    expect(videoBubbleBox(bad as never)).toEqual({ width: 240, height: 160 });
  }
});

test("RS #526 (unit): videoSummary joins the known duration and size", () => {
  const fmt = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
  expect(videoSummary({ durationSeconds: 18, sizeBytes: 2205360 }, fmt)).toBe("0:18 · 2.1 MB");
  expect(videoSummary({ durationSeconds: 18, sizeBytes: null }, fmt)).toBe("0:18");
  expect(videoSummary({ durationSeconds: null, sizeBytes: 2205360 }, fmt)).toBe("2.1 MB");
  expect(videoSummary({ durationSeconds: null, sizeBytes: null }, fmt)).toBe("");
});

test("RS #526 (unit): isEncryptedRemoteVideo flags only a WhatsApp CDN URL with no local copy", () => {
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://mmg.whatsapp.net/v/t62/x.enc?a=1", localPath: null })).toBe(true);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://whatsapp.net/x", localPath: "" })).toBe(true);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://mmg.whatsapp.net/x", localPath: "/d/attachments-spool/a.mp4" })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://video-stal-34.dlmd.me/x.mp4", localPath: null })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://evil-whatsapp.net/x", localPath: null })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://whatsapp.net.evil.com/x", localPath: null })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: null, localPath: null })).toBe(false);
  expect(WHATSAPP_VIDEO_BLOCKED_MESSAGE).toContain("mã hoá đầu-cuối");
});

test("RS #526 (unit): viewer seek and volume are clamped", () => {
  expect(clampSeek(-3, 18)).toBe(0);
  expect(clampSeek(40, 18)).toBe(18);
  expect(clampSeek(5, 0)).toBe(5);
  expect(clampSeek(Number.NaN, 18)).toBe(0);
  expect(clampVolume(1.4)).toBe(1);
  expect(clampVolume(-0.2)).toBe(0);
  expect(clampVolume(Number.NaN)).toBe(1);
  expect(VIDEO_SEEK_STEP_S).toBe(5);
  expect(Math.abs(VIDEO_VOLUME_STEP - 0.1)).toBeLessThan(1e-9);
});

// =============================================================================
// 2. Unit: attachmentVideoFile (the media worker's spool copy, never the bytes)
// =============================================================================

const DATA = "/data/rustsale";
const SPOOL = spoolDir(DATA);
const GOOD = `${SPOOL}/video-1.mp4`;

interface FakeEntry {
  kind: "file" | "symlink" | "dir";
  size?: number;
}

function videoRig(reply: (args: Record<string, unknown>) => unknown, files: Record<string, FakeEntry> = { [GOOD]: { kind: "file", size: 2205360 } }) {
  const calls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const reads: string[] = [];
  const deps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fs: {
      lstat: async (p: string) => {
        const e = files[p];
        if (e === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return { isFile: () => e.kind === "file", isSymbolicLink: () => e.kind === "symlink", size: e.size ?? 1234 };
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

const dl = (localPath: string | null) => ({ id: 9, fileName: "v.mp4", mimeType: "video/mp4", ...(localPath === null ? {} : { localPath }) });

test("RS #526 (unit): attachmentVideoFile asks the worker, answers a file:// URL and reads 0 video bytes", async () => {
  const r = videoRig(() => dl(GOOD));
  const v = await attachmentVideoFile(9, DATA, r.deps);
  expect(r.calls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 9 } }]);
  expect(v.fileUrl).toBe(`file://${GOOD}`);
  expect([v.localPath, v.mimeType, v.sizeBytes]).toEqual([GOOD, "video/mp4", 2205360]);
  expect(r.reads).toEqual([]); // 0 video bytes in the QuickJS heap
});

test("RS #526 (unit): a known localPath inside the spool is used without calling the worker", async () => {
  const r = videoRig(() => dl(null));
  const v = await attachmentVideoFile(9, DATA, r.deps, GOOD);
  expect(r.calls).toEqual([]);
  expect(v.fileUrl).toBe(`file://${GOOD}`);
});

test("RS #526 (unit): a known path outside the spool falls back to the worker; a hostile worker path is refused", async () => {
  const outside = "/home/user/video.mp4";
  const r = videoRig(() => dl(GOOD), { [GOOD]: { kind: "file" }, [outside]: { kind: "file" } });
  const v = await attachmentVideoFile(9, DATA, r.deps, outside);
  expect(r.calls.length).toBe(1);
  expect(v.localPath).toBe(GOOD);

  const hostile: Array<[string, string, Record<string, FakeEntry>]> = [
    ["outside the spool", outside, { [outside]: { kind: "file" } }],
    ["a traversal", `${SPOOL}/../secret.mp4`, { [`${DATA}/secret.mp4`]: { kind: "file" } }],
    ["a sibling folder", `${DATA}/attachments-spool-2/v.mp4`, { [`${DATA}/attachments-spool-2/v.mp4`]: { kind: "file" } }],
    ["a symlink", GOOD, { [GOOD]: { kind: "symlink" } }],
    ["a directory", GOOD, { [GOOD]: { kind: "dir" } }],
    ["an empty file", GOOD, { [GOOD]: { kind: "file", size: 0 } }],
    ["a missing file", GOOD, {}],
  ];
  for (const [label, path, files] of hostile) {
    const h = videoRig(() => dl(path), files);
    let failed = false;
    try {
      await attachmentVideoFile(9, DATA, h.deps);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(h.reads).toEqual([]);
    expect(label).not.toBe("");
  }
});

test("RS #526 (unit): no localPath answered -> not_found with a Vietnamese message; a bad id never reaches the worker", async () => {
  const r = videoRig(() => dl(null));
  let code = "";
  let message = "";
  try {
    await attachmentVideoFile(9, DATA, r.deps);
  } catch (e) {
    code = (e as { code?: string }).code ?? "";
    message = (e as Error).message;
  }
  expect(code).toBe("not_found");
  expect(message).toContain("Video");
  const bad = videoRig(() => dl(GOOD));
  for (const id of [0, -1, 1.5, Number.NaN]) {
    let thrown = false;
    try {
      await attachmentVideoFile(id, DATA, bad.deps);
    } catch {
      thrown = true;
    }
    expect(thrown).toBe(true);
  }
  expect(bad.calls).toEqual([]);
});

// =============================================================================
// 3. UI: the bubble and the viewer on every channel
// =============================================================================

interface Rig {
  sys: FakeSystem;
  inboxRows: Array<Record<string, unknown>>;
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  downloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  downloadCalls: number[];
  openedExternal: Array<{ program: string; args: string[] }>;
}

const HOST_DATA_DIR = `${(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.HOME ?? "/home/arch"}/.local/share/rsale`;

function createRig(): Rig {
  const sys = fakeSystem("linux");
  // nsh.json: dataDir = ${homeDir}/.local/share/rsale, the root the host's fs.read grant expands to. The files below live in
  // the fake file system only (0 real write); the path just has to be the one the host's capability check accepts.
  sys.dataDir = HOST_DATA_DIR;
  return { sys, inboxRows: [], timelinePagesByConv: {}, downloads: {}, downloadCalls: [], openedExternal: [] };
}

async function openApp(rig: Rig, colorScheme: "light" | "dark" = "light"): Promise<App> {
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
        return { items: pages[0] ?? [], nextBefore: null };
      }
      case "conversationActions.pinnedMessages":
      case "conversationNetwork.groupMembers":
        return [];
      case "conversations.markRead":
        return { changed: 1, conversationIds: [] };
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
          hardware: { hardware_id: "HWID-526", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "conversationNetwork.downloadAttachment": {
        const id = Number(args.attachmentId);
        rig.downloadCalls.push(id);
        const rec = rig.downloads[id];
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
              req.bus === "worker" ? handleWorker(req.op, req.args ?? {}) : req.bus === "engine" ? await handleEngine(req.op, req.args ?? {}) : [];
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
          rig.openedExternal.push({ program, args: [...args] });
          return { code: 0, signal: null, stdout: "", stderr: "" };
        }
        const orig = prevProcess["default.run"] as ((p: string, a: string[], o?: unknown) => Promise<unknown>) | undefined;
        return orig ? orig(program, args) : { code: 0, signal: null, stdout: "", stderr: "" };
      },
    },
  };
  const app = await open("./harness/MolArea5App.tsx", { modules, colorScheme, platform: "linux" } as OpenOptions);
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-list", { timeout: 10_000 });
  return app;
}

type Channel = "zalo" | "whatsapp" | "messenger" | "email";

interface VideoSeed {
  channel?: Channel;
  convId?: number;
  attId?: number;
  attachment?: Record<string, unknown>;
  content?: Record<string, unknown> | null;
  /** Put a spool copy behind `downloadAttachment` (default true). */
  withDownload?: boolean;
}

/** One conversation holding one video message. The default attachment is the real-DB Zalo shape (message 8130). */
function seedVideo(rig: Rig, opts: VideoSeed = {}): { convId: number; attId: number } {
  const channel = opts.channel ?? "zalo";
  const convId = opts.convId ?? 7601;
  const attId = opts.attId ?? 5001;
  const spool = spoolDir(rig.sys.dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  if (opts.withDownload !== false) {
    const p = `${spool}/video-${attId}.mp4`;
    rig.sys.files.set(p, { kind: "file", data: MP4_BYTES });
    rig.downloads[attId] = { id: attId, fileName: `video-${attId}.mp4`, mimeType: "video/mp4", localPath: p };
  }
  const att: Record<string, unknown> = opts.attachment ?? {
    id: attId,
    mediaType: "video",
    mimeType: "video/mp4",
    fileName: "",
    sizeBytes: null,
    thumbnailUrl: TINY_PNG,
    remoteUrl: "https://video-stal-34.dlmd.me/9e0b/clip.mp4",
  };
  if (att.id === undefined) att.id = attId;
  rig.inboxRows = [
    {
      key: `conversation:${convId}`,
      kind: "direct",
      conversationId: convId,
      title: "Nguyễn Đức Lam",
      lastMessagePreview: "[Video]",
      lastMessageAt: "2026-12-21T13:31:25Z",
      unreadCount: 0,
      channels: [{ channel, messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: convId, channelAccountId: 1, channel, conversationKind: "direct" }],
    },
  ];
  rig.timelinePagesByConv[convId] = [
    [
      {
        id: convId * 10,
        conversationId: convId,
        channel,
        direction: "inbound",
        senderDisplayName: "Lam",
        contentType: "video",
        textContent: "",
        content: opts.content === undefined ? ZALO_CONTENT : opts.content,
        occurredAt: "2026-12-21T13:31:25Z",
        status: "received",
        attachments: [att],
      },
    ],
  ];
  return { convId, attId };
}

async function openVideoConversation(app: App, convId: number, attId: number): Promise<void> {
  await app.press(`id:inbox-conversation:${convId}`);
  await app.waitFor(`id:msg-video-${attId}`, { timeout: 6000 });
}

test("RS #526: a Zalo video (real-DB shape: size_bytes NULL, duration in params) shows poster, play, 0:18 and 2.1 MB - not the file card", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig);
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  expect(app.shows(`id:msg-video-poster-${attId}`)).toBe(true);
  expect(app.shows(`id:msg-video-play-${attId}`)).toBe(true);
  expect(has(app, "0:18")).toBe(true);
  expect(has(app, "MB")).toBe(true);
  expect(has(app, "Tệp đính kèm")).toBe(false);
  expect(rig.downloadCalls).toEqual([]); // looking at the bubble never downloads the video
  app.dispose();
});

for (const channel of ["zalo", "whatsapp", "messenger", "email"] as const) {
  test(`RS #526: ${channel} video renders the bubble (parity), thumbnail === remote URL or missing fields never show a ghost card`, async () => {
    for (const shape of ["thumb", "same-as-remote", "no-thumb", "bare"] as const) {
      const rig = createRig();
      const remote = channel === "whatsapp" ? "https://mmg.whatsapp.net/v/t62/clip.enc" : "https://cdn.example/video/clip.mp4";
      const att: Record<string, unknown> = { id: 5002, mediaType: "video", mimeType: "video/mp4" };
      if (shape === "thumb") Object.assign(att, { thumbnailUrl: TINY_PNG, remoteUrl: remote, sizeBytes: 524288 });
      if (shape === "same-as-remote") Object.assign(att, { thumbnailUrl: remote, remoteUrl: remote });
      if (shape === "no-thumb") Object.assign(att, { remoteUrl: remote, durationSeconds: 75 });
      const { convId, attId } = seedVideo(rig, { channel, attId: 5002, attachment: att, content: null });
      const app = await openApp(rig);
      await openVideoConversation(app, convId, attId);
      expect(app.shows(`id:msg-video-play-${attId}`)).toBe(true);
      expect(has(app, "Tệp đính kèm")).toBe(false);
      if (shape === "thumb") expect(app.shows(`id:msg-video-poster-${attId}`)).toBe(true);
      // The original video URL is never decoded as an image poster.
      if (shape === "same-as-remote" || shape === "no-thumb" || shape === "bare") expect(app.shows(`id:msg-video-poster-${attId}`)).toBe(false);
      if (shape === "no-thumb") expect(has(app, "1:15")).toBe(true);
      app.dispose();
    }
  });
}

test("RS #526: a file row whose MIME is video/mp4 is a video bubble too (the real `file/video/mp4` row)", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig, { attId: 5003, attachment: { id: 5003, mediaType: "file", mimeType: "video/mp4", fileName: "clip.mp4", remoteUrl: "https://cdn.example/clip.mp4" }, content: null });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  expect(app.shows(`id:msg-video-play-${attId}`)).toBe(true);
  app.dispose();
});

test("RS #526: a click opens the viewer, the worker downloads the spool copy once and the toolbar is there; Esc closes it", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig);
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-modal", { timeout: 4000 });
  await app.waitUntil(() => rig.downloadCalls.length >= 1, { timeout: 4000 });
  await settle();
  expect(rig.downloadCalls).toEqual([attId]);
  // Headless runs have no data dir, so the host refuses the spool file: the viewer then says so (never a blank player).
  for (const id of ["video-viewer-toolbar", "video-viewer-fullscreen", "video-viewer-save", "video-viewer-open", "video-viewer-close"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  expect(app.shows("id:video-viewer-player") || app.shows("id:video-viewer-error")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:video-viewer-modal", { state: "gone", timeout: 4000 });
  app.dispose();
});

test("RS #526: the close button closes the viewer and reopening works", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig);
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  for (let i = 0; i < 2; i += 1) {
    await app.press(`id:msg-video-${attId}`);
    await app.waitFor("id:video-viewer-modal", { timeout: 4000 });
    await app.press("id:video-viewer-close");
    await app.waitFor("id:video-viewer-modal", { state: "gone", timeout: 4000 });
  }
  app.dispose();
});

test("RS #526: a video the worker cannot fetch shows a retryable error, never a blank player", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig, { withDownload: false });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(app.shows("id:video-viewer-retry")).toBe(true);
  expect(has(app, "chưa có bản tải về")).toBe(true);
  // The retry asks the worker again, and succeeds once a copy exists.
  const spool = spoolDir(rig.sys.dataDir);
  const p = `${spool}/video-${attId}.mp4`;
  rig.sys.files.set(p, { kind: "file", data: MP4_BYTES });
  rig.downloads[attId] = { id: attId, fileName: "v.mp4", mimeType: "video/mp4", localPath: p };
  await app.press("id:video-viewer-retry");
  await app.waitUntil(() => rig.downloadCalls.length >= 2, { timeout: 4000 });
  expect(rig.downloadCalls.length).toBe(2);
  expect(has(app, "chưa có bản tải về")).toBe(false); // the retry went through (the host then refuses the spool in a headless run)
  app.dispose();
});

test("RS #526: a WhatsApp video says it is end-to-end encrypted and downloads nothing (no ciphertext handed to the player)", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig, {
    channel: "whatsapp",
    attId: 5004,
    attachment: { id: 5004, mediaType: "video", mimeType: "video/mp4", thumbnailUrl: TINY_PNG, remoteUrl: "https://mmg.whatsapp.net/v/t62/clip.enc", sizeBytes: 3145728 },
    content: null,
  });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(has(app, "mã hoá đầu-cuối")).toBe(true);
  expect(app.shows("id:video-viewer-retry")).toBe(false);
  expect(app.shows("id:video-viewer-open-fallback")).toBe(false);
  expect(rig.downloadCalls).toEqual([]);
  app.dispose();
});

test("RS #526: light and dark both render the bubble and the viewer", async () => {
  for (const scheme of ["light", "dark"] as const) {
    const rig = createRig();
    const { convId, attId } = seedVideo(rig);
    const app = await openApp(rig, scheme);
    await openVideoConversation(app, convId, attId);
    expect(app.shows(`id:msg-video-play-${attId}`)).toBe(true);
    await app.press(`id:msg-video-${attId}`);
    await app.waitFor("id:video-viewer-toolbar", { timeout: 4000 });
    app.dispose();
  }
});

test("RS #526: the bubble is render-stable (fixed box, no re-render storm) while the poster loads", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig);
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  const first = app.texts().join("|");
  await settle(600);
  expect(app.texts().join("|")).toBe(first);
  app.dispose();
});

// =============================================================================
// 4. Static guards
// =============================================================================

test("RS #526 (static): no fetch / no byte reads, motion <= 200 ms, no raw hex, bubble and viewer use tokens and the spool path only", async () => {
  const read = async (url: string) => (await (await fetch(url)).text());
  const bubble = await read(srcBubble);
  const viewer = await read(srcViewer);
  const mb = await read(srcMessageBubble);
  const spool = await read(srcMediaSpool);
  for (const [name, src] of [["VideoBubble", bubble], ["VideoViewerModal", viewer]] as const) {
    expect(/\bfetch\(/.test(src)).toBe(false);
    expect(/readFile|readBytes|arrayBuffer|base64/i.test(src)).toBe(false);
    expect(/#[0-9a-fA-F]{6}\b/.test(src)).toBe(false);
    for (const m of src.matchAll(/duration-(\d+)/g)) expect(Number(m[1])).toBeLessThanOrEqual(200);
    expect(name).not.toBe("");
  }
  expect(mb).toContain("VideoBubble");
  // The video helper in the spool module never reads bytes.
  const fn = spool.slice(spool.indexOf("export async function attachmentVideoFile"), spool.indexOf("export interface ThumbnailImage"));
  expect(fn.length).toBeGreaterThan(100);
  expect(/readFile|arrayBuffer/.test(fn)).toBe(false);
});
