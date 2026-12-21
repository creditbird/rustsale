/**
 * RS-V4 #361: Molecular E2E & multi-platform test suite (Zalo, Facebook Messenger, WhatsApp, Email):
 *   1. `app/stores/emoticons.ts` (`formatEmoticons`: all ASCII emoticons & Zalo/Messenger shortcodes,
 *      longest-token precedence, boundaries, protected spans, 4-channel matrix)
 *   2. `app/stores/mentions.ts` (`mentionSegments` preserving `identityId`, `externalId`, `displayName`,
 *      `isAll` across camelCase & snake_case wire shapes for 4 channels)
 *   3. `app/components/conversation/ImageGalleryModal.tsx` (headless NSH UI via `openTestApp`: zoom toolbar
 *      50%..500%, click image toggle 100% <-> 200%, keyboard shortcuts ArrowLeft/ArrowRight/+/-/0,
 *      slide zoom reset, thumbnails, save/open; plus `galleryPreloadTargets` current + neighbor preload)
 *   4. `app/components/conversation/GroupMembersModal.tsx` (headless NSH UI via `openTestApp`:
 *      `group-select-all-checkbox`, `group-selected-counter`, `group-clear-selection-btn` over `filtered()`,
 *      filter transitions, selective import)
 *   5. `app/components/conversation/GroupMemberProfileModal.tsx` (hydration via `ConversationNetwork.groupMembers`,
 *      save CRM lead via `importGroupMembers`, existing 1-1 DM lookup via `Conversations.inboxPage(..., 200)`,
 *      Zalo/WhatsApp `directChatAccounts` + `startDirect`, Messenger/Email/missing-UID guidance hints)
 */
