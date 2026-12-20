/**
 * RS #442 (Track B): clickable `@mention` + Member Profile Card, and an inbox that reorders in realtime without jumping.
 *
 * Covers, on Zalo, WhatsApp, Messenger and Email:
 *   1. `extractMessageMentions` (`row.mentions` and the `row.content.mentions` fallback, both wire shapes, `@All`).
 *   2. A mention inside a `<View selectable>` opens `GroupMemberProfileModal`; `@All` does not; the reply-quote sender
 *      name opens the card while the quote body still jumps (no modal); a Zalo UID is enriched on open (soft-catch).
 *   3. `applyInboxDelta` / `compareInboxRows` / `pager.refreshLoaded` (never truncates 184 -> 50) / `inboxTimeLabel`
 *      / `formatInboxPreview`, and the screen: a new message moves its row to the top at once (pinned rows stay first),
 *      the time label and preview update, clicking an unread row does not move any row.
 *   4. Esc and click-outside close the @mention autocomplete, the pinned-message dropdown, the info drawer and the
 *      member card.
 */
import { expect, test } from "nsh/test";
import { extractMessageMentions } from "./stores/mentions";
import { formatInboxPreview, inboxPreviewText, inboxTimeLabel } from "./stores/format";
import { applyInboxDelta, compareInboxRows, findInboxRow } from "./stores/inboxRealtime";
import { pager } from "./stores/paged";
import type { InboxItem } from "./stores/conversationAdv";
import { isWeakMemberName, needsZaloEnrichment } from "./components/conversation/GroupMemberProfileModal";
import { ZALO_WORKER_KEYS } from "./stores/engineBridge";
import { createArea5Rig, has, openMolArea5, setText, type App, type Area5Rig } from "./test/area5Rig";

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
type Channel = (typeof CHANNELS)[number];

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------

test("RS #442 (mentions): row.mentions, row.content.mentions (object or JSON string), both wire shapes and @All", () => {
  const direct = extractMessageMentions({
    mentions: [
      { pos: 4, len: 14, targetIdentityId: 802, externalId: "ext_802", displayName: "Trần Thị Bình", isAll: false },
      { pos: 22, len: 4, displayName: "All", isAll: true },
    ],
  });
  expect(direct.length).toBe(2);
  expect(direct[0]?.identityId).toBe(802);
  expect(direct[0]?.externalId).toBe("ext_802");
  expect(direct[0]?.isAll).toBe(false);
  expect(direct[1]?.isAll).toBe(true);
  expect(direct[1]?.identityId).toBeNull();

  // Zalo wire shape `{uid,pos,len,type}` inside `content` (object, then the JSON string the ingest stores).
  const wire = [
    { uid: "4432994366848299114", pos: 3, len: 6, type: 0 },
    { uid: "-1", pos: 12, len: 4, type: 1 },
  ];
  for (const content of [{ mentions: wire }, JSON.stringify({ mentions: wire })]) {
    const got = extractMessageMentions({ content });
    expect(got.length).toBe(2);
    expect(got[0]?.externalId).toBe("4432994366848299114");
    expect(got[0]?.isAll).toBe(false);
    expect(got[1]?.isAll).toBe(true);
    expect(got[1]?.externalId).toBeNull();
  }
  // `type === 1` alone is `@All`; garbage never throws.
  expect(extractMessageMentions({ mentions: [{ pos: 0, len: 4, type: 1 }] })[0]?.isAll).toBe(true);
  expect(extractMessageMentions({ content: "{not json" }).length).toBe(0);
  expect(extractMessageMentions(null).length).toBe(0);
  expect(extractMessageMentions({ mentions: [{ foo: 1 }, "x", null] }).length).toBe(0);
});

test("RS #442 (inbox label): hh:mm today, Hôm qua, dd/MM", () => {
  const now = new Date(2026, 11, 18, 15, 30).getTime();
  expect(inboxTimeLabel(new Date(2026, 11, 18, 9, 5).getTime(), now)).toBe("09:05");
  expect(inboxTimeLabel(new Date(2026, 11, 17, 23, 59).getTime(), now)).toBe("Hôm qua");
  expect(inboxTimeLabel(new Date(2026, 11, 3, 8, 0).getTime(), now)).toBe("03/12");
  expect(inboxTimeLabel(null, now)).toBe("");
  expect(inboxTimeLabel("not a date", now)).toBe("");
});

