/**
 * RS-V4 #391 (Parent #388, rustsale-v4 0.1.0-11):
 *   1. Mũi 2 — Native NSH `<Popover>` click-outside, Escape, mutual exclusion & thread-switch auto-close
 *      for `msg-reaction-picker-*`, `emoji-sticker-popover`, and `quick-template-popover` across all 4 channels
 *      (Zalo, Facebook Messenger, WhatsApp, Email).
 *   2. Mũi 3A — Eliminate `+180 MB` Base64 media RAM leak in `ConversationScreen.tsx` & `mediaSpool.ts`:
 *      - `choose()` & `cleanup()` clear `resolvedMedia`, `mediaFailedIds`, `inFlightMedia`, revoke `blob:` URLs,
 *        and advance `mediaEpoch` so late in-flight promises from a previous thread are dropped & revoked.
 *      - Hard `MAX_RESOLVED_MEDIA = 8` LRU cap inside an open conversation evicts least-recently-used images (24 -> 16 in RS-V4 #399, 16 -> 8 in RS #414).
 *      - `file://` URL path (with `blob:` / `data:` fallbacks) keeps image bytes out of QuickJS heap (`RS-V4 #399`).
 */
import { expect, test } from "nsh/test";
import { Image } from "nsh";
import {
  attachmentMediaDataUrl,
  clearResolvedMedia,
  createMediaLoadController,
  createResolvedMediaLru,
  dataUrlToBlobUrl,
  MAX_RESOLVED_MEDIA,
  putResolvedMedia,
  qrPngDataUrl,
  qrSpoolDir,
  readStagedImageDataUrl,
  revokeMediaUrl,
  touchResolvedMedia,
  type MediaDeps,
} from "./stores/mediaSpool";
import { MAX_RESOLVED_MEDIA as SCREEN_MAX_RESOLVED_MEDIA } from "./screens/ConversationScreen";
import { MessageBubble } from "./components/conversation/MessageBubble";
import { EmojiStickerPopover } from "./components/conversation/EmojiStickerPopover";
import { QuickTemplatesPicker } from "./components/conversation/QuickTemplatesPanel";
import { ComposerBox } from "./components/conversation/ComposerBox";
import type { AttachmentMediaPayload, InboxItem, QuickTemplate } from "./stores/conversationAdv";
import { fakeSystem } from "./gapFakes";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const dir = `/tmp/rs-391-mol-popovers-media-${Date.now()}`;
let seeded: Promise<unknown> | undefined;

async function ensureCore() {
  await Demo.prepare(dir);
  await startTestCore(dir);
  seeded ??= Demo.seed();
  await seeded;
}

async function openConversation(overrides?: TestOverrides, sys = fakeSystem()) {
  await ensureCore();
  const app = await openTestApp({ overrides, sys, platform: "linux", width: 1280, height: 800 });
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return { app, sys };
}

const SAMPLE_TEMPLATES: QuickTemplate[] = [
  {
    id: 1,
    shortcut: "bg",
    title: "Báo giá nhanh",
    bodyText: "Em gửi anh chị bảng báo giá mới nhất ạ.",
    category: "Bán hàng",
    isActive: true,
    usageCount: 3,
    lastUsedAt: "2026-12-15T10:00:00Z",
    createdAt: "2026-12-01T08:00:00Z",
    updatedAt: "2026-12-15T10:00:00Z",
  },
  {
    id: 2,
    shortcut: "chao",
    title: "Chào khách",
    bodyText: "Xin chào anh chị, bên em hỗ trợ ngay ạ.",
    category: "CSKH",
    isActive: true,
    usageCount: 1,
    lastUsedAt: null,
    createdAt: "2026-12-01T08:00:00Z",
    updatedAt: "2026-12-01T08:00:00Z",
  },
];

// =============================================================================
// 1. Unit Tests: LRU-8 Cap, Touch Promotion, Clear, file:// & Blob URL Optimization
// =============================================================================