import { expect, test } from "nsh/test";
import { formatEmoticons } from "./stores/emoticons";
import { clearStickerDetailCacheForTests, DEFAULT_STICKER_KEYWORD } from "./components/conversation/EmojiStickerPopover";
import { CoreError } from "./stores/coreError";
import { mentionSegments, type MessageMention } from "./stores/mentions";
import { galleryPreloadTargets } from "./components/conversation/ImageGalleryModal";
import {
  findExistingDirectConversation,
  hydrateMemberProfile,
  matchGroupMember,
  memberExternalIdLabel,
  memberInitials,
  memberRoleLabel,
  mergeMemberProfile,
  resolveMemberDirectChat,
  saveMemberProfileAsLead,
  startMemberDirectChat,
  type GroupMemberProfileTarget,
} from "./components/conversation/GroupMemberProfileModal";
import { registerRulPort, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import type { GalleryImageItem, GroupMemberDetail, InboxItem } from "./stores/conversationAdv";
import { fakeSystem, putFile } from "./gapFakes";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_2 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const dir = `/tmp/rs-361-mol-emoticons-modals-${Date.now()}`;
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

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

// =============================================================================
// 1. formatEmoticons — All 47 tokens, boundaries, protected spans, 4 channels
// =============================================================================

test("formatEmoticons: handles null/undefined/empty and every ASCII + Zalo/Messenger shortcode", () => {
  expect(formatEmoticons(null)).toBe("");
  expect(formatEmoticons(undefined)).toBe("");
  expect(formatEmoticons("")).toBe("");

  const cases: ReadonlyArray<readonly [string, string]> = [
    ["=))", "🤣"],
    [":))", "😄"],
    [":-))", "😄"],
    [":((", "😭"],
    [":-((", "😭"],
    [":')", "😂"],
    [":'-)", "😂"],
    [":'(", "😢"],
    [":'-(", "😢"],
    [":)", "🙂"],
    [":-)", "🙂"],
    [":D", "😃"],
    [":-D", "😃"],
    [":(", "🙁"],
    [":-(", "🙁"],
    [";)", "😉"],
    [";-)", "😉"],
    [":P", "😛"],
    [":-P", "😛"],
    [":p", "😛"],
    [":-p", "😛"],
    [":O", "😮"],
    [":-O", "😮"],
    [":o", "😮"],
    [":-o", "😮"],
    ["B)", "😎"],
    ["B-)", "😎"],
    ["<3", "❤️"],
    ["</3", "💔"],
    [":/", "😕"],
    [":-/", "😕"],
    [":>", "😆"],
    [":->", "😆"],
    [":3", "😺"],
    ["(y)", "👍"],
    ["(Y)", "👍"],
    ["/-strong", "👍"],
    ["/-weak", "👎"],
    ["/-heart", "❤️"],
    ["/-break", "💔"],
    ["/-ok", "👌"],
    ["/-v", "✌️"],
    ["/-thanks", "🙏"],
    ["/-rose", "🌹"],
    ["/-fade", "🥀"],
    ["/-beer", "🍺"],
    ["/-coffee", "☕"],
  ];

  for (const [token, emoji] of cases) {
    expect(formatEmoticons(token)).toBe(emoji);
    expect(formatEmoticons(`Chào ${token} nhé`)).toBe(`Chào ${emoji} nhé`);
  }
});

test("formatEmoticons: longest-token-first precedence, delimiter boundaries & negative boundaries", () => {
  expect(formatEmoticons("Haha =)) :)) :-)) :(( :-(( :') :'-) :'( :'-( </3")).toBe(
    "Haha 🤣 😄 😄 😭 😭 😂 😂 😢 😢 💔",
  );
  expect(formatEmoticons('(:D) (:))) [":)"] {\'<3\'} Ok (y)! Cảm ơn /-thanks, /-coffee.')).toBe(
    '(😃) (😄) ["🙂"] {\'❤️\'} Ok 👍! Cảm ơn 🙏, ☕.',
  );
  expect(formatEmoticons(":D :) <3 /-strong /-ok")).toBe("😃 🙂 ❤️ 👍 👌");
  expect(formatEmoticons("foo:)bar a:Db x<3y /-stronger foo/-ok 2B)done")).toBe(
    "foo:)bar a:Db x<3y /-stronger foo/-ok 2B)done",
  );
});

test("formatEmoticons: preserves fenced/inline code, URLs, emails, file paths, and time/ratios across 4 channels", () => {
  const fenced = "Chào :) xem code:\n```ts\nconst ok = ':) /-strong <3';\n```\nCảm ơn /-thanks";
  expect(formatEmoticons(fenced)).toBe(
    "Chào 🙂 xem code:\n```ts\nconst ok = ':) /-strong <3';\n```\nCảm ơn 🙏",
  );

  expect(formatEmoticons("Dùng lệnh `:D /-heart` nhé :D")).toBe("Dùng lệnh `:D /-heart` nhé 😃");
  expect(formatEmoticons("Link https://example.com/:) và http://example.com/:D và www.example.com/:P :)")).toBe(
    "Link https://example.com/:) và http://example.com/:D và www.example.com/:P 🙂",
  );
  expect(formatEmoticons("ftp://files.example.com/a/:) mailto:sales@example.com file:///tmp/a.png (y)")).toBe(
    "ftp://files.example.com/a/:) mailto:sales@example.com file:///tmp/a.png 👍",
  );
  expect(
    formatEmoticons(
      "Mail support+vip@example.com lúc 10:30 tỷ lệ 1:3 ở /usr/local/bin và ~/docs/a.md và C:\\Users\\demo\\a.txt :)",
    ),
  ).toBe(
    "Mail support+vip@example.com lúc 10:30 tỷ lệ 1:3 ở /usr/local/bin và ~/docs/a.md và C:\\Users\\demo\\a.txt 🙂",
  );

  // Multi-platform parity: Zalo, Facebook Messenger, WhatsApp, Email
  const platformSamples = [
    { channel: "zalo", input: "Chốt đơn nhé anh /-strong /-rose =))", expected: "Chốt đơn nhé anh 👍 🌹 🤣" },
    { channel: "messenger", input: "Shop gửi ảnh rồi ạ (y) <3 :)", expected: "Shop gửi ảnh rồi ạ 👍 ❤️ 🙂" },
    { channel: "whatsapp", input: "Hẹn 14:30 giao hàng nhé ;-) /-ok", expected: "Hẹn 14:30 giao hàng nhé 😉 👌" },
    {
      channel: "email",
      input: "Liên hệ dev@example.com hoặc https://example.com/quote :-)",
      expected: "Liên hệ dev@example.com hoặc https://example.com/quote 🙂",
    },
  ];
  for (const sample of platformSamples) {
    expect(formatEmoticons(sample.input)).toBe(sample.expected);
  }
});

test("RS #533 formatEmoticons: full Zalo Web/PC + REACT_TBL table, adjacent tokens without spaces & strict boundaries", () => {
  // Exact customer-reported string & adjacent emoticon sequences
  expect(formatEmoticons(":-* :-* :-* :b :b :b:b")).toBe("😘 😘 😘 😛 😛 😛😛");
  expect(formatEmoticons(":b:b")).toBe("😛😛");
  expect(formatEmoticons(":b:b:b")).toBe("😛😛😛");
  expect(formatEmoticons(":-*:-*")).toBe("😘😘");
  expect(formatEmoticons(":):)")).toBe("🙂🙂");
  expect(formatEmoticons("Chào :b:b, :-*:-*!")).toBe("Chào 😛😛, 😘😘!");
  expect(formatEmoticons("(:b:b) (:-*:-*)")).toBe("(😛😛) (😘😘)");
  expect(formatEmoticons("/-strong/-ok/-heart")).toBe("👍👌❤️");
  expect(formatEmoticons("T_TT_T ^_^^_^ xDxD")).toBe("😭😭 😊😊 😆😆");
  expect(formatEmoticons("Ok :-): xong")).toBe("Ok 🙂: xong");
  expect(formatEmoticons(":b:)")).toBe("😛🙂");

  // Extended Zalo emoticons, REACT_TBL tokens & shortcodes
  const extended: ReadonlyArray<readonly [string, string]> = [
    [":-*", "😘"],
    [":*", "😘"],
    [";-*", "😘"],
    [";*", "😘"],
    [":b", "😛"],
    [":-b", "😛"],
    [":B", "😛"],
    [":-B", "😛"],
    [":-h", "👋"],
    ["--b", "👍"],
    ["x-)", "😆"],
    ["X-)", "😆"],
    ["8-)", "😎"],
    [";-d", "😁"],
    [";-D", "😁"],
    [";d", "😁"],
    [";D", "😁"],
    ["b-)", "😎"],
    [":-x", "🤐"],
    [":x", "🤐"],
    [":-X", "🤐"],
    [":X", "🤐"],
    [":-$", "😳"],
    [":$", "😳"],
    [":-z", "😴"],
    [":z", "😴"],
    [":-@", "😡"],
    [":@", "😡"],
    [":-|", "😐"],
    [":|", "😐"],
    [":-s", "😖"],
    [":s", "😖"],
    [":-S", "😖"],
    [":S", "😖"],
    [":v", "😆"],
    [":V", "😆"],
    [":-d", "😃"],
    [":d", "😃"],
    [":-q", "👎"],
    [":q", "👎"],
    [":-t", "😤"],
    [":t", "😤"],
    [":-f", "😏"],
    [":f", "😏"],
    [":-w", "🙄"],
    [":w", "🙄"],
    ["o.O", "🤨"],
    ["O.o", "🤨"],
    ["^_^", "😊"],
    ["^^", "😊"],
    [">_<", "😣"],
    ["T_T", "😭"],
    ["ToT", "😭"],
    ["xD", "😆"],
    ["XD", "😆"],
    ["/-flag", "🚩"],
    ["/-li", "🧧"],
    ["/-bome", "💣"],
    ["/-showlove", "😍"],
    ["/-share", "🤝"],
    ["/-shit", "💩"],
    ["/-sun", "☀️"],
    ["/-moon", "🌙"],
    ["/-cloud", "☁️"],
    ["/-rain", "🌧️"],
    ["/-lightning", "⚡"],
    ["/-snow", "❄️"],
    ["/-fire", "🔥"],
    ["/-cake", "🎂"],
    ["/-bd", "🎂"],
    ["/-gift", "🎁"],
    ["/-music", "🎵"],
    ["/-flower", "🌸"],
    ["/-punch", "👊"],
    ["/-handclap", "👏"],
    ["/-hi", "👋"],
    ["/-no", "🙅"],
    ["/-yes", "🙆"],
    ["/-bye", "👋"],
    ["/-hug", "🤗"],
    ["/-kiss", "😘"],
    ["/-cry", "😭"],
    ["/-angry", "😡"],
    ["/-laugh", "😂"],
    ["/-smile", "😊"],
    ["/-love", "😍"],
    ["/-loveu", "🥰"],
    ["/-cool", "😎"],
    ["/-sleep", "😴"],
    ["/-sick", "🤒"],
    ["/-devil", "😈"],
    ["/-angel", "😇"],
    [":handclap", "👏"],
    [":-bye", "👋"],
    [":wipe", "😅"],
    [":-dig", "🤔"],
    ["_()_", "🙏"],
  ];
  for (const [token, emoji] of extended) {
    expect(formatEmoticons(token)).toBe(emoji);
    expect(formatEmoticons(`Tin ${token} ok`)).toBe(`Tin ${emoji} ok`);
  }

  // Strict negative boundaries, CRM Vietnamese list/clause tokens (B3), colon-follow edge cases (N1) & protected spans
  const untouched = [
    "foo:)bar",
    "a:b",
    "a:bb",
    ":bar",
    ":b:bar",
    ":b:)x",
    ":b::vector",
    ":b:;foo",
    ":bb",
    "foo:):)",
    "/-stronger",
    "/-strong/-notarealcode",
    "key:value",
    "std::vector",
    "18)",
    "b)",
    "8)",
    "a) hàng loại 1\nb) hàng loại 2\nc) hàng loại 3",
    "(a) kiểm tra, (b) giao hàng, (c) nghiệm thu",
    "1) A\n7) G\n8) H\n9) I",
    "Khoản (8) Điều 5 và mục (b)",
    "xData",
    "T_TTest",
    "https://example.com/:b:b",
    "`:-* :b:b /-flag`",
    "10:30 và 1:3",
    "sales@example.com",
    "/usr/local/bin",
  ];
  for (const sample of untouched) {
    expect(formatEmoticons(sample)).toBe(sample);
  }
});

test("RS #533 B1 formatEmoticons: linear O(N) on 1000-repeat valid & failing chains in QuickJS", () => {
  const repeatedB = ":b".repeat(1000);
  const repeatedKiss = ":-*".repeat(1000);
  const failingSadChain = ":(".repeat(1000) + "x";
  const failingBChain = ":b".repeat(1000) + "bar";

  const t0 = Date.now();
  expect(formatEmoticons(repeatedB)).toBe("😛".repeat(1000));
  expect(formatEmoticons(repeatedKiss)).toBe("😘".repeat(1000));
  expect(formatEmoticons(failingSadChain)).toBe(failingSadChain);
  expect(formatEmoticons(failingBChain)).toBe(failingBChain);
  const elapsedMs = Date.now() - t0;

  // Previously O(N^2) exceeded QuickJS's 2000ms budget on `:b`.repeat(1000) alone.
  expect(elapsedMs).toBeLessThan(800);
});

// =============================================================================
// 2. mentionSegments — camelCase & snake_case wire shapes across 4 channels
// =============================================================================

test("mentionSegments: preserves identityId, externalId, displayName, isAll across Zalo/Messenger/WhatsApp/Email", () => {
  const zaloText = "@All mời @Nguyễn An xem báo giá";
  const zaloMentions: MessageMention[] = [
    { pos: 0, len: 4, identityId: null, isAll: true, displayName: "All" },
    { pos: 9, len: 10, identityId: 501, externalId: "84901234567", displayName: "Nguyễn An", isAll: false },
  ];
  expect(mentionSegments(zaloText, zaloMentions)).toEqual([
    { text: "@All", mention: true, identityId: null, externalId: null, displayName: "All", isAll: true },
    { text: " mời ", mention: false },
    { text: "@Nguyễn An", mention: true, identityId: 501, externalId: "84901234567", displayName: "Nguyễn An", isAll: false },
    { text: " xem báo giá", mention: false },
  ]);

  const fbText = "Chào @Phạm FB!";
  const fbMentions: MessageMention[] = [
    { pos: 5, len: 8, identity_id: 601, uid: "fb_psid_998877", display_name: "Phạm FB", is_all: false },
  ];
  expect(mentionSegments(fbText, fbMentions)).toEqual([
    { text: "Chào ", mention: false },
    { text: "@Phạm FB", mention: true, identityId: 601, externalId: "fb_psid_998877", displayName: "Phạm FB", isAll: false },
    { text: "!", mention: false },
  ]);

  const waText = "Gửi @Hoàng WA";
  const waMentions: MessageMention[] = [
    { pos: 4, len: 9, targetIdentityId: 701, external_id: "84988881111@s.whatsapp.net", displayName: "Hoàng WA" },
  ];
  expect(mentionSegments(waText, waMentions)).toEqual([
    { text: "Gửi ", mention: false },
    { text: "@Hoàng WA", mention: true, identityId: 701, externalId: "84988881111@s.whatsapp.net", displayName: "Hoàng WA", isAll: false },
  ]);

  // Email / empty / out-of-bounds / overlapping (longer wins at same pos)
  expect(mentionSegments("Plain email body", null)).toEqual([{ text: "Plain email body", mention: false }]);
  expect(mentionSegments("Plain email body", [{ pos: 99, len: 5 }])).toEqual([{ text: "Plain email body", mention: false }]);
  const overlap = mentionSegments("@Lê An Bình ơi", [
    { pos: 0, len: 6, identityId: 1, displayName: "Lê An" },
    { pos: 0, len: 11, identityId: 2, displayName: "Lê An Bình" },
  ]);
  expect(overlap[0]).toEqual({
    text: "@Lê An Bình",
    mention: true,
    identityId: 2,
    externalId: null,
    displayName: "Lê An Bình",
    isAll: false,
  });
});

// =============================================================================
// 3. ImageGalleryModal — Preload helper + LIVE headless NSH UI (zoom, click, keys)
// =============================================================================

test("ImageGalleryModal galleryPreloadTargets (RS #414) only targets the viewed slide", () => {
  const imgs: GalleryImageItem[] = [
    { key: "m1-a10", attachmentId: 10, messageId: 1, src: "" },
    { key: "m2-a11", attachmentId: 11, messageId: 2, src: "" },
    { key: "m3-a12", attachmentId: 12, messageId: 3, src: TINY_PNG },
    { key: "m4-a13", attachmentId: 13, messageId: 4, src: "" },
  ];
  // RS #414: no idx-1 / idx+1 preload, only the viewed slide (and only while it still lacks its sharp copy).
  expect(galleryPreloadTargets(imgs, 0)).toEqual([10]);
  expect(galleryPreloadTargets(imgs, 1)).toEqual([11]);
  expect(galleryPreloadTargets(imgs, 2)).toEqual([]);
  expect(galleryPreloadTargets(imgs, 3)).toEqual([13]);
  expect(galleryPreloadTargets([], 0)).toEqual([]);
});

test("ImageGalleryModal (headless NSH): zoom toolbar 50%..500%, click toggle 100%<->200%, keyboard + slide reset", async () => {
  const sys = fakeSystem();
  const img1Path = `${sys.dataDir}/attachments-spool/mol361-1.png`;
  const img2Path = `${sys.dataDir}/attachments-spool/mol361-2.png`;
  putFile(sys, img1Path, "PNG1");
  putFile(sys, img2Path, "PNG2");

  const multiChannelInbox: InboxItem = {
    key: "lead:361",
    kind: "customer",
    leadId: 361,
    conversationId: 7361,
    identityId: 361,
    title: "Khách Đa Kênh 361",
    avatarUrl: null,
    lastMessagePreview: "Gửi 3 ảnh",
    lastMessageAt: "2026-12-14T10:00:00Z",
    unreadCount: 0,
    channels: [
      { channel: "zalo", messageCount: 1, unreadCount: 0 },
      { channel: "messenger", messageCount: 1, unreadCount: 0 },
      { channel: "whatsapp", messageCount: 1, unreadCount: 0 },
    ],
    replyTargets: [
      { conversationId: 7361, channelAccountId: 1, channel: "zalo", conversationKind: "direct" },
      { conversationId: 7362, channelAccountId: 2, channel: "messenger", conversationKind: "direct" },
      { conversationId: 7363, channelAccountId: 3, channel: "whatsapp", conversationKind: "direct" },
    ],
  };

  const timeline = [
    {
      id: 36101,
      conversationId: 7361,
      channel: "zalo",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-14T09:58:00Z",
      status: "received",
      attachments: [
        { id: 9101, mediaType: "image", mimeType: "image/png", fileName: "zalo-1.png", localPath: img1Path, remoteUrl: TINY_PNG },
      ],
    },
    {
      id: 36102,
      conversationId: 7362,
      channel: "messenger",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-14T09:59:00Z",
      status: "received",
      attachments: [
        { id: 9102, mediaType: "image", mimeType: "image/png", fileName: "messenger-2.png", localPath: img2Path, remoteUrl: TINY_PNG_2 },
      ],
    },
    {
      id: 36103,
      conversationId: 7363,
      channel: "whatsapp",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-14T10:00:00Z",
      status: "received",
      attachments: [
        { id: 9103, mediaType: "image", mimeType: "image/png", fileName: "whatsapp-3.png", localPath: img1Path, remoteUrl: TINY_PNG },
      ],
    },
  ];

  const { app } = await openConversation(
    {
      "Conversations.inboxPage": () => ({ items: [multiChannelInbox], total: 1, nextCursor: null }),
      "ConversationActions.contactTimeline": () => ({ items: timeline, total: timeline.length, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationNetwork.attachmentMediaDataUrl": (attId: unknown) => ({
        dataUrl: Number(attId) === 9102 ? TINY_PNG_2 : TINY_PNG,
        localPath: Number(attId) === 9102 ? img2Path : img1Path,
        mimeType: "image/png",
        fileName: `img-${String(attId)}.png`,
      }),
      "ConversationNetwork.downloadAttachment": (attId: unknown) => ({
        localPath: Number(attId) === 9102 ? img2Path : img1Path,
        fileName: Number(attId) === 9102 ? "messenger-2.png" : "zalo-1.png",
        mimeType: "image/png",
      }),
    },
    sys,
  );

  await app.waitFor("id:inbox-lead:361", { timeout: 8000 });
  await app.press("id:inbox-lead:361");
  await app.waitFor("id:msg-img-9101", { timeout: 8000 });

  await app.press("id:msg-img-9101");
  await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
  await app.waitFor("id:gallery-active-image", { timeout: 4000 });
  expect(has(app, "1 / 3")).toBe(true);
  expect(has(app, "100% · Vừa khung")).toBe(true);

  // Zoom in/out/min-clamp/reset toolbar controls
  await app.press("id:gallery-zoom-in");
  await app.waitUntil(() => has(app, "125%"), { timeout: 3000 });
  await app.press("id:gallery-zoom-out");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });
  await app.press("id:gallery-zoom-out");
  await app.waitUntil(() => has(app, "75%"), { timeout: 3000 });
  await app.press("id:gallery-zoom-out");
  await app.waitUntil(() => has(app, "50%"), { timeout: 3000 });
  expect(app.enabled("id:gallery-zoom-out")).toBe(false);

  await app.press("id:gallery-zoom-reset");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // Click active image toggles 100% <-> 200%
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "200%"), { timeout: 3000 });
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // Keyboard shortcuts: +, -, 0, right, left
  await app.keyboard.press("plus");
  await app.waitUntil(() => has(app, "125%"), { timeout: 3000 });
  await app.keyboard.press("minus");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });
  await app.keyboard.press("plus");
  await app.waitUntil(() => has(app, "125%"), { timeout: 3000 });
  await app.keyboard.press("0");
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // Zoom to 200%, navigate right -> counter becomes 2 / 3 and zoom resets to 100%
  await app.press("id:gallery-active-image");
  await app.waitUntil(() => has(app, "200%"), { timeout: 3000 });
  await app.keyboard.press("right");
  await app.waitUntil(() => has(app, "2 / 3"), { timeout: 3000 });
  await app.waitUntil(() => has(app, "100% · Vừa khung"), { timeout: 3000 });

  // Navigate left via keyboard -> 1 / 3; thumb click -> 3 / 3
  await app.keyboard.press("left");
  await app.waitUntil(() => has(app, "1 / 3"), { timeout: 3000 });
  await app.press("id:gallery-thumb-2");
  await app.waitUntil(() => has(app, "3 / 3"), { timeout: 3000 });

  await app.press("id:gallery-close-btn");
  await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
});

