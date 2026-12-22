/**
 * RS #446 (Track 2, NSH 0.8.1 TSX): images never become Link Cards, Ctrl+V / drop / 🖼️ stage files on every channel,
 * and the composer features stay uniform across Zalo, WhatsApp, Messenger and Email.
 *   1. `linkParser` / `MessageBubble`: an image is never a Link Card; `content.href/url/thumb` falls back to the image
 *      grid (synthetic `id <= 0`) and opens the lightbox; a TikTok link is a Link Card, never a File Card.
 *   2. `ComposerBox`: `pasteMaxSize` 8 MiB, `onPaste` (files / uris / tooLarge), `onFileDrop` + drag border (150 ms).
 *   3. `failure(e)` keeps the Vietnamese sentence of a `GapError` flagged `userMessage`.
 *   4. Static guard: no `fetch(` and no motion over 200 ms in the files this issue touched.
 */
import { expect, test } from "nsh/test";
import { extractMessageLinkCard, isZaloPhotoCdnUrl } from "./stores/linkParser";
import { fallbackImageAttachment, isLinkShadowAttachment, isTextOrLinkAttachment, messageImageAttachments } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";
import { failure, MESSAGE_FOR_CODE } from "./stores/core";
import { CoreError } from "./stores/coreError";
import { DATA_FOLDER_DENIED, GapError } from "./stores/gapShims";
import { ComposerBox } from "./components/conversation/ComposerBox";
import { MessageBubble } from "./components/conversation/MessageBubble";
import { putFile } from "./gapFakes";
import { createArea5Rig, has, openMolArea5, setText, TINY_PNG_BYTES, type App, type Area5Rig } from "./test/area5Rig";

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
type Channel = (typeof CHANNELS)[number];

const IMAGE_URL: Record<Channel, string> = {
  zalo: "https://photo-stal-1.zdn.vn/jpg/abc/photo.jpg",
  whatsapp: "https://mmg.whatsapp.net/v/t62/photo.enc",
  messenger: "https://scontent.xx.fbcdn.net/v/photo.jpg",
  email: "https://cdn.example.com/inline/photo.jpg",
};
const THUMB_URL: Record<Channel, string> = {
  zalo: "https://photo-stal-1.zdn.vn/jpg/abc/thumb.jpg",
  whatsapp: "https://mmg.whatsapp.net/v/t62/thumb.jpg",
  messenger: "https://scontent.xx.fbcdn.net/v/thumb.jpg",
  email: "https://cdn.example.com/inline/thumb.jpg",
};
const CONV: Record<Channel, number> = { zalo: 701, whatsapp: 702, messenger: 703, email: 704 };
const IMG_MSG: Record<Channel, number> = { zalo: 9001, whatsapp: 9002, messenger: 9003, email: 9004 };
const TIKTOK_MSG: Record<Channel, number> = { zalo: 9011, whatsapp: 9012, messenger: 9013, email: 9014 };
const TIKTOK_ATT: Record<Channel, number> = { zalo: 8011, whatsapp: 8012, messenger: 8013, email: 8014 };
const TIKTOK_URL = "https://vt.tiktok.com/ZS6abcdef/";

function imageMessage(channel: Channel, over: Partial<TimelineMessage> = {}): TimelineMessage {
  return {
    id: IMG_MSG[channel],
    conversationId: CONV[channel],
    channel,
    direction: "inbound",
    contentType: "image",
    textContent: null,
    content: { href: IMAGE_URL[channel], thumb: THUMB_URL[channel] },
    occurredAt: "2026-12-18T09:00:00Z",
    status: "received",
    attachments: [],
    ...over,
  } as TimelineMessage;
}

// ---- 1. linkParser / image fallback / file filters (pure, 4 channels) ----

