/**
 * RS #494 (Wave 2 Hội thoại): the tidy conversation screen.
 *  1. Sidebar: 3 groups with headings, Cài đặt at the bottom, a 64px icon rail that is remembered, the unread badge.
 *  2. Inbox row: 2 lines, 64px, one corner channel glyph per row; "Hộp thư" + count on ONE line; list top to first row <= 140px.
 *  3. Chat header: 56px, 3 buttons + the ⋯ menu (red delete only inside it), no "N tin đã tải".
 *  4. Wallpaper <= 4% ink, flat option in Cài đặt.
 *  5. Bubbles: clusters of 2 minutes, seamless corners, no channel chip in a single-channel thread.
 *  6. Composer: one frame, auto-grow to 6 lines, primary send only with text.
 *  7. Each platform renders its own icon (Zalo, WhatsApp, Messenger, Telegram, Email); motion <= 150ms.
 */
import { expect, test } from "nsh/test";
import { Storage } from "nsh";
import theme from "./theme.json";
import { channelSpec } from "./stores/channelRegistry";
import { CLUSTER_MAX_GAP_MS, chatSubline, groupTimelineDisplayRows, stickyDateSeparatorIndices, type InboxItem } from "./stores/conversationAdv";
import { badgeText, chatPattern, setChatPattern, setSidebarCollapsed, sidebarCollapsed } from "./stores/uiPrefs";
import { NAV_GROUPS } from "./stores/nav";
import { COMPOSER_LINE_PX, COMPOSER_MAX_LINES, composerInputHeight } from "./components/conversation/ComposerBox";
import { CLUSTER_JOIN_RADIUS } from "./components/conversation/MessageBubble";
import { CHANNEL_GLYPH_PX } from "./components/conversation/ChannelBadge";
import { createArea5Rig, has, openMolArea5, type App } from "./test/area5Rig";
import srcShell from "./Shell.tsx?url";
import srcScreen from "./screens/ConversationScreen.tsx?url";
import srcBubble from "./components/conversation/MessageBubble.tsx?url";
import srcComposer from "./components/conversation/ComposerBox.tsx?url";
import srcBadge from "./components/conversation/ChannelBadge.tsx?url";
import srcWallpaper from "./components/conversation/ChatWallpaper.tsx?url";
import srcFilterBar from "./components/conversation/InboxFilterBar.tsx?url";

// ---- pure ----

test("#494 every platform has its own icon and colour: Zalo, WhatsApp, Messenger, Telegram, Email", () => {
  const want: Record<string, string> = { zalo: "channel-zalo", whatsapp: "channel-whatsapp", messenger: "zap", telegram: "send", email: "mail" };
  for (const [ch, icon] of Object.entries(want)) expect(channelSpec(ch).icon).toBe(icon);
  const bgs = ["zalo", "whatsapp", "messenger", "telegram", "email"].map((c) => channelSpec(c).glyph.bg);
  expect(new Set(bgs).size).toBe(5);
  expect(channelSpec("messenger").glyph.gradient).toBeDefined();
  expect(CHANNEL_GLYPH_PX).toBe(16);
});

test("#494 the wallpaper pattern is at most 3% ink in both themes (theme.json alpha 06 = 2.4%)", () => {
  const themes = theme as unknown as Record<string, unknown>;
  const text = JSON.stringify(themes);
  const found = [...text.matchAll(/"chat-doodle-(?:ink|accent)":\s*"#([0-9a-fA-F]{8})"/g)];
  expect(found.length).toBe(4);
  for (const m of found) expect(parseInt((m[1] as string).slice(6, 8), 16) / 255).toBeLessThanOrEqual(0.03);
});

test("#494 the oldest date separator never sticks (it would cover the first bubble); later days still pin", () => {
  const rows = [{ kind: "date_separator" }, { kind: "message" }, { kind: "message" }, { kind: "date_separator" }, { kind: "message" }, { kind: "date_separator" }];
  expect(stickyDateSeparatorIndices(rows)).toEqual([3, 5]);
  expect(stickyDateSeparatorIndices([{ kind: "date_separator" }, { kind: "message" }])).toEqual([]);
  expect(stickyDateSeparatorIndices([])).toEqual([]);
});