test("RS-V4 #391/#399/#414: MAX_RESOLVED_MEDIA === 8, LRU evicts strictly oldest and respects touchResolvedMedia", () => {
  expect(MAX_RESOLVED_MEDIA).toBe(8);
  expect(SCREEN_MAX_RESOLVED_MEDIA).toBe(8);

  let state = createResolvedMediaLru<AttachmentMediaPayload>();
  const allEvictedIds: number[] = [];

  // Load 35 images -> size never exceeds 8, oldest 1..27 evicted in order.
  for (let id = 1; id <= 35; id += 1) {
    const res = putResolvedMedia(
      state,
      id,
      { dataUrl: `blob:nsh/img-${id}`, mimeType: "image/png" },
      MAX_RESOLVED_MEDIA,
    );
    state = res.state;
    expect(Object.keys(state.entries).length).toBeLessThanOrEqual(MAX_RESOLVED_MEDIA);
    expect(state.order.length).toBeLessThanOrEqual(MAX_RESOLVED_MEDIA);
    for (const ev of res.evicted) allEvictedIds.push(ev.id);
  }

  expect(Object.keys(state.entries).length).toBe(8);
  expect(allEvictedIds).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
  expect(state.order[0]).toBe(28);
  expect(state.order[state.order.length - 1]).toBe(35);

  // Touching oldest entry (28) promotes it to MRU so next insert (36) evicts 29 instead of 28.
  state = touchResolvedMedia(state, 28);
  expect(state.order[state.order.length - 1]).toBe(28);
  const after36 = putResolvedMedia(state, 36, { dataUrl: "blob:nsh/img-36", mimeType: "image/png" });
  state = after36.state;
  expect(after36.evicted.map((e) => e.id)).toEqual([29]);
  expect(state.entries[28]?.dataUrl).toBe("blob:nsh/img-28");
  expect(state.entries[29]).toBeUndefined();

  // Replacing an existing entry returns its previous payload for revocation.
  const replaced = putResolvedMedia(state, 28, { dataUrl: "blob:nsh/img-28-v2", mimeType: "image/png" });
  state = replaced.state;
  expect(replaced.evicted).toEqual([{ id: 28, payload: { dataUrl: "blob:nsh/img-28", mimeType: "image/png" } }]);
  expect(state.entries[28]?.dataUrl).toBe("blob:nsh/img-28-v2");

  // Clearing empties cache and yields all 8 payloads for revocation.
  const cleared = clearResolvedMedia(state);
  expect(Object.keys(cleared.state.entries).length).toBe(0);
  expect(cleared.state.order).toEqual([]);
  expect(cleared.evicted.length).toBe(8);
});

test("RS-V4 #391: blob: URL creation/revocation works natively on NSH 0.8 and mediaSpool uses blob: when preferBlobUrl=true", async () => {
  const blobUrl = dataUrlToBlobUrl(TINY_PNG);
  expect(blobUrl).not.toBeNull();
  expect(blobUrl!.startsWith("blob:")).toBe(true);
  const size = await Image.getSize(blobUrl!);
  expect(size.width).toBe(1);
  expect(size.height).toBe(1);
  revokeMediaUrl(blobUrl);
  // Safe no-ops for non-blob / nullish inputs
  revokeMediaUrl(null);
  revokeMediaUrl(undefined);
  revokeMediaUrl(TINY_PNG);
  revokeMediaUrl("https://example.com/a.png");

  const dataDir = "/data/rs391";
  const imgPath = `${dataDir}/attachments-spool/stage-391.png`;
  const qrPath = `${qrSpoolDir(dataDir)}/qr-391.png`;
  const files = new Map<string, Uint8Array>([
    [imgPath, TINY_PNG_BYTES],
    [qrPath, TINY_PNG_BYTES],
  ]);
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const deps: MediaDeps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fetchBytes: async () => TINY_PNG_BYTES,
    fs: {
      lstat: async (p) => {
        const b = files.get(p);
        if (!b) throw missing();
        return { isFile: () => true, isSymbolicLink: () => false, size: b.length };
      },
      readFile: async (p) => {
        const b = files.get(p);
        if (!b) throw missing();
        return b;
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      exists: async (p) => files.has(p),
      unlink: async () => undefined,
    },
    uuid: () => "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b",
    engine: {
      call: async () => ({ localPath: imgPath }),
    },
    preferBlobUrl: true,
  };

  const att = await attachmentMediaDataUrl(77, dataDir, deps);
  expect(att.dataUrl.startsWith("blob:")).toBe(true);
  expect(att.mimeType).toBe("image/png");
  const attSz = await Image.getSize(att.dataUrl);
  expect(attSz.width).toBe(1);
  revokeMediaUrl(att.dataUrl);

  const staged = await readStagedImageDataUrl(imgPath, dataDir, deps);
  expect(staged.dataUrl.startsWith("blob:")).toBe(true);
  revokeMediaUrl(staged.dataUrl);

  // QR PNG stays data: URL for Settings/QR consumers
  const qr = await qrPngDataUrl(qrPath, dataDir, deps);
  expect(qr.startsWith("data:image/png;base64,")).toBe(true);
});