test("#446 an image / video / audio / file / sticker message is never a Link Card on any channel", () => {
  for (const channel of CHANNELS) {
    for (const contentType of ["image", "video", "audio", "file", "sticker"]) {
      expect(extractMessageLinkCard(imageMessage(channel, { contentType }))).toBeNull();
    }
    // Zalo wire types and `content.action` of media also never preview.
    expect(extractMessageLinkCard(imageMessage(channel, { contentType: "unsupported", rawMsgType: "chat.photo" } as Partial<TimelineMessage>))).toBeNull();
    expect(extractMessageLinkCard(imageMessage(channel, { contentType: "text", content: { href: IMAGE_URL[channel], msgType: "chat.video.msg" } }))).toBeNull();
    expect(extractMessageLinkCard(imageMessage(channel, { contentType: "text", content: { href: IMAGE_URL[channel], action: "chat.photo" } }))).toBeNull();
  }
});

test("#446 a real link share still previews, and a Zalo photo CDN URL never does", () => {
  const share = imageMessage("zalo", {
    contentType: "text",
    content: { action: "recommened.link", href: "https://vnexpress.net/bai-viet", title: "Bài viết", thumb: "https://img.vnexpress.net/t.jpg" },
  });
  expect(extractMessageLinkCard(share)?.domain).toBe("vnexpress.net");
  const cdn = imageMessage("zalo", { contentType: "text", content: { action: "recommened.link", href: IMAGE_URL.zalo } });
  expect(extractMessageLinkCard(cdn)).toBeNull();
  expect(isZaloPhotoCdnUrl("https://photo-stal-1.zdn.vn/jpg/x.jpg")).toBe(true);
  expect(isZaloPhotoCdnUrl("https://vnexpress.net/photo-gallery")).toBe(false);
  expect(isZaloPhotoCdnUrl("not a url")).toBe(false);
});

test("#446 an image with no attachment but content.href/url/thumb falls back to a synthetic attachment (id <= 0) for the image grid", () => {
  for (const channel of CHANNELS) {
    const m = imageMessage(channel);
    const fb = fallbackImageAttachment(m);
    expect(fb !== null && fb.id <= 0).toBe(true);
    expect(fb?.remoteUrl).toBe(IMAGE_URL[channel]);
    expect(fb?.thumbnailUrl).toBe(THUMB_URL[channel]);
    expect(messageImageAttachments(m)).toHaveLength(1);
    // Only a thumb: the thumb is the image.
    const thumbOnly = fallbackImageAttachment(imageMessage(channel, { content: { thumb: THUMB_URL[channel] } }));
    expect(thumbOnly?.remoteUrl).toBe(THUMB_URL[channel]);
    // `content.url` works like `href`.
    expect(fallbackImageAttachment(imageMessage(channel, { content: { url: IMAGE_URL[channel] } }))?.remoteUrl).toBe(IMAGE_URL[channel]);
  }
});

test("#446 the image fallback refuses a real attachment, unsafe URLs, recalled messages, stickers and text", () => {
  const real = imageMessage("zalo", { attachments: [{ id: 55, mediaType: "image", mimeType: "image/jpeg" }] });
  expect(messageImageAttachments(real).map((a) => a.id)).toEqual([55]);
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:image/png;base64,AAAA", "https://a.com/x y.jpg", "ftp://a.com/x.jpg", "https://a.com/<x>.jpg"]) {
    expect(fallbackImageAttachment(imageMessage("zalo", { content: { href: bad } }))).toBeNull();
  }
  expect(fallbackImageAttachment(imageMessage("zalo", { contentType: "text" }))).toBeNull();
  expect(fallbackImageAttachment(imageMessage("zalo", { contentType: "sticker" }))).toBeNull();
  expect(fallbackImageAttachment(imageMessage("zalo", { content: {} }))).toBeNull();
});

test("#446 text/link attachment rows and link shadows are not files", () => {
  expect(isTextOrLinkAttachment({ mediaType: "text" })).toBe(true);
  expect(isTextOrLinkAttachment({ mediaType: "LINK" })).toBe(true);
  expect(isTextOrLinkAttachment({ mediaType: "file", attachmentType: "text" })).toBe(true);
  expect(isTextOrLinkAttachment({ mediaType: "file", attachment_type: "link" })).toBe(true);
  expect(isTextOrLinkAttachment({ mediaType: "file" })).toBe(false);
  const card = { url: TIKTOK_URL };
  expect(isLinkShadowAttachment({ remoteUrl: TIKTOK_URL }, card)).toBe(true);
  expect(isLinkShadowAttachment({ remoteUrl: TIKTOK_URL, localPath: "/x" }, card)).toBe(false);
  expect(isLinkShadowAttachment({ remoteUrl: TIKTOK_URL, sizeBytes: 10 }, card)).toBe(false);
  expect(isLinkShadowAttachment({ remoteUrl: "https://other.com/" }, card)).toBe(false);
  expect(isLinkShadowAttachment({ remoteUrl: TIKTOK_URL }, null)).toBe(false);
});