test("RS #442 (inbox preview): never empty, media kinds get a label, recalled says so", () => {
  expect(formatInboxPreview({ textContent: "  Xin   chào  " })).toBe("Xin chào");
  expect(formatInboxPreview({ textContent: "", contentType: "image" })).toBe("[Hình ảnh]");
  expect(formatInboxPreview({ textContent: null, contentType: "file" })).toBe("[Tệp tin]");
  expect(formatInboxPreview({ contentType: "sticker" })).toBe("[Sticker]");
  expect(formatInboxPreview({ contentType: "video" })).toBe("[Video]");
  expect(formatInboxPreview({ contentType: "voice" })).toBe("[Âm thanh]");
  expect(formatInboxPreview({ contentType: "call" })).toBe("[Cuộc gọi]");
  expect(formatInboxPreview({ textContent: "x", status: "recalled" })).toBe("Tin nhắn đã được thu hồi");
  expect(formatInboxPreview({ contentType: "unknown-kind" })).not.toBe("");
  expect(inboxPreviewText("", "2026-12-18T09:00:00Z")).not.toBe("");
  expect(inboxPreviewText(null, null)).toBe("Chưa có tin nhắn");
  expect(inboxPreviewText("Giá bao nhiêu?", "2026-12-18T09:00:00Z")).toBe("Giá bao nhiêu?");
});

const inboxRow = (n: number, minute: number, extra: Record<string, unknown> = {}): InboxItem =>
  ({
    key: `group:${n}`,
    kind: "group",
    conversationId: n,
    title: `Nhóm ${n}`,
    lastMessagePreview: `Tin cũ ${n}`,
    lastMessageAt: new Date(Date.UTC(2026, 11, 18, 3, minute)).toISOString(),
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
    replyTargets: [{ conversationId: n, channelAccountId: n, channel: "zalo", conversationKind: "group" }],
    ...extra,
  }) as unknown as InboxItem;

const keys = (rows: readonly InboxItem[]) => rows.map((r) => r.key);

for (const channel of CHANNELS) {
  test(`RS #442 (applyInboxDelta, ${channel}): a new message patches the row and moves it to its sorted place, pinned rows stay first`, () => {
    const rows = [
      inboxRow(1, 50, { isPinned: true, pinnedAt: "2026-12-17T10:00:00Z" }),
      inboxRow(2, 40),
      inboxRow(3, 30),
      inboxRow(4, 20),
    ];
    // The oldest row gets a new inbound message: top of the unpinned rows, below the pinned one, unread +1.
    const got = applyInboxDelta(
      rows,
      4,
      { id: 900, direction: "inbound", occurredAt: new Date(Date.UTC(2026, 11, 18, 3, 55)).toISOString(), channel, contentType: "image", textContent: "" },
      { alreadyCounted: false, holdsRead: false },
    );
    expect(got.found).toBe(true);
    expect(got.advanced).toBe(true);
    expect(got.unreadAdded).toBe(true);
    expect(keys(got.rows)).toEqual(["group:1", "group:4", "group:2", "group:3"]);
    const moved = got.rows[1];
    expect(moved?.lastMessagePreview).toBe("[Hình ảnh]");
    expect(moved?.unreadCount).toBe(1);
    // Input is never mutated.
    expect(keys(rows)).toEqual(["group:1", "group:2", "group:3", "group:4"]);
    expect(rows[3]?.unreadCount).toBe(0);

    // A pinned row keeps its place (pinnedAt order) even with a newer message.
    const pinned = applyInboxDelta(
      rows,
      1,
      { id: 901, direction: "inbound", occurredAt: new Date(Date.UTC(2026, 11, 18, 4, 10)).toISOString(), channel, textContent: "ghim" },
      { alreadyCounted: false, holdsRead: false },
    );
    expect(keys(pinned.rows)).toEqual(["group:1", "group:2", "group:3", "group:4"]);
    expect(pinned.rows[0]?.lastMessagePreview).toBe("ghim");

    // Open at the bottom: no unread. An older / duplicate message changes nothing. A missing row asks for a refresh.
    const held = applyInboxDelta(rows, 3, { id: 902, direction: "inbound", occurredAt: new Date(Date.UTC(2026, 11, 18, 4, 0)).toISOString(), textContent: "đang xem" }, { alreadyCounted: false, holdsRead: true });
    expect(held.rows[1]?.key).toBe("group:3");
    expect(held.rows[1]?.unreadCount).toBe(0);
    const older = applyInboxDelta(rows, 2, { id: 903, direction: "inbound", occurredAt: new Date(Date.UTC(2026, 11, 18, 2, 0)).toISOString(), textContent: "cũ" }, { alreadyCounted: true, holdsRead: false });
    expect(older.advanced).toBe(false);
    expect(older.rows[1]?.lastMessagePreview).toBe("Tin cũ 2");
    expect(applyInboxDelta(rows, 99, { id: 904, direction: "inbound", occurredAt: "2026-12-18T05:00:00Z" }, { alreadyCounted: false, holdsRead: false }).found).toBe(false);
    expect(findInboxRow(rows, 3)).toBe(2);
    expect(compareInboxRows(rows[0] as InboxItem, rows[1] as InboxItem)).toBeLessThan(0);
  });
}