test("RS-V4 #399: preferFileUrl=true returns file:// URLs with 0 fs.readFile and skips downloadAttachment when knownLocalPath exists", async () => {
  const dataDir = "/data/rs399";
  const imgPath = `${dataDir}/attachments-spool/att-399.jpg`;
  const qrPath = `${qrSpoolDir(dataDir)}/qr-399.png`;
  const readCalls: string[] = [];
  const engineCalls: string[] = [];
  const files = new Map<string, Uint8Array>([
    [imgPath, TINY_PNG_BYTES],
    [qrPath, TINY_PNG_BYTES],
  ]);
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const deps: MediaDeps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fetchBytes: async () => TINY_PNG_BYTES,
    fs: {
      lstat: async (p) => {
        const b = files.get(p);
        if (!b) throw missing();
        return { isFile: () => true, isSymbolicLink: () => false, size: b.length };
      },
      readFile: async (p) => {
        readCalls.push(p);
        const b = files.get(p);
        if (!b) throw missing();
        return b;
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      exists: async (p) => files.has(p),
      unlink: async () => undefined,
    },
    uuid: () => "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b",
    engine: {
      call: async (op) => {
        engineCalls.push(op);
        return { localPath: imgPath };
      },
    },
    preferFileUrl: true,
    preferBlobUrl: true,
  };

  // Known localPath -> resolves file:// directly, 0 downloadAttachment, 0 readFile
  const att = await attachmentMediaDataUrl(399, dataDir, deps, imgPath, "image/jpeg");
  expect(att.dataUrl).toBe(`file://${imgPath}`);
  expect(att.mimeType).toBe("image/jpeg");
  expect(engineCalls).toEqual([]);
  expect(readCalls).toEqual([]);
  revokeMediaUrl(att.dataUrl);

  // Staged localPath -> resolves file:// directly, 0 readFile
  const staged = await readStagedImageDataUrl(imgPath, dataDir, deps);
  expect(staged.dataUrl).toBe(`file://${imgPath}`);
  expect(readCalls).toEqual([]);

  // QR stays data:image/png;base64,... (reads bytes to verify PNG magic header)
  const qr = await qrPngDataUrl(qrPath, dataDir, deps);
  expect(qr.startsWith("data:image/png;base64,")).toBe(true);
  expect(readCalls).toEqual([qrPath]);
});

test("RS-V4 #391: OpenMausBot UI/UX rules preserved on Popovers & Composer", () => {
  expect(MessageBubble.toString()).toContain("cursor-pointer");
  expect(EmojiStickerPopover.toString()).toContain("cursor-pointer");
  expect(QuickTemplatesPicker.toString()).toContain("cursor-pointer");
  expect(ComposerBox.toString()).not.toContain("ring-focus");
});

// =============================================================================
// 2. E2E Mũi 2: Click-outside, Escape, Mutual Exclusion & Thread Switch across 4 Channels
// =============================================================================