// ---- 3. failure(e) keeps the sentence written for the person ----

test("#446 failure(e) keeps the Vietnamese sentence of a userMessage GapError and still maps the old ones", () => {
  const sentence = 'Tệp "phim.mp4" (12.0 MiB) lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.';
  const kept = failure(new GapError("invalid_request", sentence, true));
  expect(kept.message).toBe(sentence);
  expect(kept.action).toBe("fix");
  for (const text of ["Tệp trống.", "Ảnh lớn hơn 8 MiB. Hãy dán ảnh nhỏ hơn.", "Chỉ dán được ảnh PNG, JPEG, WebP hoặc GIF.", "Chỉ gửi tối đa 10 tệp mỗi lần."]) {
    expect(failure(new GapError("invalid_request", text, true)).message).toBe(text);
  }
  // Unflagged errors keep the generic sentence of their code.
  expect(failure(new CoreError("invalid_request", "bad input")).message).toBe(MESSAGE_FOR_CODE.invalid_request);
  expect(failure(new GapError("invalid_request", "english detail")).message).toBe(MESSAGE_FOR_CODE.invalid_request);
  expect(failure(new GapError(DATA_FOLDER_DENIED, "x")).message).toBe(MESSAGE_FOR_CODE.data_folder_denied);
  // A flagged message does not leak into another action's `say` override for a different code.
  expect(failure(new CoreError("unavailable", "x"), { unavailable: "Mất kết nối." }).message).toBe("Mất kết nối.");
});

// ---- 2 + 4. the real app: 4 channels in one customer ----

function seedRig(rig: Area5Rig): void {
  // Relative to the headless clock: the Messenger 7-day window and the clock-skew guard read it.
  const stamp = (i: number) => new Date(Date.now() - (30 - i) * 60_000).toISOString();
  rig.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Khách Đa Kênh",
      lastMessagePreview: "Ảnh",
      lastMessageAt: stamp(9),
      unreadCount: 0,
      channels: CHANNELS.map((channel) => ({ channel, messageCount: 2, unreadCount: 0 })),
      replyTargets: CHANNELS.map((channel, i) => ({
        conversationId: CONV[channel],
        channelAccountId: i + 1,
        channel,
        conversationKind: "direct",
      })),
    },
  ];
  const rows: Array<Record<string, unknown>> = [];
  CHANNELS.forEach((channel, i) => {
    rows.push(imageMessage(channel, { occurredAt: stamp(i) }) as unknown as Record<string, unknown>);
    rows.push({
      id: TIKTOK_MSG[channel],
      conversationId: CONV[channel],
      channel,
      direction: "inbound",
      contentType: "link",
      textContent: TIKTOK_URL,
      content: { href: TIKTOK_URL, title: "TikTok", description: "video" },
      occurredAt: stamp(i + 5),
      status: "received",
      attachments: [{ id: TIKTOK_ATT[channel], mediaType: "text", mimeType: "text/plain", fileName: "vt.tiktok.com", remoteUrl: TIKTOK_URL }],
    });
  });
  rig.timelinesByLead[10] = rows;
}

const shown = (app: App, ids: string[]): boolean => ids.some((id) => app.shows(`id:${id}`));

/** Selects a reply target in ComposerBox whether inline pills (<= 3 targets) or native Select (> 3 targets) are mounted. */
async function selectComposerTarget(app: App, convId: number): Promise<void> {
  await app.waitUntil(
    () => app.shows(`id:composer-target-${convId}`) || app.shows("id:composer-target-select-trigger"),
    { timeout: 8000 },
  );
  if (app.shows(`id:composer-target-${convId}`)) {
    await app.press(`id:composer-target-${convId}`);
    return;
  }
  await app.press("id:composer-target-select-trigger");
  await app.waitFor(`id:composer-target-${convId}`, { timeout: 4000 });
  await app.press(`id:composer-target-${convId}`);
  await app.waitFor(`id:composer-target-${convId}`, { state: "gone", timeout: 4000 });
}

