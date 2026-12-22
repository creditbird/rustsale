/**
 * RS #543 (RSale 0.1.0-48): Molecular & unit verification for:
 *  1. Telegram video timeout (180s), CoreError Vietnamese message in video viewer,
 *     Telegram video thumbnail (`variant: "thumb"`), and `.webm` / `.tgs` sticker rendering.
 *  2. `app/nsh.json` network allowlist (`*.dlfl.vn`, `*.mdchat.me`) and `http://` -> `https://`
 *     upgrade for Zalo CDN URLs (`*.zdn.vn`, `*.zadn.vn`).
 *  3. Zalo birthday ecard (`chat.ecard`): excluded from `LinkPreviewCard`, parsed via `extractZaloEcard`,
 *     rendered with `ZaloEcardBubble` + quick "Gửi lời chúc" composer prefill, and `🎂 <title>` inbox preview.
 *  4. Recalled messages: persistent `rs.ui.showRecalledOriginal` toggle in Settings -> Chung (default ON),
 *     italic + strikethrough original text with "Đã thu hồi" badge, dimmed recalled media, and fallback to
 *     "Tin nhắn đã được thu hồi" when OFF or when original content is absent/legacy placeholder.
 */
import { Storage } from "nsh";
import { expect, open, test, type OpenOptions } from "nsh/test";
import nshManifest from "./nsh.json";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import {
  attachmentThumbnail,
  downloadTelegramMedia,
  inferSpoolImageMime,
  telegramAttachmentThumbnail,
  type MediaDeps,
} from "./stores/mediaSpool";
import {
  TELEGRAM_MEDIA_CALL_TIMEOUT_MS,
  mapTelegramError,
} from "./stores/telegramOps";
import { WorkerError } from "./worker/errors";
import {
  isTgsStickerAttachment,
  isWebmStickerAttachment,
  safeMediaUrl,
  upgradeZaloMediaUrl,
} from "./stores/conversationAdv";
import {
  extractMessageLinkCard,
  extractZaloEcard,
} from "./stores/linkParser";
import {
  formatInboxPreview,
  inboxPreviewText,
  recalledOriginalText,
  type TimelineMessage,
} from "./stores/format";
import { isVideoAttachment } from "./stores/videoAttachment";
import {
  KEY_SHOW_RECALLED_ORIGINAL,
  loadUiPrefs,
  resetUiPrefsForTests,
  setShowRecalledOriginal,
  showRecalledOriginal,
} from "./stores/uiPrefs";
import { resetFailedVideoPosters } from "./components/conversation/VideoBubble";
import { resetMessageBubbleMediaErrorsForTests } from "./components/conversation/MessageBubble";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const WEBM_BYTES = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
const DATA_DIR = "/data/rsale-543";
const SPOOL = spoolDir(DATA_DIR);

type App = Awaited<ReturnType<typeof open>>;
const hasText = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

function fakeMediaDeps(opts: {
  files: Record<string, { bytes: Uint8Array; symlink?: boolean }>;
  tgCall: (op: string, args?: Record<string, unknown>) => Promise<unknown>;
  engineCall?: (op: string, args?: Record<string, unknown>) => Promise<unknown>;
  preferFileUrl?: boolean;
}): MediaDeps {
  return {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    uuid: () => "11111111-1111-4111-8111-111111111111",
    preferFileUrl: opts.preferFileUrl ?? true,
    preferBlobUrl: false,
    fs: {
      lstat: async (p) => {
        const f = opts.files[p];
        if (!f) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return {
          isFile: () => !f.symlink,
          isSymbolicLink: () => f.symlink === true,
          size: f.bytes.length,
        };
      },
      readFile: async (p) => {
        const f = opts.files[p];
        if (!f) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return f.bytes;
      },
      writeFile: async () => {},
      mkdir: async () => {},
      exists: async (p) => Boolean(opts.files[p]),
      unlink: async () => {},
    },
    engine: { call: opts.engineCall ?? (async () => null) },
    tgEngine: { call: opts.tgCall },
  };
}