test("RS-V4 #391 (Mũi 2): click-outside, Escape, mutual exclusion & thread switch auto-close across Zalo, Messenger, WhatsApp & Email", async () => {
  const channels = [
    { key: "lead:3911", leadId: 3911, convId: 83911, ch: "zalo", title: "Khách Zalo 391", m1: 39101, m2: 39102 },
    { key: "lead:3912", leadId: 3912, convId: 83912, ch: "messenger", title: "Khách Messenger 391", m1: 39201, m2: 39202 },
    { key: "lead:3913", leadId: 3913, convId: 83913, ch: "whatsapp", title: "Khách WhatsApp 391", m1: 39301, m2: 39302 },
    { key: "lead:3914", leadId: 3914, convId: 83914, ch: "email", title: "Khách Email 391", m1: 39401, m2: 39402 },
  ] as const;

  const inboxItems: InboxItem[] = channels.map((c) => ({
    key: c.key,
    kind: "customer",
    leadId: c.leadId,
    conversationId: c.convId,
    identityId: c.leadId,
    title: c.title,
    avatarUrl: null,
    lastMessagePreview: `Tin nhắn ${c.ch}`,
    lastMessageAt: "2026-12-16T10:00:00Z",
    unreadCount: 0,
    channels: [{ channel: c.ch, messageCount: 2, unreadCount: 0 }],
    replyTargets: [{ conversationId: c.convId, channelAccountId: 1, channel: c.ch, conversationKind: "direct" }],
  }));

  const timelinesByLead: Record<number, unknown[]> = {};
  for (const c of channels) {
    timelinesByLead[c.leadId] = [
      {
        id: c.m1,
        conversationId: c.convId,
        channel: c.ch,
        direction: "inbound",
        contentType: "text",
        textContent: `Tin 1 kênh ${c.ch}`,
        occurredAt: "2026-12-16T09:50:00Z",
        status: "received",
      },
      {
        id: c.m2,
        conversationId: c.convId,
        channel: c.ch,
        direction: "outbound",
        contentType: "text",
        textContent: `Tin 2 kênh ${c.ch}`,
        occurredAt: "2026-12-16T09:55:00Z",
        status: "sent",
      },
    ];
  }

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inboxItems, nextCursor: null, total: inboxItems.length }),
    "ConversationActions.contactTimeline": (leadId: number) => ({
      items: timelinesByLead[leadId] ?? [],
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => SAMPLE_TEMPLATES,
    "ConversationNetwork.setReaction": () => ({ reactions: [] }),
  });

  for (let i = 0; i < channels.length; i += 1) {
    const c = channels[i];
    await app.press(`id:inbox-${c.key}`);
    // RS #432 R3: only Zalo and WhatsApp can send a reaction; Messenger / Email rows have no react button at all.
    const canReact = c.ch === "zalo" || c.ch === "whatsapp";
    await app.waitFor(`id:msg-reply-${c.m1}`, { timeout: 6000 });
    if (canReact) {
      await app.waitFor(`id:msg-react-${c.m1}`, { timeout: 6000 });
      await app.waitFor(`id:msg-react-${c.m2}`, { timeout: 6000 });
    } else {
      expect(app.shows(`id:msg-react-${c.m1}`)).toBe(false);
      expect(app.shows(`id:msg-react-${c.m2}`)).toBe(false);
    }

    if (canReact) {
    // A) Reaction picker: only 1 open at a time (m1 -> m2 mutual exclusion)
    await app.press(`id:msg-react-${c.m1}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { timeout: 4000 });
    await app.press(`id:msg-react-${c.m2}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m2}`, { timeout: 4000 });
    // RS #456: the previous picker leaves with a 150ms fade, so it is gone shortly after (never two open for good).
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { state: "gone", timeout: 4000 });

    // Click outside (sidebar tab) closes reaction picker
    await app.press("id:inbox-tab-all");
    await app.waitFor(`id:msg-reaction-picker-${c.m2}`, { state: "gone", timeout: 4000 });

    // Escape closes reaction picker
    await app.press(`id:msg-react-${c.m1}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { timeout: 4000 });
    await app.keyboard.press("escape");
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { state: "gone", timeout: 4000 });

    // Pressing another message action (Reply) closes reaction picker
    await app.press(`id:msg-react-${c.m1}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { timeout: 4000 });
    await app.press(`id:msg-reply-${c.m1}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { state: "gone", timeout: 4000 });
    await app.press("id:composer-reply-cancel");

    // B) Emoji/Sticker popover: mutual exclusion with reaction picker + click-outside + Escape
    await app.press(`id:msg-react-${c.m1}`);
    await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { timeout: 4000 });
    }
    await app.press("id:composer-emoji-btn");
    await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    // RS #456: the closing popover lingers for its 150ms fade.
    if (canReact) await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { state: "gone", timeout: 4000 });

    // Click outside (sidebar tab) closes emoji popover
    await app.press("id:inbox-tab-all");
    await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

    // Escape closes emoji popover
    await app.press("id:composer-emoji-btn");
    await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    await app.keyboard.press("escape");
    await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

    // Mutual exclusion: Emoji -> Quick Templates
    await app.press("id:composer-emoji-btn");
    await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

    // C) Quick Templates popover: click-outside + Escape (even when search input focused) + slash-open
    await app.press("id:inbox-tab-all");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });

    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-tpl-picker-search", { timeout: 4000 });
    await app.type("id:quick-tpl-picker-search", "bg");
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });

    // Slash-triggered quick templates closes on click-outside
    await app.clear("id:composer");
    await app.type("id:composer", "/bg");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    await app.press("id:inbox-tab-all");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    await app.clear("id:composer");

    // Mutual exclusion: Quick Templates -> Reaction picker
    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    if (canReact) {
      await app.press(`id:msg-react-${c.m1}`);
      await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { timeout: 4000 });
      await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    }

    // Leave a distinct popover open before switching to the next channel to verify thread-switch auto-close
    if (i === 0) {
      // Leave msg-reaction-picker open on Zalo -> switch to Messenger
      expect(app.shows(`id:msg-reaction-picker-${c.m1}`)).toBe(true);
    } else if (i === 1) {
      // Leave emoji-sticker-popover open on Messenger -> switch to WhatsApp
      await app.press("id:composer-emoji-btn");
      await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    } else if (i === 2) {
      // Leave quick-template-popover open on WhatsApp -> switch to Email
      await app.press("id:composer-templates-btn");
      await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    } else {
      // Last channel (Email): switch back to Zalo and confirm popovers are gone
      await app.press("id:inbox-lead:3911");
      await app.waitFor(`id:msg-reaction-picker-${c.m1}`, { state: "gone", timeout: 4000 });
      await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });
      await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    }
  }
});