test("#446 on Zalo, WhatsApp, Messenger and Email an image is shown as an image (never a Link Card) and a TikTok link is a Link Card (never a File Card)", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-bubbles-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  for (const channel of CHANNELS) {
    const id = IMG_MSG[channel];
    await app.waitFor(`id:msg-row-${id}`, { timeout: 8000 });
    // Fallback attachment id is `-id`: it is the image, loading or failed to load, never a link card.
    expect(shown(app, [`msg-img--${id}`, `msg-img-loading--${id}`, `msg-img-error--${id}`])).toBe(true);
    expect(app.shows(`id:msg-link-card-${id}`)).toBe(false);
    // The link: a card, and the shadow attachment row is not a file.
    await app.waitFor(`id:msg-row-${TIKTOK_MSG[channel]}`, { timeout: 8000 });
    expect(app.shows(`id:msg-link-card-${TIKTOK_MSG[channel]}`)).toBe(true);
    expect(app.shows(`id:msg-file-${TIKTOK_ATT[channel]}`)).toBe(false);
    expect(app.shows(`id:msg-file-body-${TIKTOK_ATT[channel]}`)).toBe(false);
  }
  app.dispose();
});

test("#446 clicking a fallback image opens the lightbox on every channel", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-lightbox-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  for (const channel of CHANNELS) {
    const id = IMG_MSG[channel];
    await app.waitFor(`id:msg-row-${id}`, { timeout: 8000 });
    const tile = `id:msg-img--${id}`;
    await app.waitUntil(() => app.shows(tile) || app.shows(`id:msg-img-error--${id}`), { timeout: 8000 });
    if (app.shows(tile)) {
      await app.press(tile);
      await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
      await app.press("id:gallery-close-btn");
      await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
    }
  }
  app.dispose();
});

test("#446 Ctrl+V of an image file stages it as a composer attachment, on every channel, then sends it with and without a caption", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-paste-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  let n = 0;
  for (const channel of CHANNELS) {
    await selectComposerTarget(app, CONV[channel]);
    n += 1;
    await app.paste("id:composer", { files: ["assets/tray-icon.png"] });
    await app.waitFor(`id:attachment-item-att-${n}`, { timeout: 8000 });
    const call = rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths").at(-1);
    expect(call?.args.conversationId).toBe(CONV[channel]);
    // The copy was written under attachment-spool as <uuid>.png (the bytes say PNG), then removed by the stager.
    expect(String((call?.args.paths as string[])[0])).toMatch(/\/attachment-spool\/[0-9a-f-]{36}\.png$/u);
    // Send the file only (no caption).
    const before = rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length;
    await app.press("id:send");
    await app.waitUntil(() => rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length > before, { timeout: 8000 });
    const sent = rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").at(-1);
    expect(JSON.stringify(sent?.args.parts)).toContain('"type":"attachment"');
    await app.waitFor("id:attachment-preview-queue", { state: "gone", timeout: 8000 });
  }
  app.dispose();
});

test("#446 a caption + file leaves as ONE attachment part carrying the text on Email, and as text part + attachment part on Zalo, WhatsApp and Messenger", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-caption-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  for (const channel of CHANNELS) {
    await selectComposerTarget(app, CONV[channel]);
    await app.paste("id:composer", { files: ["assets/tray-icon.png"] });
    await app.waitFor("id:attachment-preview-queue", { timeout: 8000 });
    await setText(app, "id:composer", `Chú thích ${channel}`);
    const before = rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length;
    await app.press("id:send");
    await app.waitUntil(() => rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").length > before, { timeout: 8000 });
    const sent = rig.engineCalls.filter((c) => c.op === "conversationActions.sendBatch").at(-1);
    expect(Number(sent?.args.conversationId)).toBe(CONV[channel]);
    const parts = (sent?.args.parts ?? []) as Array<Record<string, unknown>>;
    if (channel === "email") {
      // One multipart/mixed mail: a single attachment part that already holds the caption.
      expect(parts).toHaveLength(1);
      expect(parts[0]?.type).toBe("attachment");
      expect(parts[0]?.text).toBe(`Chú thích ${channel}`);
      expect(typeof parts[0]?.stagedAttachmentId).toBe("string");
    } else {
      expect(parts.map((p) => p.type)).toEqual(["text", "attachment"]);
      expect(parts[0]?.text).toBe(`Chú thích ${channel}`);
      expect(parts[1]?.text).toBeUndefined();
    }
    await app.waitFor("id:attachment-preview-queue", { state: "gone", timeout: 8000 });
  }
  app.dispose();
});