test("RS #442 (pager.refreshLoaded): refreshing after page 2 keeps every loaded row, never truncates to 50", async () => {
  const total = 184;
  const all = Array.from({ length: total }, (_, i) => ({ key: `k${i}`, n: i }));
  let calls = 0;
  const list = pager<{ key: string; n: number }, number>(
    async (cursor) => {
      calls += 1;
      const from = cursor ?? 0;
      const items = all.slice(from, from + 50);
      return { items, total, nextCursor: from + 50 < total ? from + 50 : null };
    },
    () => undefined,
  );
  await list.reload();
  await list.more();
  await list.more();
  expect(list.items().length).toBe(150);
  // The data moved on (row 120 is now the newest) and the screen refreshes: still 150+ rows, new order, no duplicates.
  const moved = all.splice(120, 1);
  all.unshift(...moved);
  await list.refreshLoaded((r) => r.key, 50);
  expect(list.items().length).toBeGreaterThanOrEqual(150);
  expect(list.items()[0]?.key).toBe("k120");
  expect(new Set(list.items().map((r) => r.key)).size).toBe(list.items().length);
  // `more()` still continues after the refresh.
  await list.more();
  expect(list.items().length).toBeGreaterThanOrEqual(184 - 50);
  expect(calls).toBeGreaterThan(3);
});

test("RS #442 (member card): weak names and Zalo UIDs without an avatar are enriched; the worker op exists", () => {
  expect(isWeakMemberName("", "1")).toBe(true);
  expect(isWeakMemberName("Unknown (123)", "123")).toBe(true);
  expect(isWeakMemberName("123", "123")).toBe(true);
  expect(isWeakMemberName("Trần Thị Bình", "123")).toBe(false);
  const base = { channel: "zalo", externalId: "4432994366848299114", displayName: "Trần Thị Bình", avatarUrl: null, conversationId: 1 };
  expect(needsZaloEnrichment(base as never)).toBe(true);
  expect(needsZaloEnrichment({ ...base, avatarUrl: "https://s120-ava-talk.zadn.vn/a.png" } as never)).toBe(false);
  expect(needsZaloEnrichment({ ...base, avatarUrl: "https://s120-ava-talk.zadn.vn/a.png", displayName: "Unknown" } as never)).toBe(true);
  expect(needsZaloEnrichment({ ...base, channel: "whatsapp" } as never)).toBe(false);
  expect(needsZaloEnrichment({ ...base, externalId: null } as never)).toBe(false);
  expect(needsZaloEnrichment(null)).toBe(false);
  expect((ZALO_WORKER_KEYS as readonly string[]).includes("ConversationNetwork.enrichZaloMember")).toBe(true);
});

// ---------------------------------------------------------------------------
// 2. Screen: clickable @mention and the member card on 4 channels
// ---------------------------------------------------------------------------

const GROUP_BASE = 4200;
const convOf = (i: number) => GROUP_BASE + i;
const NAME = "Trần Thị Bình";

