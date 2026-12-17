/**
 * RS #426 (Bổ sung 2 + 3): six outbound statuses with the two-tick icons (same on Zalo, WhatsApp, Messenger, Email),
 * the `tick-read` semantic token, and real sticker images (direct URL, or `ConversationNetwork.stickerDetail`).
 */
import { expect, test } from "nsh/test";
import { MessageBubble } from "./components/conversation/MessageBubble";
import { extractStickerInfo, outboundStatusKind, type InboxItem } from "./stores/conversationAdv";
import { fakeSystem } from "./gapFakes";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import theme from "./theme.json";

const dir = `/tmp/rs-426-status-sticker-${Date.now()}`;
let seeded: Promise<unknown> | undefined;
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;

async function openConversation(overrides: TestOverrides) {
  await Demo.prepare(dir);
  await startTestCore(dir);
  seeded ??= Demo.seed();
  await seeded;
  const app = await openTestApp({ overrides, sys: fakeSystem(), platform: "linux", width: 1280, height: 800 });
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}

function inboxRow(leadId: number, convId: number, channel: string): InboxItem {
  return {
    key: `lead:${leadId}`,
    kind: "customer",
    leadId,
    conversationId: convId,
    identityId: leadId,
    title: `Khách ${channel}`,
    avatarUrl: null,
    lastMessagePreview: "Tin mới",
    lastMessageAt: "2026-12-17T08:50:00Z",
    unreadCount: 0,
    channels: [{ channel, messageCount: 7, unreadCount: 0 }],
    replyTargets: [{ conversationId: convId, channelAccountId: 1, channel, conversationKind: "direct" }],
  };
}

test("RS #426: outboundStatusKind covers the six states, with a defensive `received` outbound shown as sent", () => {
  const out = (status: string, extra: Record<string, unknown> = {}) => ({ direction: "outbound", status, ...extra }) as never;
  expect(outboundStatusKind(out("queued"))).toBe("sending");
  expect(outboundStatusKind(out("sending"))).toBe("sending");
  expect(outboundStatusKind(out("sent"))).toBe("sent");
  expect(outboundStatusKind(out("received"))).toBe("sent");
  expect(outboundStatusKind(out("delivered"))).toBe("delivered");
  expect(outboundStatusKind(out("read"))).toBe("read");
  expect(outboundStatusKind(out("failed"))).toBe("failed");
  expect(outboundStatusKind(out("recalled"))).toBeNull();
  expect(outboundStatusKind(out("sent", { isRecalled: true }))).toBeNull();
  expect(outboundStatusKind({ direction: "inbound", status: "received" } as never)).toBeNull();
});

test("RS #426: tick-read is a semantic token in light and dark, and the bubble holds no raw hex", () => {
  const t = theme as unknown as { light?: { colors?: Record<string, string> } } & Record<string, unknown>;
  const flat = JSON.stringify(t);
  expect((flat.match(/"tick-read":"#53bdeb"/g) ?? []).length).toBe(2);
  const src = MessageBubble.toString();
  expect(src).toContain("tint-tick-read");
  expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});

test("RS #426: extractStickerInfo reads stickerUrl/url/href and stickerId/id/sticker_id/providerAttachmentId", () => {
  const base = { id: 1, direction: "inbound", contentType: "sticker", textContent: null, occurredAt: "2026-12-17T08:00:00Z", status: "received" };
  expect(extractStickerInfo({ ...base, content: { stickerUrl: TINY_PNG } } as never).url).toBe(TINY_PNG);
  expect(extractStickerInfo({ ...base, content: { href: "https://cdn.example/s.png" } } as never).url).toBe("https://cdn.example/s.png");
  expect(extractStickerInfo({ ...base, content: { stickerId: "321" } } as never)).toMatchObject({ url: null, stickerId: 321 });
  expect(extractStickerInfo({ ...base, content: { sticker_id: 5 } } as never).stickerId).toBe(5);
  expect(extractStickerInfo({ ...base, content: { providerAttachmentId: "77" } } as never).stickerId).toBe(77);
  expect(extractStickerInfo({ ...base, content: { id: 9 } } as never).stickerId).toBe(9);
  expect(extractStickerInfo({ ...base, content: null } as never)).toMatchObject({ url: null, stickerId: null });
});