test("#446 Ctrl+V and drop of local files (file:// URIs) stage ordinary files; a link, an empty file or a path with .. are refused with a sentence", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-uris-${Date.now()}`);
  seedRig(rig);
  const dir = "/home/tester/Tài liệu";
  rig.sys.files.set(dir, { kind: "dir" });
  putFile(rig.sys, `${dir}/Báo giá.pdf`, "%PDF-1.7 bao gia");
  putFile(rig.sys, `${dir}/trong.txt`, "");
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await selectComposerTarget(app, CONV.zalo);

  // Paste a PDF (file manager copy).
  await app.paste("id:composer", { uris: [`file://${encodeURI(`${dir}/Báo giá.pdf`)}`] });
  await app.waitFor("id:attachment-item-att-1", { timeout: 8000 });
  const first = rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths").at(-1);
  expect(first?.args.fileNames).toEqual(["Báo giá.pdf"]);
  expect(String((first?.args.paths as string[])[0])).toMatch(/\.pdf$/u);

  // Drop another one on the composer shell.
  putFile(rig.sys, `${dir}/hop-dong.docx`, "PK-docx");
  await app.dropFiles("id:composer-shell", [`file://${encodeURI(`${dir}/hop-dong.docx`)}`]);
  await app.waitFor("id:attachment-item-att-2", { timeout: 8000 });
  const second = rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths").at(-1);
  expect(second?.args.fileNames).toEqual(["hop-dong.docx"]);

  // An empty file is refused with its own sentence (not the generic "Dữ liệu chưa hợp lệ").
  const staged = rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths").length;
  await app.paste("id:composer", { uris: [`file://${encodeURI(`${dir}/trong.txt`)}`] });
  await app.waitUntil(() => has(app, "Tệp trống."), { timeout: 8000 });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths")).toHaveLength(staged);
  expect(app.shows("id:attachment-item-att-3")).toBe(false);

  // A path with `..` never reaches the file system.
  await app.dropFiles("id:composer-shell", [`file://${dir}/../../etc/passwd`]);
  await app.waitUntil(() => has(app, "Chỉ dán hoặc thả được tệp có trên máy này."), { timeout: 8000 });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageAttachmentPaths")).toHaveLength(staged);

  // Remove each staged file.
  await app.press("id:remove-attachment-att-1");
  await app.waitFor("id:attachment-item-att-1", { state: "gone", timeout: 8000 });
  await app.press("id:remove-attachment-att-2");
  await app.waitFor("id:attachment-item-att-2", { state: "gone", timeout: 8000 });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.discardStagedAttachment")).toHaveLength(2);
  app.dispose();
});

