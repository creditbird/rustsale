// Headless tests for RS #124 — Workstream 4: ConversationScreen v2 parity & OpenMausBot UI/UX:
// 1. ChannelBadge in 3 places (inbox row, open header, message bubbles) + multi-channel target switch
// 2. Inline image/sticker/file rendering + ImageGalleryModal lightbox navigation/save/open/close
// 3. OpenMausBot 22px floating composer (no FOCUS ring, no AttachmentStageBar, OS picker, clipboard image, emoji/sticker)
// 4. Full v2 message & thread interactions (reply, react, copy, forward, recall, group members, Zalo sync, delete)
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type OpenTestAppOptions } from "./test/testCore";
import { fakeSystem, putFile, textOf } from "./gapFakes";
import { spoolDir } from "./stores/gapShims";
import { bodyOf, isRecalledMessage, type TimelineMessage } from "./stores/format";
import {
  buildDeleteConversationRequest,
  channelDisplayLabel,
  collectGalleryImages,
  extractStickerInfo,
  filterForwardTargets,
  isImageAttachment,
  isStickerMessage,
  normalizeChannelKey,
  normalizeReactionEmoji,
  reactionIconToCode,
  resolveItemChannels,
  type InboxItem,
} from "./stores/conversationAdv";
import { ComposerBox } from "./components/conversation/ComposerBox";
import { MessageBubble } from "./components/conversation/MessageBubble";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

// Valid 1x1 transparent PNG data URL for headless image rendering tests.
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const dir = `/tmp/rustsale-v3-ui-conv-parity-${Date.now()}`;
let prepared: Promise<unknown> | undefined;

/**
 * The data folder the core really runs on. One `nsh test` process serves several test files on one core, and a second
 * `Host.start(dir)` answers with the folder of the first, so the spool of the app is not always under this file's `dir`.
 */
async function runningDataDir(): Promise<string> {
  prepared ??= (async () => {
    await Demo.prepare(dir);
    await startTestCore(dir);
  })();
  await prepared;
  return (await startTestCore(dir)).dataDir;
}

async function openStubbedConversation(options: OpenTestAppOptions) {
  await runningDataDir();
  const app = await openTestApp(options);
  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}

type App = Awaited<ReturnType<typeof openStubbedConversation>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

// ---- 1. Pure unit tests ----