// =============================================================================
// 3. E2E Mũi 3A: choose() Clear, mediaEpoch Stale Promise Drop & LRU-8 Cap
// =============================================================================

test("RS-V4 #391/#399 (Mũi 3A): createMediaLoadController mediaEpoch drops & revokes stale late resolves/rejects and caps at LRU-8", async () => {
  let latestEntries: Record<number, AttachmentMediaPayload> = {};
  let latestFailed = new Set<number>();
  const revoked: string[] = [];
  const pending = new Map<number, { resolve: (v: AttachmentMediaPayload | null) => void; reject: (e: Error) => void }>();

  const ctrl = createMediaLoadController<AttachmentMediaPayload>({
    fetchMedia: (id) =>
      new Promise<AttachmentMediaPayload | null>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      }),
    onResolvedChange: (entries) => {
      latestEntries = entries;
    },
    onFailedChange: (failed) => {
      latestFailed = failed;
    },
    maxEntries: MAX_RESOLVED_MEDIA,
    toBlobUrl: () => null,
    revokeUrl: (url) => {
      if (url) revoked.push(url);
    },
  });

  // Start 2 in-flight loads in epoch 0 (`101` will resolve late, `102` will reject late)
  ctrl.ensure(101);
  ctrl.ensure(102);
  expect(ctrl.inFlightSize()).toBe(2);
  expect(ctrl.epoch()).toBe(0);

  // Thread switch -> clear() increments mediaEpoch to 1 and empties inFlight
  ctrl.clear();
  expect(ctrl.epoch()).toBe(1);
  expect(ctrl.inFlightSize()).toBe(0);
  expect(Object.keys(latestEntries).length).toBe(0);

  // Stale promises from epoch 0 settle AFTER switch -> MUST NOT enter resolvedMedia or failedIds, MUST revoke blob URL!
  pending.get(101)!.resolve({ dataUrl: "blob:nsh/stale-101", mimeType: "image/png" });
  pending.get(102)!.reject(new Error("stale network error"));
  await Promise.resolve();
  await Promise.resolve();

  expect(latestEntries[101]).toBeUndefined();
  expect(latestFailed.has(102)).toBe(false);
  expect(revoked).toContain("blob:nsh/stale-101");

  // Load 30 images in epoch 1 -> size never exceeds 8 and evicted blob URLs are revoked immediately!
  for (let id = 1; id <= 30; id += 1) {
    ctrl.ensure(id);
    pending.get(id)!.resolve({ dataUrl: `blob:nsh/img-${id}`, mimeType: "image/png" });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.size()).toBeLessThanOrEqual(MAX_RESOLVED_MEDIA);
  }
  expect(ctrl.size()).toBe(8);
  for (let evictedId = 1; evictedId <= 22; evictedId += 1) {
    expect(latestEntries[evictedId]).toBeUndefined();
    expect(revoked).toContain(`blob:nsh/img-${evictedId}`);
  }
  expect(latestEntries[23]?.dataUrl).toBe("blob:nsh/img-23");
  expect(latestEntries[30]?.dataUrl).toBe("blob:nsh/img-30");

  // Clear on next thread switch / unmount revokes all remaining 8 blob URLs
  ctrl.clear();
  expect(ctrl.size()).toBe(0);
  expect(Object.keys(latestEntries).length).toBe(0);
  expect(revoked).toContain("blob:nsh/img-30");
});