interface UiRig {
  sys: FakeSystem;
  storage: Map<string, string>;
  inboxRows: Array<Record<string, unknown>>;
  timelinesByLead: Record<number, Array<Record<string, unknown>>>;
  directAccounts: Array<Record<string, unknown>>;
  tgCalls: Array<{ op: string; args: Record<string, unknown> }>;
  onTgMedia?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

function makeUiRig(): UiRig {
  const sys = fakeSystem();
  sys.dataDir = DATA_DIR;
  return {
    sys,
    storage: new Map<string, string>(),
    inboxRows: [],
    timelinesByLead: {},
    directAccounts: [],
    tgCalls: [],
  };
}

async function openUiRig(rig: UiRig): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};
  const prevNsh = gap.nsh ?? {};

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
        return {
          all: rig.inboxRows.length,
          unread: 0,
          unlinked: 0,
          groups: 0,
          channels: {},
          filtered: 0,
        };
      case "conversationActions.contactTimeline": {
        const leadId = Number(args.leadId ?? 0);
        return { items: rig.timelinesByLead[leadId] ?? [], nextCursor: null };
      }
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
          hardware: { hardware_id: "HWID-543", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "telegram.downloadMedia": {
        rig.tgCalls.push({ op, args });
        if (rig.onTgMedia) return await rig.onTgMedia(args);
        throw { workerCode: "APP_ERROR", message: "Tệp không tồn tại trên Telegram." };
      }
      default:
        return null;
    }
  };

  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
    nsh: {
      ...prevNsh,
      "Storage.getItem": async (key: string) => rig.storage.get(key) ?? null,
      "Storage.setItem": async (key: string, value: string) => {
        rig.storage.set(key, value);
        return null;
      },
      "Storage.removeItem": async (key: string) => {
        rig.storage.delete(key);
        return null;
      },
    },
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
// 1. Unit: Telegram timeout, variant="thumb", .webm/.tgs MIME & helpers
// =============================================================================

test("RS #543 (unit): TELEGRAM_MEDIA_CALL_TIMEOUT_MS is 180_000 (3 minutes)", () => {
  expect(TELEGRAM_MEDIA_CALL_TIMEOUT_MS).toBe(180_000);
});

test("RS #543 (unit): inferSpoolImageMime accepts .webm / video/webm and rejects unsafe types", () => {
  expect(inferSpoolImageMime(`${SPOOL}/tg_att_91.webm`)).toBe("video/webm");
  expect(inferSpoolImageMime(`${SPOOL}/tg_att_91.webm`, "video/webm")).toBe("video/webm");
  expect(inferSpoolImageMime(`${SPOOL}/tg_att_91.dat`, "video/webm")).toBe("video/webm");
  expect(inferSpoolImageMime(`${SPOOL}/tg_att_91.png`, "video/webm")).toBeNull();
  expect(inferSpoolImageMime(`${SPOOL}/doc.pdf`, "video/webm")).toBeNull();
  expect(inferSpoolImageMime(`${SPOOL}/vec.svg`)).toBeNull();
  expect(inferSpoolImageMime(`${SPOOL}/clip.mp4`, "video/mp4")).toBeNull();
  expect(isWebmStickerAttachment({ mimeType: "video/webm", fileName: "s.webm" })).toBe(true);
  expect(isWebmStickerAttachment({ mimeType: "application/octet-stream", localPath: `${SPOOL}/tg_att_1.webm` })).toBe(true);
  expect(isTgsStickerAttachment({ mimeType: "application/x-tgsticker", fileName: "a.tgs" })).toBe(true);
  expect(isTgsStickerAttachment({ mimeType: "application/octet-stream", fileName: "a.tgs" })).toBe(true);
  // A .webm sticker is a sticker, never routed into VideoBubble
  expect(isVideoAttachment({ mediaType: "sticker", mimeType: "video/webm" })).toBe(false);
  expect(isVideoAttachment({ mediaType: "video", mimeType: "video/webm" })).toBe(true);
});