// =============================================================================
// 4. GroupMembersModal — LIVE headless NSH UI (Bulk Select All / Counter / Clear)
// =============================================================================

test("GroupMembersModal (headless NSH): select-all on filtered(), selected counter, clear-selection & selective import", async () => {
  const importedPayloads: Array<{ conversation_id: number; members: Array<{ identity_id: number | null }> }> = [];
  const groupInbox: InboxItem = {
    key: "group:8361",
    kind: "group",
    leadId: null,
    conversationId: 8361,
    identityId: null,
    title: "Nhóm Đại Lý 361",
    avatarUrl: null,
    lastMessagePreview: "Xin chào nhóm",
    lastMessageAt: "2026-12-14T10:10:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
    replyTargets: [{ conversationId: 8361, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    participantCount: 3,
  };

  const members: GroupMemberDetail[] = [
    {
      identity_id: 501,
      external_id: "84901234567",
      display_name: "Nguyễn Văn An",
      avatar_url: null,
      participant_role: "owner",
      lead_id: null,
      lead_name: null,
      categories: [],
    },
    {
      identity_id: 502,
      external_id: "84909998888",
      display_name: "Trần Thị Bình",
      avatar_url: null,
      participant_role: "admin",
      lead_id: 88,
      lead_name: "KH Bình",
      categories: [],
    },
    {
      identity_id: 503,
      external_id: "84907776666",
      display_name: "Lê Minh Châu",
      avatar_url: null,
      participant_role: "member",
      lead_id: null,
      lead_name: null,
      categories: [],
    },
  ];

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: [groupInbox], total: 1, nextCursor: null }),
    "Conversations.timeline": () => ({ items: [], total: 0, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationNetwork.groupMembers": () => members,
    "ConversationNetwork.importGroupMembers": (req: unknown) => {
      const payload = req as { conversation_id: number; members: Array<{ identity_id: number | null }> };
      importedPayloads.push(payload);
      return {
        imported_count: payload.members.length,
        updated_count: 0,
        skipped_count: 0,
        assigned_category_ids: [],
      };
    },
  });

  await app.waitFor("id:inbox-group:8361", { timeout: 8000 });
  await app.press("id:inbox-group:8361");
  await waitMenu(app, "id:conv-group-members-btn", { timeout: 8000 });
  await pressMenu(app, "id:conv-group-members-btn");
  await app.waitFor("id:group-members-modal", { timeout: 4000 });
  await app.waitFor("id:group-select-all-checkbox", { timeout: 4000 });
  await app.waitFor("id:group-selected-counter", { timeout: 4000 });

  expect(has(app, "Chọn tất cả (3)")).toBe(true);
  expect(has(app, "Đã chọn 0 / 3 thành viên")).toBe(true);
  expect(app.enabled("id:group-clear-selection-btn")).toBe(false);

  // Select all 3 -> counter 3 / 3 -> Clear all -> 0 / 3
  await app.press("id:group-select-all-checkbox");
  await app.waitUntil(() => has(app, "Đã chọn 3 / 3 thành viên"), { timeout: 3000 });
  expect(app.enabled("id:group-clear-selection-btn")).toBe(true);

  await app.press("id:group-clear-selection-btn");
  await app.waitUntil(() => has(app, "Đã chọn 0 / 3 thành viên"), { timeout: 3000 });
  expect(app.enabled("id:group-clear-selection-btn")).toBe(false);

  // Filter `no_lead` (2 members) -> Select All selects only those 2
  await app.press("id:group-filter-no-lead");
  await app.waitUntil(() => has(app, "Chọn tất cả (2)"), { timeout: 3000 });
  await app.press("id:group-select-all-checkbox");
  await app.waitUntil(() => has(app, "Đã chọn 2 / 2 thành viên"), { timeout: 3000 });

  // Back to `all` -> counter reflects 2 / 3 selected
  await app.press("id:group-filter-all");
  await app.waitUntil(() => has(app, "Đã chọn 2 / 3 thành viên"), { timeout: 3000 });

  // Import only the 2 selected members
  await app.press("id:group-import-leads-btn");
  await app.waitUntil(() => importedPayloads.length === 1, { timeout: 4000 });
  expect(importedPayloads[0].conversation_id).toBe(8361);
  expect(importedPayloads[0].members.map((m) => m.identity_id)).toEqual([501, 503]);
  await app.waitUntil(() => has(app, "Đã chọn 0 / 3 thành viên"), { timeout: 3000 });

  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });
});

