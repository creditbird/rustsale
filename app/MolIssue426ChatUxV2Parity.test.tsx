/**
 * RS #426 (Track 3): the chat UX of RustSale v2 in RSale, on all four channels (Zalo, WhatsApp, Messenger, Email):
 * pin / mute / mark unread, multi-select + batch (read, pin, delete), the filter tabs and channel chips (Telegram only
 * when it really exists), the right info drawer, and the unread badge of the OPEN conversation (both branches:
 * at the bottom it is read at once and a stale reload cannot bring it back; scrolled up it counts on the FAB until the
 * person reaches the bottom). Runs on the stateful Area 5 rig with `routeAll = false`.
 */
import { expect, test } from "nsh/test";
import { canReactMessage } from "./stores/linkParser";
import { QUICK_REACTIONS, normalizeReactionEmoji, reactionIconToCode } from "./stores/conversationAdv";
import { TABS, visibleChannels } from "./stores/inboxFilter";
import { isConversationMuted, rememberConversationMute, resetShellSettings } from "./stores/shellSettings";
import { has, createArea5Rig, openMolArea5, type App, type Area5Rig } from "./test/area5Rig";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
type Ch = (typeof CHANNELS)[number];

function customerRow(i: number, channel: Ch, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const leadId = 500 + i;
  const convId = 8500 + i;
  return {
    key: `lead:${leadId}`,
    kind: "customer",
    leadId,
    conversationId: convId,
    identityId: leadId,
    title: `Khách ${channel}`,
    lastMessagePreview: `Tin ${channel}`,
    lastMessageAt: `2026-12-17T10:0${i}:00Z`,
    unreadCount: 0,
    channels: [{ channel, messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: convId, channelAccountId: i + 1, channel, conversationKind: "direct" }],
    ...extra,
  };
}

function seedFour(rig: Area5Rig, extra: Record<string, unknown> = {}): void {
  rig.inboxRows = CHANNELS.map((c, i) => customerRow(i, c, extra));
  CHANNELS.forEach((c, i) => {
    rig.timelinesByLead[500 + i] = [
      { id: 7000 + i, conversationId: 8500 + i, channel: c, direction: "inbound", contentType: "text", textContent: `Chào từ ${c}`, occurredAt: "2026-12-17T09:00:00Z", status: "received", reactions: [] },
    ];
  });
}

const call = (rig: Area5Rig, op: string) => rig.workerCalls.filter((c) => c.op === op);

async function openInbox(rig: Area5Rig): Promise<App> {
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-list", { timeout: 6000 });
  await app.waitFor(`id:inbox-${String(rig.inboxRows[0]?.key)}`, { timeout: 6000 });
  return app;
}

test("RS #426: tabs, channel chips (Telegram only when it exists) and the 7 quick reactions", () => {
  expect(TABS.map((t) => t.label)).toEqual(["Tất cả", "Chưa đọc", "Chờ trả lời", "Nhóm", "Khách", "Người lạ", "Lưu trữ"]);
  expect(visibleChannels(new Set()).map((c) => c.id)).toEqual(["all", "zalo", "whatsapp", "messenger", "email"]);
  expect(visibleChannels(new Set(["telegram"])).map((c) => c.id)).toContain("telegram");
  expect(QUICK_REACTIONS.length).toBe(7);
  const react = (m: Record<string, unknown>) => canReactMessage({ textContent: "x", status: "received", ...m } as Parameters<typeof canReactMessage>[0]);
  expect(react({ contentType: "text", providerMessageId: "p1" })).toBe(true);
  expect(react({ contentType: "call" })).toBe(false);
  expect(react({ contentType: "text", providerMessageId: "  " })).toBe(false);
  expect(react({ contentType: "text", actions: { react: false } })).toBe(false);
});

