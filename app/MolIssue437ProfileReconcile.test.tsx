/**
 * RS #437 (Track 3): a profile enrich of the OPEN conversation reaches its header at once, on every channel.
 *
 * The inbox row used to turn into "Cloud của tôi" while the chat header of the conversation that was already open stayed on
 * "Unknown (4432994366848299114)" + "U4": `reconcileAfterInboxPage` compared channel counts only. Now `inboxProfileChanged`
 * (title, avatar, pin, mute, kind, lead, members, account names) refreshes `current()`, and only `inboxChannelsChanged`
 * may recompute the active channels and the send target, so the composer draft survives. Channel-agnostic on purpose:
 * Zalo, WhatsApp (1:1 and self-chat), Messenger, Email and a future Telegram take the same path.
 * Runs on the stateful Area 5 rig (`routeAll = false`).
 */
import { expect, test } from "nsh/test";
import { inboxChannelsChanged, inboxProfileChanged, type InboxItem } from "./stores/conversationAdv";
import { closeMenu } from "./test/convMenu";
import { createArea5Rig, openMolArea5, type App, type Area5Rig } from "./test/area5Rig";

interface Case {
  channel: string;
  unknown: string;
  real: string;
}

const CASES: readonly Case[] = [
  { channel: "zalo", unknown: "Unknown (4432994366848299114)", real: "Cloud của tôi" },
  { channel: "whatsapp", unknown: "Unknown (+84901234567)", real: "Trần Thị Lan" },
  { channel: "messenger", unknown: "Unknown (7312345678901234)", real: "Facebook Lê Minh" },
  { channel: "email", unknown: "Unknown (khach@example.com)", real: "Nguyễn Văn Khách" },
  { channel: "telegram", unknown: "Unknown (900123456)", real: "Telegram Phạm Hùng" },
];
/** What the sidecar puts in `conversationId` of a `reason: "profile"` event: nothing, `0`, or the conversation itself. */
const VARIANTS = ["null", "zero", "id"] as const;
type Variant = (typeof VARIANTS)[number];

/** A photo host that `nsh.json` grants for that channel (an ungranted host fails headless and shows initials, as on a device). */
const PHOTO_HOST: Record<string, string> = {
  zalo: "s120-ava-talk.zadn.vn",
  whatsapp: "pps.whatsapp.net",
  messenger: "scontent.xx.fbcdn.net",
  email: "avatar.zdn.vn",
  telegram: "cdn1.telegram.org",
};
const photoOf = (channel: string, name = "p"): string => `https://${PHOTO_HOST[channel] ?? "avatar.zdn.vn"}/${name}.png`;

const LEAD = 700;
const CONV = 9700;
const KEY = `lead:${LEAD}`;
const DRAFT = "Anh chờ em một chút nhé";

function row(c: Case, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: KEY,
    kind: "customer",
    leadId: LEAD,
    conversationId: CONV,
    identityId: LEAD,
    title: c.unknown,
    avatarUrl: null,
    lastMessagePreview: "Xin chào",
    lastMessageAt: "2026-12-18T09:00:00Z",
    unreadCount: 0,
    channels: [{ channel: c.channel, messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: CONV, channelAccountId: 1, channel: c.channel, conversationKind: "direct" }],
    ...extra,
  };
}

function seed(rig: Area5Rig, c: Case, extra: Record<string, unknown> = {}): void {
  rig.inboxRows = [row(c, extra)];
  // A stranger or a group is read by conversation, a customer by lead: both are seeded.
  const msgs = [
    { id: 9701, conversationId: CONV, channel: c.channel, direction: "inbound", contentType: "text", textContent: `Chào từ ${c.channel}`, occurredAt: "2026-12-18T09:00:00Z", status: "received", reactions: [] },
  ];
  rig.timelinesByLead[LEAD] = msgs;
  rig.timelinesByConv[CONV] = msgs;
}

