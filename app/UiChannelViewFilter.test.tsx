// Headless tests for RS #129 — Interactive Multi-Select Channel View Filter on ConversationScreen header:
// 1. Pure helpers & OpenMausBot Active vs Off pill classes
// 2. All 3 view modes (All, 2-channel subset Zalo+WhatsApp, single channel Zalo) + empty-guard + tooltips + chat-caption
// 3. Pagination older() active channels, realtime delta suppression, composer target sync & activeChannelsPerKey persistence
// 4. Single-channel & group conversations retain static ChannelBadgeRow; client-side fallback filtering for unknown items
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import type { TimelineMessage } from "./stores/format";
import {
  canFilterConversationChannels,
  channelFilterTooltip,
  filterMessagesByChannels,
  formatChatCaption,
  isAllChannelsActive,
  reconcileActiveChannels,
  resolveChannelFilterOptions,
  resolveComposerTargetForActiveChannels,
  resolveMessageChannel,
  toggleActiveChannel,
  type InboxItem,
  type InboxReplyTarget,
} from "./stores/conversationAdv";
import {
  CHANNEL_FILTER_ALL_ACTIVE_PILL,
  CHANNEL_FILTER_OFF_PILL,
  ChannelViewFilter,
  channelFilterPillClass,
} from "./components/conversation/ChannelBadge";

const dir = `/tmp/rustsale-v3-ui-channel-filter-${Date.now()}`;
let prepared: Promise<unknown> | undefined;

async function openStubbedConversation(
  overrides: TestOverrides,
  entry = "./App.tsx",
) {
  prepared ??= (async () => {
    await Demo.prepare(dir);
    await startTestCore(dir);
  })();
  await prepared;
  const app = await openTestApp({ entry, platform: "linux", width: 1280, height: 800, overrides });
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}

type App = Awaited<ReturnType<typeof openStubbedConversation>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

// ---- 1. Pure unit tests ----