test("RS #426: pin and mute from the row, the header and the drawer, on Zalo / WhatsApp / Messenger / Email", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-pin-${Date.now()}`);
  seedFour(rig);
  const app = await openInbox(rig);

  // The strip is not there while nothing is pinned.
  expect(app.shows("id:inbox-pinned-strip")).toBe(false);

  for (const [i, c] of CHANNELS.entries()) {
    const key = `lead:${500 + i}`;
    await app.press(`id:inbox-pin-${key}`);
    await app.waitUntil(() => call(rig, "conversationActions.setConversationPinned").length === i + 1, { timeout: 4000 });
    expect(call(rig, "conversationActions.setConversationPinned")[i]?.args.pinned).toBe(true);
    await app.waitFor(`id:inbox-pin-icon-${key}`, { timeout: 4000 });
    expect(c).toBeTruthy();
  }
  await app.waitFor("id:inbox-pinned-strip", { timeout: 4000 });
  expect(app.texts().some((t) => t === "4")).toBe(true); // the strip count

  // Mute a row, then open it and use the header toggles.
  await app.press("id:inbox-mute-pinned-lead:501");
  await app.waitFor("id:inbox-mute-icon-lead:501", { timeout: 4000 });
  expect(call(rig, "conversationActions.setConversationMuted")[0]?.args.muted).toBe(true);

  await app.press("id:inbox-pinned-lead:500");
  await waitMenu(app, "id:conv-pin-btn", { timeout: 4000 });
  await pressMenu(app, "id:conv-pin-btn"); // unpin
  await app.waitUntil(() => call(rig, "conversationActions.setConversationPinned").some((x) => x.args.pinned === false), { timeout: 4000 });
  await pressMenu(app, "id:conv-mute-btn");
  await app.waitFor("id:inbox-mute-icon-lead:500", { timeout: 4000 });

  // The drawer is closed by default, opens from the toggle and carries its own pin / mute buttons.
  expect(app.shows("id:conv-info-drawer")).toBe(false);
  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  await app.press("id:drawer-mute-btn"); // unmute
  await app.waitUntil(() => call(rig, "conversationActions.setConversationMuted").some((x) => x.args.muted === false), { timeout: 4000 });
  await app.press("id:drawer-pin-btn"); // pin again
  await app.waitUntil(() => call(rig, "conversationActions.setConversationPinned").length >= 6, { timeout: 4000 });
  await app.press("id:conv-info-drawer-close");
  await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });

  // RS #488: no "Đã ghim" chip; the collapsible ĐÃ GHIM section lists the pinned rows.
  expect(app.shows("id:inbox-tab-pinned")).toBe(false);
  await app.waitUntil(() => app.shows("id:inbox-lead:500") || app.shows("id:inbox-pinned-lead:500"), { timeout: 4000 });
});

test("RS #426: manual mark unread / read from the row", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-unread-${Date.now()}`);
  seedFour(rig);
  const app = await openInbox(rig);
  expect(app.shows("id:inbox-unread-badge-lead:502")).toBe(false);
  await app.press("id:inbox-unread-lead:502");
  await app.waitUntil(() => call(rig, "conversations.markUnread").length === 1, { timeout: 4000 });
  await app.waitFor("id:inbox-unread-badge-lead:502", { timeout: 4000 });
  await app.press("id:inbox-unread-lead:502");
  await app.waitUntil(() => call(rig, "conversations.markRead").length >= 1, { timeout: 4000 });
  await app.waitFor("id:inbox-unread-badge-lead:502", { state: "gone", timeout: 4000 });
});