async function openChat(rig: Area5Rig): Promise<App> {
  const app = await openMolArea5(rig);
  await app.waitFor(`id:inbox-${KEY}`, { timeout: 6000 });
  await app.press(`id:inbox-${KEY}`);
  await app.waitFor("id:msg-bubble-9701", { timeout: 6000 });
  return app;
}

function profileEvent(variant: Variant): { name: string; payload: unknown } {
  const conversationId = variant === "null" ? null : variant === "zero" ? 0 : CONV;
  return { name: "conversation-invalidated", payload: { conversationId, leadId: null, channel: null, reason: "profile", messageId: null } };
}

const noUnknown = (app: App) => !app.texts().some((t) => t.includes("Unknown ("));

for (const c of CASES) {
  for (const variant of VARIANTS) {
    test(`RS #437 (${c.channel}, conversationId ${variant}): the open header and the inbox row turn into the real name + photo and the draft stays`, async () => {
      const rig = createArea5Rig(`/tmp/rs-437-profile-${c.channel}-${variant}-${Date.now()}`);
      seed(rig, c);
      const app = await openChat(rig);
      // The conversation is open on its placeholder: initials, no photo.
      expect(app.texts().some((t) => t.includes(c.unknown))).toBe(true);
      expect(app.shows("id:chat-header-avatar-main-img")).toBe(false);
      expect(app.shows("id:chat-header-avatar-main-initials")).toBe(true);
      await app.type("id:composer", DRAFT);
      expect(app.value("id:composer")).toBe(DRAFT);

      // The sidecar enriches the profile in the database and tells the UI.
      const r = rig.inboxRows[0];
      if (r) Object.assign(r, { title: c.real, avatarUrl: photoOf(c.channel) });
      rig.queuedEvents.push(profileEvent(variant));
      await app.press("id:mol5-emit-events");

      await app.waitUntil(() => app.shows("id:chat-header-avatar-main-img") && app.shows(`id:inbox-avatar-${KEY}-main-img`), { timeout: 6000 });
      await app.waitUntil(() => noUnknown(app), { timeout: 4000 });
      // Name in the inbox row AND in the header (two views read it).
      expect(app.count(`text:${c.real}`)).toBeGreaterThanOrEqual(2);
      expect(app.shows("id:chat-header-avatar-main-initials")).toBe(false);
      expect(app.shows(`id:inbox-avatar-${KEY}-main-initials`)).toBe(false);
      // Nothing else was reset: draft, timeline and the open conversation.
      expect(app.value("id:composer")).toBe(DRAFT);
      expect(app.shows("id:msg-bubble-9701")).toBe(true);
    });
  }
}

test("RS #437: pin and mute flipped by a reload reach the open header buttons", async () => {
  const rig = createArea5Rig(`/tmp/rs-437-pinmute-${Date.now()}`);
  seed(rig, CASES[0] as Case);
  const app = await openChat(rig);
  await app.type("id:composer", DRAFT);
  // RS #494: pin and mute are items of the header's ⋯ menu.
  await app.press("id:conv-more-btn");
  await app.waitFor("id:conv-more-menu", { timeout: 4000 });
  expect(app.shows("label:Ghim hội thoại")).toBe(true);
  expect(app.shows("label:Tắt thông báo")).toBe(true);
  await closeMenu(app);

  const r = rig.inboxRows[0];
  if (r) Object.assign(r, { isPinned: true, pinnedAt: "2026-12-18T09:30:00Z", isMuted: true, mutedUntil: null });
  rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: CONV, leadId: null, channel: "zalo", reason: "metadata", messageId: null } });
  await app.press("id:mol5-emit-events");
  await app.press("id:conv-more-btn");

  await app.waitUntil(() => app.shows("label:Bỏ ghim hội thoại") && app.shows("label:Bật lại thông báo"), { timeout: 6000 });
  expect(app.value("id:composer")).toBe(DRAFT);
});