// =============================================================================
// 5. GroupMemberProfileModal — All 4 channels (Zalo, Messenger, WhatsApp, Email)
// =============================================================================

test("GroupMemberProfileModal: helpers & coreBridge workflows across Zalo, Messenger, WhatsApp, and Email", async () => {
  const rpcCalls: Array<{ op: string; args: unknown[] }> = [];
  const membersByConv: Record<number, GroupMemberDetail[]> = {
    101: [
      {
        identity_id: 501,
        external_id: "84901234567",
        display_name: "Nguyễn Văn An",
        avatar_url: null,
        participant_role: "owner",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
      {
        identity_id: 502,
        external_id: "84909998888",
        display_name: "Trần Thị Bình",
        avatar_url: null,
        participant_role: "admin",
        lead_id: 88,
        lead_name: "KH Bình",
        categories: [],
      },
    ],
    202: [
      {
        identity_id: 601,
        external_id: "fb_psid_998877",
        display_name: "Phạm Messenger",
        avatar_url: null,
        participant_role: "member",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
    ],
    303: [
      {
        identity_id: 701,
        external_id: "84988881111@s.whatsapp.net",
        display_name: "Hoàng WhatsApp",
        avatar_url: null,
        participant_role: "member",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
    ],
    404: [
      {
        identity_id: 801,
        external_id: "partner@example.com",
        display_name: "Đỗ Email",
        avatar_url: null,
        participant_role: "member",
        lead_id: 91,
        lead_name: "Đối tác Email",
        categories: [],
      },
    ],
  };

  const inboxItems: InboxItem[] = [
    {
      key: "group:101",
      kind: "group",
      leadId: null,
      conversationId: 101,
      identityId: null,
      title: "Nhóm Sỉ Zalo",
      lastMessagePreview: "Hi",
      lastMessageAt: "2026-12-14T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 5, unreadCount: 0 }],
      replyTargets: [{ conversationId: 101, channelAccountId: 11, channel: "zalo", conversationKind: "group" }],
      participants: [{ identityId: 501, externalId: "84901234567", displayName: "Nguyễn Văn An", participantRole: "owner" }],
    },
    {
      key: "lead:88",
      kind: "customer",
      leadId: 88,
      conversationId: 9001,
      identityId: 502,
      title: "Trần Thị Bình",
      lastMessagePreview: "Chào shop",
      lastMessageAt: "2026-12-14T10:01:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 9001, channelAccountId: 11, channel: "zalo", conversationKind: "direct" }],
      participants: [{ identityId: 502, externalId: "84909998888", displayName: "Trần Thị Bình", participantRole: "member" }],
    },
  ];

  const accounts = [
    { id: 11, channel: "zalo", displayName: "Zalo Sales 1", connectionStatus: "connected" },
    { id: 22, channel: "whatsapp", displayName: "WA Official", connectionStatus: "connected" },
  ];

  let nextLeadId = 700;

  try {
    setRouteAllForTests(true);
    registerRulPort({
      call: async (mod, cmd, args) => {
        const op = `${mod}.${cmd}`;
        rpcCalls.push({ op, args });
        if (op === "ConversationNetwork.groupMembers") {
          return membersByConv[Number(args[0])] ?? [];
        }
        if (op === "ConversationNetwork.importGroupMembers") {
          const req = args[0] as {
            conversation_id: number;
            members: Array<{ identity_id: number | null; external_id: string | null; phone: string | null }>;
          };
          const list = membersByConv[req.conversation_id] ?? [];
          for (const m of req.members) {
            const hit = list.find((r) => r.identity_id === m.identity_id || r.external_id === m.external_id);
            if (hit && hit.lead_id === null) {
              nextLeadId += 1;
              hit.lead_id = nextLeadId;
              hit.lead_name = hit.display_name;
            }
          }
          return { imported_count: req.members.length, updated_count: 0, skipped_count: 0, assigned_category_ids: [] };
        }
        if (op === "Conversations.inboxPage") {
          return { items: inboxItems, total: inboxItems.length, nextCursor: null };
        }
        if (op === "Conversations.directChatAccounts") {
          return accounts;
        }
        if (op === "ConversationNetwork.startDirect") {
          const req = args[0] as { channelAccountId: number };
          return { conversationId: req.channelAccountId === 22 ? 9303 : 9101 };
        }
        throw new Error(`unexpected rpc ${op}`);
      },
    });

    // Role / channel labels / initials
    expect(memberRoleLabel("owner")).toBe("Trưởng nhóm");
    expect(memberRoleLabel("admin")).toBe("Phó nhóm");
    expect(memberRoleLabel("member")).toBe("Thành viên");
    expect(memberExternalIdLabel("zalo")).toBe("UID / SĐT");
    expect(memberExternalIdLabel("messenger")).toBe("Messenger ID");
    expect(memberExternalIdLabel("whatsapp")).toBe("Số điện thoại / JID");
    expect(memberExternalIdLabel("email")).toBe("Email");
    expect(memberInitials("Nguyễn Văn An")).toBe("NA");

    // 1) Zalo new member: hydrate -> save CRM lead -> direct chat composer -> startDirect
    const zaloBase: GroupMemberProfileTarget = {
      conversationId: 101,
      channel: "zalo",
      accountId: 11,
      identityId: 501,
      externalId: null,
      displayName: "Nguyễn Văn An",
    };
    const zaloDetail = await hydrateMemberProfile(zaloBase);
    expect(matchGroupMember(membersByConv[101], zaloBase)).toEqual(zaloDetail);
    const zaloMerged = mergeMemberProfile(zaloBase, zaloDetail);
    expect(zaloMerged.externalId).toBe("84901234567");
    expect(zaloMerged.participantRole).toBe("owner");

    const savedZalo = await saveMemberProfileAsLead(zaloMerged);
    expect(savedZalo.leadId).toBe(701);
    expect(savedZalo.detail?.lead_id).toBe(701);

    // Group 101 contains 501, must NOT match as 1-1 DM
    expect(findExistingDirectConversation(inboxItems, zaloMerged)).toBeNull();
    const zaloPlan = await resolveMemberDirectChat(zaloMerged);
    expect(zaloPlan).toEqual({
      kind: "compose",
      accounts: [accounts[0]],
      defaultAccountId: 11,
    });
    const inboxCall = rpcCalls.find((c) => c.op === "Conversations.inboxPage");
    expect(inboxCall?.args).toEqual([{ unreadOnly: false, sort: "recent", reverse: false }, null, 200]);

    const zaloConvId = await startMemberDirectChat(zaloMerged, 11, "Chào anh An");
    expect(zaloConvId).toBe(9101);

    // 2) Zalo existing 1-1 DM -> opens 9001 directly
    const zaloExisting: GroupMemberProfileTarget = {
      conversationId: 101,
      channel: "zalo",
      identityId: 502,
      externalId: "84909998888",
      displayName: "Trần Thị Bình",
      leadId: 88,
    };
    expect(await resolveMemberDirectChat(zaloExisting)).toEqual({
      kind: "existing",
      conversationId: 9001,
    });

    // 3) WhatsApp new member -> extracts phone on saveLead + opens WA composer + startDirect -> 9303
    const waBase: GroupMemberProfileTarget = {
      conversationId: 303,
      channel: "whatsapp",
      identityId: 701,
      externalId: null,
      displayName: "Hoàng WhatsApp",
    };
    const waMerged = mergeMemberProfile(waBase, await hydrateMemberProfile(waBase));
    expect(waMerged.externalId).toBe("84988881111@s.whatsapp.net");
    const savedWa = await saveMemberProfileAsLead(waMerged);
    expect(savedWa.leadId).toBe(702);
    const waImportCall = rpcCalls.filter((c) => c.op === "ConversationNetwork.importGroupMembers").at(-1);
    expect((waImportCall?.args[0] as { members: Array<{ phone: string | null }> }).members[0].phone).toBe(
      "84988881111",
    );
    expect(await resolveMemberDirectChat(waMerged)).toEqual({
      kind: "compose",
      accounts: [accounts[1]],
      defaultAccountId: 22,
    });
    expect(await startMemberDirectChat(waMerged, 22, "Xin chào WA")).toBe(9303);

    // 4) Facebook Messenger without existing DM -> clear Messenger hint
    const fbBase: GroupMemberProfileTarget = {
      conversationId: 202,
      channel: "messenger",
      identityId: 601,
      externalId: null,
      displayName: "Phạm Messenger",
    };
    const fbMerged = mergeMemberProfile(fbBase, await hydrateMemberProfile(fbBase));
    expect(fbMerged.externalId).toBe("fb_psid_998877");
    const fbPlan = await resolveMemberDirectChat(fbMerged);
    expect(fbPlan.kind).toBe("hint");
    if (fbPlan.kind === "hint") {
      expect(fbPlan.message).toContain("Messenger chưa có hội thoại 1-1");
    }

    // 5) Email without existing 1-1 thread -> clear Email hint
    const emailBase: GroupMemberProfileTarget = {
      conversationId: 404,
      channel: "email",
      identityId: 801,
      externalId: null,
      displayName: "Đỗ Email",
    };
    const emailMerged = mergeMemberProfile(emailBase, await hydrateMemberProfile(emailBase));
    expect(emailMerged.externalId).toBe("partner@example.com");
    const emailPlan = await resolveMemberDirectChat(emailMerged);
    expect(emailPlan.kind).toBe("hint");
    if (emailPlan.kind === "hint") {
      expect(emailPlan.message).toContain("chuỗi Email 1-1");
    }

    // 6) Missing UID/phone -> clear deep-scan hint
    const missingPlan = await resolveMemberDirectChat({
      conversationId: 999,
      channel: "zalo",
      identityId: 999,
      externalId: null,
      displayName: "Thành viên ẩn UID",
    });
    expect(missingPlan.kind).toBe("hint");
    if (missingPlan.kind === "hint") {
      expect(missingPlan.message).toContain("chưa có UID hoặc số điện thoại");
    }
  } finally {
    resetRoute();
  }
});

// =============================================================================
// 6. RS #533 EmojiStickerPopover — Default category (no ""), chips, stickerDetail
//    hydration + cache, friendly Vietnamese error + Retry, sendBatch sticker
// =============================================================================

test("RS #533 EmojiStickerPopover (headless NSH): never sends empty query, category chips, hydrates empty URL via stickerDetail, error retry & send", async () => {
  clearStickerDetailCacheForTests();
  const searchQueries: string[] = [];
  const detailCalls: Array<{ convId: number; stickerId: number }> = [];
  const sentBatches: Array<Record<string, unknown>> = [];
  let failSearch = false;

  const zaloInbox: InboxItem = {
    key: "lead:533",
    kind: "customer",
    leadId: 533,
    conversationId: 7533,
    identityId: 533,
    title: "Khách Zalo Sticker 533",
    avatarUrl: null,
    lastMessagePreview: ":-* :-* :b:b",
    lastMessageAt: "2026-12-21T10:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: 7533, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
  };

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: [zaloInbox], total: 1, nextCursor: null }),
    "ConversationActions.contactTimeline": () => ({
      items: [
        {
          id: 53301,
          conversationId: 7533,
          channel: "zalo",
          direction: "inbound",
          contentType: "text",
          textContent: ":-* :-* :-* :b :b :b:b",
          occurredAt: "2026-12-21T10:00:00Z",
          status: "received",
        },
      ],
      total: 1,
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationNetwork.searchStickers": (_convId: unknown, query: unknown) => {
      const q = String(query ?? "");
      searchQueries.push(q);
      if (q.trim() === "") throw new CoreError("invalid_request", "ERR_INVALID_REQUEST");
      if (failSearch) throw new CoreError("unavailable", "ERR_PROVIDER_UNAVAILABLE -301");
      if (q === "cảm ơn") {
        // Simulates real Zalo `suggest/stickers` returning sticker_id/cate_id with empty url + unsafe url
        return [
          { stickerId: 8801, cateId: 70, stickerType: 1, url: "" },
          { stickerId: 8802, cateId: 0, stickerType: 2, url: "" },
          { stickerId: 8803, cateId: 70, stickerType: 1, url: "javascript:alert(1)" },
        ];
      }
      return [
        { stickerId: 8701, cateId: 60, stickerType: 1, url: "" },
        { stickerId: 8702, cateId: 60, stickerType: 1, url: TINY_PNG },
      ];
    },
    "ConversationNetwork.stickerDetail": (convId: unknown, stickerId: unknown) => {
      const sid = Number(stickerId);
      detailCalls.push({ convId: Number(convId), stickerId: sid });
      if (sid === 8701) {
        return { stickerId: 8701, cateId: 60, stickerType: 1, stickerWebpUrl: TINY_PNG_2, url: "" };
      }
      if (sid === 8801) {
        return { stickerId: 8801, cateId: 70, stickerType: 1, stickerUrl: TINY_PNG, url: "" };
      }
      if (sid === 8802) {
        return { stickerId: 8802, cateId: 71, stickerType: 2, url: TINY_PNG_2 };
      }
      return { stickerId: sid, cateId: 0, stickerType: 1, url: "javascript:alert(1)" };
    },
    "ConversationActions.sendBatch": (req: unknown) => {
      sentBatches.push(req as Record<string, unknown>);
      return { ok: true };
    },
  });

  // Inbox preview + message bubble both render Zalo emoticons including adjacent `:b:b`
  await app.waitFor("id:inbox-lead:533", { timeout: 8000 });
  expect(has(app, "😘 😘 😛😛")).toBe(true);
  await app.press("id:inbox-lead:533");
  await app.waitFor("id:msg-body-53301", { timeout: 8000 });
  expect(has(app, "😘 😘 😘 😛 😛 😛😛")).toBe(true);

  // Open Emoji/Sticker popover -> switch to Sticker Zalo tab -> auto-loads default keyword ("hello"), NEVER ""
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-item-8701", { timeout: 4000 });
  await app.waitFor("id:sticker-item-8702", { timeout: 4000 });

  expect(searchQueries.every((q) => q.trim().length > 0)).toBe(true);
  expect(searchQueries[0]).toBe(DEFAULT_STICKER_KEYWORD);
  // Only 8701 (url: "") needed hydration via stickerDetail; 8702 already had TINY_PNG
  expect(detailCalls).toEqual([{ convId: 7533, stickerId: 8701 }]);

  // Click category chip "Cảm ơn" -> searches "cảm ơn", hydrates 8801 (stickerUrl) & 8802 (url + cateId 71), drops unsafe 8803
  await app.press("id:sticker-cat-thanks");
  await app.waitFor("id:sticker-item-8801", { timeout: 4000 });
  await app.waitFor("id:sticker-item-8802", { timeout: 4000 });
  expect(app.shows("id:sticker-item-8803")).toBe(false);
  expect(searchQueries).toContain("cảm ơn");

  // Switch back to "Phổ biến" -> 8701 is served from session cache (no duplicate stickerDetail call!)
  const detailCountBefore = detailCalls.length;
  await app.press("id:sticker-cat-popular");
  await app.waitFor("id:sticker-item-8701", { timeout: 4000 });
  expect(detailCalls.length).toBe(detailCountBefore);

  // Error state: shows friendly Vietnamese message (no raw error code) + Retry button that recovers
  failSearch = true;
  await app.press("id:sticker-cat-ok");
  await app.waitFor("id:sticker-error", { timeout: 4000 });
  await app.waitFor("id:sticker-retry-btn", { timeout: 4000 });
  expect(has(app, "ERR_")).toBe(false);
  expect(has(app, "-301")).toBe(false);

  failSearch = false;
  await app.press("id:sticker-retry-btn");
  await app.waitFor("id:sticker-item-8701", { timeout: 4000 });

  // Press hydrated sticker -> sends via sendBatch with stickerId, cateId, stickerType, url
  await app.press("id:sticker-cat-thanks");
  await app.waitFor("id:sticker-item-8802", { timeout: 4000 });
  await app.press("id:sticker-item-8802");
  await app.waitUntil(() => sentBatches.length === 1, { timeout: 4000 });
  const part = ((sentBatches[0].parts as Array<Record<string, unknown>>) ?? [])[0];
  expect(part).toMatchObject({
    type: "sticker",
    stickerId: 8802,
    cateId: 71,
    stickerType: 2,
    url: TINY_PNG_2,
  });

  // Never sent an empty query across the entire session
  expect(searchQueries.every((q) => q.trim().length > 0)).toBe(true);
});