test("RS #543 (unit): downloadTelegramMedia & telegramAttachmentThumbnail use variant='thumb' and fall back cleanly", async () => {
  const thumbPath = `${SPOOL}/tg_thumb_501.png`;
  const calls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const deps = fakeMediaDeps({
    files: { [thumbPath]: { bytes: TINY_PNG_BYTES } },
    tgCall: async (op, args) => {
      calls.push({ op, args });
      if (args?.variant === "thumb" && args?.attachmentId === 501) {
        return { attachmentId: 501, localPath: thumbPath, mimeType: "image/png", fileName: "tg_thumb_501.png", sizeBytes: TINY_PNG_BYTES.length };
      }
      if (args?.attachmentId === 502) {
        throw new Error("no thumbnail available");
      }
      if (args?.attachmentId === 503) {
        return { attachmentId: 503, localPath: "/etc/passwd", mimeType: "image/png", sizeBytes: 10 };
      }
      return { attachmentId: 501, localPath: `${SPOOL}/tg_att_501.webm`, mimeType: "video/webm", sizeBytes: WEBM_BYTES.length };
    },
  });

  // Full download omits variant for backward compatibility
  await downloadTelegramMedia(501, deps);
  expect(calls[0]).toEqual({ op: "telegram.downloadMedia", args: { attachmentId: 501 } });

  // Thumb download sends variant: "thumb" and returns validated file:// URL
  const thumb = await telegramAttachmentThumbnail(501, DATA_DIR, deps);
  expect(calls[1]).toEqual({ op: "telegram.downloadMedia", args: { attachmentId: 501, variant: "thumb" } });
  expect(thumb).not.toBeNull();
  expect(thumb?.dataUrl).toBe(`file://${thumbPath}`);
  expect(thumb?.mimeType).toBe("image/png");

  // attachmentThumbnail routes channel="telegram" to telegramAttachmentThumbnail
  const viaCommon = await attachmentThumbnail(501, DATA_DIR, deps, { channel: "telegram" });
  expect(viaCommon?.dataUrl).toBe(`file://${thumbPath}`);

  // Worker error or path outside spool gracefully returns null
  expect(await telegramAttachmentThumbnail(502, DATA_DIR, deps)).toBeNull();
  expect(await telegramAttachmentThumbnail(503, DATA_DIR, deps)).toBeNull();
});

test("RS #543 (unit): mapTelegramError produces CoreError with userMessage=true for Vietnamese APP_ERROR", () => {
  const err = mapTelegramError(new WorkerError("APP_ERROR", "Kết nối DC Telegram bị gián đoạn.", false));
  expect((err as { name?: string }).name).toBe("CoreError");
  expect((err as { userMessage?: boolean }).userMessage).toBe(true);
  expect((err as { message?: string }).message).toBe("Kết nối DC Telegram bị gián đoạn.");
});

// =============================================================================
// 2. Unit: nsh.json allowlist & Zalo http:// -> https:// upgrade
// =============================================================================

test("RS #543 (unit): app/nsh.json allows *.dlfl.vn and *.mdchat.me (HTTPS GET)", () => {
  const httpRules = nshManifest.capabilities.network.http as Array<{ host: string; schemes: string[]; methods: string[] }>;
  for (const host of ["*.dlfl.vn", "*.mdchat.me"]) {
    const rule = httpRules.find((r) => r.host === host);
    expect(rule).toBeDefined();
    expect(rule?.schemes).toEqual(["https"]);
    expect(rule?.methods).toEqual(["GET"]);
  }
});