test("RS #426: six outbound statuses render the same on 4 channels (clock, 1 tick, 2 ticks, blue ticks, alert, recalled)", async () => {
  const rows = CHANNELS.map((ch, i) => inboxRow(4261 + i, 84261 + i, ch));
  const statuses = ["sending", "sent", "delivered", "read", "failed", "received"] as const;
  const timelineFor = (leadId: number) => {
    const conv = 84261 + (leadId - 4261);
    const ch = CHANNELS[leadId - 4261];
    const base = conv * 10;
    const items = statuses.map((status, k) => ({
      id: base + k + 1,
      conversationId: conv,
      channel: ch,
      direction: "outbound",
      contentType: "text",
      textContent: `Tin ${status}`,
      occurredAt: `2026-12-17T08:4${k}:00Z`,
      status,
      errorMessage: status === "failed" ? "Mất kết nối" : null,
    }));
    items.push({
      id: base + 7,
      conversationId: conv,
      channel: ch,
      direction: "outbound",
      contentType: "text",
      textContent: null,
      isRecalled: true,
      occurredAt: "2026-12-17T08:49:00Z",
      status: "recalled",
      errorMessage: null,
    } as never);
    return { items, nextCursor: null };
  };
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: rows, nextCursor: null, total: rows.length }),
    "ConversationActions.contactTimeline": (leadId: number) => timelineFor(leadId),
    "ConversationActions.pinnedMessages": () => [],
  });
  for (let i = 0; i < CHANNELS.length; i += 1) {
    const base = (84261 + i) * 10;
    await app.press(`id:inbox-lead:${4261 + i}`);
    await app.waitFor(`id:msg-bubble-${base + 6}`, { timeout: 8000 });
    // sending / sent / delivered / read / failed / (outbound "received" shown as sent): every one has a status footer
    for (const k of [1, 2, 3, 4, 5, 6]) expect(app.shows(`id:msg-status-${base + k}`)).toBe(true);
    // recalled: bubble only, no footer status
    expect(app.shows(`id:msg-recalled-${base + 7}`)).toBe(true);
    expect(app.shows(`id:msg-status-${base + 7}`)).toBe(false);
  }
});

test("RS #426: a sticker shows its image from a direct stickerUrl, and from ConversationNetwork.stickerDetail when only the id is known", async () => {
  const leadId = 4266;
  const convId = 84266;
  const calls: unknown[][] = [];
  const timeline = [
    { id: 842661, conversationId: convId, channel: "zalo", direction: "inbound", contentType: "sticker", textContent: null, content: { stickerUrl: TINY_PNG }, occurredAt: "2026-12-17T08:40:00Z", status: "received" },
    { id: 842662, conversationId: convId, channel: "zalo", direction: "inbound", contentType: "sticker", textContent: null, content: { stickerId: 4242 }, occurredAt: "2026-12-17T08:41:00Z", status: "received" },
    { id: 842663, conversationId: convId, channel: "zalo", direction: "inbound", contentType: "sticker", textContent: null, content: {}, occurredAt: "2026-12-17T08:42:00Z", status: "received" },
  ];
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [inboxRow(leadId, convId, "zalo")], nextCursor: null, total: 1 }),
    "ConversationActions.contactTimeline": () => ({ items: timeline, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationNetwork.stickerDetail": (...args: unknown[]) => {
      calls.push(args);
      return { id: 4242, url: TINY_PNG };
    },
  });
  await app.press(`id:inbox-lead:${leadId}`);
  await app.waitFor("id:msg-sticker-842661", { timeout: 8000 });
  await app.waitFor("id:msg-sticker-842662", { timeout: 8000 });
  expect(calls.some((a) => a[0] === convId && a[1] === 4242)).toBe(true);
  // no id and no URL: only then the [Sticker] badge
  expect(app.shows("id:msg-sticker-fallback-842663")).toBe(true);
  expect(app.shows("id:msg-sticker-fallback-842661")).toBe(false);
  expect(app.shows("id:msg-sticker-fallback-842662")).toBe(false);
});