test("#494 sidebar groups: Bán hàng, Hội thoại & kênh, Công cụ; Cài đặt is not in a group", () => {
  expect(NAV_GROUPS.map((g) => g.heading)).toEqual(["Bán hàng", "Hội thoại & kênh", "Công cụ"]);
  expect(NAV_GROUPS[0]?.items.map((i) => i.id)).toEqual(["dashboard", "leads", "pipeline", "contacts"]);
  expect(NAV_GROUPS[1]?.items.map((i) => i.id)).toEqual(["conversation", "outreach", "whatsapp_outreach", "facebook_hub", "email_outreach"]);
  expect(NAV_GROUPS[2]?.items.map((i) => i.id)).toEqual(["scraper", "campaign_center", "template_center", "categories"]);
  expect(NAV_GROUPS.flatMap((g) => g.items).some((i) => i.id === "settings")).toBe(false);
});

test("#494 badge text and ui preferences persist in the key-value store", async () => {
  expect(badgeText(0)).toBe("");
  expect(badgeText(7)).toBe("7");
  expect(badgeText(100)).toBe("99+");
  setSidebarCollapsed(true);
  setChatPattern(false);
  expect(sidebarCollapsed()).toBe(true);
  expect(chatPattern()).toBe(false);
  await new Promise((r) => setTimeout(r, 30));
  expect(await Storage.getItem("rs.ui.sidebarCollapsed")).toBe("1");
  expect(await Storage.getItem("rs.ui.chatPattern")).toBe("0");
  setSidebarCollapsed(false);
  setChatPattern(true);
});

const item = (over: Partial<InboxItem>): InboxItem => ({ key: "lead:1", kind: "customer", title: "An", channels: [], replyTargets: [], ...over }) as InboxItem;

test("#494 chat sub-line: phone, channel names, Nhóm, and the narrowed view; never a message count", () => {
  expect(chatSubline(item({ title: "Minh Anh", participants: [{ externalId: "0909123456" }] } as unknown as Partial<InboxItem>), ["zalo"], ["zalo"])).toBe("0909123456");
  expect(chatSubline(item({ title: "0909123456" }), ["zalo"], ["zalo"])).toBe("Zalo"); // the title already is the number
  expect(chatSubline(item({ title: "Minh Anh" }), ["whatsapp"], ["whatsapp"])).toBe("WhatsApp");
  expect(chatSubline(item({ title: "Minh Anh" }), ["zalo", "whatsapp"], ["zalo", "whatsapp"])).toBe("Zalo · WhatsApp");
  expect(chatSubline(item({ title: "Minh Anh" }), ["zalo", "whatsapp"], ["zalo"])).toBe("Zalo · WhatsApp · Đang xem: Zalo");
  expect(chatSubline(item({ kind: "group", title: "Nhóm Sỉ" }), ["zalo"], ["zalo"])).toBe("Nhóm");
  expect(chatSubline(item({ title: "Minh Anh" }), ["zalo"], ["zalo"])).not.toContain("tin đã tải");
});

const msg = (id: number, atMs: number, direction: "inbound" | "outbound" = "inbound", channel = "zalo") => ({
  id,
  conversationId: 1,
  channel,
  direction,
  contentType: "text",
  textContent: `tin ${id}`,
  occurredAt: new Date(atMs).toISOString(),
  status: direction === "inbound" ? "received" : "sent",
});

test("#494 same-sender messages within 2 minutes cluster; the last one of a cluster has the full corner", () => {
  expect(CLUSTER_MAX_GAP_MS).toBe(120_000);
  const t0 = Date.parse("2026-12-20T08:00:00Z");
  const rows = groupTimelineDisplayRows(
    [msg(1, t0), msg(2, t0 + 60_000), msg(3, t0 + 100_000), msg(4, t0 + 100_000 + 130_000), msg(5, t0 + 400_000, "outbound")] as never,
  ).filter((r) => r.kind === "message");
  expect(rows.map((r) => r.isClusterStart)).toEqual([true, false, false, true, true]);
  expect(rows.map((r) => r.isClusterContinuation)).toEqual([false, true, true, false, false]);
  expect(rows.map((r) => r.isClusterEnd)).toEqual([false, false, true, true, true]);
  expect(CLUSTER_JOIN_RADIUS).toBe(4);
});

test("#494 the composer grows to 6 lines, then scrolls", () => {
  expect(COMPOSER_MAX_LINES).toBe(6);
  const min = composerInputHeight(0);
  expect(min).toBe(COMPOSER_LINE_PX + 8);
  expect(composerInputHeight(COMPOSER_LINE_PX * 3)).toBe(COMPOSER_LINE_PX * 3 + 8);
  expect(composerInputHeight(COMPOSER_LINE_PX * 6)).toBe(COMPOSER_LINE_PX * 6 + 8);
  expect(composerInputHeight(COMPOSER_LINE_PX * 40)).toBe(COMPOSER_LINE_PX * 6 + 8);
});