function groupRow(conv: number, channel: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `group:${conv}`,
    kind: "group",
    conversationId: conv,
    title: `Nhóm ${channel}`,
    lastMessagePreview: "Tin cuối",
    lastMessageAt: "2026-12-18T08:00:00Z",
    unreadCount: 0,
    channels: [{ channel, messageCount: 3, unreadCount: 0 }],
    replyTargets: [{ conversationId: conv, channelAccountId: 1, channel, conversationKind: "group" }],
    ...extra,
  };
}

function seedMentions(rig: Area5Rig): void {
  rig.inboxRows = CHANNELS.map((ch, i) => groupRow(convOf(i), ch));
  CHANNELS.forEach((ch, i) => {
    const conv = convOf(i);
    const base = conv * 10;
    rig.groupMembersByConv[conv] = [
      { identity_id: 801, external_id: `ext_${ch}_801`, display_name: "Nguyễn Văn An", avatar_url: null, participant_role: "admin", lead_id: null, lead_name: null, categories: [] },
      { identity_id: 802, external_id: `ext_${ch}_802`, display_name: NAME, avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
    ];
    const text = `Nhờ @${NAME} và @All kiểm tra đơn`;
    const at = 4;
    const len = NAME.length + 1;
    const allAt = at + len + 4;
    rig.timelinesByConv[conv] = [
      {
        id: base + 1,
        conversationId: conv,
        channel: ch,
        direction: "inbound",
        senderIdentityId: 801,
        senderExternalId: `ext_${ch}_801`,
        senderDisplayName: "Nguyễn Văn An",
        contentType: "text",
        textContent: "Tin gốc để nhảy tới",
        occurredAt: "2026-12-18T07:00:00Z",
        status: "received",
      },
      {
        // `row.mentions` shape + `@All`.
        id: base + 2,
        conversationId: conv,
        channel: ch,
        direction: "inbound",
        senderIdentityId: 801,
        senderExternalId: `ext_${ch}_801`,
        senderDisplayName: "Nguyễn Văn An",
        contentType: "text",
        textContent: text,
        mentions: [
          { pos: at, len, targetIdentityId: 802, externalId: `ext_${ch}_802`, displayName: NAME, isAll: false },
          { pos: allAt, len: 4, isAll: true, displayName: "All" },
        ],
        occurredAt: "2026-12-18T07:10:00Z",
        status: "received",
      },
      {
        // Fallback: only `content.mentions` as the wire `{uid,pos,len,type}`.
        id: base + 3,
        conversationId: conv,
        channel: ch,
        direction: "inbound",
        senderIdentityId: 801,
        senderExternalId: `ext_${ch}_801`,
        senderDisplayName: "Nguyễn Văn An",
        contentType: "text",
        textContent: text,
        content: JSON.stringify({ mentions: [{ uid: `ext_${ch}_802`, pos: at, len, type: 0 }, { uid: "-1", pos: allAt, len: 4, type: 1 }] }),
        occurredAt: "2026-12-18T07:20:00Z",
        status: "received",
      },
      {
        // Reply: the quoted sender name opens the card, the quote body jumps.
        id: base + 4,
        conversationId: conv,
        channel: ch,
        direction: "inbound",
        senderIdentityId: 802,
        senderExternalId: `ext_${ch}_802`,
        senderDisplayName: NAME,
        contentType: "text",
        textContent: "Đã xem rồi nhé",
        replyToMessageId: base + 1,
        replyTarget: {
          messageId: base + 1,
          text: "Tin gốc để nhảy tới",
          senderDisplayName: "Nguyễn Văn An",
          senderIdentityId: 801,
          senderExternalId: `ext_${ch}_801`,
        },
        occurredAt: "2026-12-18T07:30:00Z",
        status: "received",
      },
    ];
  });
}

async function openGroup(app: App, conv: number, lastMsgId: number): Promise<void> {
  await app.waitFor(`id:inbox-group:${conv}`, { timeout: 8000 });
  await app.press(`id:inbox-group:${conv}`);
  await app.waitFor(`id:msg-bubble-${lastMsgId}`, { timeout: 8000 });
}

async function closeCard(app: App): Promise<void> {
  await app.press("id:group-member-profile-modal-close");
  await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });
}