test("RS #129: channel filter helpers, empty-guard, caption, delta channel resolution and composer sync", () => {
  const multiItem: InboxItem = {
    key: "lead:10",
    kind: "customer",
    leadId: 10,
    title: "Khách Đa Kênh",
    lastMessagePreview: "Alo",
    lastMessageAt: "2026-12-07T08:00:00Z",
    unreadCount: 0,
    channels: [
      { channel: "zalo", messageCount: 12, unreadCount: 0 },
      { channel: "whatsapp", messageCount: 8, unreadCount: 1 },
      { channel: "messenger", messageCount: 5, unreadCount: 0 },
    ],
    replyTargets: [
      { conversationId: 101, channelAccountId: 1, channel: "messenger", conversationKind: "direct" },
      { conversationId: 102, channelAccountId: 2, channel: "zalo", conversationKind: "direct" },
      { conversationId: 103, channelAccountId: 3, channel: "whatsapp", conversationKind: "direct" },
    ],
  };

  const opts = resolveChannelFilterOptions(multiItem);
  expect(opts.map((o) => [o.normalized, o.messageCount])).toEqual([
    ["zalo", 12],
    ["whatsapp", 8],
    ["messenger", 5],
  ]);
  expect(canFilterConversationChannels(multiItem)).toBe(true);

  // Fallback to replyTargets when channels is empty
  const fallbackItem: InboxItem = { ...multiItem, channels: [] };
  expect(resolveChannelFilterOptions(fallbackItem).map((o) => o.normalized)).toEqual([
    "messenger",
    "zalo",
    "whatsapp",
  ]);
  expect(canFilterConversationChannels(fallbackItem)).toBe(true);

  // Group & single-channel conversations are not filterable
  expect(canFilterConversationChannels({ ...multiItem, kind: "group" })).toBe(false);
  expect(
    canFilterConversationChannels({
      ...multiItem,
      channels: [{ channel: "zalo", messageCount: 4, unreadCount: 0 }],
      replyTargets: [{ conversationId: 102, channelAccountId: 2, channel: "zalo", conversationKind: "direct" }],
    }),
  ).toBe(false);

  const available = ["zalo", "whatsapp", "messenger"];
  expect(reconcileActiveChannels(available, undefined)).toEqual(available);
  expect(reconcileActiveChannels(available, ["email"])).toEqual(available);
  expect(reconcileActiveChannels(available, ["whatsapp", "email"])).toEqual(["whatsapp"]);

  // Toggle transitions: All -> 2 channels -> 1 channel -> empty guard -> re-enable
  const twoCh = toggleActiveChannel(available, available, "messenger");
  expect(twoCh).toEqual(["zalo", "whatsapp"]);
  expect(isAllChannelsActive(available, twoCh)).toBe(false);
  expect(formatChatCaption(24, available, twoCh)).toBe("24 tin đã tải · Đang xem: Zalo, WhatsApp");

  const oneCh = toggleActiveChannel(available, twoCh, "whatsapp");
  expect(oneCh).toEqual(["zalo"]);
  expect(formatChatCaption(12, available, oneCh)).toBe("12 tin đã tải · Đang xem: Zalo");

  // Empty guard: toggling the last remaining active channel keeps it enabled
  expect(toggleActiveChannel(available, oneCh, "zalo")).toEqual(["zalo"]);

  // Re-enabling messenger preserves canonical order
  const reEnabled = toggleActiveChannel(available, oneCh, "messenger");
  expect(reEnabled).toEqual(["zalo", "messenger"]);
  expect(formatChatCaption(30, available, available)).toBe("30 tin đã tải");

  // Delta channel resolution & client-side filtering
  expect(
    resolveMessageChannel(
      { channel: undefined, conversationId: 101 },
      multiItem,
    ),
  ).toBe("messenger");
  expect(
    resolveMessageChannel(
      { channel: "facebook", conversationId: 999 },
      multiItem,
    ),
  ).toBe("messenger");

  const sampleMsgs: TimelineMessage[] = [
    { id: 1, conversationId: 102, channel: "zalo", direction: "inbound", textContent: "z", occurredAt: "2026-12-07T08:01:00Z", status: "received" },
    { id: 2, conversationId: 103, channel: "whatsapp", direction: "inbound", textContent: "w", occurredAt: "2026-12-07T08:02:00Z", status: "received" },
    { id: 3, conversationId: 101, channel: "messenger", direction: "inbound", textContent: "m", occurredAt: "2026-12-07T08:03:00Z", status: "received" },
  ];
  expect(filterMessagesByChannels(sampleMsgs, multiItem, twoCh).map((m) => m.id)).toEqual([1, 2]);
  expect(filterMessagesByChannels(sampleMsgs, multiItem, available).map((m) => m.id)).toEqual([1, 2, 3]);

  // Composer target sync
  const targets: InboxReplyTarget[] = multiItem.replyTargets;
  expect(resolveComposerTargetForActiveChannels(targets, 101, twoCh)?.conversationId).toBe(102);
  expect(resolveComposerTargetForActiveChannels(targets, 103, twoCh)?.conversationId).toBe(103);

  // Tooltips
  expect(channelFilterTooltip("all", { active: true, isAllActive: true })).toBe("Đang hiển thị tất cả kênh");
  expect(channelFilterTooltip("all", { active: false, isAllActive: false })).toBe("Hiển thị tin nhắn từ tất cả kênh");
  expect(channelFilterTooltip("channel", { label: "Zalo", active: true, isAllActive: false, isLastActive: false })).toBe(
    "Đang hiển thị Zalo — bấm để ẩn kênh này",
  );
  expect(channelFilterTooltip("channel", { label: "Zalo", active: true, isAllActive: false, isLastActive: true })).toBe(
    "Đang chỉ xem Zalo (giữ tối thiểu 1 kênh)",
  );
  expect(channelFilterTooltip("channel", { label: "Messenger", active: false, isAllActive: false, isLastActive: false })).toBe(
    "Đang ẩn Messenger — bấm để hiển thị thêm",
  );

  // OpenMausBot Active vs Off pill class invariants
  const allOn = channelFilterPillClass("all", null, true);
  const allOff = channelFilterPillClass("all", null, false);
  const zaloOn = channelFilterPillClass("channel", "zalo", true);
  const zaloOff = channelFilterPillClass("channel", "zalo", false);
  const waOn = channelFilterPillClass("channel", "whatsapp", true);
  const fbOn = channelFilterPillClass("channel", "messenger", true);
  expect(allOn.includes("cursor-pointer")).toBe(true);
  expect(allOn.includes(CHANNEL_FILTER_ALL_ACTIVE_PILL)).toBe(true);
  expect(allOff.includes(CHANNEL_FILTER_OFF_PILL)).toBe(true);
  expect(zaloOn.includes("bg-accent")).toBe(true);
  expect(waOn.includes("bg-success")).toBe(true);
  expect(fbOn.includes("bg-messenger")).toBe(true);
  expect(zaloOff.includes("opacity-45")).toBe(true);
  expect(zaloOff.includes("bg-inset/50")).toBe(true);
  expect(zaloOff.includes("border-edge")).toBe(true);
  expect(ChannelViewFilter.toString().includes("Tooltip")).toBe(true);
});