test("RS #426: multi-select with select-all, the counter, batch read, batch pin / unpin and batch delete", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-batch-${Date.now()}`);
  seedFour(rig, { unreadCount: 2 });
  const app = await openInbox(rig);

  await app.press("id:inbox-select-mode-btn");
  await app.waitFor("id:inbox-batch-bar", { timeout: 4000 });
  await app.press("id:inbox-lead:500");
  await app.press("id:inbox-lead:501");
  await app.waitUntil(() => has(app, "Đã chọn 2"), { timeout: 4000 });
  // A press in select mode toggles, it never opens the conversation.
  expect(app.shows("id:chat-title")).toBe(false);
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 4"), { timeout: 4000 });
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 0"), { timeout: 4000 });
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 4"), { timeout: 4000 });

  await app.press("id:inbox-batch-read");
  await app.waitUntil(() => call(rig, "conversationActions.batchMarkRead").length === 1, { timeout: 4000 });
  expect((call(rig, "conversationActions.batchMarkRead")[0]?.args.targets as unknown[]).length).toBe(4);
  await app.waitFor("id:inbox-unread-badge-lead:500", { state: "gone", timeout: 4000 });

  // A finished batch action leaves select mode: the bar is gone and the selection is empty.
  await app.waitFor("id:inbox-batch-bar", { state: "gone", timeout: 4000 });
  await app.press("id:inbox-select-mode-btn");
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 4"), { timeout: 4000 });
  await app.press("id:inbox-batch-pin"); // none pinned -> pin
  await app.waitUntil(() => call(rig, "conversationActions.batchSetPinned").length === 1, { timeout: 4000 });
  expect(call(rig, "conversationActions.batchSetPinned")[0]?.args.pinned).toBe(true);
  await app.waitUntil(() => rig.inboxRows.every((r) => r.isPinned === true), { timeout: 4000 });
  await app.waitFor("id:inbox-batch-bar", { state: "gone", timeout: 4000 });
  await app.press("id:inbox-select-mode-btn");
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 4"), { timeout: 4000 });
  await app.waitUntil(() => has(app, "Bỏ ghim"), { timeout: 4000 });
  await app.press("id:inbox-batch-pin"); // all pinned -> unpin
  await app.waitUntil(() => call(rig, "conversationActions.batchSetPinned").length === 2, { timeout: 4000 });
  expect(call(rig, "conversationActions.batchSetPinned")[1]?.args.pinned).toBe(false);

  await app.waitFor("id:inbox-batch-bar", { state: "gone", timeout: 4000 });
  await app.press("id:inbox-select-mode-btn");
  await app.press("id:inbox-select-all");
  await app.waitUntil(() => has(app, "Đã chọn 4"), { timeout: 4000 });
  await app.press("id:inbox-batch-delete");
  await app.waitFor("id:delete-conv-batch-summary", { timeout: 4000 });
  expect(has(app, "Xoá 4 hội thoại")).toBe(true);
  await app.press("id:delete-conv-confirm");
  await app.waitUntil(() => call(rig, "conversationActions.batchDeleteConversations").length === 1, { timeout: 4000 });
  await app.waitUntil(() => rig.inboxRows.length === 0, { timeout: 4000 });
});

test("RS #426: Telegram chip stays hidden until a Telegram conversation exists", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-tg-${Date.now()}`);
  seedFour(rig);
  let app = await openInbox(rig);
  await app.press("id:inbox-channel-filter");
  expect(app.shows("id:inbox-channel-telegram")).toBe(false);
  for (const c of CHANNELS) expect(app.shows(`id:inbox-channel-${c}`)).toBe(true);

  const rig2 = createArea5Rig(`/tmp/rs-426-ux-tg2-${Date.now()}`);
  seedFour(rig2);
  rig2.inboxRows.push(customerRow(4, "email" as Ch, { channels: [{ channel: "telegram", messageCount: 1, unreadCount: 0 }], replyTargets: [{ conversationId: 8504, channelAccountId: 9, channel: "telegram", conversationKind: "direct" }], title: "Khách telegram" }));
  app = await openInbox(rig2);
  await app.press("id:inbox-channel-filter");
  await app.waitFor("id:inbox-channel-telegram", { timeout: 4000 });
});

