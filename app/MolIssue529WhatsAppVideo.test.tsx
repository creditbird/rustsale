/**
 * RS #529: a click on an incoming WhatsApp video (end-to-end encrypted) asks the WhatsApp worker
 * (`conversationNetwork.downloadWhatsappMedia`) to download AND decrypt it into `attachments-spool`; the viewer then plays
 * the validated `file://` copy. A missing `media_key`, an expired link and a damaged file each give a clear Vietnamese
 * message. 0 video bytes and no key enter QuickJS. The real WhatsApp CDN, the real worker crypto (covered in
 * rul-core/wa/tests/wa_media_decrypt_rs529.test.ts) and the real GStreamer playback are not covered here.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { exportsDir, spoolDir } from "./stores/gapShims";
import { isEncryptedRemoteVideo, isWhatsappMediaAttachment } from "./stores/videoAttachment";
import { attachmentVideoFile, downloadWhatsappMedia, whatsappMediaError, type MediaDeps } from "./stores/mediaSpool";
import srcMediaSpool from "./stores/mediaSpool.ts?url";
import srcConversationScreen from "./screens/ConversationScreen.tsx?url";
import srcVideoViewer from "./components/conversation/VideoViewerModal.tsx?url";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const MP4_BYTES = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d]);
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const WA_REMOTE = "https://mmg.whatsapp.net/v/t62/clip.enc?oh=abc";

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

const ZALO_CONTENT = {
  msgType: "chat.video.msg",
  params: JSON.stringify({ fileSize: 2205360, video_height: 1280, video_width: 720, isHD: 1, video_rotation: 0, duration: 18000 }),
};

interface Rig {
  sys: FakeSystem;
  inboxRows: Array<Record<string, unknown>>;
  timelinePagesByConv: Record<number, Array<Array<Record<string, unknown>>>>;
  downloads: Record<number, { id: number; fileName: string; mimeType: string; localPath?: string }>;
  downloadCalls: number[];
  waCalls: Array<Record<string, unknown>>;
  waReply: (args: Record<string, unknown>) => unknown;
  openedExternal: Array<{ program: string; args: string[] }>;
}

const HOST_DATA_DIR = `${(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.HOME ?? "/home/arch"}/.local/share/rsale`;

function createRig(): Rig {
  const sys = fakeSystem("linux");
  // nsh.json: dataDir = ${homeDir}/.local/share/rsale, the root the host's fs.read grant expands to. The files below live in
  // the fake file system only (0 real write); the path just has to be the one the host's capability check accepts.
  sys.dataDir = HOST_DATA_DIR;
  return { sys, inboxRows: [], timelinePagesByConv: {}, downloads: {}, downloadCalls: [], waCalls: [], waReply: () => null, openedExternal: [] };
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
      case "system.openDetached":
        rig.openedExternal.push({ program: "system.openDetached", args: [String(args.target ?? "")] });
        return { opened: true };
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
          hardware: { hardware_id: "HWID-529", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "conversationNetwork.downloadWhatsappMedia": {
        rig.waCalls.push(args);
        const r = await rig.waReply(args);
        if (r instanceof Error) throw { workerCode: "APP_ERROR", message: r.message };
        return r;
      }
      case "conversationNetwork.downloadAttachment": {
        const id = Number(args.attachmentId);
        rig.downloadCalls.push(id);
        const rec = rig.downloads[id];
        if (!rec) throw { workerCode: -312, message: `attachment ${id} not found` };
        return rec;
      }
      case "system.openDetached":
        rig.openedExternal.push({ program: "system.openDetached", args: [String(args.target ?? "")] });
        return { opened: true };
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


// =============================================================================
// Unit: downloadWhatsappMedia / whatsappMediaError / attachmentVideoFile(whatsapp)
// =============================================================================

const DATA = "/data/rustsale";
const SPOOL = spoolDir(DATA);
const GOOD = `${SPOOL}/wa-media-9.mp4`;

function unitRig(reply: (op: string, args: Record<string, unknown>) => unknown, opts: { split?: boolean; files?: Record<string, { kind: "file" | "symlink"; size?: number }> } = {}) {
  const media: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const wa: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const reads: string[] = [];
  const files = opts.files ?? { [GOOD]: { kind: "file" as const, size: 3145728 } };
  const caller = (log: typeof media) => ({
    call: async (op: string, args?: Record<string, unknown>) => {
      log.push({ op, args });
      const r = reply(op, args ?? {});
      if (r instanceof Error) throw r;
      return r;
    },
  });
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
    engine: caller(media),
    ...(opts.split === false ? {} : { waEngine: caller(wa) }),
  } as unknown as MediaDeps;
  return { deps, media, wa, reads };
}

const okRecord = { localPath: GOOD, mimeType: "video/mp4", sizeBytes: 3145728 };
const err = (m: string) => new Error(m);

test("RS #529 (unit): downloadWhatsappMedia calls the WhatsApp worker op with {attachmentId} only and answers the spool record", async () => {
  const r = unitRig(() => okRecord);
  const rec = await downloadWhatsappMedia(9, r.deps);
  expect(r.wa).toEqual([{ op: "conversationNetwork.downloadWhatsappMedia", args: { attachmentId: 9 } }]);
  expect(r.media).toEqual([]); // not the media worker
  expect(rec).toEqual(okRecord);
  expect(JSON.stringify(r.wa)).not.toMatch(/media_?key|directPath|direct_path/i); // the key never leaves the worker's DB
});

test("RS #529 (unit): without a waEngine dep the op goes through `engine` (tests/headless)", async () => {
  const r = unitRig(() => okRecord, { split: false });
  await downloadWhatsappMedia(9, r.deps);
  expect(r.media.map((c) => c.op)).toEqual(["conversationNetwork.downloadWhatsappMedia"]);
});

test("RS #529 (unit): bad attachment ids are refused before any call", async () => {
  const r = unitRig(() => okRecord);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, "7" as unknown as number]) {
    let code = "";
    try {
      await downloadWhatsappMedia(bad, r.deps);
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("invalid_request");
  }
  expect(r.wa).toEqual([]);
});

test("RS #529 (unit): the worker's wa_media:<code> errors keep their code and Vietnamese message", async () => {
  const cases: Array<[string, string, string]> = [
    ["wa_media:no_key: Tệp này thiếu khoá giải mã (media_key). Hãy mở trên điện thoại.", "no_key", "thiếu khoá giải mã"],
    ["wa_media:expired: Liên kết tải của tệp đã hết hạn. Hãy mở video trên điện thoại hoặc nhờ người gửi gửi lại.", "expired", "đã hết hạn"],
    ["wa_media:bad_mac: Tệp tải về bị hỏng hoặc bị sửa (MAC sai).", "bad_mac", "MAC sai"],
    ["wa_media:network: Không kết nối được máy chủ WhatsApp.", "network", "WhatsApp"],
    ["wa_media:too_large: Video lớn hơn giới hạn.", "too_large", "giới hạn"],
  ];
  for (const [message, code, needle] of cases) {
    const r = unitRig(() => err(message));
    let caught: { code?: string; message?: string; userMessage?: boolean } | null = null;
    try {
      await downloadWhatsappMedia(9, r.deps);
    } catch (e) {
      caught = e as { code?: string; message?: string; userMessage?: boolean };
    }
    expect(caught?.code).toBe(code);
    expect(caught?.message ?? "").toContain(needle);
    expect(caught?.userMessage).toBe(true);
    expect(caught?.message ?? "").not.toContain("wa_media:");
  }
});

test("RS #529 (unit): an empty worker message falls back to the Vietnamese text of its code; unknown failures are generic", () => {
  expect(whatsappMediaError(err("wa_media:no_key: ")).message).toContain("media_key");
  expect(whatsappMediaError(err("wa_media:expired:")).message).toContain("hết hạn");
  expect(whatsappMediaError(err("worker exited")).code).toBe("wa_media_failed");
  expect(whatsappMediaError(err("worker exited")).message).toContain("Không tải được video WhatsApp");
  expect(whatsappMediaError(err("worker exited")).message).not.toContain("worker exited");
  expect(whatsappMediaError(null).code).toBe("wa_media_failed");
});

test("RS #529 (unit): an answer without a localPath is a not_found, never a blank player", async () => {
  for (const reply of [null, {}, { localPath: "" }, { localPath: 5 }, "ok"]) {
    const r = unitRig(() => reply);
    let code = "";
    try {
      await downloadWhatsappMedia(9, r.deps);
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("not_found");
  }
});

test("RS #529 (unit): attachmentVideoFile(whatsapp) uses the new op, validates the spool file and reads 0 bytes", async () => {
  const r = unitRig(() => okRecord);
  const v = await attachmentVideoFile(9, DATA, r.deps, null, true);
  expect(r.wa.map((c) => c.op)).toEqual(["conversationNetwork.downloadWhatsappMedia"]);
  expect(r.media).toEqual([]);
  expect([v.fileUrl, v.localPath, v.mimeType, v.sizeBytes]).toEqual([`file://${GOOD}`, GOOD, "video/mp4", 3145728]);
  expect(r.reads).toEqual([]);
});

test("RS #529 (unit): a non-WhatsApp video still uses downloadAttachment on the media worker", async () => {
  const r = unitRig(() => ({ id: 9, fileName: "v.mp4", mimeType: "video/mp4", localPath: GOOD }));
  await attachmentVideoFile(9, DATA, r.deps);
  expect(r.media.map((c) => c.op)).toEqual(["conversationNetwork.downloadAttachment"]);
  expect(r.wa).toEqual([]);
});

test("RS #529 (unit): a path the worker answers outside the spool, a symlink or an empty file is refused", async () => {
  const outside = unitRig(() => ({ ...okRecord, localPath: "/etc/passwd" }));
  let c1 = "";
  try {
    await attachmentVideoFile(9, DATA, outside.deps, null, true);
  } catch (e) {
    c1 = (e as { code?: string }).code ?? "";
  }
  expect(c1).not.toBe("");
  const link = unitRig(() => okRecord, { files: { [GOOD]: { kind: "symlink", size: 10 } } });
  let c2 = "";
  try {
    await attachmentVideoFile(9, DATA, link.deps, null, true);
  } catch (e) {
    c2 = (e as { code?: string }).code ?? "";
  }
  expect(c2).toBe("invalid_request");
  const empty = unitRig(() => okRecord, { files: { [GOOD]: { kind: "file", size: 0 } } });
  let c3 = "";
  try {
    await attachmentVideoFile(9, DATA, empty.deps, null, true);
  } catch (e) {
    c3 = (e as { code?: string }).code ?? "";
  }
  expect(c3).toBe("invalid_request");
});

test("RS #529 (unit): a WhatsApp video with a spool copy already on the row plays it without any call", async () => {
  const r = unitRig(() => err("must not be called"));
  const v = await attachmentVideoFile(9, DATA, r.deps, GOOD, true);
  expect(v.localPath).toBe(GOOD);
  expect(r.wa).toEqual([]);
  expect(r.media).toEqual([]);
});

test("RS #529 (unit): isEncryptedRemoteVideo is the router: WhatsApp CDN without a local copy only", () => {
  expect(isEncryptedRemoteVideo({ remoteUrl: WA_REMOTE, localPath: null })).toBe(true);
  expect(isEncryptedRemoteVideo({ remoteUrl: WA_REMOTE, localPath: `${SPOOL}/x.mp4` })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://mmg.whatsapp.net.evil.test/x", localPath: null })).toBe(false);
  expect(isEncryptedRemoteVideo({ remoteUrl: "https://cdn.example/clip.mp4", localPath: null })).toBe(false);
});

test("RS #529 (Alice B2 unit): isWhatsappMediaAttachment routes by channel/host independent of localPath and remoteUrl", () => {
  expect(isWhatsappMediaAttachment({ remoteUrl: null }, "whatsapp")).toBe(true);
  expect(isWhatsappMediaAttachment({ remoteUrl: WA_REMOTE }, "whatsapp")).toBe(true);
  expect(isWhatsappMediaAttachment({ remoteUrl: WA_REMOTE }, null)).toBe(true);
  expect(isWhatsappMediaAttachment({ remoteUrl: "https://cdn.example/clip.mp4" }, "whatsapp")).toBe(true);
  expect(isWhatsappMediaAttachment({ remoteUrl: "https://cdn.example/clip.mp4" }, "zalo")).toBe(false);
  expect(isWhatsappMediaAttachment({ remoteUrl: "https://mmg.whatsapp.net.evil.test/x" }, "zalo")).toBe(false);
  expect(isWhatsappMediaAttachment({ remoteUrl: null }, "zalo")).toBe(false);
  expect(isWhatsappMediaAttachment(null, "whatsapp")).toBe(true);
  expect(isWhatsappMediaAttachment(null, null)).toBe(false);
});

// =============================================================================
// UI: opening a WhatsApp video in the in-app viewer
// =============================================================================

function seedWhatsapp(rig: Rig, attId = 6001) {
  return seedVideo(rig, {
    channel: "whatsapp",
    convId: 7701,
    attId,
    withDownload: false,
    attachment: { id: attId, mediaType: "video", mimeType: "video/mp4", thumbnailUrl: TINY_PNG, remoteUrl: WA_REMOTE, sizeBytes: 3145728 },
    content: null,
  });
}

test("RS #529: a click on a WhatsApp video asks the WhatsApp worker once (attachmentId only), opens the viewer and never uses downloadAttachment", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig);
  const spool = spoolDir(rig.sys.dataDir);
  const p = `${spool}/wa-media-${attId}.mp4`;
  rig.sys.files.set(p, { kind: "file", data: MP4_BYTES });
  rig.waReply = () => ({ localPath: p, mimeType: "video/mp4", sizeBytes: MP4_BYTES.length });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  expect(rig.waCalls).toEqual([]); // looking at the bubble downloads nothing
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-modal", { timeout: 4000 });
  await app.waitUntil(() => rig.waCalls.length >= 1, { timeout: 4000 });
  await settle();
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  expect(rig.downloadCalls).toEqual([]);
  expect(has(app, "chưa giải mã được tệp video")).toBe(false);
  // Headless runs have no data dir, so the host may refuse the spool file: the viewer then shows the player or an error, never a blank.
  expect(app.shows("id:video-viewer-player") || app.shows("id:video-viewer-error")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:video-viewer-modal", { state: "gone", timeout: 4000 });
  app.dispose();
});

test("RS #529: a missing media_key tells the person so (no retry loop of the CDN, a clear Vietnamese message)", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig, 6002);
  rig.waReply = () => new Error("wa_media:no_key: Tệp này thiếu khoá giải mã (media_key) nên RSale không giải mã được. Hãy mở trên điện thoại.");
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(has(app, "thiếu khoá giải mã")).toBe(true);
  expect(has(app, "wa_media:")).toBe(false); // the raw worker code is never shown
  expect(rig.waCalls.length).toBe(1);
  expect(rig.downloadCalls).toEqual([]);
  app.dispose();
});

test("RS #529: an expired WhatsApp link says to open the video on the phone, and Thử lại asks the worker again and plays once it works", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig, 6003);
  rig.waReply = () => new Error("wa_media:expired: Liên kết tải của tệp đã hết hạn. Hãy mở video trên điện thoại hoặc nhờ người gửi gửi lại.");
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(has(app, "đã hết hạn")).toBe(true);
  expect(has(app, "điện thoại")).toBe(true);
  expect(app.shows("id:video-viewer-retry")).toBe(true);
  const spool = spoolDir(rig.sys.dataDir);
  const p = `${spool}/wa-media-${attId}.mp4`;
  rig.sys.files.set(p, { kind: "file", data: MP4_BYTES });
  rig.waReply = () => ({ localPath: p, mimeType: "video/mp4", sizeBytes: MP4_BYTES.length });
  await app.press("id:video-viewer-retry");
  await app.waitUntil(() => rig.waCalls.length >= 2, { timeout: 4000 });
  expect(rig.waCalls).toEqual([{ attachmentId: attId }, { attachmentId: attId }]);
  expect(has(app, "đã hết hạn")).toBe(false);
  app.dispose();
});

test("RS #529: a damaged file (bad MAC) and an unknown worker failure give clear messages", async () => {
  for (const [reply, needle] of [
    [new Error("wa_media:bad_mac: Tệp tải về bị hỏng hoặc bị sửa (MAC sai)."), "MAC sai"],
    [new Error("worker exited"), "Không tải được video WhatsApp"],
  ] as const) {
    const rig = createRig();
    const { convId, attId } = seedWhatsapp(rig, 6004);
    rig.waReply = () => reply;
    const app = await openApp(rig);
    await openVideoConversation(app, convId, attId);
    await app.press(`id:msg-video-${attId}`);
    await app.waitFor("id:video-viewer-error", { timeout: 4000 });
    expect(has(app, needle)).toBe(true);
    expect(has(app, "worker exited")).toBe(false);
    app.dispose();
  }
});

test("RS #529: a non-WhatsApp video still downloads through downloadAttachment, never the WhatsApp op", async () => {
  const rig = createRig();
  const { convId, attId } = seedVideo(rig);
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-modal", { timeout: 4000 });
  await app.waitUntil(() => rig.downloadCalls.length >= 1, { timeout: 4000 });
  expect(rig.waCalls).toEqual([]);
  app.dispose();
});

test("RS #529 (Alice B1): on download failure (bad_mac / no_key), fallback open button is hidden and toolbar open/save are disabled and never call downloadAttachment", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig, 9001);
  rig.waReply = () => new Error("wa_media:bad_mac: Chữ ký (MAC) của tệp không hợp lệ, tệp đã bị loại bỏ.");
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(app.shows("id:video-viewer-open-fallback")).toBe(false);
  expect(app.accessibility("id:video-viewer-open")?.disabled).toBe(true);
  expect(app.accessibility("id:video-viewer-save")?.disabled).toBe(true);
  await expect(app.press("id:video-viewer-open")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:video-viewer-save")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await settle(150);
  expect(rig.downloadCalls).toEqual([]);
  expect(rig.openedExternal).toEqual([]);
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  app.dispose();
});

test("RS #529 (Alice B1): while loading (videoViewLocalPath === null), toolbar open/save are disabled and never call downloadAttachment", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig, 9004);
  const app = await openApp(rig);
  let checkedWhileLoading = false;
  rig.waReply = async () => {
    await app.waitFor("id:video-viewer-loading", { timeout: 4000 });
    expect(app.shows("id:video-viewer-open-fallback")).toBe(false);
    expect(app.accessibility("id:video-viewer-open")?.disabled).toBe(true);
    expect(app.accessibility("id:video-viewer-save")?.disabled).toBe(true);
    await expect(app.press("id:video-viewer-open")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await expect(app.press("id:video-viewer-save")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(rig.downloadCalls).toEqual([]);
    expect(rig.openedExternal).toEqual([]);
    checkedWhileLoading = true;
    return new Error("wa_media:network: cancelled");
  };
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitFor("id:video-viewer-error", { timeout: 4000 });
  expect(checkedWhileLoading).toBe(true);
  expect(rig.downloadCalls).toEqual([]);
  expect(rig.openedExternal).toEqual([]);
  app.dispose();
});

test("RS #529 (Alice B1 + N3): once decrypted into spool, open/save/fallback use the spool path directly (0 downloadAttachment) and reopening reuses cached localPath (0 second WA download)", async () => {
  const rig = createRig();
  const { convId, attId } = seedWhatsapp(rig, 9005);
  const spool = spoolDir(rig.sys.dataDir);
  const p = `${spool}/wa-media-${attId}.mp4`;
  rig.sys.files.set(p, { kind: "file", data: MP4_BYTES });
  rig.waReply = () => ({ localPath: p, mimeType: "video/mp4", sizeBytes: MP4_BYTES.length });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  // In headless runs <Video> emits ERR_ACCESS_DENIED after status === "ready", showing video-viewer-open-fallback;
  // either player or open-fallback proves the decrypted spool file reached status === "ready".
  await app.waitUntil(() => app.shows("id:video-viewer-player") || app.shows("id:video-viewer-open-fallback"), { timeout: 4000 });
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  expect(rig.downloadCalls).toEqual([]);

  // Save directly from the validated decrypted spool file -> exports/, 0 downloadAttachment
  await app.press("id:video-viewer-save");
  await app.waitUntil(() => [...rig.sys.files.keys()].some((k) => k.startsWith(`${exportsDir(rig.sys.dataDir)}/`)), { timeout: 4000 });
  const exported = [...rig.sys.files.entries()].find(([k]) => k.startsWith(`${exportsDir(rig.sys.dataDir)}/`));
  expect(exported).toBeDefined();
  expect(exported?.[1].kind === "file" && exported[1].data ? Array.from(exported[1].data) : []).toEqual(Array.from(MP4_BYTES));
  expect(rig.downloadCalls).toEqual([]);

  // Open externally directly from the validated decrypted spool file -> xdg-open, 0 downloadAttachment
  await app.press("id:video-viewer-open");
  await app.waitUntil(() => rig.openedExternal.length >= 1, { timeout: 4000 });
  expect(rig.downloadCalls).toEqual([]);

  // If headless playback error showed the fallback button, clicking it also uses the spool path directly (0 downloadAttachment)
  if (app.shows("id:video-viewer-open-fallback")) {
    const prevOpens = rig.openedExternal.length;
    await app.press("id:video-viewer-open-fallback");
    await app.waitUntil(() => rig.openedExternal.length > prevOpens, { timeout: 4000 });
    expect(rig.downloadCalls).toEqual([]);
  }

  // Close and reopen the same WhatsApp video in the same session -> att.localPath was cached, so 0 extra WA worker call
  await app.press("id:video-viewer-close");
  await app.waitFor("id:video-viewer-modal", { state: "gone", timeout: 4000 });
  await app.press(`id:msg-video-${attId}`);
  await app.waitUntil(() => app.shows("id:video-viewer-player") || app.shows("id:video-viewer-open-fallback"), { timeout: 4000 });
  await settle(200);
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  expect(rig.downloadCalls).toEqual([]);
  app.dispose();
});

test("RS #529 (Alice B2): a stale/deleted localPath on a WhatsApp video still routes through downloadWhatsappMedia, never downloadAttachment", async () => {
  const rig = createRig();
  const spool = spoolDir(rig.sys.dataDir);
  const attId = 9002;
  const freshPath = `${spool}/wa-media-${attId}.mp4`;
  rig.sys.files.set(freshPath, { kind: "file", data: MP4_BYTES });
  const { convId } = seedVideo(rig, {
    channel: "whatsapp",
    convId: 7702,
    attId,
    withDownload: false,
    attachment: {
      id: attId,
      mediaType: "video",
      mimeType: "video/mp4",
      thumbnailUrl: TINY_PNG,
      remoteUrl: WA_REMOTE,
      localPath: `${spool}/deleted-stale-${attId}.mp4`, // missing on disk
      sizeBytes: 3145728,
    },
    content: null,
  });
  rig.waReply = () => ({ localPath: freshPath, mimeType: "video/mp4", sizeBytes: MP4_BYTES.length });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitUntil(() => app.shows("id:video-viewer-player") || app.shows("id:video-viewer-open-fallback"), { timeout: 4000 });
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  expect(rig.downloadCalls).toEqual([]);
  app.dispose();
});

test("RS #529 (Alice B2): a WhatsApp video with remoteUrl = null (direct_path + media_key only in DB) still routes through downloadWhatsappMedia, never downloadAttachment", async () => {
  const rig = createRig();
  const spool = spoolDir(rig.sys.dataDir);
  const attId = 9003;
  const freshPath = `${spool}/wa-media-${attId}.mp4`;
  rig.sys.files.set(freshPath, { kind: "file", data: MP4_BYTES });
  const { convId } = seedVideo(rig, {
    channel: "whatsapp",
    convId: 7703,
    attId,
    withDownload: false,
    attachment: {
      id: attId,
      mediaType: "video",
      mimeType: "video/mp4",
      thumbnailUrl: TINY_PNG,
      remoteUrl: null,
      localPath: null,
      sizeBytes: 3145728,
    },
    content: null,
  });
  rig.waReply = () => ({ localPath: freshPath, mimeType: "video/mp4", sizeBytes: MP4_BYTES.length });
  const app = await openApp(rig);
  await openVideoConversation(app, convId, attId);
  await app.press(`id:msg-video-${attId}`);
  await app.waitUntil(() => app.shows("id:video-viewer-player") || app.shows("id:video-viewer-open-fallback"), { timeout: 4000 });
  expect(rig.waCalls).toEqual([{ attachmentId: attId }]);
  expect(rig.downloadCalls).toEqual([]);
  app.dispose();
});

// =============================================================================
// Static guards
// =============================================================================

test("RS #529 (static): the op name is wired, the viewer no longer blocks WhatsApp, no key or byte handling in the app", async () => {
  const read = async (url: string) => await (await fetch(url)).text();
  const spool = await read(srcMediaSpool);
  const screen = await read(srcConversationScreen);
  const viewer = await read(srcVideoViewer);
  expect(spool).toContain('"conversationNetwork.downloadWhatsappMedia"');
  expect(spool).toContain("waEngine");
  const fn = spool.slice(spool.indexOf("export async function downloadWhatsappMedia"), spool.indexOf("/** What an image read answers"));
  expect(fn.length).toBeGreaterThan(100);
  expect(/readFile|arrayBuffer|media_?key|directPath/i.test(fn)).toBe(false);
  expect(screen).not.toContain("WHATSAPP_VIDEO_BLOCKED_MESSAGE");
  expect(screen).toContain("isWhatsappMediaAttachment");
  expect(viewer).toContain('playbackError() !== null && props.status() === "ready"');
  expect(/media_?key/i.test(screen)).toBe(false);
});
