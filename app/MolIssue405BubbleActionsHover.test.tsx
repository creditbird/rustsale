/**
 * RS-V4 #405: Hide message bubble action row by default and reveal only on hover,
 * keyboard focus-within, or while the message's action popover is open — with
 * 0 extra vertical height on clustered messages and 0 per-row signals inside `<List>`.
 */
import { expect, test } from "nsh/test";
import { MessageBubble } from "./components/conversation/MessageBubble";
import type { InboxItem } from "./stores/conversationAdv";
import { fakeSystem } from "./gapFakes";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";

const dir = `/tmp/rs-405-bubble-actions-${Date.now()}`;
let seeded: Promise<unknown> | undefined;

async function ensureCore() {
  await Demo.prepare(dir);
  await startTestCore(dir);
  seeded ??= Demo.seed();
  await seeded;
}

async function openConversation(
  overrides?: TestOverrides,
  size: { width: number; height: number } = { width: 1280, height: 800 },
) {
  await ensureCore();
  const sys = fakeSystem();
  const app = await openTestApp({
    overrides,
    sys,
    platform: "linux",
    width: size.width,
    height: size.height,
  });
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return { app, sys };
}

function makeInbox(leadId: number, convId: number, title: string): InboxItem {
  return {
    key: `lead:${leadId}`,
    kind: "customer",
    leadId,
    conversationId: convId,
    identityId: leadId,
    title,
    avatarUrl: null,
    lastMessagePreview: "Tin mới",
    lastMessageAt: "2026-12-17T08:50:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
    replyTargets: [{ conversationId: convId, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
  };
}

test("RS-V4 #405: MessageBubble uses 0 per-row signals, 0 raw hex, and native NSH group hover/focus-within", () => {
  const src = MessageBubble.toString();
  // No signal() created inside the per-row MessageBubble component itself
  expect(src).not.toContain("signal(");
  // Uses native NSH group hover/focus-within + opacity transition + cursor-pointer
  expect(src).toContain("group/msg");
  expect(src).toContain("group-hover/msg:opacity-100");
  expect(src).toContain("group-focus-within/msg:opacity-100");
  expect(src).toContain("transition-opacity");
  expect(src).toContain("cursor-pointer");
  // No raw hex colors in MessageBubble
  expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});

test("RS-V4 #405: action row is hidden by default with 0 extra vertical height, reveals on hover/popover, and hides again", async () => {
  const leadId = 4051;
  const convId = 84051;
  const inbox = [makeInbox(leadId, convId, "Khách cụm tin #405")];
  const timeline = [
    {
      id: 40501,
      conversationId: convId,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Anh ơi báo giá giúp em gói Pro nhé",
      occurredAt: "2026-12-17T08:40:00Z",
      status: "received",
    },
    {
      id: 40502,
      conversationId: convId,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Em cần triển khai cho 5 máy trong tuần này",
      occurredAt: "2026-12-17T08:40:45Z",
      status: "received",
    },
    {
      id: 40503,
      conversationId: convId,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Dạ em gửi bảng giá chi tiết ngay ạ",
      occurredAt: "2026-12-17T08:41:10Z",
      status: "sent",
    },
    {
      id: 40504,
      conversationId: convId,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent: "Tin đã thu hồi",
      isRecalled: true,
      occurredAt: "2026-12-17T08:41:30Z",
      status: "recalled",
    },
  ];

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inbox, nextCursor: null, total: 1 }),
    "ConversationActions.contactTimeline": () => ({ items: timeline, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationNetwork.setReaction": () => ({ reactions: [] }),
  });

  await app.press(`id:inbox-lead:${leadId}`);
  await app.waitFor("id:msg-bubble-40501", { timeout: 6000 });
  await app.waitFor("id:msg-bubble-40503", { timeout: 6000 });
  await app.waitFor("id:msg-recalled-40504", { timeout: 6000 });

  // Move pointer away from the timeline to ensure clean unhovered baseline
  await app.hover("id:inbox-tab-all");

  // 1) Hidden by default on all non-recalled messages; absent on recalled message
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions-40502")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions-40503")?.effectiveOpacity).toBe(0);
  expect(app.shows("id:msg-actions-40504")).toBe(false);

  // 2) Cluster continuation adds 0 extra vertical height (actions sit horizontally beside the bubble)
  const contRow = app.layout("id:msg-row-40502");
  const contBubble = app.layout("id:msg-bubble-40502");
  const contActions = app.layout("id:msg-actions-40502");
  expect(contRow).not.toBeNull();
  expect(contBubble).not.toBeNull();
  expect(contActions).not.toBeNull();
  // Continuation row padding is pt-0.5 (2pt) + pb-0.5 (2pt) = 4pt total (no +26pt vertical strip)
  expect(contRow!.height).toBeLessThanOrEqual(contBubble!.height + 8);
  // Inbound actions sit to the right of the bubble on 1280px desktop, never overlapping it
  expect(contActions!.x).toBeGreaterThanOrEqual(contBubble!.x + contBubble!.width);
  expect(contActions!.y).toBeGreaterThanOrEqual(contBubble!.y);
  expect(contActions!.y + contActions!.height).toBeLessThanOrEqual(contBubble!.y + contBubble!.height + 2);

  // Outbound actions sit to the left of the outbound bubble on 1280px desktop
  const outBubble = app.layout("id:msg-bubble-40503");
  const outActions = app.layout("id:msg-actions-40503");
  expect(outBubble).not.toBeNull();
  expect(outActions).not.toBeNull();
  expect(outActions!.x + outActions!.width).toBeLessThanOrEqual(outBubble!.x);

  // 3) Hover reveals only the hovered message's action bar (and stays visible when moving pointer onto the action pill)
  await app.hover("id:msg-bubble-40501");
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:msg-actions-40502")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions-40503")?.effectiveOpacity).toBe(0);
  await app.hover("id:msg-actions-40501");
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(1);

  // Moving hover to another bubble switches visibility cleanly
  await app.hover("id:msg-bubble-40503");
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions-40503")?.effectiveOpacity).toBe(1);

  // Moving pointer out of the timeline hides all action bars
  await app.hover("id:inbox-tab-all");
  expect(app.viewStyle("id:msg-actions-40503")?.effectiveOpacity).toBe(0);

  // 4) Open reaction popover pins that message's action bar visible even after pointer leaves
  await app.hover("id:msg-bubble-40501");
  await app.press("id:msg-react-40501");
  await app.waitFor("id:msg-reaction-picker-40501", { timeout: 4000 });
  await app.hover("id:inbox-tab-all");
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:msg-actions-40502")?.effectiveOpacity).toBe(0);

  // Hovering a second bubble keeps m1 visible (popover open) and reveals m2 (hovered)
  await app.hover("id:msg-bubble-40502");
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:msg-actions-40502")?.effectiveOpacity).toBe(1);

  // Closing popover via Escape hides m1 once pointer is away
  await app.hover("id:inbox-tab-all");
  await app.keyboard.press("escape");
  await app.waitFor("id:msg-reaction-picker-40501", { state: "gone", timeout: 4000 });
  expect(app.viewStyle("id:msg-actions-40501")?.effectiveOpacity).toBe(0);
});