test("RS-V4 #391 (Mũi 3A): live ConversationScreen choose() clears resolvedMedia across thread switches", async () => {
  const mediaCalls: number[] = [];

  const inboxItems: InboxItem[] = [
    {
      key: "lead:3921",
      kind: "customer",
      leadId: 3921,
      conversationId: 83921,
      identityId: 3921,
      title: "Hội thoại Ảnh A",
      avatarUrl: null,
      lastMessagePreview: "2 ảnh",
      lastMessageAt: "2026-12-16T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 83921, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "lead:3922",
      kind: "customer",
      leadId: 3922,
      conversationId: 83922,
      identityId: 3922,
      title: "Hội thoại Ảnh B",
      avatarUrl: null,
      lastMessagePreview: "1 ảnh",
      lastMessageAt: "2026-12-16T10:05:00Z",
      unreadCount: 0,
      channels: [{ channel: "messenger", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 83922, channelAccountId: 2, channel: "messenger", conversationKind: "direct" }],
    },
  ];

  const timelines: Record<number, unknown[]> = {
    3921: [
      {
        id: 50101,
        conversationId: 83921,
        channel: "zalo",
        direction: "inbound",
        contentType: "image",
        textContent: "Ảnh A1",
        occurredAt: "2026-12-16T09:50:00Z",
        status: "received",
        attachments: [{ id: 9101, mediaType: "image", mimeType: "image/png", fileName: "a1.png" }],
      },
      {
        id: 50102,
        conversationId: 83921,
        channel: "zalo",
        direction: "inbound",
        contentType: "image",
        textContent: "Ảnh A2",
        occurredAt: "2026-12-16T09:52:00Z",
        status: "received",
        attachments: [{ id: 9102, mediaType: "image", mimeType: "image/png", fileName: "a2.png" }],
      },
    ],
    3922: [
      {
        id: 50201,
        conversationId: 83922,
        channel: "messenger",
        direction: "inbound",
        contentType: "image",
        textContent: "Ảnh B1",
        occurredAt: "2026-12-16T10:01:00Z",
        status: "received",
        attachments: [{ id: 9201, mediaType: "image", mimeType: "image/png", fileName: "b1.png" }],
      },
    ],
  };

  const countCalls = (id: number) => mediaCalls.filter((x) => x === id).length;

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inboxItems, nextCursor: null, total: inboxItems.length }),
    "ConversationActions.contactTimeline": (leadId: number) => ({
      items: timelines[leadId] ?? [],
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "ConversationNetwork.attachmentMediaDataUrl": (attId: number) => {
      mediaCalls.push(attId);
      return { dataUrl: TINY_PNG, mimeType: "image/png", localPath: `/tmp/att-${attId}.png` };
    },
  });

  // 1. Open Thread A -> fetches 9101 & 9102
  await app.press("id:inbox-lead:3921");
  await app.waitFor("id:msg-img-9101", { timeout: 6000 });
  await app.waitFor("id:msg-img-9102", { timeout: 6000 });
  expect(countCalls(9101)).toBe(1);
  expect(countCalls(9102)).toBe(1);

  // 2. Switch to Thread B -> clears Thread A media cache, fetches 9201
  await app.press("id:inbox-lead:3922");
  await app.waitFor("id:msg-img-9201", { timeout: 6000 });
  expect(countCalls(9201)).toBe(1);

  // 3. Switch back to Thread A -> BOTH 9101 & 9102 must re-fetch (proving Thread A was evicted on switch to B)
  await app.press("id:inbox-lead:3921");
  await app.waitFor("id:msg-img-9101", { timeout: 6000 });
  await app.waitFor("id:msg-img-9102", { timeout: 6000 });
  expect(countCalls(9101)).toBe(2);
  expect(countCalls(9102)).toBe(2);

  // 4. Switch back to Thread B -> 9201 also re-fetches (proving Thread B was evicted on switch to A)
  await app.press("id:inbox-lead:3922");
  await app.waitFor("id:msg-img-9201", { timeout: 6000 });
  expect(countCalls(9201)).toBe(2);
});