test("RS #426: the info drawer shows the profile, group members with roles, shared media / files / links and pinned messages", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-drawer-${Date.now()}`);
  rig.inboxRows = [
    {
      key: "group:9001",
      kind: "group",
      conversationId: 9001,
      title: "Nhóm Zalo 426",
      lastMessagePreview: "Chào cả nhóm",
      lastMessageAt: "2026-12-17T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [{ conversationId: 9001, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
  ];
  rig.timelinesByConv[9001] = [
    { id: 9101, conversationId: 9001, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Xem https://rustsale.example/bang-gia nhé", occurredAt: "2026-12-17T09:00:00Z", status: "received" },
    { id: 9102, conversationId: 9001, channel: "zalo", direction: "inbound", contentType: "file", textContent: "", attachments: [{ id: 91, fileName: "bao-gia.pdf", mimeType: "application/pdf", sizeBytes: 2048 }], occurredAt: "2026-12-17T09:01:00Z", status: "received" },
  ];
  rig.groupMembersByConv[9001] = [
    { identity_id: 1, external_id: "e1", display_name: "An Trưởng", avatar_url: null, participant_role: "owner", lead_id: null, lead_name: null, categories: [] },
    { identity_id: 2, external_id: "e2", display_name: "Bình Phó", avatar_url: null, participant_role: "admin", lead_id: null, lead_name: null, categories: [] },
    { identity_id: 3, external_id: "e3", display_name: "Chi Thành viên", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
  ];
  rig.pinsByConv[9001] = [
    { conversationId: 9001, messageId: 9101, pinnedBy: "Bạn", pinnedAt: "2026-12-17T09:30:00Z", textPreview: "Xem https://rustsale.example/bang-gia nhé", contentType: "text" },
  ];
  const app = await openInbox(rig);
  await app.press("id:inbox-group:9001");
  await app.waitFor("id:conv-info-drawer-toggle", { timeout: 6000 });
  expect(app.shows("id:conv-info-drawer")).toBe(false);
  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  for (const id of ["drawer-title", "drawer-members", "drawer-shared", "drawer-pins"]) await app.waitFor(`id:${id}`, { timeout: 4000 });

  await app.waitFor("id:drawer-member-2", { timeout: 4000 });
  expect(has(app, "Trưởng nhóm")).toBe(true);
  expect(has(app, "Phó nhóm")).toBe(true);
  await app.type("id:drawer-member-search", "Bình");
  await app.waitUntil(() => !app.shows("id:drawer-member-1"), { timeout: 4000 });
  expect(app.shows("id:drawer-member-2")).toBe(true);

  // Alice B4: the list is as tall as its rows (3 members), not a fixed 260px.
  const listBox = app.layout("id:drawer-member-list");
  expect(listBox !== null && listBox.height <= 3 * 46 + 4).toBe(true);

  await app.press("id:drawer-shared-tab-link");
  await app.waitFor("id:drawer-shared-links", { timeout: 4000 });
  await app.press("id:drawer-shared-tab-file");
  await app.waitFor("id:drawer-shared-files", { timeout: 4000 });
  expect(has(app, "bao-gia.pdf")).toBe(true);
  await app.press("id:drawer-shared-tab-media");
  await app.waitUntil(() => app.shows("id:drawer-shared-empty") || app.shows("id:drawer-shared-grid"), { timeout: 4000 });
  // The core's `sharedMedia` is asked first.
  expect(call(rig, "conversationActions.sharedMedia").length).toBeGreaterThan(0);

  await app.waitFor("id:drawer-pin-9101", { timeout: 4000 });
  await app.press("id:drawer-unpin-9101");
  await app.waitUntil(() => call(rig, "conversationActions.unpinMessage").length === 1, { timeout: 4000 });
});

for (const channel of CHANNELS) {
  const idx = CHANNELS.indexOf(channel);
  const key = `lead:${500 + idx}`;
  const leadId = 500 + idx;
  const convId = 8500 + idx;

  const inbound = (id: number, text: string) => ({
    id,
    conversationId: convId,
    channel,
    direction: "inbound",
    contentType: "text",
    textContent: text,
    occurredAt: "2026-12-17T10:30:00Z",
    status: "received",
    reactions: [],
  });

  function seedOne(rig: Area5Rig, count: number, unread: number): void {
    rig.inboxRows = [customerRow(idx, channel, { unreadCount: unread, channels: [{ channel, messageCount: count, unreadCount: unread }] })];
    rig.timelinesByLead[leadId] = Array.from({ length: count }, (_, i) => ({
      id: 7100 + i,
      conversationId: convId,
      channel,
      direction: i % 2 === 0 ? "inbound" : "outbound",
      contentType: "text",
      textContent: `Tin ${i + 1} ${channel}`,
      occurredAt: new Date(Date.UTC(2026, 11, 17, 8, Math.floor(i / 2), (i % 2) * 30)).toISOString(),
      status: i % 2 === 0 ? "received" : "sent",
      reactions: [],
    }));
  }

  test(`RS #426 (Bổ sung 4, ${channel}): at the bottom a new message is read at once and a stale reload cannot bring the sidebar badge back`, async () => {
    const rig = createArea5Rig(`/tmp/rs-426-ux-bottom-${channel}-${Date.now()}`);
    seedOne(rig, 4, 3);
    const app = await openInbox(rig);
    await app.waitFor(`id:inbox-unread-badge-${key}`, { timeout: 4000 });
    await app.press(`id:inbox-${key}`);
    await app.waitFor("id:msg-bubble-7103", { timeout: 6000 });
    await app.waitFor(`id:inbox-unread-badge-${key}`, { state: "gone", timeout: 4000 });
    const readsBefore = call(rig, "conversations.markRead").length;

    // The database still says "unread" (a stale answer while markRead is in flight), then a new message arrives.
    const row = rig.inboxRows[0];
    if (row) row.unreadCount = 4;
    rig.timelinesByLead[leadId] = [...(rig.timelinesByLead[leadId] ?? []), inbound(7200, `Tin mới ${channel}`)];
    rig.queuedEvents.push(
      { name: "conversation-message-delta", payload: { conversationId: convId, message: inbound(7200, `Tin mới ${channel}`) } },
      { name: "conversation-invalidated", payload: { conversationId: convId, reason: "inbound" } },
    );
    await app.press("id:mol5-emit-events");
    await app.waitFor("id:msg-bubble-7200", { timeout: 4000 });
    await app.waitUntil(() => call(rig, "conversations.markRead").length > readsBefore, { timeout: 4000 });
    expect(app.shows(`id:inbox-unread-badge-${key}`)).toBe(false);
    expect(app.shows("id:chat-scroll-bottom-badge")).toBe(false);
  });

  test(`RS #426 (Bổ sung 4, ${channel}): scrolled up the FAB counts new messages and nothing is read until the FAB or the bottom`, async () => {
    const rig = createArea5Rig(`/tmp/rs-426-ux-up-${channel}-${Date.now()}`);
    seedOne(rig, 60, 0);
    const app = await openInbox(rig);
    await app.press(`id:inbox-${key}`);
    await app.waitFor("id:msg-bubble-7159", { timeout: 6000 });
    await app.waitUntil(() => call(rig, "conversations.markRead").length >= 0, { timeout: 1000 });
    await app.scroll("id:chat-list", -4000);
    await app.waitFor("id:chat-scroll-bottom-btn", { timeout: 4000 });
    const readsBefore = call(rig, "conversations.markRead").length;

    // A new message arrives while the person reads older ones: the row is unread in the database, the FAB counts it.
    const row = rig.inboxRows[0];
    if (row) row.unreadCount = 1;
    rig.timelinesByLead[leadId] = [...(rig.timelinesByLead[leadId] ?? []), inbound(7300, `Tin mới ${channel}`)];
    rig.queuedEvents.push({ name: "conversation-message-delta", payload: { conversationId: convId, message: inbound(7300, `Tin mới ${channel}`) } });
    await app.press("id:mol5-emit-events");
    await app.waitFor("id:chat-scroll-bottom-badge", { timeout: 4000 });
    expect(call(rig, "conversations.markRead").length).toBe(readsBefore);

    // The FAB: counter 0, markRead called, sidebar badge cleared.
    await app.press("id:chat-scroll-bottom-btn");
    await app.waitUntil(() => call(rig, "conversations.markRead").length > readsBefore, { timeout: 4000 });
    await app.waitFor("id:chat-scroll-bottom-badge", { state: "gone", timeout: 4000 });
    expect(app.shows(`id:inbox-unread-badge-${key}`)).toBe(false);
  });
}