test("RS #437: a group's member collage changes in the open header when the inbox reloads", async () => {
  const rig = createArea5Rig(`/tmp/rs-437-group-${Date.now()}`);
  const c = CASES[0] as Case;
  seed(rig, c, {
    kind: "group",
    title: "Nhóm bán hàng",
    memberCount: 3,
    memberAvatars: [
      { displayName: "An", avatarUrl: null },
      { displayName: "Bình", avatarUrl: null },
      { displayName: "Chi", avatarUrl: null },
    ],
    replyTargets: [{ conversationId: CONV, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
  });
  const app = await openChat(rig);
  await app.waitFor("id:chat-header-avatar-grid", { timeout: 4000 });
  expect(app.shows("id:chat-header-avatar-grid-cell-0-img")).toBe(false);

  const r = rig.inboxRows[0];
  if (r) {
    r.memberAvatars = [
      { displayName: "An", avatarUrl: photoOf("zalo", "an") },
      { displayName: "Bình", avatarUrl: null },
      { displayName: "Chi", avatarUrl: null },
    ];
  }
  rig.queuedEvents.push(profileEvent("id"));
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:chat-header-avatar-cell-0-img", { timeout: 6000 });
});

function item(extra: Partial<InboxItem> = {}): InboxItem {
  return {
    key: "lead:1",
    title: "Unknown (1)",
    lastMessagePreview: null,
    lastMessageAt: null,
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }],
    replyTargets: [{ conversationId: 5, channelAccountId: 2, channel: "zalo", conversationKind: "direct", accountDisplayName: "Shop" }],
    ...extra,
  };
}

test("RS #437: inboxProfileChanged sees every profile field and ignores counts; inboxChannelsChanged is the opposite", () => {
  const base = item();
  expect(inboxProfileChanged(base, item())).toBe(false);
  const profile: Array<Partial<InboxItem>> = [
    { title: "Cloud của tôi" },
    { avatarUrl: "https://cdn.example.com/a.png" },
    { kind: "group" },
    { leadId: 9 },
    { isPinned: true },
    { pinnedAt: "2026-12-18T00:00:00Z" },
    { isMuted: true },
    { mutedUntil: "2026-12-19T00:00:00Z" },
    { memberCount: 8 },
    { memberAvatars: [{ displayName: "An", avatarUrl: null }] },
    { replyTargets: [{ conversationId: 5, channelAccountId: 2, channel: "zalo", conversationKind: "direct", accountDisplayName: "Shop mới" }] },
  ];
  for (const p of profile) {
    expect(inboxProfileChanged(base, item(p))).toBe(true);
    expect(inboxChannelsChanged(base, item(p))).toBe(false);
  }
  expect(inboxProfileChanged(item({ memberAvatars: [{ displayName: "An", avatarUrl: null }] }), item({ memberAvatars: [{ displayName: "An", avatarUrl: "https://cdn.example.com/an.png" }] }))).toBe(true);
  // null / undefined / "" are the same "nothing".
  expect(inboxProfileChanged(item({ avatarUrl: null }), item({ avatarUrl: "" }))).toBe(false);
  expect(inboxProfileChanged(item({ isPinned: undefined }), item({ isPinned: false }))).toBe(false);

  const channels: Array<Partial<InboxItem>> = [
    { channels: [{ channel: "zalo", messageCount: 4, unreadCount: 0 }] },
    { channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }, { channel: "telegram", messageCount: 1, unreadCount: 0 }] },
    { channels: [{ channel: "telegram", messageCount: 3, unreadCount: 0 }] },
    { replyTargets: [] },
    { replyTargets: [{ conversationId: 5, channelAccountId: 3, channel: "zalo", conversationKind: "direct", accountDisplayName: "Shop" }] },
  ];
  for (const ch of channels) {
    expect(inboxChannelsChanged(base, item(ch))).toBe(true);
  }
  expect(inboxChannelsChanged(base, item({ unreadCount: 4 }))).toBe(false);
});