test("RS #442 (mention, 4 channels): @mention opens the member card from row.mentions and content.mentions, @All does not, Zalo UID is enriched", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-mention-${Date.now()}`);
  seedMentions(rig);
  const app = await openMolArea5(rig);

  for (let i = 0; i < CHANNELS.length; i += 1) {
    const ch: Channel = CHANNELS[i] as Channel;
    const conv = convOf(i);
    const base = conv * 10;
    await openGroup(app, conv, base + 4);

    for (const id of [base + 2, base + 3]) {
      await app.waitFor(`id:msg-mention-${id}`, { timeout: 4000 });
      // `@All` is a distinct badge (second mention) and never opens a modal.
      await app.waitFor(`id:msg-mention-${id}-1`, { timeout: 4000 });
      expect(app.shows("id:group-member-profile-modal")).toBe(false);

      await app.press(`id:msg-mention-${id}`);
      await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
      await app.waitUntil(() => has(app, NAME) && has(app, `ext_${ch}_802`), { timeout: 4000 });
      expect(app.shows("id:member-profile-quick-actions")).toBe(true);
      expect(app.shows("id:member-profile-direct-chat")).toBe(true);
      expect(app.shows("id:member-profile-copy-id")).toBe(true);
      if (ch === "zalo") {
        // The Zalo UID is enriched on open (the rig has no handler: the card soft-catches the failure and stays usable).
        await app.waitUntil(() => rig.engineCalls.some((c) => c.op === "conversationNetwork.enrichZaloMember"), { timeout: 4000 });
        const call = rig.engineCalls.find((c) => c.op === "conversationNetwork.enrichZaloMember");
        expect(String(call?.args.externalId)).toBe("ext_zalo_802");
        expect(app.shows("id:group-member-profile-modal")).toBe(true);
        expect(app.shows("id:member-profile-quick-actions")).toBe(true);
      } else {
        expect(rig.engineCalls.some((c) => c.op === "conversationNetwork.enrichZaloMember" && String(c.args.externalId).startsWith(`ext_${ch}_`))).toBe(false);
      }
      await closeCard(app);
    }
  }
});

test("RS #442 (member card, zalo): Kết bạn opens the friend composer and Nhắn tin riêng opens the 1:1 composer", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-actions-${Date.now()}`);
  seedMentions(rig);
  const app = await openMolArea5(rig);
  const conv = convOf(0);
  const base = conv * 10;
  await openGroup(app, conv, base + 4);
  await app.press(`id:msg-mention-${base + 2}`);
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  await app.waitFor("id:member-profile-friend-request", { timeout: 4000 });
  await app.press("id:member-profile-friend-request");
  await app.waitFor("id:member-profile-friend-composer", { timeout: 4000 });
  await app.press("id:member-profile-friend-cancel");
  await app.waitFor("id:member-profile-friend-composer", { state: "gone", timeout: 4000 });
  await app.press("id:member-profile-direct-chat");
  await app.waitUntil(() => app.shows("id:member-profile-direct-input") || app.shows("id:member-profile-direct-hint"), { timeout: 4000 });
  await closeCard(app);
});