test("RS #426: another conversation's message still shows its badge while a different one is open", async () => {
  const rig = createArea5Rig(`/tmp/rs-426-ux-other-${Date.now()}`);
  seedFour(rig);
  const app = await openInbox(rig);
  await app.press("id:inbox-lead:500");
  await app.waitFor("id:msg-bubble-7000", { timeout: 6000 });
  const other = rig.inboxRows[1];
  if (other) other.unreadCount = 2;
  rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: 8501, reason: "inbound" } });
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:inbox-unread-badge-lead:501", { timeout: 4000 });
  expect(app.shows("id:inbox-unread-badge-lead:500")).toBe(false);
});

test("RS #426 (Alice N1): resetShellSettings also forgets muted conversations", () => {
  rememberConversationMute(8800, true);
  expect(isConversationMuted(8800, Date.now())).toBe(true);
  resetShellSettings();
  expect(isConversationMuted(8800, Date.now())).toBe(false);
});

test("RS #432 R3: canReactMessage allows only Zalo and WhatsApp rows; an empty channel keeps the old behaviour", () => {
  const react = (m: Record<string, unknown>) => canReactMessage({ textContent: "x", status: "received", contentType: "text", providerMessageId: "p1", ...m } as Parameters<typeof canReactMessage>[0]);
  expect(react({ channel: "zalo" })).toBe(true);
  expect(react({ channel: "whatsapp" })).toBe(true);
  expect(react({ channel: "WhatsApp" })).toBe(true);
  expect(react({})).toBe(true);
  expect(react({ channel: "" })).toBe(true);
  for (const channel of ["messenger", "facebook", "email", "telegram"]) expect(react({ channel })).toBe(false);
});