test("RS #543 (unit): upgradeZaloMediaUrl & safeMediaUrl upgrade http://*.zdn.vn and http://*.zadn.vn only", () => {
  expect(upgradeZaloMediaUrl("http://s120.avatar.talk.zdn.vn/a/b/c.jpg")).toBe("https://s120.avatar.talk.zdn.vn/a/b/c.jpg");
  expect(upgradeZaloMediaUrl("http://res-zalo.zadn.vn/upload/2x_ecardsn_1.png?v=2")).toBe("https://res-zalo.zadn.vn/upload/2x_ecardsn_1.png?v=2");
  expect(safeMediaUrl("http://s120.avatar.talk.zdn.vn/avatar.jpg")).toBe("https://s120.avatar.talk.zdn.vn/avatar.jpg");
  expect(safeMediaUrl("http://photo-1.zadn.vn/x.webp")).toBe("https://photo-1.zadn.vn/x.webp");
  // Non-Zalo HTTP hosts are not rewritten
  expect(upgradeZaloMediaUrl("http://example.com/a.jpg")).toBe("http://example.com/a.jpg");
  expect(upgradeZaloMediaUrl("http://evil-zdn.vn/a.jpg")).toBe("http://evil-zdn.vn/a.jpg");
  expect(upgradeZaloMediaUrl("http://zdn.vn.evil.com/a.jpg")).toBe("http://zdn.vn.evil.com/a.jpg");
  // Unsafe schemes remain blocked
  expect(safeMediaUrl("javascript:alert(1)")).toBeNull();
  expect(safeMediaUrl("file:///etc/passwd")).toBeNull();
});

// =============================================================================
// 3. Unit: Zalo birthday ecard parser, LinkCard exclusion & inbox preview
// =============================================================================

const ECARD_MSG: TimelineMessage = {
  id: 54310,
  conversationId: 701,
  channel: "zalo",
  direction: "inbound",
  contentType: "unsupported",
  rawMsgType: "chat.ecard",
  textContent: "Hãy gửi lời chúc tốt đẹp!",
  content: {
    msgType: "chat.ecard",
    title: "22/12 Sinh nhật của Hoàng Đức Ánh",
    description: "Hãy gửi lời chúc tốt đẹp!",
    href: "http://res-zalo.zadn.vn/upload/media/2x_ecardsn_birthday.png",
    thumb: "http://s120.avatar.talk.zdn.vn/avatar_hoang_duc_anh.jpg",
    action: "show.profile",
    params: JSON.stringify({
      notifyTxt: "Hôm nay là sinh nhật của Hoàng Đức Ánh",
      previewTxt: "22/12 Sinh nhật của Hoàng Đức Ánh",
      actions: [{ type: "send.sticker", title: "Gửi lời chúc" }],
    }),
  },
  occurredAt: "2026-12-22T01:00:00Z",
  status: "received",
};

test("RS #543 (unit): chat.ecard is excluded from LinkCard, parsed cleanly, and formats inbox preview", () => {
  expect(extractMessageLinkCard(ECARD_MSG)).toBeNull();

  // Also excluded when only action="show.profile" + ecard content
  const showProfileEcard: TimelineMessage = { ...ECARD_MSG, rawMsgType: undefined, content: { ...(ECARD_MSG.content ?? {}), msgType: undefined } };
  expect(extractMessageLinkCard(showProfileEcard)).toBeNull();
  expect(extractZaloEcard(showProfileEcard)).not.toBeNull();

  const parsed = extractZaloEcard(ECARD_MSG);
  expect(parsed).toEqual({
    title: "22/12 Sinh nhật của Hoàng Đức Ánh",
    description: "Hãy gửi lời chúc tốt đẹp!",
    notifyText: "Hôm nay là sinh nhật của Hoàng Đức Ánh",
    previewText: "22/12 Sinh nhật của Hoàng Đức Ánh",
    bannerUrl: "https://res-zalo.zadn.vn/upload/media/2x_ecardsn_birthday.png",
    avatarUrl: "https://s120.avatar.talk.zdn.vn/avatar_hoang_duc_anh.jpg",
    hasStickerAction: true,
  });

  expect(formatInboxPreview(ECARD_MSG)).toBe("🎂 22/12 Sinh nhật của Hoàng Đức Ánh");
  expect(inboxPreviewText("Hãy gửi lời chúc tốt đẹp!", "2026-12-22T01:00:00Z", "Hoàng Đức Ánh")).toBe("🎂 Hoàng Đức Ánh");
  expect(inboxPreviewText("🎂 22/12 Sinh nhật của Hoàng Đức Ánh", "2026-12-22T01:00:00Z", "Hoàng Đức Ánh")).toBe(
    "🎂 22/12 Sinh nhật của Hoàng Đức Ánh",
  );
});