test("RS #533 B2 & N2 EmojiStickerPopover (headless NSH): exact 1 RPC per chip, 250ms debounce, MAX_HYDRATE_BATCH <= 12, cancel on close/tab, and all-detail-fail error+retry", async () => {
  clearStickerDetailCacheForTests();
  const searchQueries: string[] = [];
  const detailCalls: number[] = [];
  let failAllDetails = false;

  const zaloInbox: InboxItem = {
    key: "lead:534",
    kind: "customer",
    leadId: 534,
    conversationId: 7534,
    identityId: 534,
    title: "Khách Zalo B2/N2 534",
    avatarUrl: null,
    lastMessagePreview: "Test sticker RPC count",
    lastMessageAt: "2026-12-21T11:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: 7534, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
  };

  const { app } = await openConversation({
    "Conversations.inboxPage": () => ({ items: [zaloInbox], total: 1, nextCursor: null }),
    "ConversationActions.contactTimeline": () => ({ items: [], total: 0, nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationNetwork.searchStickers": (_convId: unknown, query: unknown) => {
      const q = String(query ?? "");
      searchQueries.push(q);
      if (q === "batch24") {
        return Array.from({ length: 24 }, (_, i) => ({
          stickerId: 9100 + i,
          cateId: 90,
          stickerType: 1,
          url: "",
        }));
      }
      if (q === "ok") {
        return [
          { stickerId: 9201, cateId: 91, stickerType: 1, url: "" },
          { stickerId: 9202, cateId: 91, stickerType: 1, url: "" },
        ];
      }
      if (q === "haha") {
        return [{ stickerId: 9301, cateId: 92, stickerType: 1, url: TINY_PNG }];
      }
      if (q === "cảm ơn") {
        return [{ stickerId: 9401, cateId: 93, stickerType: 1, url: TINY_PNG_2 }];
      }
      return [{ stickerId: 9001, cateId: 89, stickerType: 1, url: TINY_PNG }];
    },
    "ConversationNetwork.stickerDetail": (_convId: unknown, stickerId: unknown) => {
      const sid = Number(stickerId);
      detailCalls.push(sid);
      if (failAllDetails) {
        throw new CoreError("unavailable", "ERR_ACCOUNT_DISCONNECTED");
      }
      return { stickerId: sid, cateId: 90, stickerType: 1, stickerWebpUrl: TINY_PNG, url: "" };
    },
  });

  await app.waitFor("id:inbox-lead:534", { timeout: 8000 });
  await app.press("id:inbox-lead:534");
  await app.waitFor("id:composer-emoji-btn", { timeout: 8000 });

  // 1. Open popover -> switch to Sticker tab -> EXACTLY 1 searchStickers ("hello")
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-item-9001", { timeout: 4000 });
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD]);

  // 2. Click chip "Cảm ơn" -> EXACTLY 1 RPC (no duplicate from effect())
  await app.press("id:sticker-cat-thanks");
  await app.waitFor("id:sticker-item-9401", { timeout: 4000 });
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn"]);

  // 3. Type "hello" rapidly (within 250ms debounce) then click chip "Vui" ->
  //    debounce timer cancelled, batch() prevents stale query, EXACTLY 1 RPC ("haha")
  await app.type("id:sticker-search-input", "hello");
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn"]);
  await app.press("id:sticker-cat-happy");
  await app.waitFor("id:sticker-item-9301", { timeout: 4000 });
  await new Promise((r) => setTimeout(r, 320));
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn", "haha"]);

  // 4. Type "batch24" -> 0 RPCs before debounce, EXACTLY 1 RPC after 250ms,
  //    and stickerDetail capped at MAX_HYDRATE_BATCH = 12 (never 24!)
  const detailBeforeBatch = detailCalls.length;
  await app.type("id:sticker-search-input", "batch24");
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn", "haha"]);
  await app.waitFor("id:sticker-item-9100", { timeout: 4000 });
  await new Promise((r) => setTimeout(r, 100));
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn", "haha", "batch24"]);
  expect(detailCalls.length - detailBeforeBatch).toBe(12);

  // 5. N2: When all stickerDetail calls fail (candidates > 0, resolved === 0),
  //    show friendly error + Retry button instead of empty state, and recover on Retry.
  failAllDetails = true;
  await app.press("id:sticker-cat-ok");
  await app.waitFor("id:sticker-error", { timeout: 4000 });
  await app.waitFor("id:sticker-retry-btn", { timeout: 4000 });
  expect(app.shows("id:sticker-empty")).toBe(false);
  expect(has(app, "ERR_ACCOUNT_DISCONNECTED")).toBe(false);
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn", "haha", "batch24", "ok"]);

  failAllDetails = false;
  await app.press("id:sticker-retry-btn");
  await app.waitFor("id:sticker-item-9201", { timeout: 4000 });
  await app.waitFor("id:sticker-item-9202", { timeout: 4000 });
  expect(searchQueries).toEqual([DEFAULT_STICKER_KEYWORD, "cảm ơn", "haha", "batch24", "ok", "ok"]);

  // 6. Type "cancelme" then switch to Emoji tab before 250ms debounce -> timer cancelled, 0 RPC
  const countBeforeTabSwitch = searchQueries.length;
  await app.type("id:sticker-search-input", "cancelme");
  await app.press("id:picker-tab-emoji");
  await new Promise((r) => setTimeout(r, 320));
  expect(searchQueries.length).toBe(countBeforeTabSwitch);

  // 7. Re-open Sticker tab (re-runs for "cancelme" once), then type "closeme" and close popover -> timer cancelled
  await app.press("id:picker-tab-sticker");
  await app.waitFor("id:sticker-item-9001", { timeout: 4000 });
  expect(searchQueries.at(-1)).toBe("cancelme");
  const countBeforeClose = searchQueries.length;
  await app.type("id:sticker-search-input", "closeme");
  await app.press("id:emoji-picker-close");
  await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });
  await new Promise((r) => setTimeout(r, 320));
  expect(searchQueries.length).toBe(countBeforeClose);
});
