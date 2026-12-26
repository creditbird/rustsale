// RS-V4 #360 — Molecular test suite locking down:
//  - Bug 1B: Desktop notification group-mute cache (from convWorker.inboxPage + lookupConversation fallback),
//            privacy_mode hiding sender & group names + body, sound_enabled, DND, enabled, and
//            active-conversation suppression when window is focused on route "conversation".
//  - Bug 1C: Reactive i18n (vi <-> en across Shell/Settings/Dashboard/Pipeline/Leads without restart),
//            reactive currency & exchange rate across Dashboard/Pipeline/Leads, and 100% molecular
//            coverage of both Settings tabs (General + Channel Accounts: Zalo/WhatsApp/Facebook/SMTP).
//  - Item 8: LoadingState 200ms anti-flicker delay + delayMs={0} + Stale-While-Revalidate in pager,
//            LeadsScreen, PipelineScreen, and DashboardScreen.
//  - Item 9: Removal of `ai_approval` ("Duyệt AI") from sidebar NAV and Shell.
import { expect, open, test } from "nsh/test";
import { fakeSystem } from "./gapFakes";
import { eventually } from "./testing";
import { Categories, Deals, Leads, Settings } from "./stores/coreBridge";
import { convHandlers } from "./stores/convWorker";
import { applyCurrency, currencySettings, formatColumnSums, formatDisplayAmount, resetCurrency } from "./stores/currency";
import { appLanguage, applyLanguage, navLabel, resetLanguage, t } from "./stores/i18n";
import { NAV, route } from "./stores/nav";
import { pager } from "./stores/paged";
import {
  NOTIFY_RATE_LIMIT_MS,
  notificationBody,
  notificationTitle,
  startShellDesktop,
  type ShellDesktopDeps,
} from "./stores/shellDesktop";
import {
  activeConversationId,
  applyNotifications,
  applyTray,
  getConversationMeta,
  rememberConversationMeta,
  resetShellSettings,
  setActiveConversationId,
  setWindowVisible,
  windowVisible,
  type ConversationNotifyMeta,
} from "./stores/shellSettings";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-360-mol-${Date.now()}`;

const has = (app: Awaited<ReturnType<typeof open>>, text: string) =>
  app.texts().some((entry) => entry.includes(text));

function makeDesktopHarness(opts?: {
  lookup?: (id: number) => Promise<ConversationNotifyMeta | null>;
  focused?: () => boolean;
  currentRoute?: () => (typeof NAV)[number]["id"];
}) {
  const notes: { id: string; title: string; body: string; silent: boolean }[] = [];
  const calls: string[] = [];
  const closeHandlers: (() => void)[] = [];
  const appHandlers: Record<string, (() => void)[]> = {};
  const listeners = new Set<(name: string, payload: unknown) => void>();
  const clock = { t: 2_000_000 };

  let markHydrated!: () => void;
  const hydrated = new Promise<void>((res) => { markHydrated = res; });

  const deps: ShellDesktopDeps = {
    desktopAvailable: true,
    win: {
      set: (a) => { calls.push(`win.set:${JSON.stringify(a)}`); },
      show: () => { calls.push("win.show"); },
      hide: () => { calls.push("win.hide"); },
      focus: () => { calls.push("win.focus"); },
      on: (_e, l) => {
        closeHandlers.push(l);
        return () => {
          const idx = closeHandlers.indexOf(l);
          if (idx >= 0) closeHandlers.splice(idx, 1);
        };
      },
    },
    tray: { set: () => undefined },
    app: {
      quit: () => { calls.push("app.quit"); },
      setQuitMode: () => undefined,
      on: (e, l) => {
        (appHandlers[e] ??= []).push(l);
        return () => { appHandlers[e] = (appHandlers[e] ?? []).filter((x) => x !== l); };
      },
    },
    notifications: {
      requestPermission: async () => "granted",
      show: async (n) => { notes.push(n); return true; },
    },
    // The chime is not what this test is about: keep the notification as the pre-#454 shell showed it.
    sound: { present: (show, note, soundEnabled) => show({ ...note, silent: !soundEnabled }), preload: async () => undefined, dispose: () => undefined },
    icon: "tray.svg",
    settings: {
      tray: async () => ({ close_to_tray: true, dnd_enabled: false }),
      notifications: async () => ({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false }),
      setDoNotDisturb: async () => true,
      language: async () => ({ language: "vi" }),
      currency: async () => {
        markHydrated();
        return { base_currency: "VND", exchange_rate: 25400 };
      },
    },
    lookupConversation: opts?.lookup,
    isWindowFocused: opts?.focused,
    currentRoute: opts?.currentRoute,
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    ready: async () => undefined,
    now: () => clock.t,
  };

  return {
    deps,
    notes,
    calls,
    closeHandlers,
    appHandlers,
    clock,
    hydrated,
    emit: (payload: unknown, name = "conversation-message-delta") => {
      for (const l of [...listeners]) l(name, payload);
    },
  };
}

// ───────────────────────────── 1B. Notifications: Group Cache, Fallback Lookup, Privacy & Active-Conv Suppression ─────────────────────────────

test("1B.1 convWorker.inboxPage warms the group cache so delta payloads missing isGroup/groupName still obey mute_groups and group titles", async () => {
  resetShellSettings();
  resetLanguage();
  resetCurrency();

  const inboxRows = [
    {
      key: "conversation:701",
      kind: "group",
      conversationId: 701,
      title: "Nhóm Sale VIP",
      lastMessagePreview: "Alo",
      lastMessageAt: "2026-12-14T10:00:00Z",
      unreadCount: 1,
      channels: [{ channel: "zalo" }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "group" }],
    },
    {
      key: "lead:5",
      kind: "customer",
      title: "Khách Lẻ An",
      lastMessagePreview: "Hi",
      lastMessageAt: "2026-12-14T09:59:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo" }],
      replyTargets: [{ conversationId: 702, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];

  const handlers = convHandlers({
    call: async (op) => {
      if (op === "conversations.inboxTop") return { items: inboxRows, total: inboxRows.length };
      return [];
    },
  });
  await handlers["Conversations.inboxPage"]?.([{}, null, 50]);

  expect(getConversationMeta(701)).toEqual({ isGroup: true, groupName: "Nhóm Sale VIP" });
  expect(getConversationMeta(702)).toEqual({ isGroup: false, groupName: null });

  const h = makeDesktopHarness({ currentRoute: () => "leads" });
  const stop = startShellDesktop(h.deps);
  await h.hydrated;

  // Enable mute_groups: a delta payload for group 701 that omits `isGroup`/`groupName` MUST be muted!
  applyNotifications({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: true });
  h.emit({
    conversationId: 701,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Minh", textContent: "Chốt đơn", contentType: "text" },
  });
  // Direct conversation 702 is NOT muted
  h.emit({
    conversationId: 702,
    channel: "zalo",
    message: { direction: "inbound", senderName: "An", textContent: "Hỏi giá", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 1);
  expect(h.notes[0]).toEqual({ id: "rustsale-conv-702", title: "[Zalo] An", body: "Hỏi giá", silent: false });

  // Disable mute_groups: group 701 now shows the cached group name even though the delta omitted it
  applyNotifications({ mute_groups: false });
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 701,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Minh", textContent: "Chốt đơn 2", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 2);
  expect(h.notes[1]).toEqual({
    id: "rustsale-conv-701",
    title: "[Zalo] Nhóm Sale VIP (Minh)",
    body: "Chốt đơn 2",
    silent: false,
  });

  stop();
  resetShellSettings();
});

test("1B.2 cache miss triggers lookupConversation fallback once, caches the result, and enforces mute_groups", async () => {
  resetShellSettings();
  let lookupCalls = 0;
  const h = makeDesktopHarness({
    currentRoute: () => "dashboard",
    lookup: async (cid) => {
      lookupCalls += 1;
      if (cid === 801) return { isGroup: true, groupName: "Nhóm CSKH" };
      return null;
    },
  });
  const stop = startShellDesktop(h.deps);
  await h.hydrated;

  applyNotifications({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: true });
  h.emit({
    conversationId: 801,
    channel: "whatsapp",
    message: { direction: "inbound", senderName: "Lan", textContent: "Cần hỗ trợ", contentType: "text" },
  });
  await eventually(async () => lookupCalls === 1);
  await new Promise((r) => setTimeout(r, 40));
  expect(h.notes).toHaveLength(0);
  expect(getConversationMeta(801)).toEqual({ isGroup: true, groupName: "Nhóm CSKH" });

  // Unmute groups: second message hits the warm cache without another lookup call
  applyNotifications({ mute_groups: false });
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 801,
    channel: "whatsapp",
    message: { direction: "inbound", senderName: "Lan", textContent: "Cần hỗ trợ 2", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 1);
  expect(lookupCalls).toBe(1);
  expect(h.notes[0]?.title).toBe("[WhatsApp] Nhóm CSKH (Lan)");

  stop();
  resetShellSettings();
});

test("1B.3 privacy_mode hides sender name, group name and body while sound_enabled controls silent flag", async () => {
  resetShellSettings();
  expect(notificationTitle("zalo", "Bí mật", false, null, true)).toBe("[Zalo] Tin nhắn mới");
  expect(notificationTitle("messenger", "Bí mật", true, "Nhóm Mật", true)).toBe("[Facebook] Tin nhắn mới");
  expect(notificationBody("Số tài khoản 123456", "text", true)).toBe("Bạn có tin nhắn mới");

  const h = makeDesktopHarness({ currentRoute: () => "leads" });
  const stop = startShellDesktop(h.deps);
  await h.hydrated;

  rememberConversationMeta(850, { isGroup: true, groupName: "Nhóm Nội Bộ" });
  applyNotifications({ enabled: true, sound_enabled: false, privacy_mode: true, mute_groups: false });
  h.emit({
    conversationId: 850,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Sếp Hùng", textContent: "Mật khẩu quỹ", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 1);
  expect(h.notes[0]).toEqual({
    id: "rustsale-conv-850",
    title: "[Zalo] Tin nhắn mới",
    body: "Bạn có tin nhắn mới",
    silent: true,
  });
  expect(h.notes[0]?.title.includes("Sếp Hùng")).toBe(false);
  expect(h.notes[0]?.title.includes("Nhóm Nội Bộ")).toBe(false);

  stop();
  resetShellSettings();
});

test("1B.4 suppresses popup when window is focused on route 'conversation' viewing the same conversationId, notifies otherwise", async () => {
  resetShellSettings();
  let curRoute: (typeof NAV)[number]["id"] = "conversation";
  const h = makeDesktopHarness({ currentRoute: () => curRoute });
  const stop = startShellDesktop(h.deps);
  await h.hydrated;

  // Loading timeline via convWorker records activeConversationId = 901
  const conv = convHandlers({
    call: async (op) => {
      if (op === "conversations.timeline") return { items: [], nextCursor: null };
      if (op === "conversations.markRead") return { changed: 1, conversationIds: [902] };
      return null;
    },
  });
  await conv["Conversations.timeline"]?.([901, null, 20]);
  expect(activeConversationId()).toBe(901);

  // Focused window + route "conversation" + activeConversationId === 901 -> suppressed!
  setWindowVisible(true);
  h.emit({
    conversationId: 901,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 901", textContent: "Tin đang đọc", contentType: "text" },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(h.notes).toHaveLength(0);

  // Different conversation 902 while viewing 901 -> MUST notify
  h.emit({
    conversationId: 902,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 902", textContent: "Tin khác", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 1);
  expect(h.notes[0]?.id).toBe("rustsale-conv-902");

  // markRead switches activeConversationId to 902
  await conv["Conversations.markRead"]?.(["conversation:902"]);
  expect(activeConversationId()).toBe(902);
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 902,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 902", textContent: "Đang mở 902", contentType: "text" },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(h.notes).toHaveLength(1);

  // Window hidden to tray via closePress -> MUST notify even for activeConversationId 902!
  applyTray({ close_to_tray: true, dnd_enabled: false });
  h.closeHandlers[0]?.();
  expect(windowVisible()).toBe(false);
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 902,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 902", textContent: "Khi ẩn xuống khay", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 2);
  expect(h.notes[1]?.body).toBe("Khi ẩn xuống khay");

  // Window restored (reopen) on a different route ("settings") -> MUST notify for 902!
  (h.appHandlers.reopen ?? []).forEach((fn) => fn());
  expect(windowVisible()).toBe(true);
  curRoute = "settings";
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 902,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 902", textContent: "Khi ở Cài đặt", contentType: "text" },
  });
  await eventually(async () => h.notes.length === 3);
  expect(h.notes[2]?.body).toBe("Khi ở Cài đặt");

  // DND enabled -> suppressed
  applyTray({ dnd_enabled: true });
  h.clock.t += NOTIFY_RATE_LIMIT_MS + 100;
  h.emit({
    conversationId: 903,
    channel: "zalo",
    message: { direction: "inbound", senderName: "Khách 903", textContent: "Trong DND", contentType: "text" },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(h.notes).toHaveLength(3);

  stop();
  setActiveConversationId(null);
  resetShellSettings();
});

// ───────────────────────────── 1C. Reactive i18n, Reactive Currency & 100% Molecular Settings ─────────────────────────────

test("1C.1 reactive i18n & currency stores normalize and convert accurately", () => {
  resetLanguage();
  resetCurrency();
  expect(appLanguage()).toBe("vi");
  expect(navLabel("settings")).toBe("Cài đặt");
  expect(t("dashboard.title")).toBe("Tổng quan");

  applyLanguage({ language: "en" });
  expect(appLanguage()).toBe("en");
  expect(navLabel("settings")).toBe("Settings");
  expect(navLabel("leads")).toBe("Leads");
  expect(t("dashboard.title")).toBe("Dashboard");
  resetLanguage();

  expect(formatDisplayAmount(25_000_000, "VND")).toBe("25 tr");
  applyCurrency({ base_currency: "USD", exchange_rate: 25_000 });
  expect(currencySettings()).toEqual({ base_currency: "USD", exchange_rate: 25_000 });
  expect(formatDisplayAmount(25_000_000, "VND")).toBe("1.000 $");
  expect(formatColumnSums(new Map([["VND", 50_000_000]]))).toBe("2.000 $");
  applyCurrency({ base_currency: "USD", exchange_rate: 20_000 });
  expect(formatDisplayAmount(25_000_000, "VND")).toBe("1.250 $");
  resetCurrency();
});

test("1C.2 switching Vietnamese <-> English in Settings updates sidebar & screens live without restart", async () => {
  await startTestCore(dir);
  await Settings.setLanguage("vi");
  const app = await openTestApp();
  await app.setViewport(1280, 800);

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-lang-en");
  expect(has(app, "Cài đặt")).toBe(true);
  expect(has(app, "Tổng quan")).toBe(true);
  expect(has(app, "Khách hàng")).toBe(true);

  // Switch to English -> immediate repaint of Sidebar + Settings screen
  await app.press("id:settings-lang-en");
  await app.waitUntil(() => has(app, "Settings") && has(app, "Dashboard") && has(app, "Channel Accounts"));
  expect(has(app, "Notifications")).toBe(true);
  expect(has(app, "Currency")).toBe(true);
  expect(has(app, "Language")).toBe(true);

  // Navigate to Dashboard, Leads, Pipeline -> English titles immediately
  await app.press("id:nav-dashboard");
  await app.waitUntil(() => has(app, "Closed Revenue") && has(app, "Pipeline Value"));
  await app.press("id:nav-leads");
  await app.waitUntil(() => has(app, "Add lead"));
  await app.press("id:nav-pipeline");
  await app.waitUntil(() => has(app, "New deal"));

  // Switch back to Vietnamese -> immediate repaint back to Vietnamese
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-lang-vi");
  await app.press("id:settings-lang-vi");
  await app.waitUntil(() => has(app, "Cài đặt") && has(app, "Tổng quan") && has(app, "Tài khoản kênh"));
});

test("1C.3 changing currency & exchange rate in Settings updates Dashboard, Pipeline and Leads amounts immediately", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  await Settings.setLanguage("vi");
  await Settings.updateCurrency("VND", 25400);

  const leadName = `Khách FX ${stamp}`;
  const leadId = (await Leads.add({ name: leadName, value: 25_000_000, status: "Qualified" })) as number;
  const dealOpen = `Deal FX Open ${stamp}`;
  const dealWon = `Deal FX Won ${stamp}`;
  const createdOpen = (await Deals.create({ leadId, title: dealOpen, value: 25_000_000, stage: "Proposal", currency: "VND" })) as { id: number } | number;
  const createdWon = (await Deals.create({ leadId, title: dealWon, value: 50_000_000, stage: "Won", currency: "VND" })) as { id: number } | number;
  const openId = typeof createdOpen === "number" ? createdOpen : createdOpen.id;
  const wonId = typeof createdWon === "number" ? createdWon : createdWon.id;

  try {
    const app = await openTestApp();
    await app.setViewport(1280, 800);

    // Go to Settings -> switch to USD @ 25000
    await app.press("id:nav-settings");
    await app.waitFor("id:settings-currency-USD");
    await app.press("id:settings-currency-USD");
    await app.clear("id:settings-rate");
    await app.type("id:settings-rate", "25000");
    await app.press("id:settings-currency-save");
    await eventually(async () => {
      const c = (await Settings.currency()) as { base_currency: string; exchange_rate: number };
      return c.base_currency === "USD" && c.exchange_rate === 25000;
    });

    // Dashboard shows USD amounts
    await app.press("id:nav-dashboard");
    await app.waitFor("id:dash-kpi-revenue-value");
    await app.waitUntil(() => has(app, "$"));

    // Pipeline shows open deal converted to 1.000 $
    await app.press("id:nav-pipeline");
    await app.waitFor("id:pipe-search");
    await app.type("id:pipe-search", String(stamp));
    await app.waitFor(`id:deal-${openId}`);
    await app.waitUntil(() => has(app, "1.000 $"));

    // Leads shows lead value converted to 1.000 $
    await app.press("id:nav-leads");
    await app.waitFor("id:lead-search");
    await app.type("id:lead-search", leadName);
    await app.waitFor(`id:lead-value-${leadId}`);
    await app.waitUntil(() => has(app, "1.000 $"));

    // Change exchange rate to 20000 in Settings -> 25,000,000 VND becomes 1.250 $
    await app.press("id:nav-settings");
    await app.waitFor("id:settings-rate");
    await app.clear("id:settings-rate");
    await app.type("id:settings-rate", "20000");
    await app.press("id:settings-currency-save");
    await eventually(async () => ((await Settings.currency()) as { exchange_rate: number }).exchange_rate === 20000);

    await app.press("id:nav-pipeline");
    await app.waitFor("id:pipe-search");
    await app.type("id:pipe-search", String(stamp));
    await app.waitUntil(() => has(app, "1.250 $"));

    await app.press("id:nav-leads");
    await app.waitFor("id:lead-search");
    await app.type("id:lead-search", leadName);
    await app.waitUntil(() => has(app, "1.250 $"));
  } finally {
    await Settings.updateCurrency("VND", 25400);
    await Deals.delete(openId);
    await Deals.delete(wonId);
  }
});

test("1C.4 100% molecular Settings walkthrough: General tab + Channel Accounts tab (Zalo, WhatsApp, Facebook, SMTP)", async () => {
  await startTestCore(dir);
  await Settings.setLanguage("vi");
  await Settings.updateCurrency("VND", 25400);
  await Settings.updateNotifications({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false });
  await Settings.setCloseToTray(true);
  await Settings.setDoNotDisturb(false);

  const sys = fakeSystem();
  const app = await openTestApp({ sys });
  await app.setViewport(1280, 900);

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-notif-enabled");

  // General tab: Notifications + Tray + DND + Test Notify + Autostart + Update + Engine
  await app.press("id:settings-tray-dnd");
  await app.waitUntil(() => has(app, "Đang bật Không làm phiền."));
  await app.press("id:settings-tray-dnd");
  await app.waitUntil(() => !has(app, "Đang bật Không làm phiền."));

  await app.press("id:settings-test-notify");
  await eventually(async () => sys.notes.length === 1);
  expect(sys.notes[0]?.title).toContain("RSale");

  await app.press("id:settings-notif-enabled");
  await app.waitUntil(() => !app.enabled("id:settings-test-notify"));
  await app.press("id:settings-notif-enabled");
  await app.waitUntil(() => app.enabled("id:settings-test-notify"));

  await app.press("id:settings-autostart");
  await eventually(async () => sys.login.enabled === true);
  await app.press("id:settings-autostart");
  await eventually(async () => sys.login.enabled === false);

  expect(app.shows("id:settings-update-check")).toBe(true);
  expect(app.shows("id:settings-engine-status")).toBe(true);

  // Channel Accounts tab: Unified Hub (Tất cả) + Zalo, WhatsApp, Facebook, Email (SMTP)
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-all");
  await app.waitFor("id:settings-tab-zalo");
  await app.press("id:settings-tab-zalo");
  await app.waitFor("id:settings-zalo-add");
  expect(app.shows("id:settings-zalo-add")).toBe(true);

  await app.press("id:settings-tab-whatsapp");
  await app.waitFor("id:settings-wa-add");
  expect(has(app, "Tài khoản WhatsApp")).toBe(true);

  await app.press("id:settings-tab-facebook");
  await app.waitFor("id:settings-fb-add");
  await app.press("id:settings-fb-add");
  await app.waitFor("id:settings-fb-save");
  await app.press("id:settings-fb-save");
  await app.waitFor("id:settings-fb-error");
  expect(has(app, "Cần nhập Page ID")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-fb-save"));

  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-add");
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-smtp-test");
  await app.press("id:settings-smtp-test");
  await app.waitFor("id:settings-smtp-error");
  expect(has(app, "Cần nhập SMTP host")).toBe(true);
  await app.keyboard.press("escape");
});

// ───────────────────────────── Item 8. Anti-Flicker LoadingState (200ms) & SWR ─────────────────────────────

test("8.1 LoadingState hides skeleton bars for the first 200ms, shows after 200ms, and delayMs={0} shows immediately", async () => {
  const app = await open("./harness/LoadingStateTestApp.tsx", { width: 800, height: 600 });
  await app.waitFor("id:loading-state");

  // Inside the first 200ms: container exists for layout stability, skeleton bars are NOT rendered yet
  await app.wait(60);
  expect(app.shows("id:loading-state")).toBe(true);
  expect(app.shows("id:loading-state-skeletons")).toBe(false);

  // After 200ms: skeleton bars appear
  await app.wait(220);
  expect(app.shows("id:loading-state-skeletons")).toBe(true);

  // Switch to hidden (unmount) then immediate (delayMs={0}): skeletons appear immediately without waiting 200ms
  await app.press("id:ls-mode-hidden");
  await app.waitUntil(() => !app.shows("id:loading-state"));
  await app.press("id:ls-mode-immediate");
  await app.waitFor("id:loading-state-skeletons");
  expect(app.shows("id:loading-state-skeletons")).toBe(true);

  // Mount delayed and unmount before 200ms: cleanup cancels timer cleanly with no errors
  await app.press("id:ls-mode-delayed");
  await app.wait(40);
  expect(app.shows("id:loading-state-skeletons")).toBe(false);
  await app.press("id:ls-mode-hidden");
  await app.wait(250);
  expect(app.shows("id:loading-state")).toBe(false);
});

test("8.2 pager Stale-While-Revalidate keeps previous items & ready=true while reloading and swaps atomically", async () => {
  let resolveSecond!: (v: { items: string[]; total: number; nextCursor: string | null }) => void;
  let callCount = 0;

  const list = pager<string>(
    async () => {
      callCount += 1;
      if (callCount === 1) return { items: ["Alpha", "Beta"], total: 2, nextCursor: null };
      return new Promise((res) => { resolveSecond = res; });
    },
    () => undefined,
  );

  // First load
  await list.reload();
  expect(list.ready()).toBe(true);
  expect(list.items()).toEqual(["Alpha", "Beta"]);
  expect(list.revalidating()).toBe(false);

  // Second load (revalidate): stale items stay visible, ready stays true, revalidating is true
  const p2 = list.reload();
  expect(list.ready()).toBe(true);
  expect(list.loading()).toBe(true);
  expect(list.revalidating()).toBe(true);
  expect(list.items()).toEqual(["Alpha", "Beta"]);

  resolveSecond({ items: ["Gamma"], total: 1, nextCursor: null });
  await p2;
  expect(list.items()).toEqual(["Gamma"]);
  expect(list.total()).toBe(1);
  expect(list.loading()).toBe(false);
  expect(list.revalidating()).toBe(false);
});

test("8.3 LeadsScreen keeps stale rows visible (zero LoadingState flicker) while revalidating filters", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  await Settings.setLanguage("vi");
  const leadA = `SWR Alpha ${stamp}`;
  const leadB = `SWR Beta ${stamp}`;
  const idA = (await Leads.add({ name: leadA, status: "New" })) as number;
  const idB = (await Leads.add({ name: leadB, status: "Won" })) as number;
  const catId = (await Categories.create(`Cat SWR ${stamp}`)) as number;
  await Categories.addLeads([idB], catId);

  let sawStaleDuringRevalidate = false;
  let sawLoadingDuringRevalidate = false;
  let appRef: Awaited<ReturnType<typeof openTestApp>> | null = null;
  const app = await openTestApp({
    overrides: {
      "Leads.page": async (q: Record<string, unknown>, cursor: unknown, limit: unknown) => {
        const rows = (await Leads.page(q, cursor, limit)) as { items: unknown[]; total: number; nextCursor: string | null };
        if (q?.categoryId === catId && appRef !== null) {
          await new Promise<void>((res) => setTimeout(res, 120));
          sawLoadingDuringRevalidate = appRef.shows("id:loading-state");
          sawStaleDuringRevalidate = appRef.shows(`id:lead-row-${idA}`);
        }
        return rows;
      },
    },
  });
  appRef = app;
  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor(`id:lead-row-${idA}`);

  // Switch filter to category -> triggers SWR reload() taking 120ms
  await app.waitFor("id:lead-filter-category-trigger");
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor(`id:lead-filter-category-item-${catId}`);
  await app.press(`id:lead-filter-category-item-${catId}`);
  await app.waitFor(`id:lead-filter-category-item-${catId}`, { state: "gone" });
  await app.waitFor(`id:lead-row-${idB}`);
  await app.waitUntil(() => !app.shows(`id:lead-row-${idA}`));

  // During revalidation: stale row A stayed visible and NO LoadingState appeared!
  expect(sawLoadingDuringRevalidate).toBe(false);
  expect(sawStaleDuringRevalidate).toBe(true);
  expect(app.shows("id:loading-state")).toBe(false);
});

// ───────────────────────────── Item 9. Removal of ai_approval ("Duyệt AI") ─────────────────────────────

test("9.1 ai_approval ('Duyệt AI') is completely removed from NAV and Shell sidebar", async () => {
  expect(NAV.some((item) => (item.id as string) === "ai_approval")).toBe(false);
  expect(NAV.some((item) => item.label === "Duyệt AI")).toBe(false);
  expect(NAV).toHaveLength(14);

  await startTestCore(dir);
  await Settings.setLanguage("vi");
  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.waitFor("id:sidebar");
  expect(app.shows("id:nav-ai_approval")).toBe(false);
  expect(has(app, "Duyệt AI")).toBe(false);
  expect(route()).not.toBe("ai_approval" as never);
});