test("RS #432 R3: reaction tokens of Zalo, WhatsApp and Facebook Messenger map to one emoji and one code", () => {
  const cases: Array<[string, string, string]> = [
    ["/-heart", "❤️", "heart"], ["/-strong", "👍", "like"], ["/:strong", "👍", "like"], [":>", "😂", "haha"], [":o", "😮", "wow"],
    [":-(", "😢", "cry"], [":-((", "😢", "cry"], [":-(()", "😢", "cry"], [":-h", "😡", "angry"], ["/-thanks", "🙏", "thanks"],
    ["👍", "👍", "like"], ["❤️", "❤️", "heart"], ["😂", "😂", "haha"], ["😮", "😮", "wow"], ["😢", "😢", "cry"], ["😡", "😡", "angry"], ["🙏", "🙏", "thanks"],
    ["love", "❤️", "heart"], ["care", "❤️", "heart"], ["heart", "❤️", "heart"], ["like", "👍", "like"], ["haha", "😂", "haha"],
    ["wow", "😮", "wow"], ["sad", "😢", "cry"], ["cry", "😢", "cry"], ["angry", "😡", "angry"],
  ];
  for (const [token, emoji, code] of cases) {
    expect(normalizeReactionEmoji(token)).toBe(emoji);
    expect(reactionIconToCode(token)).toBe(code);
  }
});

test("RS #432 R3: a Messenger reaction pill stays visible but read-only; a WhatsApp pill still toggles via setReaction", async () => {
  const rig = createArea5Rig(`/tmp/rs-432-react-pill-${Date.now()}`);
  seedFour(rig);
  const withReaction = (idx: number) => {
    const row = rig.timelinesByLead[500 + idx]?.[0] as Record<string, unknown>;
    row.providerMessageId = `pm-${idx}`;
    row.reactions = [{ reactionIcon: "love", count: 1, includesMe: false, actors: [{ externalId: "u1", displayName: "Khách" }] }];
  };
  withReaction(1); // whatsapp
  withReaction(2); // messenger
  const app = await openInbox(rig);

  await app.press("id:inbox-lead:502"); // messenger
  await app.waitFor("id:msg-reaction-7002-0", { timeout: 6000 });
  // A read-only pill opens the "who reacted" popover (its backdrop covers the page); Escape closes it, as a user dismisses it.
  for (let tap = 0; tap < 2; tap += 1) {
    await app.press("id:msg-reaction-7002-0");
    await app.waitFor("id:msg-reaction-actors-7002", { timeout: 4000 });
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:msg-reaction-actors-7002"), { timeout: 4000 });
  }
  const engineReact = () => rig.engineCalls.filter((c) => c.op === "conversationNetwork.setReaction");
  expect(call(rig, "conversationNetwork.setReaction")).toHaveLength(0);
  expect(engineReact()).toHaveLength(0);

  await app.press("id:inbox-lead:501"); // whatsapp
  await app.waitFor("id:msg-reaction-7001-0", { timeout: 6000 });
  await app.press("id:msg-reaction-7001-0");
  // WhatsApp goes to the engine bus (rsale-wa-worker), never to the Zalo worker bus.
  await app.waitUntil(() => engineReact().length === 1, { timeout: 4000 });
  expect(engineReact()[0]?.args.reaction).toBe("heart");
  expect(engineReact()[0]?.args.conversationId).toBe(8501);
  expect(call(rig, "conversationNetwork.setReaction")).toHaveLength(0);
});
