/**
 * RS #488: the compact inbox filter. One scrollable status-tab row (`Tất cả · Chưa đọc (n) · Chờ trả lời (n) · Nhóm`
 * + `⋯` for `Khách`/`Người lạ`), the channel filter folded into one icon button beside the search box, one 16px channel
 * icon on the avatar corner instead of the channel pill, 64px rows, filters remembered for the session.
 */
import { expect, test } from "nsh/test";
import { lastMessageChannel } from "./stores/conversationAdv";
import { channelUnreadCounts, configuredChannels, countBadge, OVERFLOW_TABS, PRIMARY_TABS, rowTabs, TABS } from "./stores/inboxFilter";
import { inboxCounts, type InboxRow } from "./stores/inboxPage";
import { createArea5Rig, has, openMolArea5, type App } from "./test/area5Rig";

// ---- pure helpers ----

test("#488 tabs: four primary tabs, Khách/Người lạ/Lưu trữ behind the ⋯ popover, no Đã ghim", () => {
  expect(PRIMARY_TABS.map((t) => t.label)).toEqual(["Tất cả", "Chưa đọc", "Chờ trả lời", "Nhóm"]);
  expect(OVERFLOW_TABS.map((t) => t.label)).toEqual(["Khách", "Người lạ", "Lưu trữ"]);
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
  for (const c of ["zalo", "whatsapp", "messenger", "email"]) expect(app.shows(`id:inbox-channel-${c}`)).toBe(false);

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

test("#522 ⋯ → Lưu trữ asks the worker for the archived rows (`archived: 1`); Tất cả goes back to the normal read", async () => {
  const rig = createArea5Rig(`/tmp/rs-522-archive-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = rows();
  const app = await openMolArea5(rig);
  await app.setViewport(1280, 800);
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, "5 hội thoại"), { timeout: 8000 });
  const archivedReads = () => rig.workerCalls.filter((c) => c.op === "conversations.inboxPage" && c.args.archived === 1);
  expect(archivedReads()).toHaveLength(0);
  await app.press("id:inbox-tab-more");
  expect(app.shows("id:inbox-more-archived")).toBe(true);
  await app.press("id:inbox-more-archived");
  await app.waitUntil(() => archivedReads().length > 0, { timeout: 4000 });
  expect(app.shows("id:inbox-tab-archived")).toBe(true); // the temporary tab joins the row, like Khách / Người lạ
  rig.workerCalls.length = 0;
  await app.press("id:inbox-tab-all");
  await app.waitUntil(() => rig.workerCalls.some((c) => c.op === "conversations.inboxPage"), { timeout: 4000 });
  expect(archivedReads()).toHaveLength(0);
  expect(app.shows("id:inbox-tab-archived")).toBe(false);
});

test("#488 channel popover: icon + dot while filtered, dimmed when not connected, unread counts, Esc / item press close", async () => {
  const app = await open();
  expect(app.shows("id:inbox-channel-filter-dot")).toBe(false);
  await app.press("id:inbox-channel-filter");
  for (const c of ["zalo", "whatsapp", "messenger", "email"]) expect(app.shows(`id:inbox-channel-${c}`)).toBe(true);
  expect(app.shows("id:inbox-channel-all")).toBe(false); // RS #510: no "Mọi kênh" row; "Bỏ chọn" is the way back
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
  expect(app.shows("id:inbox-channel-zalo")).toBe(true); // RS #510: an item press no longer closes the popover
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:inbox-channel-zalo"), { timeout: 3000 });

  await app.press("id:inbox-channel-filter");
  await app.press("id:inbox-channel-clear");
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

// ---- RS #488 round 2: N1 / N3 / N4 / N5 + unconnected channels ----

/** `n` conversations on one channel; `unread` unread each; `at0` the newest `lastMessageAt` (each next one a minute older). */
function manyRows(n: number, channel: string, opts: { unread?: number; at0?: string; first?: number; replied?: boolean } = {}) {
  const unread = opts.unread ?? 1;
  const base = Date.parse(opts.at0 ?? "2026-12-13T10:30:00Z");
  const first = opts.first ?? 1;
  return Array.from({ length: n }, (_, i) => {
    const id = first + i;
    const at = new Date(base - i * 60_000).toISOString();
    return {
      key: `lead:${id}`,
      kind: "customer",
      title: `Khách ${channel} ${id}`,
      lastMessagePreview: "tin",
      lastMessageAt: at,
      lastInboundAt: opts.replied ? "2026-12-01T00:00:00Z" : at,
      unreadCount: unread,
      channels: [{ channel, messageCount: 1, unreadCount: unread }],
      replyTargets: [{ conversationId: 5000 + id, channelAccountId: 1, channel, conversationKind: "direct", lastMessageAt: at }],
      leadId: id,
    };
  });
}

test("#488 N3 inboxCounts is exact over the whole inbox (never capped at 200 rows)", () => {
  const all = [...manyRows(250, "zalo"), ...manyRows(7, "whatsapp", { first: 1000, at0: "2026-11-01T00:00:00Z" })] as unknown as InboxRow[];
  const c = inboxCounts(all);
  expect(c.unread).toBe(257);
  expect(c.byChannel.zalo).toBe(250);
  expect(c.byChannel.whatsapp).toBe(7);
  expect(c.present).toEqual(["whatsapp", "zalo"]);
  expect(inboxCounts([]).unread).toBe(0);
});

test("#488 N5 the corner icon is the channel of the LAST message; configured channels count unconnected accounts", () => {
  expect(
    lastMessageChannel({
      channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }, { channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
      replyTargets: [
        { conversationId: 1, channelAccountId: 1, channel: "zalo", conversationKind: "direct", lastMessageAt: "2026-12-10T08:00:00Z" },
        { conversationId: 2, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct", lastMessageAt: "2026-12-12T08:00:00Z" },
      ],
    } as never),
  ).toBe("whatsapp");
  expect(lastMessageChannel({ channels: [{ channel: "fb", messageCount: 1, unreadCount: 0 }], replyTargets: [] } as never)).toBe("fb");
  expect(lastMessageChannel({ channels: [], replyTargets: [] } as never)).toBe(null);

  const none = configuredChannels({ direct: [], facebook: [], smtp: [] });
  expect(none.has("email")).toBe(false);
  expect(none.has("messenger")).toBe(false);
  const set = configuredChannels({ direct: [{ channel: "zalo" }], facebook: [{ id: 1 }], smtp: [{ id: 1 }] });
  expect([...set].sort()).toEqual(["email", "messenger", "zalo"]);
});

async function openWith(rig: ReturnType<typeof createArea5Rig>, ready: string): Promise<App> {
  const app = await openMolArea5(rig);
  await app.setViewport(1280, 800);
  await app.waitFor("id:inbox-list", { timeout: 8000 });
  await app.waitUntil(() => has(app, ready), { timeout: 8000 });
  return app;
}

test("#488 N1 no half-cut tab: all four tabs fit whole at the default width with 3-digit counts; badge reads 99+", async () => {
  const rig = createArea5Rig(`/tmp/rs-488-n1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = manyRows(130, "zalo");
  const app = await openWith(rig, "130 hội thoại");
  await app.waitUntil(() => app.shows("id:inbox-tab-count-unread") && app.shows("id:inbox-tab-count-waiting"), { timeout: 8000 });
  const more = lay(app, "id:inbox-tab-more");
  for (const id of ["all", "unread", "waiting", "group"]) {
    const l = lay(app, `id:inbox-tab-${id}`);
    expect(l.clipped).toBe(false);
    expect(l.x + l.width).toBeLessThanOrEqual(more.x);
  }
  expect(lay(app, "id:inbox-tab-group").clipped).toBe(false);
  expect(app.accessibility("id:inbox-tab-count-unread")?.name).toBe("99+");
  expect(app.accessibility("id:inbox-tab-count-waiting")?.name).toBe("99+");
  expect(app.shows("id:inbox-tabs-fade")).toBe(false); // fits: no fade needed
});

test("#488 N1 the exact unread count shows below 100 and the fade appears only when an overflow tab is chosen", async () => {
  const app = await open();
  await app.waitUntil(() => app.shows("id:inbox-tab-count-unread"), { timeout: 6000 });
  expect(app.accessibility("id:inbox-tab-count-unread")?.name).toBe("3");
  expect(app.shows("id:inbox-tabs-fade")).toBe(false);
  await app.press("id:inbox-tab-more");
  await app.press("id:inbox-more-unknown");
  await app.waitUntil(() => app.shows("id:inbox-tab-unknown"), { timeout: 4000 });
  expect(app.shows("id:inbox-tabs-fade")).toBe(true);
  expect(lay(app, "id:inbox-tab-unknown").clipped).toBe(false);
});

test("#488 N3 per-channel unread numbers are real: 5 WhatsApp unread older than 205 newer Zalo unread still show 5", async () => {
  const rig = createArea5Rig(`/tmp/rs-488-n3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = [...manyRows(205, "zalo"), ...manyRows(5, "whatsapp", { first: 2000, at0: "2026-11-01T00:00:00Z" })];
  const app = await openWith(rig, "210 hội thoại");
  await app.waitUntil(() => app.accessibility("id:inbox-tab-count-unread")?.name === "99+", { timeout: 8000 });
  await app.press("id:inbox-channel-filter");
  await app.waitUntil(() => app.shows("id:inbox-channel-count-whatsapp"), { timeout: 8000 });
  expect(app.accessibility("id:inbox-channel-count-whatsapp")?.name).toBe("5");
  expect(app.accessibility("id:inbox-channel-count-zalo")?.name).toBe("99+");
});

test("#488 N4 one shared inbox read per list change feeds both the tab counts and the channel counts", async () => {
  const rig = createArea5Rig(`/tmp/rs-488-n4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = rows();
  const app = await openWith(rig, "5 hội thoại");
  // RS #622: the sidebar's unread badge (Shell, 600 ms after mount) reads the counts too, so "reads since the app opened"
  // depends on how fast the machine is. Count the reads of ONE list change instead, after both startup readers are done.
  const fullReads = () => rig.workerCalls.filter((c) => c.op === "conversations.inboxPage" && (c.args as { offset?: number }).offset === 0).length;
  // `app.wait`, not a bare setTimeout: the app's timers run while the app is being driven (a bare sleep leaves a
  // debounced recount pending, and it then lands in the middle of the next step).
  const settle = () => app.wait(1500); // past the 400 ms / 600 ms debounces
  await app.waitUntil(() => fullReads() >= 2, { timeout: 8000 }); // the screen's count and the sidebar's
  await app.press("id:inbox-tab-group");
  await app.waitUntil(() => has(app, "1 hội thoại"), { timeout: 8000 });
  await settle();
  rig.workerCalls.length = 0;
  // back to "Tất cả": the list itself takes the one-call first page (`inboxTop`), so every full read is a count.
  await app.press("id:inbox-tab-all");
  await app.waitUntil(() => has(app, "5 hội thoại") && fullReads() >= 1, { timeout: 8000 });
  await settle();
  // the old code ran TWO full filtered reads (unread + waiting) per refresh; now ONE read (offset 0 = start of one pass)
  // feeds the tab counts, the channel counts and the "present" channels
  expect(fullReads()).toBe(1);
  expect(app.shows("id:inbox-tab-count-unread")).toBe(true);
  await app.press("id:inbox-channel-filter");
  await app.waitUntil(() => app.shows("id:inbox-channel-count-zalo"), { timeout: 8000 });
  expect(fullReads()).toBe(1); // opening the channel menu reads nothing more
});

test("#488 N5 a row on several channels shows the icon of the channel of its LAST message", async () => {
  const rig = createArea5Rig(`/tmp/rs-488-n5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = [
    {
      key: "lead:10", kind: "customer", title: "Hai kênh", lastMessagePreview: "tin", lastMessageAt: "2026-12-13T10:30:00Z", unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 5, unreadCount: 0 }, { channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
      replyTargets: [
        { conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct", lastMessageAt: "2026-12-01T10:30:00Z" },
        { conversationId: 702, channelAccountId: 2, channel: "whatsapp", conversationKind: "direct", lastMessageAt: "2026-12-13T10:30:00Z" },
      ],
      leadId: 10,
    },
  ];
  const app = await openWith(rig, "1 hội thoại");
  expect(app.shows("id:inbox-channel-badge-lead:10")).toBe(true);
  expect(app.accessibility("id:inbox-channel-badge-lead:10")?.name).toBe("Kênh WhatsApp");
});

test("#488 Email / Messenger with an SMTP server / a Facebook page but no live connection are not dimmed; an unconfigured one is", async () => {
  const rig = createArea5Rig(`/tmp/rs-488-cfg-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  rig.inboxRows = manyRows(2, "zalo");
  rig.smtpAccounts = [{ id: 1, name: "SMTP chính", host: "smtp.example.com", port: 587 }];
  rig.facebookAccounts = [{ id: 1, pageId: "p1", pageName: "Trang A" }];
  const app = await openWith(rig, "2 hội thoại");
  await app.press("id:inbox-channel-filter");
  await app.waitUntil(() => app.shows("id:inbox-channel-email"), { timeout: 4000 });
  await app.waitUntil(() => (app.viewStyle("id:inbox-channel-email")?.effectiveOpacity ?? 0) >= (app.viewStyle("id:inbox-channel-zalo")?.effectiveOpacity ?? 1), { timeout: 6000 });
  const lit = app.viewStyle("id:inbox-channel-zalo")?.effectiveOpacity ?? 1;
  expect(app.viewStyle("id:inbox-channel-email")?.effectiveOpacity).toBe(lit);
  expect(app.viewStyle("id:inbox-channel-messenger")?.effectiveOpacity).toBe(lit);
  expect(app.accessibility("id:inbox-channel-email")?.name).not.toContain("chưa kết nối");
  expect(app.accessibility("id:inbox-channel-messenger")?.name).not.toContain("chưa kết nối");
  // control: nothing configured (no SMTP, no page) → Email and Messenger ARE dimmed and labelled "chưa kết nối"
  const bare = createArea5Rig(`/tmp/rs-488-cfg0-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  bare.inboxRows = manyRows(2, "zalo");
  const app2 = await openWith(bare, "2 hội thoại");
  await app2.press("id:inbox-channel-filter");
  await app2.waitUntil(() => app2.shows("id:inbox-channel-email"), { timeout: 4000 });
  await app2.waitUntil(() => app2.shows("id:inbox-channel-count-zalo"), { timeout: 6000 });
  expect(app2.viewStyle("id:inbox-channel-email")?.effectiveOpacity ?? 1).toBeLessThan(app2.viewStyle("id:inbox-channel-zalo")?.effectiveOpacity ?? 1);
  expect(app2.accessibility("id:inbox-channel-messenger")?.name).toContain("chưa kết nối");
});