test("RS-V4 #405: keyboard focus-within reveals the message action bar without mouse hover", async () => {
  const leadId = 4052;
  const convId = 84052;
  const inbox = [makeInbox(leadId, convId, "Khách bàn phím #405")];
  const timeline = [
    {
      id: 40511,
      conversationId: convId,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Kiểm tra điều hướng bàn phím Tab",
      occurredAt: "2026-12-17T08:42:00Z",
      status: "received",
    },
  ];

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inbox, nextCursor: null, total: 1 }),
    "ConversationActions.contactTimeline": () => ({ items: timeline, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
  });

  await app.press(`id:inbox-lead:${leadId}`);
  await app.waitFor("id:msg-bubble-40511", { timeout: 6000 });
  await app.hover("id:inbox-tab-all");
  expect(app.viewStyle("id:msg-actions-40511")?.effectiveOpacity).toBe(0);

  // Tab through controls without hovering the message until focus reaches inside msg-row-40511
  // RS #426: the inbox rows carry hover actions (pin / mute / unread) and the header has pin / mute / info, so more Tab stops come first.
  let revealedByFocus = false;
  for (let i = 0; i < 64; i += 1) {
    await app.keyboard.press("tab");
    if (app.viewStyle("id:msg-actions-40511")?.effectiveOpacity === 1) {
      revealedByFocus = true;
      break;
    }
  }
  expect(revealedByFocus).toBe(true);

  // Tabbing out past the message's action buttons hides the action bar again
  let hiddenAfterBlur = false;
  for (let i = 0; i < 12; i += 1) {
    await app.keyboard.press("tab");
    if (app.viewStyle("id:msg-actions-40511")?.effectiveOpacity === 0) {
      hiddenAfterBlur = true;
      break;
    }
  }
  expect(hiddenAfterBlur).toBe(true);
});