test("RS-V4 #391/#399 (Mũi 3A): >30 images in one conversation stays capped (bubbles LRU-8, lightbox LRU-2: oldest evicted, recent cached, zero thrash)", async () => {
  const TOTAL_IMAGES = 30;
  const BASE_ATT_ID = 9501;
  const mediaCalls: number[] = [];
  const countCalls = (id: number) => mediaCalls.filter((x) => x === id).length;

  const inboxItems: InboxItem[] = [
    {
      key: "lead:3931",
      kind: "customer",
      leadId: 3931,
      conversationId: 83931,
      identityId: 3931,
      title: "Album 30 Ảnh",
      avatarUrl: null,
      lastMessagePreview: "30 ảnh sản phẩm",
      lastMessageAt: "2026-12-16T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 83931, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];

  // One message carrying 30 image attachments (bubble renders 4-tile collage, gallery browses all 30 slides).
  const attachments = Array.from({ length: TOTAL_IMAGES }, (_, idx) => ({
    id: BASE_ATT_ID + idx,
    mediaType: "image",
    mimeType: "image/png",
    fileName: `photo-${idx + 1}.png`,
  }));

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inboxItems, nextCursor: null, total: 1 }),
    "ConversationActions.contactTimeline": () => ({
      items: [
        {
          id: 50301,
          conversationId: 83931,
          channel: "zalo",
          direction: "inbound",
          contentType: "image",
          textContent: "Gửi full 30 ảnh kho hàng",
          occurredAt: "2026-12-16T09:50:00Z",
          status: "received",
          attachments,
        },
      ],
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "ConversationNetwork.attachmentMediaDataUrl": (attId: number) => {
      mediaCalls.push(attId);
      return { dataUrl: TINY_PNG, mimeType: "image/png", localPath: `/tmp/att-${attId}.png` };
    },
  });

  await app.press("id:inbox-lead:3931");
  await app.waitFor(`id:msg-img-${BASE_ATT_ID}`, { timeout: 6000 });

  // Open Lightbox gallery on slide 0 (`9501`) and step through all 30 slides (`9501..9530`).
  await app.press(`id:msg-img-${BASE_ATT_ID}`);
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });

  for (let step = 0; step < TOTAL_IMAGES - 1; step += 1) {
    await app.press("id:gallery-next-btn");
  }

  // Wait until the 30th image (`9530`) has resolved.
  const lastAttId = BASE_ATT_ID + TOTAL_IMAGES - 1;
  await app.waitUntil(() => countCalls(lastAttId) === 1, { timeout: 6000 });

  // Every image 9501..9530 was fetched once (no infinite eviction thrash loop!).
  expect(countCalls(BASE_ATT_ID)).toBe(1);
  expect(countCalls(BASE_ATT_ID + 20)).toBe(1);
  expect(countCalls(lastAttId)).toBe(1);
  expect(mediaCalls.length).toBe(TOTAL_IMAGES);

  // Jump to slide 28 (`9529`, within the 2 most-recent lightbox entries `9529..9530`) -> CACHE HIT (still 1 call)!
  await app.press("id:gallery-thumb-28");
  await app.wait(100);
  expect(countCalls(BASE_ATT_ID + 28)).toBe(1);

  // Jump back to slide 0 (`9501`): the collage bubble still holds it in the BUBBLE cache (the lightbox never evicts it) -> HIT.
  await app.press("id:gallery-thumb-0");
  await app.wait(100);
  expect(countCalls(BASE_ATT_ID)).toBe(1);

  // Jump to slide 10 (`9511`): not in a bubble, evicted from the 2-entry lightbox cache -> CACHE MISS (re-fetches)!
  await app.press("id:gallery-thumb-10");
  await app.waitUntil(() => countCalls(BASE_ATT_ID + 10) === 2, { timeout: 4000 });
  expect(app.shows("id:gallery-active-image")).toBe(true);
});