test("#494 motion stays at 150ms or less and nothing animates `all`", async () => {
  for (const url of [srcShell, srcScreen, srcBubble, srcComposer, srcBadge, srcWallpaper, srcFilterBar]) {
    const text = await (await fetch(url)).text();
    for (const m of text.matchAll(/duration-(\d+)/g)) expect(Number(m[1])).toBeLessThanOrEqual(150);
    expect(text).not.toContain("transition-all");
  }
});

test("#494 every tint-* colour token used by the shell/screen/bubble/composer exists in both themes (the send arrow was black on blue)", async () => {
  const vars = (theme as unknown as { cssVars: { light: Record<string, string>; dark: Record<string, string> } }).cssVars;
  const composer = await (await fetch(srcComposer)).text();
  expect(composer).not.toContain("tint-accent-foreground");
  expect(composer).toContain("tint-accent-ink");
  for (const url of [srcShell, srcScreen, srcBubble, srcComposer, srcBadge, srcWallpaper, srcFilterBar]) {
    const text = await (await fetch(url)).text();
    for (const m of text.matchAll(/\b(?:tint|bg|text)-([a-z][a-z0-9-]*)\b/g)) {
      const token = m[1] as string;
      if (!token.startsWith("accent-") && !token.startsWith("ink-")) continue;
      expect(token in vars.light).toBe(true);
      expect(token in vars.dark).toBe(true);
    }
  }
});

// ---- the screen ----

function rows() {
  const mk = (key: string, title: string, unread: number, channel: string, extra: Record<string, unknown> = {}) => ({
    key,
    kind: "customer",
    title,
    lastMessagePreview: `Tin của ${title}`,
    lastMessageAt: "2026-12-13T10:30:00Z",
    unreadCount: unread,
    channels: [{ channel, messageCount: 3, unreadCount: unread }],
    replyTargets: [{ conversationId: 700 + unread, channelAccountId: 1, channel, conversationKind: "direct" }],
    ...extra,
  });
  return [
    mk("lead:10", "Nguyễn Zalo", 2, "zalo", { leadId: 10 }),
    mk("lead:11", "Trần WhatsApp", 1, "whatsapp", { leadId: 11 }),
    mk("lead:12", "Lê Messenger", 0, "messenger", { leadId: 12 }),
    mk("lead:13", "Phạm Email", 0, "email", { leadId: 13 }),
  ];
}

function lay(app: App, sel: string) {
  const l = app.layout(sel);
  if (!l) throw new Error(`no layout for ${sel}`);
  return l;
}

