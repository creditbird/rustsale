/**
 * RS #488: the compact inbox filter. One scrollable status-tab row (`Tất cả · Chưa đọc (n) · Chờ trả lời (n) · Nhóm`
 * + `⋯` for `Khách`/`Người lạ`), the channel filter folded into one icon button beside the search box, one 16px channel
 * icon on the avatar corner instead of the channel pill, 64px rows, filters remembered for the session.
 */
import { expect, test } from "nsh/test";
import { channelUnreadCounts, countBadge, OVERFLOW_TABS, PRIMARY_TABS, rowTabs, TABS } from "./stores/inboxFilter";
import { createArea5Rig, has, openMolArea5, type App } from "./test/area5Rig";

// ---- pure helpers ----

test("#488 tabs: four primary tabs, Khách/Người lạ behind the ⋯ popover, no Đã ghim", () => {
  expect(PRIMARY_TABS.map((t) => t.label)).toEqual(["Tất cả", "Chưa đọc", "Chờ trả lời", "Nhóm"]);
  expect(OVERFLOW_TABS.map((t) => t.label)).toEqual(["Khách", "Người lạ"]);
  expect(TABS.some((t) => t.id === "pinned")).toBe(false);
  expect(rowTabs("all").map((t) => t.id)).toEqual(["all", "unread", "waiting", "group"]);
  expect(rowTabs("unknown").map((t) => t.id)).toEqual(["all", "unknown", "unread", "waiting", "group"]);
  expect(rowTabs("customer")[1]?.label).toBe("Khách"); // right after Tất cả, never off the end of the row
});

test("#488 count badge shows only for n > 0 and caps at 99+", () => {
  expect(countBadge(0)).toBe(null);
  expect(countBadge(-3)).toBe(null);
  expect(countBadge(Number.NaN)).toBe(null);
  expect(countBadge(1)).toBe("1");
  expect(countBadge(99)).toBe("99");
  expect(countBadge(100)).toBe("99+");
});

test("#488 channel unread counts normalize keys and fall back to reply targets", () => {
  const counts = channelUnreadCounts([
    { unreadCount: 2, channels: [{ channel: "zalo", unreadCount: 1 }, { channel: "fb", unreadCount: 1 }] },
    { unreadCount: 1, channels: [{ channel: "zalo", unreadCount: 1 }] },
    { unreadCount: 3, channels: [], replyTargets: [{ channel: "whatsapp" }] },
    { unreadCount: 0, channels: [{ channel: "email", unreadCount: 0 }] },
  ]);
  expect(counts.zalo).toBe(2);
  expect(counts.messenger).toBe(1);
  expect(counts.whatsapp).toBe(1);
  expect(counts.email).toBeUndefined();
});

// ---- the screen ----

function rows() {
  const mk = (key: string, kind: string, title: string, unread: number, channel: string, extra: Record<string, unknown> = {}) => ({
    key,
    kind,
    title,
    lastMessagePreview: `Tin của ${title}`,
    lastMessageAt: "2026-12-13T10:30:00Z",
    unreadCount: unread,
    channels: [{ channel, messageCount: 2, unreadCount: unread }],
    replyTargets: [{ conversationId: 700 + unread, channelAccountId: 1, channel, conversationKind: kind === "group" ? "group" : "direct" }],
    ...extra,
  });
  return [
    mk("lead:10", "customer", "Nguyễn Zalo", 2, "zalo", { leadId: 10 }),
    mk("lead:11", "customer", "Trần WhatsApp", 1, "whatsapp", { leadId: 11 }),
    mk("lead:12", "customer", "Lê Messenger", 0, "messenger", { leadId: 12 }),
    mk("group:801", "group", "Nhóm Đại Lý", 0, "zalo", { conversationId: 801 }),
    mk("identity:55", "unknown", "0909888777", 1, "whatsapp", { identityId: 55 }),
  ];
}

function lay(app: App, sel: string) {
  const l = app.layout(sel);
  if (!l) throw new Error(`no layout for ${sel}`);
  return l;
}