// =============================================================================
// 4. Unit: recalledOriginalText & persistent rs.ui.showRecalledOriginal pref
// =============================================================================

test("RS #543 (unit): recalledOriginalText keeps genuine text and rejects legacy placeholders", () => {
  expect(recalledOriginalText({ textContent: "Báo giá gói Pro 12 triệu" })).toBe("Báo giá gói Pro 12 triệu");
  for (const blank of [null, "", "   ", "This message was deleted", "this message was deleted", "Tin nhắn đã được thu hồi", "Tin nhắn đã bị thu hồi"]) {
    expect(recalledOriginalText({ textContent: blank })).toBe("");
  }
});

test("RS #543 (unit): rs.ui.showRecalledOriginal defaults to true and persists across reloads", async () => {
  resetUiPrefsForTests();
  expect(showRecalledOriginal()).toBe(true);
  setShowRecalledOriginal(false);
  expect(showRecalledOriginal()).toBe(false);
  expect(await Storage.getItem(KEY_SHOW_RECALLED_ORIGINAL)).toBe("0");

  resetUiPrefsForTests();
  expect(showRecalledOriginal()).toBe(true);
  await loadUiPrefs();
  expect(showRecalledOriginal()).toBe(false);

  setShowRecalledOriginal(true);
  expect(await Storage.getItem(KEY_SHOW_RECALLED_ORIGINAL)).toBe("1");
  resetUiPrefsForTests();
  await loadUiPrefs();
  expect(showRecalledOriginal()).toBe(true);
});

// =============================================================================
// 5. Molecular UI: Telegram video thumb, CoreError viewer error, .webm/.tgs stickers
// =============================================================================