test("RS-V4 #405: narrow 960x600 viewport keeps wide-bubble actions inside bounds with 0 clipping", async () => {
  const leadId = 4053;
  const convId = 84053;
  const inbox = [makeInbox(leadId, convId, "Khách màn 960 #405")];
  const timeline = [
    {
      id: 40521,
      conversationId: convId,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent:
        "Tin nhắn rất dài để kiểm tra bố cục thanh hành động nổi trên cửa sổ tối thiểu 960x600 mà không tràn viền hay bị cắt nút nào cả.",
      occurredAt: "2026-12-17T08:43:00Z",
      status: "received",
    },
    {
      id: 40522,
      conversationId: convId,
      channel: "zalo",
      direction: "outbound",
      contentType: "text",
      textContent:
        "Phản hồi dài từ phía nhân viên cũng phải giữ đủ 6 nút hành động bên trong khung chat ở độ rộng tối thiểu 960x600.",
      occurredAt: "2026-12-17T08:43:30Z",
      status: "sent",
    },
  ];

  const { app } = await openConversation(
    {
      "Conversations.inboxPage": () => ({ items: inbox, nextCursor: null, total: 1 }),
      "ConversationActions.contactTimeline": () => ({ items: timeline, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
    },
    { width: 960, height: 600 },
  );

  await app.press(`id:inbox-lead:${leadId}`);
  await app.waitFor("id:msg-bubble-40521", { timeout: 6000 });
  await app.hover("id:inbox-tab-all");
  expect(app.viewStyle("id:msg-actions-40521")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions-40522")?.effectiveOpacity).toBe(0);

  for (const id of [40521, 40522]) {
    await app.hover(`id:msg-bubble-${id}`);
    expect(app.viewStyle(`id:msg-actions-${id}`)?.effectiveOpacity).toBe(1);
    const box = app.layout(`id:msg-actions-${id}`);
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(960);
    expect(box!.clipped).toBe(false);
  }
});

test("RS-V4 #405: scrolling a 60-message <List> recycles cells cleanly with 0 leaked visible action rows", async () => {
  const leadId = 4054;
  const convId = 84054;
  const inbox = [makeInbox(leadId, convId, "Khách 60 tin #405")];
  const timeline = Array.from({ length: 60 }, (_, i) => ({
    id: 40600 + i,
    conversationId: convId,
    channel: "zalo",
    direction: i % 2 === 0 ? "inbound" : "outbound",
    contentType: "text",
    textContent: `Tin nhắn tái chế số ${i + 1}`,
    occurredAt: new Date(Date.UTC(2026, 11, 17, 7, Math.floor(i / 2), (i % 2) * 30)).toISOString(),
    status: i % 2 === 0 ? "received" : "sent",
  }));

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: inbox, nextCursor: null, total: 1 }),
    "ConversationActions.contactTimeline": () => ({ items: timeline, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
  });

  await app.press(`id:inbox-lead:${leadId}`);
  await app.waitFor("id:msg-bubble-40659", { timeout: 6000 });

  // Open reaction popover on the newest message, then scroll far up to recycle cells
  await app.hover("id:msg-bubble-40659");
  await app.press("id:msg-react-40659");
  await app.waitFor("id:msg-reaction-picker-40659", { timeout: 4000 });
  expect(app.viewStyle("id:msg-actions-40659")?.effectiveOpacity).toBe(1);

  await app.hover("id:inbox-tab-all");
  await app.scroll("id:chat-list", -4000);
  await app.waitFor("id:msg-reaction-picker-40659", { state: "gone", timeout: 4000 });

  // Check every visible row near the top has opacity 0 (no recycled visible state)
  let checked = 0;
  for (let i = 0; i < 60; i += 1) {
    const id = 40600 + i;
    if (app.shows(`id:msg-actions-${id}`)) {
      expect(app.viewStyle(`id:msg-actions-${id}`)?.effectiveOpacity).toBe(0);
      checked += 1;
    }
  }
  expect(checked).toBeGreaterThan(0);
});
