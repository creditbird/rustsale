/**
 * RS #553 + RS #554: Molecular & unit tests for:
 *  - RS #553: Telegram video HTTP Range streaming up to 2 GiB (`validateTelegramStreamUrl`, `streamTelegramVideo`,
 *    backward-compatible fallback to `telegram.downloadMedia`, `VideoViewerModal` streaming/buffering/error/save/open,
 *    500 MiB local download cap, and narrow loopback capability in `app/nsh.json`).
 *  - RS #554: WhatsApp E2E image & sticker decryption (`isWhatsappMediaChannel`, `needsLocalThumbnail`,
 *    `collectGalleryImages`, `extractStickerInfo`, `attachmentMediaDataUrl`, `MessageBubble`, `ConversationInfoDrawer`,
 *    `ImageGalleryModal` with `#2951`-style thumbnail + `#1816`-style no-thumbnail + sticker + 0 `mmg.whatsapp.net`
 *    leakage into `<Image src>`).
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import nshManifest from "./nsh.json";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { exportsDir, spoolDir } from "./stores/gapShims";
import {
  attachmentMediaDataUrl,
  isWhatsappMediaChannel,
  streamTelegramVideo,
  TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES,
  validateTelegramStreamUrl,
  type MediaDeps,
} from "./stores/mediaSpool";
import { TELEGRAM_STREAM_CALL_TIMEOUT_MS } from "./stores/telegramOps";
import { CoreError } from "./stores/coreError";
import { WorkerError } from "./worker/errors";
import {
  collectGalleryImages,
  extractStickerInfo,
  needsLocalThumbnail,
} from "./stores/conversationAdv";
import { sharedWantsThumb, toGalleryItem } from "./components/conversation/ConversationInfoDrawer";
import { resetFailedVideoPosters } from "./components/conversation/VideoBubble";
import { resetMessageBubbleMediaErrorsForTests } from "./components/conversation/MessageBubble";
import srcViewer from "./components/conversation/VideoViewerModal.tsx?url";
import srcMediaSpool from "./stores/mediaSpool.ts?url";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const HEX64 = "0123456789abcdef".repeat(4);
const DATA_DIR = "/data/rsale-553";
const SPOOL = spoolDir(DATA_DIR);

const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const MP4_BYTES = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);

type App = Awaited<ReturnType<typeof open>>;
const hasText = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

function fakeMediaDeps(opts: {
  files?: Record<string, { bytes: Uint8Array; symlink?: boolean }>;
  tgCall?: (op: string, args?: Record<string, unknown>, o?: { timeoutMs?: number }) => Promise<unknown>;
  waCall?: (op: string, args?: Record<string, unknown>) => Promise<unknown>;
  engineCall?: (op: string, args?: Record<string, unknown>) => Promise<unknown>;
  readFileCalls?: string[];
}): MediaDeps {
  const files = opts.files ?? {};
  return {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    uuid: () => "11111111-1111-4111-8111-111111111111",
    preferFileUrl: true,
    preferBlobUrl: false,
    fs: {
      lstat: async (p) => {
        const f = files[p];
        if (!f) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return {
          isFile: () => !f.symlink,
          isSymbolicLink: () => f.symlink === true,
          size: f.bytes.length,
        };
      },
      readFile: async (p) => {
        opts.readFileCalls?.push(p);
        const f = files[p];
        if (!f) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return f.bytes;
      },
      writeFile: async () => {},
      mkdir: async () => {},
      exists: async (p) => Boolean(files[p]),
      unlink: async () => {},
    },
    engine: { call: opts.engineCall ?? (async () => null) },
    waEngine: opts.waCall ? { call: opts.waCall } : undefined,
    tgEngine: opts.tgCall ? { call: opts.tgCall } : undefined,
  };
}

interface UiRig {
  sys: FakeSystem;
  inboxRows: Array<Record<string, unknown>>;
  timelinesByLead: Record<number, Array<Record<string, unknown>>>;
  directAccounts: Array<Record<string, unknown>>;
  engineCalls: Array<{ op: string; args: Record<string, unknown> }>;
  openedExternal: string[];
  onEngine?: (op: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
}

function makeUiRig(): UiRig {
  const sys = fakeSystem();
  sys.dataDir = DATA_DIR;
  return {
    sys,
    inboxRows: [],
    timelinesByLead: {},
    directAccounts: [],
    engineCalls: [],
    openedExternal: [],
  };
}

async function openUiRig(rig: UiRig): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};

  const handleWorker = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "leads.owners":
        return ["Sales"];
      case "categories.list":
      case "leads.byIds":
      case "templates.folders":
      case "templates.smtpAccounts":
      case "campaigns.unifiedCampaigns":
      case "ai.proposals":
      case "facebook.accounts":
      case "googleMaps.listJobs":
      case "conversationNetwork.whatsappAccounts":
      case "zalo.accounts":
      case "conversationActions.quickTemplates":
      case "conversationActions.pinnedMessages":
      case "conversationNetwork.groupMembers":
      case "categories.forLead":
        return [];
      case "conversations.directChatAccounts":
        return rig.directAccounts;
      case "deals.page":
      case "leads.page":
        return { items: [], total: 0, nextCursor: null };
      case "dashboard.summary":
        return { total_leads: 0 };
      case "settings.currency":
        return { base_currency: "VND", exchange_rate: 25000 };
      case "settings.notifications":
        return { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false };
      case "settings.tray":
        return { close_to_tray: true, dnd_enabled: false };
      case "settings.language":
        return { language: "vi" };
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
      case "conversations.inboxCounts":
        return { all: rig.inboxRows.length, unread: 0, unlinked: 0, groups: 0, channels: {}, filtered: 0 };
      case "conversationActions.contactTimeline": {
        const leadId = Number(args.leadId ?? 0);
        return { items: rig.timelinesByLead[leadId] ?? [], nextCursor: null };
      }
      case "conversations.markRead":
        return { changed: 1, conversationIds: [] };
      case "system.openDetached":
        rig.openedExternal.push(String(args.target ?? ""));
        return { opened: true };
      default:
        return null;
    }
  };

  const handleEngine = async (op: string, args: Record<string, unknown>): Promise<unknown> => {
    if (op === "license.status" || op === "license.refresh") {
      return {
        configured: false,
        verified: false,
        hardware: { hardware_id: "HWID-553", hostname: "test", os_info: "linux" },
        user: null,
        verification: { allowed: true, reason: "unconfigured" },
        devices: [],
        active_payment: null,
        polling: false,
      };
    }
    if (op === "system.openDetached") {
      rig.openedExternal.push(String(args.target ?? ""));
      return { opened: true };
    }
    rig.engineCalls.push({ op, args });
    if (rig.onEngine) return await rig.onEngine(op, args);
    throw { workerCode: -104, message: `unknown op: ${op}` };
  };

  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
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
            if (req.bus === "worker") value = handleWorker(req.op, req.args ?? {});
            else if (req.bus === "engine") value = await handleEngine(req.op, req.args ?? {});
            else if (req.bus === "event") value = [];
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }),
              stderr: "",
            };
          } catch (e) {
            const err = e as { workerCode?: number | string; message?: string; fatal?: boolean };
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({
                ok: false,
                workerCode: err.workerCode ?? "APP_ERROR",
                message: err.message ?? String(e),
                fatal: Boolean(err.fatal),
              }),
              stderr: "",
            };
          }
        }
        if (program === "xdg-open" || program === "open" || program === "explorer.exe") {
          rig.openedExternal.push(args[0] ?? "");
          return { code: 0, signal: null, stdout: "", stderr: "" };
        }
        return rig.sys.deps.run(program, args, runOpts ?? { timeoutMs: 5000 });
      },
    },
  };

  const app = await open("./harness/MolArea5App.tsx", {
    modules: modules as OpenOptions["modules"],
  });
  await app.setViewport(1360, 860);
  await app.waitUntil(() => hasText(app, "wired:"), { timeout: 8000 });
  return app;
}

// =============================================================================
// 1. RS #553 Unit: validateTelegramStreamUrl (strict allowlist + 16+ hostile payloads)
// =============================================================================

test("RS #553 (unit): validateTelegramStreamUrl accepts valid loopback URLs and rejects 18 adversarial payloads", () => {
  const valid = [
    `http://127.0.0.1:41234/tg-stream/${HEX64}/553.mp4`,
    `http://127.0.0.1:1/tg-stream/${HEX64}/1.mov`,
    `http://127.0.0.1:65535/tg-stream/${HEX64}/999999.webm`,
    `http://127.0.0.1:8080/tg-stream/${HEX64}/42.mkv`,
  ];
  for (const url of valid) {
    expect(validateTelegramStreamUrl(url)).toBe(url);
  }

  const bad = [
    "",
    "http://127.0.0.1:8787/v1/rpc",
    `http://127.0.0.1:9000/tg-stream/../v1/rpc`,
    `http://127.0.0.1:9000/tg-stream/%2e%2e/v1/rpc`,
    `http://evil.com:9000/tg-stream/${HEX64}/1.mp4`,
    `https://127.0.0.1:9000/tg-stream/${HEX64}/1.mp4`,
    `http://localhost:9000/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.2:9000/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${HEX64.slice(0, 63)}/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${HEX64}a/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${HEX64.toUpperCase()}/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${"g".repeat(64)}/1.mp4`,
    `http://127.0.0.1:0/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1:70000/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1:09000/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${HEX64}/1.mp4?x=1`,
    `http://127.0.0.1:9000/tg-stream/${HEX64}/1.mp4#frag`,
    `http://user@127.0.0.1:9000/tg-stream/${HEX64}/1.mp4`,
    `http://127.0.0.1:9000/tg-stream/${HEX64}/1.mp4/extra`,
    `http://127.0.0.1:9000/tg-stream/${HEX64}/1.toolongext`,
    ` http://127.0.0.1:9000/tg-stream/${HEX64}/1.mp4`,
  ];
  for (const url of bad) {
    expect(validateTelegramStreamUrl(url)).toBeNull();
  }
});

// =============================================================================
// 2. RS #553 Unit: streamTelegramVideo (knownLocalPath, file, stream, fallback, rejection)
// =============================================================================

test("RS #553 (unit): streamTelegramVideo covers knownLocalPath, mode=file, mode=stream, hostile URL rejection, old-worker fallback & CoreError preservation", async () => {
  const localMp4 = `${SPOOL}/tg_att_553.mp4`;
  const streamUrl = `http://127.0.0.1:41234/tg-stream/${HEX64}/553.mp4`;

  // 1) Valid knownLocalPath -> immediate file:// with 0 RPC
  const rpc0: string[] = [];
  const resKnown = await streamTelegramVideo(
    553,
    DATA_DIR,
    fakeMediaDeps({
      files: { [localMp4]: { bytes: MP4_BYTES } },
      tgCall: async (op) => {
        rpc0.push(op);
        return null;
      },
    }),
    localMp4,
  );
  expect(resKnown).toEqual({
    fileUrl: `file://${localMp4}`,
    localPath: localMp4,
    isStream: false,
    mimeType: null,
    fileName: null,
    sizeBytes: MP4_BYTES.length,
  });
  expect(rpc0).toEqual([]);

  // 2) mode: "stream" -> validated loopback URL, localPath: null, isStream: true, 30s timeout
  const seenTimeouts: Array<number | undefined> = [];
  const resStream = await streamTelegramVideo(
    553,
    DATA_DIR,
    fakeMediaDeps({
      tgCall: async (op, args, o) => {
        expect(op).toBe("telegram.streamMedia");
        expect(args).toEqual({ attachmentId: 553 });
        seenTimeouts.push(o?.timeoutMs);
        return {
          mode: "stream",
          attachmentId: 553,
          streamUrl,
          mimeType: "video/mp4",
          fileName: "phim_hk_605mb.mp4",
          sizeBytes: 634_388_480,
        };
      },
    }),
  );
  expect(seenTimeouts).toEqual([TELEGRAM_STREAM_CALL_TIMEOUT_MS]);
  expect(TELEGRAM_STREAM_CALL_TIMEOUT_MS).toBe(30_000);
  expect(resStream).toEqual({
    fileUrl: streamUrl,
    localPath: null,
    isStream: true,
    mimeType: "video/mp4",
    fileName: "phim_hk_605mb.mp4",
    sizeBytes: 634_388_480,
  });

  // 3) mode: "file" -> validated via resolveContainedFile; outside path is hard-rejected
  const resFile = await streamTelegramVideo(
    553,
    DATA_DIR,
    fakeMediaDeps({
      files: { [localMp4]: { bytes: MP4_BYTES } },
      tgCall: async () => ({ mode: "file", attachmentId: 553, localPath: localMp4, mimeType: "video/mp4", fileName: "clip.mp4", sizeBytes: MP4_BYTES.length }),
    }),
  );
  expect(resFile.fileUrl).toBe(`file://${localMp4}`);
  expect(resFile.isStream).toBe(false);

  await expect(
    streamTelegramVideo(
      553,
      DATA_DIR,
      fakeMediaDeps({
        tgCall: async () => ({ mode: "file", attachmentId: 553, localPath: "/etc/passwd", mimeType: "video/mp4" }),
      }),
    ),
  ).rejects.toThrow("outside");

  // 4) Hostile streamUrl MUST hard-reject and NEVER fall back to downloadMedia
  const hostileOps: string[] = [];
  await expect(
    streamTelegramVideo(
      553,
      DATA_DIR,
      fakeMediaDeps({
        tgCall: async (op) => {
          hostileOps.push(op);
          return { mode: "stream", attachmentId: 553, streamUrl: "http://127.0.0.1:8787/v1/rpc" };
        },
      }),
    ),
  ).rejects.toThrow("không hợp lệ");
  expect(hostileOps).toEqual(["telegram.streamMedia"]);

  // 5) Old worker returning -104 / unsupported / unknown op falls back cleanly to telegram.downloadMedia
  for (const errToThrow of [
    new WorkerError(-104, "unknown op: telegram.streamMedia", false),
    new CoreError("unsupported_op", "unknown op"),
    new Error("unsupported op"),
  ]) {
    const ops: string[] = [];
    const resFb = await streamTelegramVideo(
      553,
      DATA_DIR,
      fakeMediaDeps({
        files: { [localMp4]: { bytes: MP4_BYTES } },
        tgCall: async (op) => {
          ops.push(op);
          if (op === "telegram.streamMedia") throw errToThrow;
          return { attachmentId: 553, localPath: localMp4, mimeType: "video/mp4", fileName: "clip.mp4", sizeBytes: MP4_BYTES.length };
        },
      }),
    );
    expect(ops).toEqual(["telegram.streamMedia", "telegram.downloadMedia"]);
    expect(resFb.fileUrl).toBe(`file://${localMp4}`);
    expect(resFb.isStream).toBe(false);
  }

  // 6) Real Vietnamese domain CoreError (userMessage: true) propagates intact with 0 fallback
  const domOps: string[] = [];
  const domErr = Object.assign(new CoreError("invalid_request", "Video vượt quá giới hạn 2 GiB của Telegram."), { userMessage: true });
  await expect(
    streamTelegramVideo(
      553,
      DATA_DIR,
      fakeMediaDeps({
        tgCall: async (op) => {
          domOps.push(op);
          throw domErr;
        },
      }),
    ),
  ).rejects.toThrow("Video vượt quá giới hạn 2 GiB của Telegram.");
  expect(domOps).toEqual(["telegram.streamMedia"]);
});

// =============================================================================
// 3. RS #553 Unit: app/nsh.json narrow 127.0.0.1 capability & VideoViewerModal static guard
// =============================================================================

test("RS #553 (unit): app/nsh.json declares narrow loopback stream capability & VideoViewerModal handles onBuffer cleanly", async () => {
  const rules = nshManifest.capabilities.network.http as Array<{
    host: string;
    schemes: string[];
    methods: string[];
    pathPrefixes?: string[];
  }>;
  const loop = rules.find((r) => r.host === "127.0.0.1");
  expect(loop).toEqual({
    host: "127.0.0.1",
    schemes: ["http"],
    methods: ["GET", "HEAD"],
    pathPrefixes: ["/tg-stream/"],
  });

  const viewerSrc = await (await fetch(srcViewer)).text();
  expect(viewerSrc).toContain("onBuffer=");
  expect(viewerSrc).toContain("video-viewer-buffering");
  expect(viewerSrc).toContain("Đang đệm video…");
  expect(/\bfetch\(/.test(viewerSrc)).toBe(false);
  expect(/readFile|readBytes|arrayBuffer|base64/i.test(viewerSrc)).toBe(false);
  expect(/#[0-9a-fA-F]{6}\b/.test(viewerSrc)).toBe(false);

  const spoolSrc = await (await fetch(srcMediaSpool)).text();
  const streamFn = spoolSrc.slice(spoolSrc.indexOf("export async function streamTelegramVideo"), spoolSrc.indexOf("export interface ThumbnailImage"));
  expect(/readFile|arrayBuffer/.test(streamFn)).toBe(false);
});

// =============================================================================
// 4. RS #553 Molecular UI: Telegram large video stream, 500 MiB cap, Save/Open from stream, old-worker fallback
// =============================================================================

test("RS #553 (UI): Telegram large movie streams directly via loopback URL, blocks >500 MiB local save cleanly, and saves/opens <=500 MiB from stream", async () => {
  resetFailedVideoPosters();
  resetMessageBubbleMediaErrorsForTests();

  const rig = makeUiRig();
  const mediumLocal = `${SPOOL}/tg_att_55302.mp4`;
  const streamLarge = `http://127.0.0.1:41234/tg-stream/${HEX64}/55301.mp4`;
  const streamMedium = `http://127.0.0.1:41234/tg-stream/${HEX64}/55302.mp4`;
  rig.sys.files.set(mediumLocal, { kind: "file", data: MP4_BYTES });

  rig.directAccounts = [
    { id: 88, channel: "telegram", accountKey: "tg-88", displayName: "Phim Xưa Hồng Kông", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:5530",
      kind: "customer",
      leadId: 5530,
      conversationId: 9553,
      identityId: 8553,
      title: "Phim Xưa Hồng Kông",
      lastMessagePreview: "[Video]",
      lastMessageAt: "2026-12-22T06:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "telegram", messageCount: 2, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9553,
          channelAccountId: 88,
          channel: "telegram",
          accountDisplayName: "Phim Xưa Hồng Kông",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T06:00:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5530] = [
    {
      id: 55311,
      conversationId: 9553,
      channel: "telegram",
      direction: "inbound",
      contentType: "video",
      textContent: null,
      occurredAt: "2026-12-22T05:58:00Z",
      status: "received",
      attachments: [
        {
          id: 55301,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "phim_hk_605mb.mp4",
          sizeBytes: TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES + 105 * 1024 * 1024, // 605 MiB
          durationSeconds: 5400,
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
    {
      id: 55312,
      conversationId: 9553,
      channel: "telegram",
      direction: "inbound",
      contentType: "video",
      textContent: null,
      occurredAt: "2026-12-22T05:59:00Z",
      status: "received",
      attachments: [
        {
          id: 55302,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "trailer_small.mp4",
          sizeBytes: MP4_BYTES.length,
          durationSeconds: 30,
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
  ];

  rig.onEngine = (op, args) => {
    const id = Number(args.attachmentId);
    if (op === "telegram.streamMedia") {
      if (id === 55301) {
        return {
          mode: "stream",
          attachmentId: 55301,
          streamUrl: streamLarge,
          mimeType: "video/mp4",
          fileName: "phim_hk_605mb.mp4",
          sizeBytes: TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES + 105 * 1024 * 1024,
        };
      }
      if (id === 55302) {
        return {
          mode: "stream",
          attachmentId: 55302,
          streamUrl: streamMedium,
          mimeType: "video/mp4",
          fileName: "trailer_small.mp4",
          sizeBytes: MP4_BYTES.length,
        };
      }
    }
    if (op === "telegram.downloadMedia") {
      if (args.variant === "thumb") throw { workerCode: "APP_ERROR", message: "no thumb" };
      if (id === 55302) {
        return { attachmentId: 55302, localPath: mediumLocal, mimeType: "video/mp4", fileName: "trailer_small.mp4", sizeBytes: MP4_BYTES.length };
      }
    }
    throw { workerCode: -104, message: `unknown op: ${op}` };
  };

  const app = await openUiRig(rig);
  await app.waitFor("id:inbox-lead:5530", { timeout: 8000 });
  await app.press("id:inbox-lead:5530");
  await app.waitFor("id:msg-video-55301", { timeout: 6000 });

  // 1) Open 605 MiB movie -> calls telegram.streamMedia, mounts player cleanly (no ERR_ACCESS_DENIED), buttons enabled
  await app.press("id:msg-video-55301");
  await app.waitFor("id:video-viewer-player", { timeout: 6000 });
  expect(rig.engineCalls.some((c) => c.op === "telegram.streamMedia" && c.args.attachmentId === 55301)).toBe(true);
  expect(app.accessibility("id:video-viewer-save")?.disabled).toBe(false);
  expect(app.accessibility("id:video-viewer-open")?.disabled).toBe(false);

  // Clicking Save on >500 MiB shows clear Vietnamese warning and NEVER triggers downloadTelegramMedia
  await app.press("id:video-viewer-save");
  await app.waitUntil(() => hasText(app, "500 MiB"), { timeout: 4000 });
  expect(rig.engineCalls.filter((c) => c.op === "telegram.downloadMedia" && c.args.attachmentId === 55301 && !c.args.variant)).toEqual([]);

  await app.press("id:video-viewer-close");
  await app.waitFor("id:video-viewer-modal", { state: "gone", timeout: 4000 });

  // 2) Open <=500 MiB streamed video -> Save downloads via telegram.downloadMedia -> exports/, Open launches xdg-open
  await app.press("id:msg-video-55302");
  await app.waitFor("id:video-viewer-player", { timeout: 6000 });
  await app.press("id:video-viewer-save");
  await app.waitUntil(() => [...rig.sys.files.keys()].some((k) => k.startsWith(`${exportsDir(DATA_DIR)}/`)), { timeout: 5000 });
  expect(rig.engineCalls.some((c) => c.op === "telegram.downloadMedia" && c.args.attachmentId === 55302 && !c.args.variant)).toBe(true);

  await app.press("id:video-viewer-open");
  await app.waitUntil(() => rig.openedExternal.length >= 1, { timeout: 5000 });
  await app.press("id:video-viewer-close");
  app.dispose();
});

// =============================================================================
// 5. RS #554 Unit: WhatsApp E2E image & sticker routing + 0 mmg.whatsapp.net leakage
// =============================================================================

test("RS #554 (unit): WhatsApp E2E helpers block mmg.whatsapp.net, compute needsFullMedia, and route attachmentMediaDataUrl to downloadWhatsappMedia", async () => {
  expect(isWhatsappMediaChannel("whatsapp")).toBe(true);
  expect(isWhatsappMediaChannel("WA")).toBe(true);
  expect(isWhatsappMediaChannel("telegram")).toBe(false);

  const encUrl = "https://mmg.whatsapp.net/o1/v/t24/f2/m234/AQM_encrypted_blob.enc";

  // 1) needsLocalThumbnail refuses un-decrypted WhatsApp E2E media (with or without thumbnailUrl)
  expect(needsLocalThumbnail({ id: 2951, thumbnailUrl: TINY_PNG_DATA_URL, remoteUrl: encUrl, localPath: null }, "whatsapp")).toBe(false);
  expect(needsLocalThumbnail({ id: 1816, thumbnailUrl: null, remoteUrl: encUrl, localPath: null }, "whatsapp")).toBe(false);
  expect(needsLocalThumbnail({ id: 1816, thumbnailUrl: null, remoteUrl: encUrl, localPath: null })).toBe(false);
  // Once decrypted into spool (`localPath` present), local thumbnail generation is allowed
  expect(needsLocalThumbnail({ id: 1816, thumbnailUrl: null, remoteUrl: encUrl, localPath: `${SPOOL}/wa-media-1816.jpg` }, "whatsapp")).toBe(true);

  // 2) collectGalleryImages blocks mmg.whatsapp.net for both #2951 (with thumb) and #1816 (without thumb)
  const items = collectGalleryImages(
    [
      {
        id: 1,
        conversationId: 77,
        channel: "whatsapp",
        direction: "inbound",
        contentType: "image",
        textContent: null,
        occurredAt: "2026-12-22T01:00:00Z",
        status: "received",
        attachments: [
          { id: 2951, mediaType: "image", mimeType: "image/jpeg", fileName: "anh-2951.jpg", thumbnailUrl: TINY_PNG_DATA_URL, remoteUrl: encUrl, localPath: null },
          { id: 1816, mediaType: "image", mimeType: "image/jpeg", fileName: "anh-1816.jpg", thumbnailUrl: null, remoteUrl: encUrl, localPath: null },
        ],
      },
    ],
    {},
  );
  expect(items).toHaveLength(2);
  expect(items[0]?.src).toBe(TINY_PNG_DATA_URL);
  expect(items[0]?.needsFullMedia).toBe(true);
  expect(items[1]?.src).toBe("");
  expect(items[1]?.needsFullMedia).toBe(true);
  for (const it of items) {
    expect(it.src).not.toContain("mmg.whatsapp.net");
  }

  // 3) extractStickerInfo strips mmg.whatsapp.net from WhatsApp sticker attachments & content
  const stickerInfo = extractStickerInfo({
    id: 2,
    conversationId: 77,
    channel: "whatsapp",
    direction: "inbound",
    contentType: "sticker",
    textContent: null,
    occurredAt: "2026-12-22T01:01:00Z",
    status: "received",
    content: { url: encUrl },
    attachments: [
      { id: 1817, mediaType: "sticker", mimeType: "image/webp", fileName: "st.webp", thumbnailUrl: null, remoteUrl: encUrl, localPath: null },
    ],
  });
  expect(stickerInfo.url).toBeNull();
  expect(stickerInfo.attachmentId).toBe(1817);

  // 4) ConversationInfoDrawer sharedWantsThumb & toGalleryItem block mmg.whatsapp.net
  const sharedWa = {
    id: 2951,
    attachmentId: 2951,
    messageId: 1,
    kind: "media" as const,
    mediaType: "image",
    mimeType: "image/jpeg",
    fileName: "anh-2951.jpg",
    thumbnailUrl: TINY_PNG_DATA_URL,
    remoteUrl: encUrl,
    localPath: null,
  };
  expect(sharedWantsThumb(sharedWa, "whatsapp")).toBe(false);
  const drawerGallery = toGalleryItem(sharedWa, null, undefined, "whatsapp");
  expect(drawerGallery.src).toBe(TINY_PNG_DATA_URL);
  expect(drawerGallery.needsFullMedia).toBe(true);
  expect(drawerGallery.src).not.toContain("mmg.whatsapp.net");

  // 5) attachmentMediaDataUrl(..., "whatsapp") routes to downloadWhatsappMedia and reads 0 bytes into QuickJS
  const waPath = `${SPOOL}/wa-media-2951.png`;
  const waOps: string[] = [];
  const mediaOps: string[] = [];
  const reads: string[] = [];
  const decrypted = await attachmentMediaDataUrl(
    2951,
    DATA_DIR,
    fakeMediaDeps({
      files: { [waPath]: { bytes: TINY_PNG_BYTES } },
      readFileCalls: reads,
      waCall: async (op, args) => {
        waOps.push(`${op}:${String(args?.attachmentId)}`);
        return { localPath: waPath, mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length };
      },
      engineCall: async (op) => {
        mediaOps.push(op);
        return null;
      },
    }),
    null,
    "image/png",
    "whatsapp",
  );
  expect(decrypted.dataUrl).toBe(`file://${waPath}`);
  expect(decrypted.localPath).toBe(waPath);
  expect(waOps).toEqual(["conversationNetwork.downloadWhatsappMedia:2951"]);
  expect(mediaOps).toEqual([]);
  expect(reads).toEqual([]);
});

// =============================================================================
// 6. RS #554 Molecular UI: #2951 (with thumb), #1816 (no thumb), WA sticker,
//    Info Drawer media tab, and 0 mmg.whatsapp.net leakage in trace/requests
// =============================================================================

test("RS #554 (UI): WhatsApp E2E images (#2951 with thumb, #1816 without thumb) and sticker decrypt cleanly via downloadWhatsappMedia with 0 mmg.whatsapp.net in <Image src>", async () => {
  resetMessageBubbleMediaErrorsForTests();
  const rig = makeUiRig();
  const enc2951 = "https://mmg.whatsapp.net/o1/v/t24/f2/m234/anh-2951.enc";
  const enc1816 = "https://mmg.whatsapp.net/o1/v/t24/f2/m234/anh-1816.enc";
  const enc1817 = "https://mmg.whatsapp.net/o1/v/t24/f2/m234/sticker-1817.enc";
  const dec2951 = `${SPOOL}/wa-media-2951.png`;
  const dec1816 = `${SPOOL}/wa-media-1816.png`;
  const dec1817 = `${SPOOL}/wa-media-1817.png`;
  rig.sys.files.set(dec2951, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(dec1816, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(dec1817, { kind: "file", data: TINY_PNG_BYTES });

  rig.directAccounts = [
    { id: 33, channel: "whatsapp", accountKey: "wa-33", displayName: "WA Sales", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:5540",
      kind: "customer",
      leadId: 5540,
      conversationId: 9554,
      identityId: 8554,
      title: "BeyondPilot (F.K.A AABW)",
      lastMessagePreview: "[Hình ảnh]",
      lastMessageAt: "2026-12-22T06:30:00Z",
      unreadCount: 0,
      channels: [{ channel: "whatsapp", messageCount: 3, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9554,
          channelAccountId: 33,
          channel: "whatsapp",
          accountDisplayName: "WA Sales",
          conversationKind: "group",
          lastMessageAt: "2026-12-22T06:30:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5540] = [
    {
      id: 55401,
      conversationId: 9554,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-22T06:25:00Z",
      status: "received",
      attachments: [
        {
          id: 2951,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "anh-2951.png",
          thumbnailUrl: TINY_PNG_DATA_URL,
          remoteUrl: enc2951,
          localPath: null,
        },
      ],
    },
    {
      id: 55402,
      conversationId: 9554,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-22T06:26:00Z",
      status: "received",
      attachments: [
        {
          id: 1816,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "anh-1816.png",
          thumbnailUrl: null,
          remoteUrl: enc1816,
          localPath: null,
        },
      ],
    },
    {
      id: 55403,
      conversationId: 9554,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      occurredAt: "2026-12-22T06:27:00Z",
      status: "received",
      attachments: [
        {
          id: 1817,
          mediaType: "sticker",
          mimeType: "image/png",
          fileName: "wa-sticker.png",
          thumbnailUrl: null,
          remoteUrl: enc1817,
          localPath: null,
        },
      ],
    },
  ];

  rig.onEngine = (op, args) => {
    if (op === "conversationNetwork.downloadWhatsappMedia") {
      const id = Number(args.attachmentId);
      if (id === 2951) return { localPath: dec2951, mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length };
      if (id === 1816) return { localPath: dec1816, mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length };
      if (id === 1817) return { localPath: dec1817, mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length };
    }
    throw { workerCode: -104, message: `unexpected op: ${op}` };
  };

  const app = await openUiRig(rig);
  // Fail any accidental attempt to hand encrypted mmg.whatsapp.net directly to <Image>
  await app.failImages("https://mmg.whatsapp.net/*");

  await app.waitFor("id:inbox-lead:5540", { timeout: 8000 });
  await app.press("id:inbox-lead:5540");

  // 1) #2951 (with data: thumbnail) renders bubble immediately; #1816 (no thumb) & #1817 (sticker) auto-decrypt via WA worker
  await app.waitFor("id:msg-img-2951", { timeout: 6000 });
  await app.waitFor("id:msg-img-1816", { timeout: 6000 });
  await app.waitFor("id:msg-sticker-55403", { timeout: 6000 });
  expect(app.shows("id:msg-img-error-2951")).toBe(false);
  expect(app.shows("id:msg-img-error-1816")).toBe(false);
  expect(app.shows("id:msg-sticker-fallback-55403")).toBe(false);

  // Neither downloadAttachment nor attachmentThumbnail (without a decrypted localPath or with a whatsapp.net URL) was ever called
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toEqual([]);
  expect(
    rig.engineCalls.filter(
      (c) =>
        c.op === "conversationNetwork.attachmentThumbnail" &&
        (!c.args.localPath || String(c.args.url ?? "").includes("whatsapp.net")),
    ),
  ).toEqual([]);

  // 2) Click #2951 -> opens ImageGalleryModal -> decrypts via downloadWhatsappMedia -> 0 "Không thể hiển thị ảnh này."
  await app.press("id:msg-img-2951");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "conversationNetwork.downloadWhatsappMedia" && c.args.attachmentId === 2951),
    { timeout: 6000 },
  );
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(app.shows("id:gallery-image-error")).toBe(false);
  expect(hasText(app, "Không thể hiển thị ảnh này.")).toBe(false);

  // Save #2951 from Lightbox reuses the decrypted spool file (0 extra WA decrypt, 0 downloadAttachment)
  const waCallsBeforeSave = rig.engineCalls.filter(
    (c) => c.op === "conversationNetwork.downloadWhatsappMedia" && c.args.attachmentId === 2951,
  ).length;
  await app.press("id:gallery-save-btn");
  await app.waitUntil(() => [...rig.sys.files.keys()].some((k) => k.startsWith(`${exportsDir(DATA_DIR)}/`)), { timeout: 5000 });
  const waCallsAfterSave = rig.engineCalls.filter(
    (c) => c.op === "conversationNetwork.downloadWhatsappMedia" && c.args.attachmentId === 2951,
  ).length;
  expect(waCallsAfterSave).toBe(waCallsBeforeSave);
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toEqual([]);

  // Close and reopen #2951 -> localPath cached, 0 second WA decrypt!
  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
  await app.press("id:msg-img-2951");
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(
    rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadWhatsappMedia" && c.args.attachmentId === 2951).length,
  ).toBe(waCallsBeforeSave);
  await app.press("id:gallery-close-btn");

  // 3) Verify ZERO requests to mmg.whatsapp.net happened across the entire session
  expect(app.requests().filter((r) => r.url.includes("mmg.whatsapp.net"))).toEqual([]);
  app.dispose();
});

test("RS #554 (UI): WhatsApp decryption failure (expired link) shows real Vietnamese error in Lightbox and never leaks mmg.whatsapp.net", async () => {
  resetMessageBubbleMediaErrorsForTests();
  const rig = makeUiRig();
  const encExpired = "https://mmg.whatsapp.net/o1/v/t24/f2/m234/expired-9991.enc";

  rig.directAccounts = [
    { id: 34, channel: "whatsapp", accountKey: "wa-34", displayName: "WA Sales", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:5541",
      kind: "customer",
      leadId: 5541,
      conversationId: 9555,
      identityId: 8555,
      title: "Khách WA Hết Hạn",
      lastMessagePreview: "[Hình ảnh]",
      lastMessageAt: "2026-12-22T06:40:00Z",
      unreadCount: 0,
      channels: [{ channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9555,
          channelAccountId: 34,
          channel: "whatsapp",
          accountDisplayName: "WA Sales",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T06:40:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5541] = [
    {
      id: 55411,
      conversationId: 9555,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-22T06:39:00Z",
      status: "received",
      attachments: [
        {
          id: 9991,
          mediaType: "image",
          mimeType: "image/jpeg",
          fileName: "expired-9991.jpg",
          thumbnailUrl: null,
          remoteUrl: encExpired,
          localPath: null,
        },
      ],
    },
  ];

  rig.onEngine = (op) => {
    if (op === "conversationNetwork.downloadWhatsappMedia") {
      throw {
        workerCode: "APP_ERROR",
        message: "wa_media:expired: Liên kết tải của tệp đã hết hạn. Hãy mở trên điện thoại.",
      };
    }
    throw { workerCode: -104, message: `unexpected op: ${op}` };
  };

  const app = await openUiRig(rig);
  await app.failImages("https://mmg.whatsapp.net/*");
  await app.waitFor("id:inbox-lead:5541", { timeout: 8000 });
  await app.press("id:inbox-lead:5541");

  // Bubble shows error + retry cleanly (never stuck spinning, 0 downloadAttachment)
  await app.waitFor("id:msg-img-error-9991", { timeout: 6000 });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toEqual([]);
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.attachmentThumbnail")).toEqual([]);
  expect(app.requests().filter((r) => r.url.includes("mmg.whatsapp.net"))).toEqual([]);
  app.dispose();
});

test("RS #554 (UI regression): synthetic id<=0 WhatsApp encrypted fallback image shows error immediately (no infinite loading, no retry button, 0 mmg.whatsapp.net requests)", async () => {
  resetMessageBubbleMediaErrorsForTests();
  const rig = makeUiRig();
  const encFallback = "https://mmg.whatsapp.net/v/t62/photo.enc";
  const encThumb = "https://mmg.whatsapp.net/v/t62/thumb.jpg";

  rig.directAccounts = [
    { id: 35, channel: "whatsapp", accountKey: "wa-35", displayName: "WA Fallback", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:5542",
      kind: "customer",
      leadId: 5542,
      conversationId: 9556,
      identityId: 8556,
      title: "Khách WA Synthetic Fallback",
      lastMessagePreview: "[Hình ảnh]",
      lastMessageAt: "2026-12-22T06:50:00Z",
      unreadCount: 0,
      channels: [{ channel: "whatsapp", messageCount: 2, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9556,
          channelAccountId: 35,
          channel: "whatsapp",
          accountDisplayName: "WA Fallback",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T06:50:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5542] = [
    {
      id: 55421,
      conversationId: 9556,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      content: { href: encFallback, thumb: encThumb },
      occurredAt: "2026-12-22T06:49:00Z",
      status: "received",
      attachments: [],
    },
    {
      id: 55422,
      conversationId: 9556,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-22T06:50:00Z",
      status: "received",
      attachments: [
        {
          id: 95561,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "ok.png",
          thumbnailUrl: TINY_PNG_DATA_URL,
          remoteUrl: TINY_PNG_DATA_URL,
          localPath: null,
        },
      ],
    },
  ];

  const app = await openUiRig(rig);
  await app.failImages("https://mmg.whatsapp.net/*");
  await app.waitFor("id:inbox-lead:5542", { timeout: 8000 });
  await app.press("id:inbox-lead:5542");

  // Synthetic fallback attachment id is `-55421`: must show error right away, never hang on loading, and hide Retry.
  await app.waitFor("id:msg-img-error--55421", { timeout: 4000 });
  expect(app.shows("id:msg-img-loading--55421")).toBe(false);
  expect(app.shows("id:msg-img-retry--55421")).toBe(false);
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadWhatsappMedia")).toEqual([]);
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toEqual([]);
  expect(app.requests().filter((r) => r.url.includes("mmg.whatsapp.net"))).toEqual([]);

  // Open the valid image in Lightbox and navigate to the synthetic WA fallback slide -> gallery-image-error immediately.
  await app.waitFor("id:msg-img-95561", { timeout: 4000 });
  await app.press("id:msg-img-95561");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.press("id:gallery-prev-btn");
  await app.waitFor("id:gallery-image-error", { timeout: 4000 });
  expect(app.shows("id:gallery-image-loading")).toBe(false);
  expect(hasText(app, "Không thể hiển thị ảnh này.")).toBe(true);
  await app.press("id:gallery-close-btn");
  app.dispose();
});

test("RS #554 (UI regression): ImageGalleryModal with src '' and attachmentId null or <=0 shows error immediately without infinite loading", async () => {
  const app = await open("./harness/GalleryUnfetchableTestApp.tsx", { width: 1280, height: 800 });
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });

  // Slide 0: src: "", attachmentId: null -> immediate error, never loading, no onEnsureMedia call
  await app.waitFor("id:gallery-image-error", { timeout: 4000 });
  expect(app.shows("id:gallery-image-loading")).toBe(false);
  expect(hasText(app, "Không thể hiển thị ảnh này.")).toBe(true);
  expect(hasText(app, "ensured:9003")).toBe(false);

  // Slide 1: src: "", attachmentId: -9002 (synthetic <= 0) -> immediate error, never loading, no onEnsureMedia call
  await app.press("id:gallery-next-btn");
  await app.waitFor("id:gallery-image-error", { timeout: 4000 });
  expect(app.shows("id:gallery-image-loading")).toBe(false);
  expect(hasText(app, "Không thể hiển thị ảnh này.")).toBe(true);
  expect(hasText(app, "ensured:9003")).toBe(false);

  // Slide 2: src: "", attachmentId: 9003 (> 0) -> fetchable, shows loading and invokes onEnsureMedia(9003)
  await app.press("id:gallery-next-btn");
  await app.waitFor("id:gallery-image-loading", { timeout: 4000 });
  expect(app.shows("id:gallery-image-error")).toBe(false);
  await app.waitUntil(() => hasText(app, "ensured:9003"), { timeout: 4000 });

  await app.press("id:gallery-close-btn");
  app.dispose();
});