test("RS #543 (UI): Telegram video thumb, CoreError Vietnamese error, and .webm/.tgs stickers", async () => {
  resetFailedVideoPosters();
  resetMessageBubbleMediaErrorsForTests();

  const rig = makeUiRig();
  const thumbVideoPath = `${SPOOL}/tg_thumb_95431.png`;
  const thumbWebmPath = `${SPOOL}/tg_thumb_95433.png`;
  const thumbTgsPath = `${SPOOL}/tg_thumb_95434.png`;
  const webmStickerPath = `${SPOOL}/tg_att_95433.webm`;
  rig.sys.files.set(thumbVideoPath, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(thumbWebmPath, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(thumbTgsPath, { kind: "file", data: TINY_PNG_BYTES });
  rig.sys.files.set(webmStickerPath, { kind: "file", data: WEBM_BYTES });

  rig.directAccounts = [
    { id: 77, channel: "telegram", accountKey: "tg-77", displayName: "TG Sales", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:5431",
      kind: "customer",
      leadId: 5431,
      conversationId: 9543,
      identityId: 8543,
      title: "Khách Telegram 543",
      lastMessagePreview: "[Video]",
      lastMessageAt: "2026-12-22T02:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "telegram", messageCount: 4, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9543,
          channelAccountId: 77,
          channel: "telegram",
          accountDisplayName: "TG Sales",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T02:00:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5431] = [
    {
      id: 54301,
      conversationId: 9543,
      channel: "telegram",
      direction: "inbound",
      contentType: "video",
      textContent: null,
      occurredAt: "2026-12-22T01:55:00Z",
      status: "received",
      attachments: [
        {
          id: 95431,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "demo.mp4",
          sizeBytes: 5_242_880,
          durationSeconds: 24,
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
    {
      id: 54302,
      conversationId: 9543,
      channel: "telegram",
      direction: "inbound",
      contentType: "video",
      textContent: null,
      occurredAt: "2026-12-22T01:56:00Z",
      status: "received",
      attachments: [
        {
          id: 95432,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "no-thumb.mp4",
          sizeBytes: 1_048_576,
          durationSeconds: 9,
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
    {
      id: 54303,
      conversationId: 9543,
      channel: "telegram",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      occurredAt: "2026-12-22T01:57:00Z",
      status: "received",
      attachments: [
        {
          id: 95433,
          mediaType: "sticker",
          mimeType: "video/webm",
          fileName: "cat_dance.webm",
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
    {
      id: 54304,
      conversationId: 9543,
      channel: "telegram",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      occurredAt: "2026-12-22T01:58:00Z",
      status: "received",
      attachments: [
        {
          id: 95434,
          mediaType: "sticker",
          mimeType: "application/x-tgsticker",
          fileName: "wave.tgs",
          thumbnailUrl: null,
          remoteUrl: null,
          localPath: null,
        },
      ],
    },
  ];

  rig.onTgMedia = (args) => {
    const id = Number(args.attachmentId);
    const variant = args.variant;
    if (variant === "thumb") {
      if (id === 95431) return { attachmentId: id, localPath: thumbVideoPath, mimeType: "image/png", fileName: "tg_thumb_95431.png", sizeBytes: TINY_PNG_BYTES.length };
      if (id === 95433) return { attachmentId: id, localPath: thumbWebmPath, mimeType: "image/png", fileName: "tg_thumb_95433.png", sizeBytes: TINY_PNG_BYTES.length };
      if (id === 95434) return { attachmentId: id, localPath: thumbTgsPath, mimeType: "image/png", fileName: "tg_thumb_95434.png", sizeBytes: TINY_PNG_BYTES.length };
      throw { workerCode: "APP_ERROR", message: "Không có ảnh bìa." };
    }
    if (id === 95433) {
      return { attachmentId: id, localPath: webmStickerPath, mimeType: "video/webm", fileName: "tg_att_95433.webm", sizeBytes: WEBM_BYTES.length };
    }
    // Full download of video 95431 fails with a Vietnamese APP_ERROR -> mapTelegramError -> CoreError(userMessage: true)
    throw { workerCode: "APP_ERROR", message: "Video vượt quá giới hạn 100 MiB hoặc tệp đã hết hạn trên Telegram." };
  };

  const app = await openUiRig(rig);
  await app.waitFor("id:inbox-lead:5431", { timeout: 8000 });
  await app.press("id:inbox-lead:5431");

  // 1) Telegram video 95431 auto-loads variant="thumb" and renders poster image
  await app.waitFor("id:msg-video-poster-95431", { timeout: 6000 });
  expect(rig.tgCalls.some((c) => c.args.attachmentId === 95431 && c.args.variant === "thumb")).toBe(true);

  // 2) Telegram video 95432 without thumb falls back cleanly to placeholder
  await app.waitFor("id:msg-video-placeholder-95432", { timeout: 6000 });

  // 3) Telegram .webm sticker renders inline <Video> (`msg-sticker-video-54303`), not `[Sticker]`
  await app.waitFor("id:msg-sticker-video-54303", { timeout: 6000 });
  expect(app.shows("id:msg-sticker-fallback-54303")).toBe(false);

  // 4) Telegram .tgs sticker renders static thumbnail image (`msg-sticker-54304`), not `[Sticker]`
  await app.waitFor("id:msg-sticker-54304", { timeout: 6000 });
  expect(app.shows("id:msg-sticker-fallback-54304")).toBe(false);
  expect(rig.tgCalls.some((c) => c.args.attachmentId === 95434 && c.args.variant === "thumb")).toBe(true);

  // 5) Opening Telegram video 95431 shows the real Vietnamese CoreError message (not swallowed)
  await app.press("id:msg-video-95431");
  await app.waitFor("id:video-viewer-error", { timeout: 6000 });
  expect(hasText(app, "Video vượt quá giới hạn 100 MiB hoặc tệp đã hết hạn trên Telegram.")).toBe(true);
  await app.press("id:video-viewer-close");
});

// =============================================================================
// 6. Molecular UI: Zalo birthday ecard + composer quick wish + inbox preview
// =============================================================================

test("RS #543 (UI): Zalo chat.ecard renders ZaloEcardBubble (no LinkCard), shows 🎂 preview, and fills composer wish", async () => {
  resetMessageBubbleMediaErrorsForTests();
  const rig = makeUiRig();
  rig.inboxRows = [
    {
      key: "lead:5432",
      kind: "customer",
      leadId: 5432,
      conversationId: 9544,
      identityId: 8544,
      title: "Hoàng Đức Ánh",
      avatarUrl: "http://s120.avatar.talk.zdn.vn/fallback.jpg",
      lastMessagePreview: "Hãy gửi lời chúc tốt đẹp!",
      lastMessageAt: "2026-12-22T01:00:00Z",
      unreadCount: 1,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 1 }],
      replyTargets: [
        {
          conversationId: 9544,
          channelAccountId: 11,
          channel: "zalo",
          accountDisplayName: "Zalo Sale",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T01:00:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5432] = [
    {
      ...ECARD_MSG,
      id: 54321,
      conversationId: 9544,
      content: {
        ...(ECARD_MSG.content ?? {}),
        href: TINY_PNG,
        thumb: TINY_PNG,
      },
    },
  ];

  const app = await openUiRig(rig);
  await app.waitFor("id:inbox-lead:5432", { timeout: 8000 });
  expect(hasText(app, "🎂 Hoàng Đức Ánh")).toBe(true);
  expect(hasText(app, "Hãy gửi lời chúc tốt đẹp!")).toBe(false);

  await app.press("id:inbox-lead:5432");
  await app.waitFor("id:msg-ecard-54321", { timeout: 6000 });
  expect(app.shows("id:msg-ecard-banner-54321")).toBe(true);
  expect(app.shows("id:msg-ecard-avatar-54321")).toBe(true);
  expect(app.shows("id:msg-link-card-54321")).toBe(false);
  expect(hasText(app, "22/12 Sinh nhật của Hoàng Đức Ánh")).toBe(true);
  expect(hasText(app, "Hôm nay là sinh nhật của Hoàng Đức Ánh")).toBe(true);
  expect(hasText(app, "Hãy gửi lời chúc tốt đẹp!")).toBe(false);

  // Quick wish button fills "Chúc mừng sinh nhật!" into composer (and focuses it)
  await app.press("id:msg-ecard-wish-54321");
  await app.waitUntil(() => app.value("id:composer") === "Chúc mừng sinh nhật!", { timeout: 4000 });
});

// =============================================================================
// 7. Molecular UI: Recalled messages italic+strikethrough + Settings toggle
// =============================================================================

test("RS #543 (UI): Settings toggle rs.ui.showRecalledOriginal controls italic+strikethrough recalled text & dimmed media", async () => {
  const rig = makeUiRig();
  rig.inboxRows = [
    {
      key: "lead:5433",
      kind: "customer",
      leadId: 5433,
      conversationId: 9545,
      identityId: 8545,
      title: "Khách Thu Hồi 543",
      lastMessagePreview: "Tin nhắn đã được thu hồi",
      lastMessageAt: "2026-12-22T03:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 9545,
          channelAccountId: 11,
          channel: "zalo",
          accountDisplayName: "Zalo Sale",
          conversationKind: "direct",
          lastMessageAt: "2026-12-22T03:00:00Z",
        },
      ],
    },
  ];
  rig.timelinesByLead[5433] = [
    {
      id: 54331,
      conversationId: 9545,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Báo giá nhầm 99 triệu",
      occurredAt: "2026-12-22T02:50:00Z",
      status: "recalled",
      isRecalled: true,
    },
    {
      id: 54332,
      conversationId: 9545,
      channel: "zalo",
      direction: "outbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-22T02:55:00Z",
      status: "removed",
      removedAt: "2026-12-22T02:56:00Z",
      attachments: [
        {
          id: 95439,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "old-quote.png",
          thumbnailUrl: TINY_PNG,
          remoteUrl: TINY_PNG,
        },
      ],
    },
    {
      id: 54333,
      conversationId: 9545,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "text",
      textContent: "This message was deleted",
      occurredAt: "2026-12-22T02:58:00Z",
      status: "recalled",
      recalled: true,
    },
  ];

  const app = await openUiRig(rig);
  await app.waitFor("id:inbox-lead:5433", { timeout: 8000 });
  await app.press("id:inbox-lead:5433");

  // Default ON: 54331 shows italic+strikethrough original text + "Đã thu hồi", 54332 shows dimmed media, 54333 falls back
  await app.waitFor("id:msg-recalled-text-54331", { timeout: 6000 });
  expect(app.shows("id:msg-recalled-54331")).toBe(true);
  expect(app.shows("id:msg-recalled-badge-54331")).toBe(true);
  expect(hasText(app, "Báo giá nhầm 99 triệu")).toBe(true);
  expect(hasText(app, "Đã thu hồi")).toBe(true);

  expect(app.shows("id:msg-recalled-54332")).toBe(true);
  expect(app.shows("id:msg-recalled-badge-54332")).toBe(true);
  expect(app.shows("id:msg-recalled-media-54332")).toBe(true);

  expect(app.shows("id:msg-recalled-54333")).toBe(true);
  expect(app.shows("id:msg-recalled-text-54333")).toBe(false);
  expect(hasText(app, "Tin nhắn đã được thu hồi")).toBe(true);
  expect(hasText(app, "This message was deleted")).toBe(false);

  // Navigate to Settings -> Chung, verify label & hint, and turn toggle OFF
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-show-recalled-original", { timeout: 8000 });
  expect(hasText(app, "Hiển thị nội dung gốc của tin đã thu hồi")).toBe(true);
  expect(hasText(app, "đối soát CRM")).toBe(true);
  await app.press("id:settings-show-recalled-original");
  await app.waitUntil(() => rig.storage.get(KEY_SHOW_RECALLED_ORIGINAL) === "0", { timeout: 4000 });

  // Return to Conversations: reopen thread and verify 54331 & 54332 hide original text/media and show "Tin nhắn đã được thu hồi"
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:5433", { timeout: 6000 });
  await app.press("id:inbox-lead:5433");
  await app.waitFor("id:msg-recalled-54331", { timeout: 6000 });
  expect(app.shows("id:msg-recalled-text-54331")).toBe(false);
  expect(app.shows("id:msg-recalled-media-54332")).toBe(false);
  expect(hasText(app, "Báo giá nhầm 99 triệu")).toBe(false);
  expect(hasText(app, "Tin nhắn đã được thu hồi")).toBe(true);

  // Turn toggle back ON in Settings and verify original content returns
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-show-recalled-original", { timeout: 8000 });
  await app.press("id:settings-show-recalled-original");
  await app.waitUntil(() => rig.storage.get(KEY_SHOW_RECALLED_ORIGINAL) === "1", { timeout: 4000 });

  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:5433", { timeout: 6000 });
  await app.press("id:inbox-lead:5433");
  await app.waitFor("id:msg-recalled-text-54331", { timeout: 6000 });
  expect(app.shows("id:msg-recalled-media-54332")).toBe(true);
});