test("RS #124: channel, media, reaction, forward, delete and recalled helpers behave accurately", () => {
  expect(normalizeChannelKey("Zalo")).toBe("zalo");
  expect(normalizeChannelKey("facebook")).toBe("messenger");
  expect(normalizeChannelKey("Messenger")).toBe("messenger");
  expect(normalizeChannelKey("WhatsApp")).toBe("whatsapp");
  expect(normalizeChannelKey("Email")).toBe("email");
  expect(channelDisplayLabel("messenger")).toBe("Messenger");
  expect(channelDisplayLabel("zalo")).toBe("Zalo");

  expect(
    resolveItemChannels({
      channels: [
        { channel: "zalo", messageCount: 5, unreadCount: 0 },
        { channel: "messenger", messageCount: 2, unreadCount: 1 },
      ],
      replyTargets: [],
    }),
  ).toEqual(["zalo", "messenger"]);

  expect(isImageAttachment({ mediaType: "image", mimeType: "image/png" })).toBe(true);
  expect(isImageAttachment({ mediaType: "document", mimeType: "application/pdf" })).toBe(false);
  expect(isStickerMessage({ contentType: "sticker", attachments: [] })).toBe(true);

  const stickerMsg: TimelineMessage = {
    id: 9,
    direction: "inbound",
    contentType: "sticker",
    textContent: null,
    content: { stickerId: 7788 },
    occurredAt: "2026-12-06T10:00:00Z",
    status: "received",
  };
  expect(extractStickerInfo(stickerMsg)).toEqual({ url: null, stickerId: 7788, attachmentId: null });

  const recalledMsg: TimelineMessage = {
    id: 10,
    direction: "outbound",
    textContent: "secret",
    occurredAt: "2026-12-06T10:01:00Z",
    status: "removed",
  };
  expect(isRecalledMessage(recalledMsg)).toBe(true);
  expect(bodyOf(recalledMsg)).toBe("Tin nhắn đã được thu hồi");

  expect(normalizeReactionEmoji("like")).toBe("👍");
  expect(normalizeReactionEmoji("heart")).toBe("❤️");
  expect(reactionIconToCode("❤️")).toBe("heart");

  const imgs = collectGalleryImages(
    [
      {
        id: 1,
        direction: "inbound",
        contentType: "image",
        textContent: "Ảnh mẫu",
        occurredAt: "2026-12-06T10:00:00Z",
        status: "received",
        attachments: [{ id: 501, mediaType: "image", mimeType: "image/png", fileName: "a.png" }],
      },
    ],
    { 501: { dataUrl: TINY_PNG, localPath: "/tmp/a.png", mimeType: "image/png", fileName: "a.png" } },
  );
  expect(imgs.length).toBe(1);
  expect(imgs[0].src).toBe(TINY_PNG);

  const sampleInbox: InboxItem[] = [
    {
      key: "lead:1",
      kind: "customer",
      leadId: 1,
      title: "Khách A",
      lastMessagePreview: "Hi",
      lastMessageAt: null,
      unreadCount: 0,
      replyTargets: [{ conversationId: 10, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "lead:2",
      kind: "customer",
      leadId: 2,
      title: "Khách B",
      lastMessagePreview: "Hello",
      lastMessageAt: null,
      unreadCount: 0,
      replyTargets: [{ conversationId: 20, channelAccountId: 1, channel: "whatsapp", conversationKind: "direct" }],
    },
  ];
  expect(filterForwardTargets(sampleInbox, 10, "").map((t) => t.conversationId)).toEqual([20]);
  expect(buildDeleteConversationRequest(sampleInbox[0])).toEqual({
    conversationId: null,
    identityId: null,
    leadId: 1,
  });
});

test("RS #124: ComposerBox follows OpenMausBot 22px shell recipe with no blue focus ring", () => {
  const src = ComposerBox.toString();
  expect(src.includes("rounded-[22px]")).toBe(true);
  expect(src.includes("focus-within:border-hairline")).toBe(true);
  expect(src.includes("focus:border-focus")).toBe(false);
  expect(src.includes("ring-focus")).toBe(false);
  expect(src.includes("AttachmentStageBar")).toBe(false);
  expect(MessageBubble.toString().includes("cursor-pointer")).toBe(true);
});

// ---- 2. ChannelBadge (3 places), multi-channel send target, inline media & Lightbox ----

test("RS #124: ChannelBadge renders in inbox/header/bubbles, inline images open Lightbox, stickers & files work", async () => {
  const sys = fakeSystem("linux");
  // The app reads and saves files under the NSH data folder (`sys.dataDir`), the one `nsh.json` grants; the core's own folder is not it.
  const spool = spoolDir(sys.dataDir);
  const pdfPath = `${spool}/hop-dong-2026.pdf`;
  putFile(sys, pdfPath, "PDF");
  putFile(sys, `${spool}/img-501.png`, "PNG");
  putFile(sys, `${spool}/img-502.png`, "PNG");
  const sentMessages: Record<string, unknown>[] = [];
  const detached: Array<{ kind: string; target: string }> = [];

  const inboxItems: InboxItem[] = [
    {
      key: "lead:77",
      kind: "customer",
      leadId: 77,
      title: "Nguyễn Đa Kênh",
      lastMessagePreview: "Đã gửi báo giá + ảnh",
      lastMessageAt: "2026-12-06T09:30:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 2, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 701, channelAccountId: 10, channel: "zalo", conversationKind: "direct" },
        { conversationId: 702, channelAccountId: 11, channel: "whatsapp", conversationKind: "direct" },
      ],
    },
  ];

  const timelineMessages: TimelineMessage[] = [
    {
      id: 1001,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "image",
      textContent: "Ảnh sản phẩm 1",
      occurredAt: "2026-12-06T09:10:00Z",
      status: "received",
      attachments: [
        { id: 501, mediaType: "image", mimeType: "image/png", fileName: "san-pham-1.png", sizeBytes: 12345 },
      ],
    },
    {
      id: 1002,
      conversationId: 702,
      channel: "whatsapp",
      direction: "outbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-06T09:15:00Z",
      status: "sent",
      attachments: [
        { id: 502, mediaType: "image", mimeType: "image/png", fileName: "san-pham-2.png", sizeBytes: 9876 },
      ],
    },
    {
      id: 1003,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "sticker",
      textContent: null,
      content: { stickerId: 8801 },
      occurredAt: "2026-12-06T09:20:00Z",
      status: "received",
    },
    {
      id: 1004,
      conversationId: 701,
      channel: "zalo",
      direction: "inbound",
      contentType: "file",
      textContent: null,
      occurredAt: "2026-12-06T09:25:00Z",
      status: "received",
      attachments: [
        {
          id: 504,
          mediaType: "document",
          mimeType: "application/pdf",
          fileName: "hop-dong-2026.pdf",
          sizeBytes: 102400,
          localPath: pdfPath,
        },
      ],
    },
  ];

  const app = await openStubbedConversation({
    sys,
    overrides: {
      "Conversations.inboxPage": () => ({ items: inboxItems, total: inboxItems.length, nextCursor: null }),
      "ConversationActions.contactTimeline": () => ({ items: timelineMessages, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
      "Leads.details": () => ({ id: 77, name: "Nguyễn Đa Kênh", company: "CreditBird", status: "Qualified", phone: "0901234567", email: null }),
      "Categories.forLead": () => [],
      "ConversationNetwork.attachmentMediaDataUrl": (attId: unknown) => ({
        dataUrl: TINY_PNG,
        localPath: `${spool}/img-${attId}.png`,
        mimeType: "image/png",
        fileName: `san-pham-${attId}.png`,
        sizeBytes: 1024,
      }),
      "ConversationNetwork.stickerDetail": () => ({
        stickerId: 8801,
        cateId: 1,
        stickerType: 1,
        url: TINY_PNG,
      }),
      "ConversationNetwork.downloadAttachment": (attId: unknown) => ({
        id: Number(attId),
        mimeType: Number(attId) === 504 ? "application/pdf" : "image/png",
        fileName: Number(attId) === 504 ? "hop-dong-2026.pdf" : `san-pham-${attId}.png`,
      }),
      "ConversationActions.sendMessage": (req: unknown) => {
        sentMessages.push(req as Record<string, unknown>);
        return { id: 9999 };
      },
      // #438: the util worker's detached launcher.
      "Engine.system.openDetached": (req: unknown) => {
        detached.push(req as { kind: string; target: string });
        return { opened: true };
      },
    },
  });

  // 1) ChannelBadge in inbox row
  await app.waitFor("id:inbox-lead:77", { timeout: 8000 });
  expect(app.shows("id:inbox-channel-badge-lead:77")).toBe(true); // RS #488: one corner icon on the avatar

  await app.press("id:inbox-lead:77");
  await app.waitFor("id:header-channel-filter-all", { timeout: 8000 });

  // 2) Interactive ChannelViewFilter in multi-channel header
  expect(app.shows("id:header-channel-filter-all")).toBe(true);
  expect(app.shows("id:header-channel-filter-zalo")).toBe(true);
  expect(app.shows("id:header-channel-filter-whatsapp")).toBe(true);

  // 3) ChannelBadge on bubbles + inline image / sticker / file
  await app.waitFor("id:msg-channel-badge-1001", { timeout: 8000 });
  expect(app.shows("id:msg-channel-badge-1002")).toBe(true);
  await app.waitFor("id:msg-img-501", { timeout: 8000 });
  await app.waitFor("id:msg-img-502", { timeout: 8000 });
  await app.waitFor("id:msg-sticker-1003", { timeout: 8000 });
  await app.waitFor("id:msg-file-504", { timeout: 8000 });
  expect(has(app, "hop-dong-2026.pdf")).toBe(true);

  // File card open & save buttons
  await app.press("id:msg-file-open-504");
  await app.waitUntil(() => detached.some((r) => r.target.endsWith("/open-cache/504/hop-dong-2026.pdf")), { timeout: 4000 });
  expect(detached[0].kind).toBe("file");
  expect(sys.runs.length).toBe(0);
  await app.press("id:msg-file-save-504");
  await app.waitUntil(() => sys.writes.some((w) => w.path.endsWith("/exports/hop-dong-2026.pdf")), { timeout: 4000 });
  expect(textOf(sys.writes.find((w) => w.path.endsWith("/exports/hop-dong-2026.pdf"))?.data ?? "")).toBe("PDF");

  // Click inline image -> opens ImageGalleryModal lightbox
  // RS #494: the day separator sticks to the top while the thread scrolls; scroll to the start so it sits above the photo.
  await app.scroll("id:chat-list", -4000);
  await app.press("id:msg-img-501");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitUntil(() => has(app, "1 / 2"), { timeout: 4000 });

  await app.press("id:gallery-next-btn");
  await app.waitUntil(() => has(app, "2 / 2"), { timeout: 4000 });

  await app.press("id:gallery-prev-btn");
  await app.waitUntil(() => has(app, "1 / 2"), { timeout: 4000 });

  await app.press("id:gallery-save-btn");
  await app.waitUntil(() => sys.writes.some((w) => w.path.endsWith("/exports/san-pham-501.png")), { timeout: 4000 });

  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });

  // Multi-channel target switcher in composer
  expect(app.shows("id:composer-channel-selector")).toBe(true);
  await app.press("id:composer-target-702");
  await app.type("id:composer", "Gửi qua WhatsApp");
  await app.press("id:send");
  await app.waitUntil(() => sentMessages.length === 1, { timeout: 4000 });
  expect(sentMessages[0].conversationId).toBe(702);
});

// ---- 3. Full v2 interactions: Reply, React, Copy, Forward, Recall, Clipboard Image, Emoji/Sticker, Group, Delete ----

test("RS #124: reply, reaction, copy, forward, recall, clipboard paste, emoji/sticker, group members and delete work", async () => {
  const batches: Record<string, unknown>[] = [];
  const reactionsSent: Record<string, unknown>[] = [];
  const forwardedReqs: Record<string, unknown>[] = [];
  const recalledIds: number[] = [];
  const importedReqs: Record<string, unknown>[] = [];
  const syncedGroupIds: number[] = [];
  const deletedReqs: Record<string, unknown>[] = [];
  let clipboardCalls = 0;

  const inboxItems: InboxItem[] = [
    {
      key: "group:801",
      kind: "group",
      conversationId: 801,
      title: "Nhóm Khách VIP Zalo",
      lastMessagePreview: "Cảm ơn shop",
      lastMessageAt: "2026-12-06T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [
        { conversationId: 801, channelAccountId: 20, channel: "zalo", conversationKind: "group" },
      ],
    },
    {
      key: "lead:802",
      kind: "customer",
      leadId: 802,
      title: "Đích Chuyển Tiếp",
      lastMessagePreview: "Alo",
      lastMessageAt: "2026-12-06T09:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [
        { conversationId: 802, channelAccountId: 20, channel: "zalo", conversationKind: "direct" },
      ],
    },
  ];

  const messages: TimelineMessage[] = [
    {
      id: 2001,
      conversationId: 801,
      channel: "zalo",
      direction: "inbound",
      senderDisplayName: "Anh Nam",
      contentType: "text",
      textContent: "Cho anh xem bảng giá mới",
      occurredAt: "2026-12-06T09:50:00Z",
      status: "received",
      reactions: [],
    },
    {
      id: 2002,
      conversationId: 801,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Dạ em gửi ngay ạ",
      occurredAt: "2026-12-06T09:55:00Z",
      status: "sent",
      reactions: [],
    },
  ];

  const app = await openStubbedConversation({
    overrides: {
      "Conversations.inboxPage": () => ({ items: inboxItems, total: inboxItems.length, nextCursor: null }),
      "Conversations.timeline": () => ({ items: messages, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
      "ConversationActions.sendBatch": (req: unknown) => {
        batches.push(req as Record<string, unknown>);
        return { batchId: "b1", messages: [] };
      },
      "ConversationNetwork.setReaction": (req: unknown) => {
        const r = req as Record<string, unknown>;
        reactionsSent.push(r);
        return {
          reactions: [{ reactionIcon: "👍", count: 1, includesMe: Boolean(r.active), actors: [] }],
        };
      },
      "ConversationNetwork.forwardMessage": (req: unknown) => {
        forwardedReqs.push(req as Record<string, unknown>);
        return {
          clientOperationId: "fwd-1",
          sourceMessageId: 2001,
          status: "sent",
          targets: [{ targetConversationId: 802, status: "sent" }],
        };
      },
      "ConversationNetwork.recallMessage": (req: unknown) => {
        const id = Number((req as { messageId: number }).messageId);
        recalledIds.push(id);
        return {
          ...messages[1],
          status: "removed",
          removedAt: "2026-12-06T10:01:00Z",
          textContent: null,
        };
      },
      "ConversationNetwork.stageClipboardImageFromSystem": () => {
        clipboardCalls += 1;
        return {
          stagedAttachmentId: "clip-1",
          mediaType: "image",
          mimeType: "image/png",
          fileName: "clipboard-1.png",
          fileSizeBytes: 512,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        };
      },
      "ConversationNetwork.readStagedImageDataUrl": () => ({
        dataUrl: TINY_PNG,
        mimeType: "image/png",
      }),
      "ConversationNetwork.discardStagedAttachment": () => true,
      "ConversationNetwork.searchStickers": () => [
        { stickerId: 9001, cateId: 2, stickerType: 1, url: TINY_PNG },
      ],
      "ConversationNetwork.groupMembers": () => [
        {
          identity_id: 51,
          external_id: "uid_51",
          display_name: "Thành Viên A",
          avatar_url: null,
          participant_role: "admin",
          lead_id: null,
          lead_name: null,
          categories: [],
        },
      ],
      "ConversationNetwork.deepScanGroupMembers": () => ({
        members: [
          {
            identity_id: 51,
            external_id: "uid_51",
            display_name: "Thành Viên A",
            avatar_url: null,
            participant_role: "admin",
            lead_id: null,
            lead_name: null,
            categories: [],
          },
        ],
        discovered_count: 1,
        profile_hydrated_count: 1,
        membership_complete: true,
      }),
      "ConversationNetwork.importGroupMembers": (req: unknown) => {
        importedReqs.push(req as Record<string, unknown>);
        return { imported_count: 1, updated_count: 0, skipped_count: 0, assigned_category_ids: [] };
      },
      "ConversationNetwork.syncZaloGroupHistory": (convId: unknown) => {
        syncedGroupIds.push(Number(convId));
        return 12;
      },
      "ConversationActions.deleteConversation": (req: unknown) => {
        deletedReqs.push(req as Record<string, unknown>);
        return { deleted: true };
      },
    },
  });

  await app.waitFor("id:inbox-group:801", { timeout: 8000 });
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-2001", { timeout: 8000 });

  // 1) Copy message text
  await app.press("id:msg-copy-2001");
  await app.waitUntil(() => app.clipboard() === "Cho anh xem bảng giá mới", { timeout: 4000 });

  // 2) Reaction picker + summary pill
  await app.press("id:msg-react-2001");
  await app.waitFor("id:msg-reaction-picker-2001", { timeout: 4000 });
  await app.press("id:msg-react-opt-2001-like");
  // RS #456: the picker leaves with a 150ms fade; wait for it before touching the row beneath.
  await app.waitFor("id:msg-reaction-picker-2001", { state: "gone", timeout: 400 });
  await app.waitFor("id:msg-reaction-2001-0", { timeout: 4000 });
  expect(reactionsSent.length).toBe(1);
  expect(reactionsSent[0].reaction).toBe("like");

  // 3) Reply bar + sendBatch with replyToMessageId
  await app.press("id:msg-reply-2001");
  await app.waitFor("id:composer-reply-bar", { timeout: 4000 });
  await app.type("id:composer", "Gửi anh bảng giá");
  await app.press("id:send");
  await app.waitUntil(() => batches.length === 1, { timeout: 4000 });
  expect(batches[0].replyToMessageId).toBe(2001);

  // 4) Clipboard image paste + real thumbnail
  await app.press("id:composer-paste-image-btn");
  await app.waitFor("id:attachment-thumb-att-1", { timeout: 4000 });
  expect(clipboardCalls).toBe(1);
  await app.press("id:remove-attachment-att-1");
  await app.waitUntil(() => !app.shows("id:attachment-preview-queue"), { timeout: 4000 });

  // 5) Emoji insertion + Zalo Sticker send
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
  await app.press("id:emoji-item-0");
  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-item-9001", { timeout: 4000 });
  await app.press("id:sticker-item-9001");
  await app.waitUntil(() => batches.length === 2, { timeout: 4000 });

  // 6) Forward dialog
  await app.press("id:msg-forward-2001");
  await app.waitFor("id:forward-dialog", { timeout: 4000 });
  await app.press("id:forward-target-802");
  await app.press("id:forward-submit-btn");
  await app.waitUntil(() => forwardedReqs.length === 1, { timeout: 4000 });
  expect(forwardedReqs[0].sourceMessageId).toBe(2001);
  expect(forwardedReqs[0].targetConversationIds).toEqual([802]);

  // 7) Recall outbound message (only outbound has recall button)
  expect(app.shows("id:msg-recall-2001")).toBe(false);
  expect(app.shows("id:msg-recall-2002")).toBe(true);
  await app.press("id:msg-recall-2002");
  await app.waitFor("id:recall-message-modal", { timeout: 4000 });
  await app.press("id:recall-msg-confirm");
  await app.waitFor("id:msg-recalled-2002", { timeout: 4000 });
  expect(recalledIds).toEqual([2002]);

  // 8) Group members modal (deep scan + import) & Zalo group history sync
  await pressMenu(app, "id:conv-sync-group-btn");
  await app.waitUntil(() => syncedGroupIds.includes(801), { timeout: 4000 });

  await pressMenu(app, "id:conv-group-members-btn");
  await app.waitFor("id:group-members-modal", { timeout: 4000 });
  await app.waitFor("id:group-member-row-0", { timeout: 4000 });
  await app.press("id:group-deep-scan-btn");
  await app.waitFor("id:group-scan-summary", { timeout: 4000 });
  await app.press("id:group-import-leads-btn");
  await app.waitUntil(() => importedReqs.length === 1, { timeout: 4000 });
  expect(importedReqs[0].conversation_id).toBe(801);
  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });

  // 9) Delete conversation modal
  await pressMenu(app, "id:conv-delete-btn");
  await app.waitFor("id:delete-conversation-modal", { timeout: 4000 });
  await app.press("id:delete-conv-confirm");
  await app.waitUntil(() => deletedReqs.length === 1, { timeout: 4000 });
  expect(deletedReqs[0]).toEqual({ conversationId: 801, identityId: null, leadId: null });
});