test("RS-V4 #399 B1: ConversationScreen forwards att.localPath & att.mimeType to attachmentMediaDataUrl so local spool images skip downloadAttachment", async () => {
  const localSpoolPath = "/tmp/rs-data/attachments-spool/photo-399.jpg";
  const forwardedCalls: Array<{ attId: unknown; localPath: unknown; mimeType: unknown }> = [];
  const engineCalls: string[] = [];

  const inboxItem: InboxItem = {
    key: "lead:3991",
    kind: "customer",
    leadId: 3991,
    title: "Khách 399 FastPath",
    lastMessagePreview: "[Ảnh]",
    lastMessageAt: "2026-12-17T01:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
    replyTargets: [
      {
        conversationId: 3991,
        channelAccountId: 1,
        channel: "zalo",
        accountDisplayName: "Zalo Shop",
        conversationKind: "direct",
      },
    ],
  };

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: [inboxItem], total: 1, nextCursor: null }),
    "ConversationActions.contactTimeline": () => ({
      items: [
        {
          id: 9601,
          conversationId: 3991,
          channel: "zalo",
          direction: "inbound",
          contentType: "image",
          textContent: null,
          occurredAt: "2026-12-17T01:00:00Z",
          status: "received",
          attachments: [
            {
              id: 96010,
              mediaType: "image",
              mimeType: "image/jpeg",
              fileName: "photo-399.jpg",
              localPath: localSpoolPath,
            },
          ],
        },
      ],
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "ConversationNetwork.attachmentMediaDataUrl": async (
      attId: unknown,
      knownLocalPath?: unknown,
      knownMimeType?: unknown,
    ) => {
      forwardedCalls.push({ attId, localPath: knownLocalPath, mimeType: knownMimeType });
      const fakeDeps: MediaDeps = {
        pickFiles: async () => [],
        readClipboardImage: async () => null,
        fetchBytes: async () => new Uint8Array(),
        uuid: () => "00000000-0000-4000-8000-000000000000",
        preferFileUrl: true,
        preferBlobUrl: true,
        fs: {
          lstat: async (p) => {
            if (p === localSpoolPath) {
              return { isFile: () => true, isSymbolicLink: () => false, size: 12345 };
            }
            return { isFile: () => false, isSymbolicLink: () => false, size: 0 };
          },
          readFile: async () => {
            throw new Error("readFile must not be called on file:// fast-path");
          },
          writeFile: async () => {},
          mkdir: async () => {},
          exists: async (p) => p === localSpoolPath,
          unlink: async () => {},
        },
        engine: {
          call: async (op) => {
            engineCalls.push(op);
            throw new Error("downloadAttachment must not be called when localPath exists");
          },
        },
      };
      return attachmentMediaDataUrl(
        attId as number,
        "/tmp/rs-data",
        fakeDeps,
        typeof knownLocalPath === "string" ? knownLocalPath : null,
        typeof knownMimeType === "string" ? knownMimeType : null,
      );
    },
  });

  await app.press("id:inbox-lead:3991");
  await app.waitUntil(() => forwardedCalls.length >= 1, { timeout: 5000 });
  expect(forwardedCalls[0]).toEqual({
    attId: 96010,
    localPath: localSpoolPath,
    mimeType: "image/jpeg",
  });
  expect(engineCalls).toEqual([]);
});