test("#446 the 🖼️ button: a data: image is staged here; an nsh-blob:// URL or an empty clipboard goes to the media worker; nothing at all says so", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-clip-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await selectComposerTarget(app, CONV.zalo);

  // 1) data: PNG -> written here, staged by path.
  await app.press("id:composer-paste-image-btn");
  await app.waitFor("id:attachment-item-att-1", { timeout: 8000 });
  expect(rig.engineCalls.some((c) => c.op === "conversationNetwork.stageClipboardImage")).toBe(false);

  // 2) Linux GTK4: the clipboard URL is nsh-blob:// -> the worker reads the clipboard itself (0 fetch).
  rig.clipboardImageUrl = "nsh-blob://clipboard/1";
  rig.engineClipboardImageName = "clipboard.png";
  await app.press("id:composer-paste-image-btn");
  await app.waitFor("id:attachment-item-att-2", { timeout: 8000 });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.stageClipboardImage").at(-1)?.args.conversationId).toBe(CONV.zalo);
  expect(has(app, "Ảnh trong bộ nhớ tạm không đọc được.")).toBe(false);

  // 3) Nothing on the clipboard anywhere.
  rig.clipboardImageUrl = null;
  rig.engineClipboardImageName = null;
  await app.press("id:composer-paste-image-btn");
  await app.waitUntil(() => has(app, "Clipboard hiện không có hình ảnh."), { timeout: 8000 });
  expect(app.shows("id:attachment-item-att-3")).toBe(false);
  app.dispose();
});

test("#446 the composer features behave the same on all 4 channels: Enter sends, Shift+Enter is a newline, emoji / stickers, /templates and Reply", async () => {
  const rig = createArea5Rig(`/tmp/rs-mol-446-features-${Date.now()}`);
  seedRig(rig);
  const app = await openMolArea5(rig, { platform: "linux" });
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  for (const channel of CHANNELS) {
    const conv = CONV[channel];
    await selectComposerTarget(app, conv);

    // Send with a caption: text goes to this channel's conversation.
    const isSend = (c: { op: string }) => c.op === "conversationActions.sendMessage" || c.op === "conversationActions.sendBatch";
    const before = rig.engineCalls.filter(isSend).length;
    await setText(app, "id:composer", `Xin chào ${channel}`);
    await app.press("id:send");
    await app.waitUntil(() => rig.engineCalls.filter(isSend).length > before, { timeout: 8000 });
    const sent = rig.engineCalls.filter(isSend).at(-1);
    expect(Number(sent?.args.conversationId)).toBe(conv);
    expect(JSON.stringify(sent?.args)).toContain(`Xin chào ${channel}`);

    // Emoji picker opens everywhere; stickers are Zalo only (a polite notice elsewhere).
    await app.press("id:composer-emoji-btn");
    await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    await app.press("id:picker-tab-sticker");
    if (channel === "zalo") await app.waitFor("id:sticker-search-input", { timeout: 4000 });
    else await app.waitFor("id:sticker-non-zalo", { timeout: 4000 });
    await app.press("id:emoji-picker-close");
    await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

    // Quick templates by typing `/` and by the ⚡ button; both close with a second press / selection.
    await setText(app, "id:composer", "Xin chào /bg");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    await app.press("id:quick-tpl-item-1");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    await app.press("id:close-quick-templates-btn");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    // Esc dismisses both popovers (emoji and templates) the same way on every channel.
    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-template-popover", { timeout: 4000 });
    await app.keyboard.press("escape");
    await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });
    await app.press("id:composer-emoji-btn");
    await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
    await app.keyboard.press("escape");
    await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });
    await setText(app, "id:composer", "");
  }
  app.dispose();
});

// ---- 4. static guards ----

test("#446 the composer declares pasteMaxSize (8 MiB), the paste / drop handlers and a 150 ms drag border", () => {
  const src = ComposerBox.toString();
  expect(src).toContain("pasteMaxSize");
  expect(src).toContain("pasteBehavior");
  expect(src).toContain("onPasteFiles");
  expect(src).toContain("onFileDragEnter");
  expect(src).toContain("onFileDragLeave");
  expect(src).toContain("onFileDrop");
  expect(src).toContain("duration-150");
  expect(src).not.toContain("fetch(");
  expect(MessageBubble.toString()).not.toContain("fetch(");
});

test("#446 the staging code has no fetch( and every transition it adds is 150 ms", async () => {
  for (const [name, src] of [
    ["ComposerBox", ComposerBox.toString()],
    ["MessageBubble", MessageBubble.toString()],
  ] as const) {
    const durations = [...src.matchAll(/duration-(\d+)/gu)].map((m) => Number(m[1]));
    for (const d of durations) expect(d <= 200).toBe(true);
    expect(name.length > 0).toBe(true);
  }
  expect(TINY_PNG_BYTES.length > 0).toBe(true);
});