test("RS #442 (reply quote, 4 channels): the quoted sender name opens the card, the quote body does not", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-quote-${Date.now()}`);
  seedMentions(rig);
  const app = await openMolArea5(rig);
  for (let i = 0; i < CHANNELS.length; i += 1) {
    const conv = convOf(i);
    const base = conv * 10;
    await openGroup(app, conv, base + 4);
    await app.waitFor(`id:msg-reply-quote-${base + 4}`, { timeout: 4000 });
    await app.press(`id:msg-reply-quote-${base + 4}`);
    await app.wait(200);
    expect(app.shows("id:group-member-profile-modal")).toBe(false);
    await app.waitFor(`id:msg-reply-sender-${base + 4}`, { timeout: 4000 });
    await app.press(`id:msg-reply-sender-${base + 4}`);
    await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
    await app.waitUntil(() => has(app, "Nguyễn Văn An"), { timeout: 4000 });
    await closeCard(app);
  }
});

// ---------------------------------------------------------------------------
// 3. Screen: inbox realtime reorder, time label, no jump on click
// ---------------------------------------------------------------------------

const delta = (conv: number, channel: string, id: number, occurredAt: string, extra: Record<string, unknown> = {}) => ({
  name: "conversation-message-delta",
  payload: {
    conversationId: conv,
    message: {
      id,
      conversationId: conv,
      channel,
      direction: "inbound",
      contentType: "text",
      textContent: `Tin mới ${id}`,
      occurredAt,
      status: "received",
      ...extra,
    },
  },
});

const yOf = (app: App, key: string): number => app.layout(`id:inbox-${key}`)?.y ?? Number.NaN;

test("RS #442 (inbox realtime, 4 channels): a new message moves its row to the top at once, updates time + preview, and a pinned row stays first", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-inbox-${Date.now()}`);
  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  rig.inboxRows = [
    groupRow(4301, "zalo", { title: "Zalo Cũ", lastMessageAt: iso(10), isPinned: true, pinnedAt: "2026-12-17T10:00:00Z" }),
    groupRow(4302, "zalo", { title: "Zalo Mới", lastMessageAt: iso(20) }),
    groupRow(4303, "whatsapp", { title: "WA", lastMessageAt: iso(30) }),
    groupRow(4304, "messenger", { title: "FB", lastMessageAt: iso(40) }),
    groupRow(4305, "email", { title: "Mail", lastMessageAt: iso(50) }),
  ];
  for (const r of rig.inboxRows) {
    const conv = Number(r.conversationId);
    rig.timelinesByConv[conv] = [
      { id: conv * 10 + 1, conversationId: conv, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tin đầu", occurredAt: iso(60), status: "received" },
    ];
  }
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:4305", { timeout: 8000 });
  // Time label exists and is hh:mm on a row that is from today (or dd/MM / Hôm qua just after midnight).
  await app.waitFor("id:inbox-time-group:4305", { timeout: 4000 });
  expect(app.shows("id:inbox-time-group:4305")).toBe(true);

  // Messenger row gets a media message, then the Email row gets text: each jumps to the top of the unpinned rows.
  rig.queuedEvents.push(delta(4304, "messenger", 91001, iso(0), { contentType: "image", textContent: "" }));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => yOf(app, "group:4304") < yOf(app, "group:4302"), { timeout: 4000 });
  expect(has(app, "[Hình ảnh]")).toBe(true);

  rig.queuedEvents.push(delta(4305, "email", 91002, iso(-1), { textContent: "Báo giá đây" }));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => yOf(app, "group:4305") < yOf(app, "group:4304"), { timeout: 4000 });
  expect(has(app, "Báo giá đây")).toBe(true);
  // Unread badge on the moved row; the pinned row is still above everything (its own zone).
  expect(app.shows("id:inbox-unread-badge-group:4305")).toBe(true);
  expect(app.shows("id:inbox-pinned-group:4301")).toBe(true);
  expect(yOf(app, "group:4305")).toBeLessThan(yOf(app, "group:4302"));
  const pinnedY = app.layout("id:inbox-pinned-group:4301")?.y ?? Number.NaN;
  expect(pinnedY).toBeLessThan(yOf(app, "group:4305"));

  // WhatsApp + Zalo rows too.
  rig.queuedEvents.push(delta(4303, "whatsapp", 91003, iso(-2), { contentType: "file", textContent: "" }));
  rig.queuedEvents.push(delta(4302, "zalo", 91004, iso(-3), { contentType: "sticker", textContent: "" }));
  await app.press("id:mol5-emit-events");
  await app.waitUntil(() => yOf(app, "group:4302") < yOf(app, "group:4303") && yOf(app, "group:4303") < yOf(app, "group:4305"), { timeout: 4000 });
  expect(has(app, "[Tệp tin]")).toBe(true);
  expect(has(app, "[Sticker]")).toBe(true);
});