// ---- 2. Headless UI test: All / 2-channel / 1-channel / empty-guard / tooltips / chat-caption ----

test("RS #129: ChannelViewFilter supports All, 2-channel subset, single channel, empty-guard and tooltips", async () => {
  const timelineCalls: { leadId: number; channels: string[]; cursor: unknown }[] = [];

  const inboxItems: InboxItem[] = [
    {
      key: "lead:200",
      kind: "customer",
      leadId: 200,
      title: "Công ty Minh Anh",
      lastMessagePreview: "Cho bên mình báo giá",
      lastMessageAt: "2026-12-07T08:10:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 12, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 8, unreadCount: 0 },
        { channel: "messenger", messageCount: 5, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 201, channelAccountId: 11, channel: "zalo", conversationKind: "direct" },
        { conversationId: 202, channelAccountId: 12, channel: "whatsapp", conversationKind: "direct" },
        { conversationId: 203, channelAccountId: 13, channel: "messenger", conversationKind: "direct" },
      ],
    },
  ];

  const allMessages: TimelineMessage[] = [
    {
      id: 3001,
      conversationId: 201,
      channel: "zalo",
      direction: "inbound",
      textContent: "Tin nhắn từ Zalo Minh Anh",
      occurredAt: "2026-12-07T08:01:00Z",
      status: "received",
    },
    {
      id: 3002,
      conversationId: 202,
      channel: "whatsapp",
      direction: "inbound",
      textContent: "Tin nhắn từ WhatsApp Minh Anh",
      occurredAt: "2026-12-07T08:02:00Z",
      status: "received",
    },
    {
      id: 3003,
      conversationId: 203,
      channel: "messenger",
      direction: "inbound",
      textContent: "Tin nhắn từ Messenger Minh Anh",
      occurredAt: "2026-12-07T08:03:00Z",
      status: "received",
    },
  ];

  const app = await openStubbedConversation({
      "Conversations.inboxPage": () => ({ items: inboxItems, total: inboxItems.length, nextCursor: null }),
      "ConversationActions.contactTimeline": (leadId: unknown, channels: unknown, cursor: unknown) => {
        const chList = Array.isArray(channels) ? channels.map(String) : [];
        timelineCalls.push({ leadId: Number(leadId), channels: chList, cursor });
        const filtered = allMessages.filter((m) => chList.includes(m.channel ?? ""));
        return { items: filtered, nextCursor: null };
      },
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
  });

  await app.waitFor("id:inbox-lead:200", { timeout: 8000 });
  await app.press("id:inbox-lead:200");
  await app.waitFor("id:header-channel-filter-all", { timeout: 8000 });
  await app.waitFor("id:msg-bubble-3003", { timeout: 8000 });

  // (a) Default All mode: all 3 pills & "Tất cả" active, counts shown, caption has no filter suffix
  expect(timelineCalls.length).toBe(1);
  expect(timelineCalls[0].channels).toEqual(["zalo", "whatsapp", "messenger"]);
  expect(app.shows("id:header-channel-filter-count-zalo")).toBe(true);
  expect(app.shows("id:header-channel-filter-count-whatsapp")).toBe(true);
  expect(app.shows("id:header-channel-filter-count-messenger")).toBe(true);
  expect(app.accessibility("id:header-channel-filter-all")?.name).toBe("Tất cả kênh (đang bật)");
  expect(app.accessibility("id:header-channel-filter-zalo")?.name).toBe("Zalo (đang bật)");
  expect(app.accessibility("id:header-channel-filter-messenger")?.name).toBe("Messenger (đang bật)");
  // RS #494: the "N tin đã tải" line is gone from the header (the sub-line is the phone or the channel names).
  expect(has(app, "3 tin đã tải")).toBe(false);
  expect(has(app, "Đang xem:")).toBe(false);
  expect(app.shows("id:msg-bubble-3001")).toBe(true);
  expect(app.shows("id:msg-bubble-3002")).toBe(true);
  expect(app.shows("id:msg-bubble-3003")).toBe(true);

  // Hover tooltip on "Tất cả" when all active
  await app.hover("id:header-channel-filter-all");
  await app.wait(350);
  await app.waitUntil(() => has(app, "Đang hiển thị tất cả kênh"), { timeout: 3000 });

  // (b) Toggle off Messenger -> 2-channel subset (Zalo + WhatsApp)
  await app.press("id:header-channel-filter-messenger");
  await app.waitUntil(() => timelineCalls.length === 2, { timeout: 4000 });
  expect(timelineCalls[1].channels).toEqual(["zalo", "whatsapp"]);
  await app.waitUntil(() => has(app, "Đang xem: Zalo, WhatsApp"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-3001")).toBe(true);
  expect(app.shows("id:msg-bubble-3002")).toBe(true);
  expect(app.shows("id:msg-bubble-3003")).toBe(false);
  expect(app.accessibility("id:header-channel-filter-all")?.name).toBe("Tất cả kênh (bấm để bật tất cả)");
  expect(app.accessibility("id:header-channel-filter-messenger")?.name).toBe("Messenger (đang ẩn)");

  // Hover tooltip on hidden Messenger pill
  await app.hover("id:header-channel-filter-messenger");
  await app.wait(350);
  await app.waitUntil(() => has(app, "Đang ẩn Messenger — bấm để hiển thị thêm"), { timeout: 3000 });

  // (c) Toggle off WhatsApp -> single-channel (Zalo only)
  await app.press("id:header-channel-filter-whatsapp");
  await app.waitUntil(() => timelineCalls.length === 3, { timeout: 4000 });
  expect(timelineCalls[2].channels).toEqual(["zalo"]);
  await app.waitUntil(() => has(app, "Đang xem: Zalo"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-3001")).toBe(true);
  expect(app.shows("id:msg-bubble-3002")).toBe(false);
  expect(app.shows("id:msg-bubble-3003")).toBe(false);

  // Hover tooltip on last remaining active channel (Zalo)
  await app.hover("id:header-channel-filter-zalo");
  await app.wait(350);
  await app.waitUntil(() => has(app, "Đang chỉ xem Zalo (giữ tối thiểu 1 kênh)"), { timeout: 3000 });

  // Empty-guard: clicking Zalo again keeps Zalo active without firing another timeline request
  await app.press("id:header-channel-filter-zalo");
  await app.wait(200);
  expect(timelineCalls.length).toBe(3);
  expect(app.accessibility("id:header-channel-filter-zalo")?.name).toBe("Zalo (đang bật)");
  expect(app.shows("id:msg-bubble-3001")).toBe(true);

  // 1-tap "Tất cả" restores all 3 channels
  await app.press("id:header-channel-filter-all");
  await app.waitUntil(() => timelineCalls.length === 4, { timeout: 4000 });
  expect(timelineCalls[3].channels).toEqual(["zalo", "whatsapp", "messenger"]);
  await app.waitUntil(() => app.shows("id:msg-bubble-3003"), { timeout: 4000 });
  // RS #494: the "N tin đã tải" line is gone from the header (the sub-line is the phone or the channel names).
  expect(has(app, "3 tin đã tải")).toBe(false);
  expect(has(app, "Đang xem:")).toBe(false);
});

// ---- 3. Headless UI test: pagination older(), realtime delta suppression, composer sync & per-key memory ----

test("RS #129: older() pagination, delta suppression, composer sync, per-key memory and single/group fallback", async () => {
  const timelineCalls: { leadId: number; channels: string[]; cursor: unknown }[] = [];
  const sentMessages: Record<string, unknown>[] = [];
  let inboxReloadCount = 0;

  const inboxItems: InboxItem[] = [
    {
      key: "lead:300",
      kind: "customer",
      leadId: 300,
      title: "Chị Lan Multi",
      lastMessagePreview: "Nhắn Messenger trước",
      lastMessageAt: "2026-12-07T08:20:00Z",
      unreadCount: 0,
      channels: [
        { channel: "messenger", messageCount: 15, unreadCount: 0 },
        { channel: "zalo", messageCount: 20, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 10, unreadCount: 0 },
      ],
      replyTargets: [
        {
          conversationId: 301,
          channelAccountId: 31,
          channel: "messenger",
          conversationKind: "direct",
          lastInboundAt: new Date(Date.now() - 26 * 3600 * 1000).toISOString(),
        },
        { conversationId: 302, channelAccountId: 32, channel: "zalo", conversationKind: "direct" },
        { conversationId: 303, channelAccountId: 33, channel: "whatsapp", conversationKind: "direct" },
      ],
    },
    {
      key: "lead:301",
      kind: "customer",
      leadId: 301,
      title: "Anh Hùng Second",
      lastMessagePreview: "Gửi email nhé",
      lastMessageAt: "2026-12-07T08:15:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 4, unreadCount: 0 },
        { channel: "email", messageCount: 2, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 311, channelAccountId: 32, channel: "zalo", conversationKind: "direct" },
        { conversationId: 312, channelAccountId: 34, channel: "email", conversationKind: "direct" },
      ],
    },
    {
      key: "lead:302",
      kind: "customer",
      leadId: 302,
      title: "Khách Đơn Kênh",
      lastMessagePreview: "Chỉ Zalo thôi",
      lastMessageAt: "2026-12-07T08:12:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
      replyTargets: [
        { conversationId: 321, channelAccountId: 32, channel: "zalo", conversationKind: "direct" },
      ],
    },
    {
      key: "group:399",
      kind: "group",
      conversationId: 399,
      title: "Nhóm Sale Nội Bộ",
      lastMessagePreview: "Họp sáng",
      lastMessageAt: "2026-12-07T08:11:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 9, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 399, channelAccountId: 32, channel: "zalo", conversationKind: "group" },
      ],
    },
    {
      key: "identity:400",
      kind: "unknown",
      identityId: 400,
      title: "Khách Chưa Liên Kết",
      lastMessagePreview: "Hỏi giá",
      lastMessageAt: "2026-12-07T08:10:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 2, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 2, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 401, channelAccountId: 32, channel: "zalo", conversationKind: "direct" },
        { conversationId: 402, channelAccountId: 33, channel: "whatsapp", conversationKind: "direct" },
      ],
    },
  ];

  // Generate 15 messages for lead:300 so chat-list overflows viewport and scrolling triggers older()
  const lead300Page1: TimelineMessage[] = Array.from({ length: 15 }, (_, idx) => ({
    id: 4100 + idx,
    conversationId: idx % 3 === 0 ? 301 : idx % 3 === 1 ? 302 : 303,
    channel: idx % 3 === 0 ? "messenger" : idx % 3 === 1 ? "zalo" : "whatsapp",
    direction: "inbound",
    textContent: `Tin số ${idx} (${idx % 3 === 0 ? "FB" : idx % 3 === 1 ? "Zalo" : "WA"})`,
    occurredAt: `2026-12-07T08:${String(idx).padStart(2, "0")}:00Z`,
    status: "received",
  }));

  const lead300OlderPage: TimelineMessage[] = [
    {
      id: 4050,
      conversationId: 302,
      channel: "zalo",
      direction: "inbound",
      textContent: "Tin cũ hơn từ Zalo page 2",
      occurredAt: "2026-12-07T07:00:00Z",
      status: "received",
    },
  ];

  const app = await openStubbedConversation(
    {
      "Conversations.inboxPage": () => {
        inboxReloadCount += 1;
        return { items: inboxItems, total: inboxItems.length, nextCursor: null };
      },
      "ConversationActions.contactTimeline": (leadId: unknown, channels: unknown, cursor: unknown) => {
        const id = Number(leadId);
        const chList = Array.isArray(channels) ? channels.map(String) : [];
        timelineCalls.push({ leadId: id, channels: chList, cursor });
        if (id === 300) {
          if (cursor === "cursor-p1") {
            return { items: lead300OlderPage.filter((m) => chList.includes(m.channel ?? "")), nextCursor: null };
          }
          return {
            items: lead300Page1.filter((m) => chList.includes(m.channel ?? "")),
            nextCursor: "cursor-p1",
          };
        }
        return {
          items: [
            {
              id: 5001,
              conversationId: 311,
              channel: "zalo",
              direction: "inbound",
              textContent: "Tin của lead khác",
              occurredAt: "2026-12-07T08:05:00Z",
              status: "received",
            },
          ],
          nextCursor: null,
        };
      },
      "ConversationActions.identityTimeline": () => ({
        items: [
          {
            id: 6001,
            conversationId: 401,
            channel: "zalo",
            direction: "inbound",
            textContent: "Unknown Zalo msg",
            occurredAt: "2026-12-07T08:01:00Z",
            status: "received",
          },
          {
            id: 6002,
            conversationId: 402,
            channel: "whatsapp",
            direction: "inbound",
            textContent: "Unknown WA msg",
            occurredAt: "2026-12-07T08:02:00Z",
            status: "received",
          },
        ],
        nextCursor: null,
      }),
      "Conversations.timeline": () => ({
        items: [
          {
            id: 7001,
            conversationId: 399,
            channel: "zalo",
            direction: "inbound",
            textContent: "Tin nhóm Zalo",
            occurredAt: "2026-12-07T08:01:00Z",
            status: "received",
          },
        ],
        nextCursor: null,
      }),
      "ConversationActions.sendMessage": (req: unknown) => {
        sentMessages.push(req as Record<string, unknown>);
        return { id: 9001 };
      },
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
  }, "./harness/ChannelFilterEventApp.tsx");

  // Open lead:300 — initial target is Messenger (301), which triggers the 24h Facebook banner
  await app.waitFor("id:inbox-lead:300", { timeout: 8000 });
  await app.press("id:inbox-lead:300");
  await app.waitFor("id:header-channel-filter-messenger", { timeout: 8000 });
  await app.waitFor("id:facebook-policy-banner", { timeout: 4000 });

  // Select HUMAN_AGENT tag on Messenger, then toggle Messenger OFF
  await app.press("id:fb-tag-human-agent");
  await app.press("id:header-channel-filter-messenger");
  await app.waitUntil(
    () => timelineCalls.some((c) => c.leadId === 300 && c.channels.join(",") === "zalo,whatsapp"),
    { timeout: 4000 },
  );

  // Composer target automatically switched away from Messenger (301) to Zalo (302) and hid FB banner
  await app.waitFor("id:facebook-policy-banner", { state: "gone", timeout: 4000 });
  await app.type("id:composer", "Gửi sang Zalo sau khi ẩn Messenger");
  await app.press("id:send");
  await app.waitUntil(() => sentMessages.length === 1, { timeout: 4000 });
  expect(sentMessages[0]).toEqual({
    conversationId: 302,
    channelAccountId: 32,
    text: "Gửi sang Zalo sau khi ẩn Messenger",
  });

  // older() pagination passes active channels ["zalo", "whatsapp"] + cursor "cursor-p1"
  await app.scroll("id:chat-list", -4000);
  await app.waitUntil(
    () => timelineCalls.some((c) => c.leadId === 300 && c.cursor === "cursor-p1" && c.channels.join(",") === "zalo,whatsapp"),
    { timeout: 6000 },
  );
  // RS #494: the thread now fits the taller viewport, so the list may fetch its first older page right when it opens (with all
  // three channels); the call under test is the one that follows the Messenger toggle.
  const olderCall = timelineCalls.find((c) => c.leadId === 300 && c.cursor === "cursor-p1" && c.channels.length === 2);
  expect(olderCall?.channels).toEqual(["zalo", "whatsapp"]);

  // Realtime delta suppression (RS #129 + #442): the hidden Messenger delta must NOT be inserted into the timeline,
  // while the inbox row preview is patched in place (production multi-channel chat behaviour: the list always shows the newest message).
  const HIDDEN_MESSENGER_TEXT = "Tin Messenger bị ẩn không được chèn";
  await app.press("id:emit-hidden-messenger-delta");
  await app.waitUntil(
    () => app.shows("id:inbox-preview-lead:300") && has(app, HIDDEN_MESSENGER_TEXT),
    { timeout: 4000 },
  );
  // Positive: the inbox preview row of lead:300 now carries the new Messenger text.
  expect(app.shows("id:inbox-preview-lead:300")).toBe(true);
  expect(has(app, HIDDEN_MESSENGER_TEXT)).toBe(true);
  // Negative (timeline scope): no bubble/body for message 88001 exists, so the text above can only come from the inbox preview.
  expect(app.shows("id:msg-bubble-88001")).toBe(false);
  expect(app.shows("id:msg-body-88001")).toBe(false);

  // Realtime delta for active channel Zalo IS inserted immediately
  await app.press("id:emit-active-zalo-delta");
  await app.waitUntil(() => has(app, "Tin Zalo đang bật hiện ngay"), { timeout: 4000 });

  // Per-key persistence: switch to lead:301 (defaults to all) then back to lead:300 (remembers zalo+whatsapp)
  const callsBeforeSwitch = timelineCalls.length;
  await app.press("id:inbox-lead:301");
  await app.waitUntil(
    () => timelineCalls.slice(callsBeforeSwitch).some((c) => c.leadId === 301 && c.channels.join(",") === "zalo,email"),
    { timeout: 4000 },
  );
  expect(app.accessibility("id:header-channel-filter-all")?.name).toBe("Tất cả kênh (đang bật)");

  const callsBeforeReturn = timelineCalls.length;
  await app.press("id:inbox-lead:300");
  await app.waitUntil(
    () => timelineCalls.slice(callsBeforeReturn).some((c) => c.leadId === 300),
    { timeout: 4000 },
  );
  const returnCall = timelineCalls.slice(callsBeforeReturn).find((c) => c.leadId === 300);
  expect(returnCall?.channels).toEqual(["zalo", "whatsapp"]);
  expect(app.accessibility("id:header-channel-filter-messenger")?.name).toBe("Messenger (đang ẩn)");
  expect(has(app, "Đang xem: Zalo, WhatsApp")).toBe(true);

  // Single-channel conversation renders static ChannelBadgeRow, not ChannelViewFilter
  await app.press("id:inbox-lead:302");
  await app.waitFor("id:header-channel-badge-zalo", { timeout: 4000 });
  expect(app.shows("id:header-channel-filter")).toBe(false);

  // Group conversation renders static ChannelBadgeRow even when channels.length >= 2
  await app.press("id:inbox-group:399");
  await app.waitFor("id:header-channel-badge-zalo", { timeout: 4000 });
  expect(app.shows("id:header-channel-filter")).toBe(false);

  // Unknown (identity) conversation with 2 channels applies client-side fallback filtering
  await app.press("id:inbox-identity:400");
  await app.waitFor("id:header-channel-filter-whatsapp", { timeout: 4000 });
  await app.waitFor("id:msg-bubble-6002", { timeout: 4000 });
  await app.press("id:header-channel-filter-whatsapp");
  await app.waitUntil(() => has(app, "Đang xem: Zalo"), { timeout: 4000 });
  expect(app.shows("id:msg-bubble-6001")).toBe(true);
  expect(app.shows("id:msg-bubble-6002")).toBe(false);
});