async function open(): Promise<App> {
  const rig = createArea5Rig(`/tmp/rs-494-wave2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = rows();
  rig.timelinesByLead[10] = [
    msg(101, Date.parse("2026-12-13T10:00:00Z")),
    msg(102, Date.parse("2026-12-13T10:01:00Z")),
    msg(103, Date.parse("2026-12-13T10:05:00Z"), "outbound"),
  ] as never;
  const app = await openMolArea5(rig);
  await app.setViewport(1280, 800);
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, "4 hội thoại"), { timeout: 8000 });
  return app;
}

test("#494 sidebar: headings, Cài đặt below the groups, collapse to a 64px rail with its labels in tooltips", async () => {
  const app = await open();
  for (const g of ["sales", "channels", "tools"]) expect(app.shows(`id:nav-group-${g}`)).toBe(true);
  for (const t of ["Bán hàng", "Hội thoại & kênh", "Công cụ"]) expect(has(app, t)).toBe(true);
  expect(lay(app, "id:nav-settings").y).toBeGreaterThan(lay(app, "id:nav-categories").y);
  expect(lay(app, "id:sidebar").width).toBe(224);
  await app.press("id:sidebar-collapse-btn");
  await app.waitUntil(() => lay(app, "id:sidebar").width === 64, { timeout: 3000 });
  expect(has(app, "Bán hàng")).toBe(false); // headings are gone, a divider stays between the groups
  expect(app.shows("id:nav-conversation")).toBe(true);
  await app.press("id:sidebar-collapse-btn");
  await app.waitUntil(() => lay(app, "id:sidebar").width === 224, { timeout: 3000 });
});

test("#494 the Hội thoại item carries the unread badge", async () => {
  const app = await open();
  await app.waitUntil(() => app.shows("id:nav-conversation-badge"), { timeout: 6000 });
});

test("#494 inbox: title and count on ONE line, first row within 140px of the pane top, rows 64px, one glyph per channel", async () => {
  const app = await open();
  const title = lay(app, "id:inbox-title");
  const caption = lay(app, "id:inbox-caption");
  expect(Math.abs(title.y + title.height - (caption.y + caption.height))).toBeLessThanOrEqual(8);
  const pane = lay(app, "id:inbox-pane");
  const first = lay(app, "id:inbox-lead:10");
  expect(first.y - pane.y).toBeLessThanOrEqual(140);
  expect(first.height).toBeGreaterThanOrEqual(64);
  expect(first.height).toBeLessThanOrEqual(72);
  for (const ch of ["zalo", "whatsapp", "messenger", "email"]) expect(app.shows(`id:channel-glyph-${ch}`)).toBe(true);
  // the text chip row is gone: no channel NAME is printed as a chip in any row
  expect(app.shows("id:inbox-channel-chips-lead:10")).toBe(false);
});

test("#494 chat header: 56px, three buttons and the ⋯ menu, no message count, delete is red and only in the menu", async () => {
  const app = await open();
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:chat-header", { timeout: 6000 });
  expect(lay(app, "id:chat-header").height).toBe(56);
  for (const id of ["conv-search-toggle", "conv-info-drawer-toggle", "conv-more-btn"]) expect(app.shows(`id:${id}`)).toBe(true);
  for (const id of ["conv-pin-btn", "conv-mute-btn", "conv-link-btn", "conv-create-lead-btn", "conv-delete-btn"]) expect(app.shows(`id:${id}`)).toBe(false);
  expect(app.texts().some((t) => /tin đã tải/.test(t))).toBe(false);
  expect(app.shows("id:header-channel-badge-zalo") || app.shows("id:channel-glyph-zalo")).toBe(true);
  await app.press("id:conv-more-btn");
  await app.waitFor("id:conv-more-menu", { timeout: 3000 });
  for (const id of ["conv-pin-btn", "conv-mute-btn", "conv-delete-btn"]) expect(app.shows(`id:${id}`)).toBe(true);
  await app.press("id:conv-delete-btn");
  await app.waitFor("id:delete-conversation-modal", { timeout: 3000 }).catch(() => undefined);
  expect(has(app, "Xoá")).toBe(true); // the confirmation, not an immediate delete
});

test("#494 single-channel thread: no channel chip on bubbles, the pattern wallpaper is on by default", async () => {
  const app = await open();
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-103", { timeout: 6000 });
  expect(app.shows("id:msg-channel-badge-103")).toBe(false);
  expect(app.shows("id:msg-channel-badge-101")).toBe(false);
  expect(app.shows("id:chat-b2b-wallpaper")).toBe(true);
  expect(app.shows("id:chat-flat-bg")).toBe(false);
});

test("#494 composer: one frame; send is grey when empty and primary with text", async () => {
  const app = await open();
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:composer-shell", { timeout: 6000 });
  for (const id of ["composer-attach-btn", "composer-paste-image-btn", "composer-emoji-btn", "composer-templates-btn"]) expect(app.shows(`id:${id}`)).toBe(true);
  const shell = lay(app, "id:composer-shell");
  const send = lay(app, "id:send");
  expect(send.x).toBeGreaterThan(lay(app, "id:composer").x);
  expect(send.y).toBeGreaterThanOrEqual(shell.y);
  const grey = app.viewStyle("id:send")?.backgroundColor;
  await app.type("id:composer", "xin chào");
  await app.waitUntil(() => app.viewStyle("id:send")?.backgroundColor !== grey, { timeout: 3000 });
});

test("#494 Settings: turning the chat pattern off gives the thread a flat background, and back", async () => {
  const app = await open();
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-chat-pattern", { timeout: 6000 });
  await app.press("id:settings-chat-pattern");
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:10", { timeout: 6000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-103", { timeout: 6000 });
  await app.waitUntil(() => app.shows("id:chat-flat-bg") && !app.shows("id:chat-b2b-wallpaper"), { timeout: 3000 });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-chat-pattern", { timeout: 6000 });
  await app.press("id:settings-chat-pattern");
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:10", { timeout: 6000 });
  await app.press("id:inbox-lead:10");
  await app.waitUntil(() => app.shows("id:chat-b2b-wallpaper"), { timeout: 3000 });
});