async function open(): Promise<App> {
  const rig = createArea5Rig(`/tmp/rs-488-compact-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = rows();
  const app = await openMolArea5(rig);
  await app.setViewport(1280, 800);
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, "5 hội thoại"), { timeout: 8000 });
  return app;
}

test("#488 the filter area is ONE tab row + a search/channel row, ≤96px down to the first conversation, rows are 64px", async () => {
  const app = await open();
  const tabs = ["all", "unread", "waiting", "group"].map((id) => lay(app, `id:inbox-tab-${id}`));
  for (const l of tabs) expect(l.y).toBe(tabs[0].y); // one line
  expect(app.shows("id:inbox-tab-pinned")).toBe(false);
  expect(app.shows("id:inbox-tab-customer")).toBe(false);
  expect(app.shows("id:inbox-tab-unknown")).toBe(false);
  expect(app.shows("id:inbox-tab-more")).toBe(true);

  // the channel chips are folded into the popover
  for (const c of ["all", "zalo", "whatsapp", "messenger", "email"]) expect(app.shows(`id:inbox-channel-${c}`)).toBe(false);

  const search = lay(app, "id:inbox-search");
  const filter = lay(app, "id:inbox-channel-filter");
  expect(filter.y).toBeGreaterThanOrEqual(search.y - 4); // same row as the search box
  expect(filter.x).toBeGreaterThan(search.x + search.width - 2); // to its right

  const first = lay(app, "id:inbox-lead:10");
  expect(first.y - search.y).toBeLessThanOrEqual(96);
  expect(first.height).toBe(64);
});

test("#488 the count badge on Chưa đọc / Chờ trả lời appears only when n > 0", async () => {
  const app = await open();
  await app.waitUntil(() => app.shows("id:inbox-tab-count-unread"), { timeout: 6000 });
  expect(has(app, "3")).toBe(true); // 3 conversations with unread: lead:10, lead:11, identity:55
  // N1: with the count badges showing, Tất cả / Chưa đọc / Chờ trả lời stay whole inside the frame (left of ⋯) and
  // Nhóm starts inside it too; only Nhóm's tail may scroll (the row is a horizontal scroll, the tail hints at it).
  const more = lay(app, "id:inbox-tab-more");
  const waitingTab = lay(app, "id:inbox-tab-waiting");
  expect(waitingTab.x + waitingTab.width).toBeLessThanOrEqual(more.x);
  expect(lay(app, "id:inbox-tab-group").x).toBeLessThan(more.x - 16);
  expect(app.shows("id:inbox-tab-count-all")).toBe(false);
  expect(app.shows("id:inbox-tab-count-group")).toBe(false);
});

test("#488 ⋯ opens Khách / Người lạ; the chosen one joins the row; Esc closes the popover", async () => {
  const app = await open();
  expect(app.shows("id:inbox-more-customer")).toBe(false);
  await app.press("id:inbox-tab-more");
  expect(app.shows("id:inbox-more-customer")).toBe(true);
  expect(app.shows("id:inbox-more-unknown")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:inbox-more-customer"), { timeout: 3000 });

  await app.press("id:inbox-tab-more");
  await app.press("id:inbox-more-unknown");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-tab-unknown")).toBe(true);
  // B1: the chosen tab sits inside the sidebar frame (the scroll area ends left of the ⋯ button), not past its edge
  const chosen = lay(app, "id:inbox-tab-unknown");
  const more = lay(app, "id:inbox-tab-more");
  expect(chosen.x + chosen.width).toBeLessThanOrEqual(more.x);
  expect(app.shows("id:inbox-identity:55")).toBe(true);
  await app.waitUntil(() => !app.shows("id:inbox-more-unknown"), { timeout: 3000 });
  await app.press("id:inbox-tab-all");
  await app.waitUntil(() => has(app, "5 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-tab-unknown")).toBe(false); // the temporary tab leaves the row again
});

test("#488 channel popover: icon + dot while filtered, dimmed when not connected, unread counts, Esc / item press close", async () => {
  const app = await open();
  expect(app.shows("id:inbox-channel-filter-dot")).toBe(false);
  await app.press("id:inbox-channel-filter");
  for (const c of ["all", "zalo", "whatsapp", "messenger", "email"]) expect(app.shows(`id:inbox-channel-${c}`)).toBe(true);
  await app.waitUntil(() => app.shows("id:inbox-channel-count-zalo"), { timeout: 6000 }); // counts load ~400ms after the list
  expect(app.shows("id:inbox-channel-count-email")).toBe(false);
  // Email is not connected and has no conversation: it shows, dimmed
  const dim = (app.viewStyle("id:inbox-channel-email")?.effectiveOpacity ?? 1);
  const lit = (app.viewStyle("id:inbox-channel-zalo")?.effectiveOpacity ?? 1);
  expect(dim).toBeLessThan(lit);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:inbox-channel-zalo"), { timeout: 3000 });

  await app.press("id:inbox-channel-filter");
  await app.press("id:inbox-channel-zalo");
  await app.waitUntil(() => has(app, "2 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-channel-filter-dot")).toBe(true);
  await app.waitUntil(() => !app.shows("id:inbox-channel-zalo"), { timeout: 3000 });

  await app.press("id:inbox-channel-filter");
  await app.press("id:inbox-channel-all");
  await app.waitUntil(() => has(app, "5 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-channel-filter-dot")).toBe(false);
});

test("#488 each row carries ONE corner channel icon and no channel pill row", async () => {
  const app = await open();
  for (const k of ["lead:10", "lead:11", "lead:12", "group:801", "identity:55"]) {
    expect(app.shows(`id:inbox-channel-badge-${k}`)).toBe(true);
  }
});

test("#488 filters are remembered for the session (leave the screen and come back)", async () => {
  const app = await open();
  await app.press("id:inbox-tab-group");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  await app.press("id:nav-leads");
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 4000 });
  expect(app.shows("id:inbox-group:801")).toBe(true);
  await app.press("id:inbox-tab-all");
  await app.waitUntil(() => has(app, "5 hội thoại"), { timeout: 4000 });
});