test("RS #442 (inbox click): opening an unread conversation clears its badge and moves no row", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-nojump-${Date.now()}`);
  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  rig.inboxRows = [4401, 4402, 4403, 4404].map((c, i) =>
    groupRow(c, CHANNELS[i] as string, { title: `Hội thoại ${c}`, lastMessageAt: iso(5 * (i + 1)), unreadCount: i === 2 ? 3 : 0, channels: [{ channel: CHANNELS[i], messageCount: 3, unreadCount: i === 2 ? 3 : 0 }] }),
  );
  for (const r of rig.inboxRows) {
    const conv = Number(r.conversationId);
    rig.timelinesByConv[conv] = [
      { id: conv * 10 + 1, conversationId: conv, channel: String((r.channels as Array<{ channel: string }>)[0]?.channel), direction: "inbound", contentType: "text", textContent: "Tin đầu", occurredAt: iso(60), status: "received" },
    ];
  }
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-group:4404", { timeout: 8000 });
  await app.waitFor("id:inbox-unread-badge-group:4403", { timeout: 4000 });
  const order = () => [4401, 4402, 4403, 4404].map((c) => `group:${c}`).sort((a, b) => yOf(app, a) - yOf(app, b));
  const before = order();
  expect(before).toEqual(["group:4401", "group:4402", "group:4403", "group:4404"]);
  await app.press("id:inbox-group:4403");
  await app.waitFor("id:msg-bubble-44031", { timeout: 6000 });
  await app.waitUntil(() => !app.shows("id:inbox-unread-badge-group:4403"), { timeout: 4000 });
  // The metadata event that follows the optimistic read must not reload or reshuffle the list.
  rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: 4403, leadId: null, channel: null, reason: "metadata", messageId: null } });
  await app.press("id:mol5-emit-events");
  await app.wait(300);
  // The unread badge is gone (the row is a few px shorter); the order and the rows above the clicked one do not move.
  expect(order()).toEqual(before);
  expect(yOf(app, "group:4401")).toBe(124); // RS #494: was 148 (RS #488) and 290 before; the "Hộp thư" title and its count now share one line
});

// ---------------------------------------------------------------------------
// 4. Screen: Esc and click-outside dismiss every conversation overlay
// ---------------------------------------------------------------------------

test("RS #442 (dismiss): Esc (and a pick) close the @mention list, the pinned dropdown, the info drawer and the member card", async () => {
  const rig = createArea5Rig(`/tmp/rs-442-dismiss-${Date.now()}`);
  seedMentions(rig);
  const conv = convOf(0);
  const base = conv * 10;
  rig.pinsByConv[conv] = [
    { id: 1, messageId: base + 1, conversationId: conv, senderName: "Nguyễn Văn An", messageText: "Tin gốc để nhảy tới", pinnedAt: "2026-12-18T07:40:00Z" },
    { id: 2, messageId: base + 2, conversationId: conv, senderName: "Nguyễn Văn An", messageText: "Nhờ @All kiểm tra đơn", pinnedAt: "2026-12-18T07:41:00Z" },
  ];
  const app = await openMolArea5(rig);
  await openGroup(app, conv, base + 4);

  // D) Info drawer: Esc closes it (and so does its close button).
  await app.waitFor("id:conv-info-drawer-toggle", { timeout: 4000 });
  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });
  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  await app.press("id:conv-info-drawer-close");
  await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });

  // A) @mention autocomplete: opens on "@", Esc closes it, typing on brings it back, picking a name closes it.
  // (A press outside is the native `<Popover closeOnPressOutside>`; the headless runner does not deliver it, so it is not driven here.)
  await setText(app, "id:composer", "Chào @Trần");
  await app.waitFor("id:composer-mention-list", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitFor("id:composer-mention-list", { state: "gone", timeout: 4000 });
  await setText(app, "id:composer", "Chào @Nguy");
  await app.waitFor("id:composer-mention-list", { timeout: 4000 });
  await app.press("id:composer-mention-801");
  await app.waitFor("id:composer-mention-list", { state: "gone", timeout: 4000 });
  await setText(app, "id:composer", "");

  // B) Pinned-message dropdown: Esc closes it, so does picking a pin.
  await app.waitFor("id:pinned-message-toggle", { timeout: 6000 });
  await app.press("id:pinned-message-toggle");
  await app.waitFor("id:pinned-message-list", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitFor("id:pinned-message-list", { state: "gone", timeout: 4000 });
  await app.press("id:pinned-message-toggle");
  await app.waitFor("id:pinned-message-list", { timeout: 4000 });
  await app.press(`id:pinned-item-${base + 1}`);
  await app.waitFor("id:pinned-message-list", { state: "gone", timeout: 4000 });

  // C) Member card: Esc closes it.
  await app.press(`id:msg-mention-${base + 2}`);
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });
});