test("RS-V4 #151: a flagged invalid_utf8 message does not block opening the thread", async () => {
  const inboxItems = [
    {
      key: "conversation:951",
      kind: "group",
      leadId: null,
      conversationId: 951,
      identityId: null,
      title: "Hội thoại có tin lỗi mã hóa",
      avatarUrl: null,
      lastMessagePreview: "Tin hợp lệ sau",
      lastMessageAt: "2026-12-06T10:02:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [
        {
          conversationId: 951,
          channelAccountId: 10,
          channel: "zalo",
          accountDisplayName: "Zalo Sale",
          conversationKind: "group",
          lastInboundAt: "2026-12-06T10:02:00Z",
          lastMessageAt: "2026-12-06T10:02:00Z",
        },
      ],
      participantCount: 2,
      participants: [],
    },
  ];

  const messages: TimelineMessage[] = [
    {
      id: 9511,
      conversationId: 951,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin hợp lệ trước",
      occurredAt: "2026-12-06T10:00:00Z",
      status: "received",
      errorMessage: null,
      reactions: [],
    },
    {
      id: 9512,
      conversationId: 951,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "hi ��� bad",
      occurredAt: "2026-12-06T10:01:00Z",
      status: "received",
      errorMessage: "invalid_utf8",
      reactions: [],
    },
    {
      id: 9513,
      conversationId: 951,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Tin hợp lệ sau",
      occurredAt: "2026-12-06T10:02:00Z",
      status: "sent",
      errorMessage: null,
      reactions: [],
    },
  ];

  const app = await openStubbedConversation({
    overrides: {
      "Conversations.inboxPage": () => ({ items: inboxItems, total: 1, nextCursor: null }),
      "Conversations.timeline": () => ({ items: messages, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
    },
  });

  await app.press("id:inbox-conversation:951");
  await app.waitFor("id:msg-bubble-9511", { timeout: 6000 });
  await app.waitFor("id:msg-bubble-9512", { timeout: 6000 });
  await app.waitFor("id:msg-bubble-9513", { timeout: 6000 });

  const has = (needle: string) => app.texts().some((t) => t.includes(needle));
  expect(has("Tin hợp lệ trước")).toBe(true);
  expect(has("Tin hợp lệ sau")).toBe(true);
  expect(has("Tin nhắn có ký tự lỗi mã hóa")).toBe(true);
  expect(app.shows("id:msg-invalid-utf8-9512")).toBe(true);
  expect(app.shows("id:msg-invalid-utf8-9511")).toBe(false);
  expect(app.shows("id:msg-invalid-utf8-9513")).toBe(false);
  expect(has("Chưa tải được tin nhắn")).toBe(false);
});
