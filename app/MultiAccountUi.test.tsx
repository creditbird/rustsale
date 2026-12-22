/**
 * RS #570 (Wave 2: Multi-Account UI/UX NSH v0.10.1 Pure TSX, 0 Rust)
 * Comprehensive unit + real headless NSH UI test suite (`nsh test --trace`).
 */
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { registerRulPort, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import {
  ACCOUNT_COLOR_ALLOWLIST,
  ACCOUNT_COLOR_SPECS,
  PICKABLE_ACCOUNT_COLORS,
  accountColorSpec,
  accountFullLabel,
  accountHealthById,
  accountNickname,
  channelAccountCounts,
  deriveAccountVisualStatus,
  formatDailyQuota,
  isMultiAccountChannel,
  loadManagedAccounts,
  managedAccounts,
  maskProxyUrl,
  normalizeHealthItem,
  parseAccountStatusChanged,
  parseRatePolicy,
  patchAccountsWithStatusEvent,
  pickDefaultDirectAccount,
  refreshAccountHealth,
  resetAccountsStoreForTests,
  serializeRatePolicy,
  validateProxyUrl,
  type ManagedAccount,
} from "./stores/accounts";
import {
  inboxQuery,
  isFiltered,
  platformCheckboxState,
  toggleTwoLevelAccount,
  toggleTwoLevelPlatform,
} from "./stores/inboxFilter";
import { inboxAccountUnreadCounts, inboxCounts, isDefaultInboxQuery, pageInbox, parseInboxQuery, type InboxRow } from "./stores/inboxPage";
import { resetInboxChannelsForTests } from "./stores/inboxFilterSession";
import {
  canFilterConversationTargets,
  evaluateStickyReplyMismatch,
  filterMessagesByTargetKeys,
  resolveComposerTargetForActiveKeys,
  resolveInboxRowAccountPill,
  resolveLatestInboundTarget,
  resolveTargetFilterOptions,
  type InboxItem,
  type InboxReplyTarget,
} from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";

const dir = `/tmp/rs-570-multi-account-ui-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

function makeManaged(partial: Partial<ManagedAccount> & { id: number; channel: string }): ManagedAccount {
  return {
    id: partial.id,
    channel: partial.channel,
    providerAccountKey: partial.providerAccountKey ?? `${partial.channel}_${partial.id}`,
    displayName: partial.displayName ?? `Nick ${partial.id}`,
    label: partial.label ?? null,
    colorTag: partial.colorTag ?? "slate",
    isDefault: partial.isDefault ?? false,
    enabled: partial.enabled ?? true,
    pausedAt: partial.pausedAt ?? null,
    proxyUrl: partial.proxyUrl ?? null,
    ratePolicyJson: partial.ratePolicyJson ?? "{}",
    healthJson: partial.healthJson ?? "{}",
    connectionStatus: partial.connectionStatus ?? "connected",
    workerRunning: partial.workerRunning ?? true,
    workerPid: partial.workerPid ?? 4000 + partial.id,
    todayOutbound: partial.todayOutbound ?? 0,
    todayColdOutbound: partial.todayColdOutbound ?? 0,
    todayFailed: partial.todayFailed ?? 0,
    status: partial.status ?? "running",
  };
}

// =============================================================================
// 1. Pure Unit Tests: Accounts Store, Progressive Disclosure, Quota, Proxy
// =============================================================================

test("RS #570 unit: semantic color allowlist (0 raw hex), nickname, quota, proxy masking & visual status", () => {
  expect(PICKABLE_ACCOUNT_COLORS.length).toBe(6);
  for (const c of ACCOUNT_COLOR_ALLOWLIST) {
    const spec = ACCOUNT_COLOR_SPECS[c];
    expect(spec.dotClass.includes("#")).toBe(false);
    expect(spec.pillClass.includes("#")).toBe(false);
    expect(spec.textClass.includes("#")).toBe(false);
  }
  expect(accountColorSpec("unknown-color").id).toBe("slate");

  const acc = makeManaged({ id: 11, channel: "zalo", displayName: "Nguyễn A", label: "Sales 01", colorTag: "blue" });
  expect(accountNickname(acc)).toBe("Sales 01");
  expect(accountFullLabel(acc)).toBe("Zalo · Sales 01");
  expect(accountNickname({ ...acc, label: "  " })).toBe("Nguyễn A");

  // Rate policy & quota formatting
  expect(formatDailyQuota(18, '{"dailyCap":50}')).toBe("Hôm nay: 18/50 tin");
  expect(formatDailyQuota(7, "{}")).toBe("Hôm nay: 7 tin");
  const mergedPolicy = serializeRatePolicy('{"customKeep":true,"dailyCap":30}', { dailyCap: 80, coldDailyCap: 25 });
  expect(JSON.parse(mergedPolicy)).toEqual({ customKeep: true, dailyCap: 80, coldDailyCap: 25 });
  expect(parseRatePolicy(mergedPolicy).dailyCap).toBe(80);
  expect(parseRatePolicy(mergedPolicy).coldDailyCap).toBe(25);

  // Proxy masking & validation
  expect(maskProxyUrl("socks5://alice:secret@sg.proxy.test:1080")).toBe("socks5://***@sg.proxy.test:1080");
  expect(maskProxyUrl("http://proxy.local:8080")).toBe("http://proxy.local:8080");
  expect(maskProxyUrl("  ")).toBe(null);
  expect(validateProxyUrl("")).toBe(null);
  expect(validateProxyUrl("socks5://user:pass@1.2.3.4:1080")).toBe(null);
  expect(validateProxyUrl("ftp://bad.host")).not.toBe(null);

  // Visual status derivation (unambiguous, no contradiction)
  expect(deriveAccountVisualStatus(makeManaged({ id: 1, channel: "zalo", status: "running", workerRunning: true })).kind).toBe("running");
  expect(deriveAccountVisualStatus(makeManaged({ id: 1, channel: "zalo", pausedAt: "2026-12-23T00:00:00Z", status: "paused", workerRunning: false })).kind).toBe("paused");
  expect(deriveAccountVisualStatus(makeManaged({ id: 1, channel: "zalo", status: "recovering", workerRunning: false, connectionStatus: "connecting" })).kind).toBe("connecting");
  const reauth = deriveAccountVisualStatus(makeManaged({ id: 1, channel: "zalo", status: "stopped", workerRunning: false, connectionStatus: "expired" }));
  expect(reauth.kind).toBe("reauth");
  expect(reauth.needsRelogin).toBe(true);

  // Progressive Disclosure rule: >= 2 enabled accounts on a platform
  const list = [
    makeManaged({ id: 11, channel: "zalo", isDefault: false, workerRunning: false, connectionStatus: "disconnected", status: "stopped" }),
    makeManaged({ id: 12, channel: "zalo", isDefault: true, workerRunning: true, connectionStatus: "connected", status: "running" }),
    makeManaged({ id: 21, channel: "whatsapp", isDefault: true, workerRunning: true }),
    makeManaged({ id: 22, channel: "whatsapp", enabled: false }),
  ];
  const counts = channelAccountCounts(list);
  expect(counts).toEqual({ zalo: 2, whatsapp: 1 });
  expect(isMultiAccountChannel("zalo", counts)).toBe(true);
  expect(isMultiAccountChannel("whatsapp", counts)).toBe(false);

  // NewChatDialog smart default selection: prefers isDefault + online
  expect(pickDefaultDirectAccount(list)?.id).toBe(12);
  const pausedDefault = [
    makeManaged({ id: 1, channel: "zalo", isDefault: true, pausedAt: "2026-12-23T00:00:00Z", status: "paused", workerRunning: false }),
    makeManaged({ id: 2, channel: "zalo", isDefault: false, status: "running", workerRunning: true, connectionStatus: "connected" }),
  ];
  expect(pickDefaultDirectAccount(pausedDefault)?.id).toBe(2);

  // Realtime `account-status-changed` patch
  const ev = parseAccountStatusChanged({
    channelAccountId: 12,
    channel: "zalo",
    status: "paused",
    workerRunning: false,
    workerPid: 0,
    pausedAt: "2026-12-23T01:00:00Z",
  });
  expect(ev).not.toBe(null);
  const patched = patchAccountsWithStatusEvent(list, ev!);
  expect(patched.find((a) => a.id === 12)?.status).toBe("paused");
  expect(patched.find((a) => a.id === 12)?.pausedAt).toBe("2026-12-23T01:00:00Z");
});

// =============================================================================
// 2. Pure Unit Tests: 2-Level Inbox Filter (`accountIds`) & `inboxCounts.byAccount`
// =============================================================================

test("RS #570 unit: 2-level inbox filter toggles, union paging by accountIds & unread byAccount", () => {
  // Toggle child account under multi-account Zalo [11, 12]
  const s1 = toggleTwoLevelAccount([], [], "zalo", 11, [11, 12]);
  expect(s1).toEqual({ channels: [], accountIds: [11] });
  expect(platformCheckboxState(s1.channels, s1.accountIds, "zalo", [11, 12])).toBe("mixed");

  // Checking the remaining sibling collapses cleanly to whole-platform pick
  const s2 = toggleTwoLevelAccount(s1.channels, s1.accountIds, "zalo", 12, [11, 12]);
  expect(s2).toEqual({ channels: ["zalo"], accountIds: [] });
  expect(platformCheckboxState(s2.channels, s2.accountIds, "zalo", [11, 12])).toBe(true);

  // Unchecking one child from whole-platform expands to the other sibling
  const s3 = toggleTwoLevelAccount(s2.channels, s2.accountIds, "zalo", 11, [11, 12]);
  expect(s3).toEqual({ channels: [], accountIds: [12] });

  // Clicking parent while mixed selects whole platform; clicking again clears both
  const s4 = toggleTwoLevelPlatform(s3.channels, s3.accountIds, "zalo", [11, 12]);
  expect(s4).toEqual({ channels: ["zalo"], accountIds: [] });
  const s5 = toggleTwoLevelPlatform(s4.channels, s4.accountIds, "zalo", [11, 12]);
  expect(s5).toEqual({ channels: [], accountIds: [] });

  // Query & pageInbox filtering with accountIds and union (channels + accountIds)
  const q = parseInboxQuery(inboxQuery("all", ["whatsapp"], "", [11]));
  expect(q.channels).toEqual(["whatsapp"]);
  expect(q.accountIds).toEqual([11]);
  expect(isDefaultInboxQuery(q)).toBe(false);
  expect(isFiltered("all", [], "", [11])).toBe(true);

  const rows: InboxRow[] = [
    {
      key: "lead:1",
      kind: "customer",
      title: "Khách Sales 01",
      lastMessageAt: "2026-12-23T01:03:00Z",
      unreadCount: 2,
      channels: [{ channel: "zalo", unreadCount: 2, channelAccountId: 11 }],
      replyTargets: [{ conversationId: 101, channelAccountId: 11, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "lead:2",
      kind: "customer",
      title: "Khách Cá nhân",
      lastMessageAt: "2026-12-23T01:02:00Z",
      unreadCount: 1,
      channels: [{ channel: "zalo", unreadCount: 1, channelAccountId: 12 }],
      replyTargets: [{ conversationId: 102, channelAccountId: 12, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "lead:3",
      kind: "customer",
      title: "Khách WhatsApp",
      lastMessageAt: "2026-12-23T01:01:00Z",
      unreadCount: 3,
      channels: [{ channel: "whatsapp", unreadCount: 3, channelAccountId: 21 }],
      replyTargets: [{ conversationId: 103, channelAccountId: 21, channel: "whatsapp", conversationKind: "direct" }],
    },
  ];

  // Filter strictly to Zalo account 11
  const only11 = pageInbox(rows, parseInboxQuery({ accountIds: [11] }), null, 50);
  expect(only11.items.map((r) => r.key)).toEqual(["lead:1"]);

  // Union filter: WhatsApp (whole platform) + Zalo account 11
  const unionPage = pageInbox(rows, q, null, 50);
  expect(unionPage.items.map((r) => r.key)).toEqual(["lead:1", "lead:3"]);

  // B2 parity: inboxCounts() keeps exact { unread, waiting, byChannel, present } shape matching rsale-rul-worker;
  // per-account unread counts live in the dedicated inboxAccountUnreadCounts() helper.
  const allCounts = inboxCounts(rows);
  expect(Object.keys(allCounts).sort()).toEqual(["byChannel", "present", "unread", "waiting"]);
  expect(inboxAccountUnreadCounts(rows)).toEqual({ 11: 1, 12: 1, 21: 1 });
  const narrowedCounts = inboxCounts(rows, null, undefined, [11]);
  expect(narrowedCounts.unread).toBe(1);
  expect(Object.keys(narrowedCounts).sort()).toEqual(["byChannel", "present", "unread", "waiting"]);
  expect(inboxAccountUnreadCounts(rows, null, undefined, [11])).toEqual({ 11: 1 });
});

test("RS #570 unit (B3): refreshAccountHealth parses real rsale-daemon { poolMax, activeCount, ephemeralCount, accounts } & backoffUntilMs", async () => {
  resetAccountsStoreForTests();
  const baseAcc: ManagedAccount = {
    id: 11,
    channel: "zalo",
    providerAccountKey: "zalo_personal",
    displayName: "Minh Cá Nhân",
    label: "Cá nhân",
    colorTag: "blue",
    isDefault: true,
    enabled: true,
    pausedAt: null,
    proxyUrl: null,
    ratePolicyJson: '{"dailyCap":50}',
    healthJson: "{}",
    connectionStatus: "connected",
    workerRunning: true,
    workerPid: 1101,
    todayOutbound: 5,
    todayColdOutbound: 0,
    todayFailed: 0,
    status: "running",
  };
  let healthReply: Record<string, unknown> = {
    poolMax: 32,
    activeCount: 1,
    ephemeralCount: 0,
    accounts: [
      {
        ...baseAcc,
        channelAccountId: 11,
        state: "running",
        pid: 4321,
        restartCount: 2,
        backoffUntilMs: 1766451234000,
        todayOutbound: 27,
        todayColdOutbound: 4,
        todayFailed: 1,
        lastSentAt: "2026-12-23T01:20:00Z",
      },
    ],
  };

  resetRoute();
  setRouteAllForTests(true);
  registerRulPort({
    async call(module, command) {
      const k = `${module}.${command}`;
      if (k === "Accounts.list") return [baseAcc];
      if (k === "Accounts.health") return healthReply;
      return null;
    },
  });

  await loadManagedAccounts();
  const loaded = await refreshAccountHealth();
  expect(loaded).toHaveLength(1);
  expect(loaded[0].channelAccountId).toBe(11);
  expect(loaded[0].todayOutbound).toBe(27);
  expect(loaded[0].backoffUntilMs).toBe(1766451234000);
  expect(loaded[0].backoffMs).toBe(1766451234000);
  expect(accountHealthById()[11]?.todayOutbound).toBe(27);
  expect(accountHealthById()[11]?.backoffUntilMs).toBe(1766451234000);
  expect(managedAccounts()[0]?.todayOutbound).toBe(27);

  // Also verify normalizeHealthItem accepts snake_case & legacy backoffMs fallback
  const snake = normalizeHealthItem({ id: 12, channel: "zalo", backoff_until_ms: 99999, today_outbound: 9 });
  expect(snake?.backoffUntilMs).toBe(99999);
  expect(snake?.todayOutbound).toBe(9);

  // Fallback for legacy `{ items: [...] }` shape still works
  healthReply = {
    activeWorkers: 1,
    ephemeralLogins: 0,
    items: [{ ...baseAcc, channelAccountId: 11, backoffMs: 5000, todayOutbound: 31 }],
  };
  const legacy = await refreshAccountHealth(11);
  expect(legacy[0]?.todayOutbound).toBe(31);
  expect(legacy[0]?.backoffUntilMs).toBe(5000);
  expect(managedAccounts()[0]?.todayOutbound).toBe(31);
  resetRoute();
});

// =============================================================================
// 3. Pure Unit Tests: Sticky-Reply Guard, Header Per-Account Filter & Row Pill
// =============================================================================

test("RS #570 unit: Sticky-Reply Guard, multi-account header targets & Progressive Disclosure row pill", () => {
  const accMap = new Map([
    [11, { id: 11, channel: "zalo", label: "Cá nhân", displayName: "Minh", colorTag: "blue" }],
    [12, { id: 12, channel: "zalo", label: "Sales 01", displayName: "Sales Team", colorTag: "emerald" }],
    [21, { id: 21, channel: "whatsapp", label: "WA VN", displayName: "+8490", colorTag: "amber" }],
  ]);

  const targets: InboxReplyTarget[] = [
    {
      conversationId: 501,
      channelAccountId: 11,
      channel: "zalo",
      accountDisplayName: "Minh",
      conversationKind: "direct",
      lastInboundAt: "2026-12-23T01:10:00Z",
      lastMessageAt: "2026-12-23T01:10:00Z",
      messageCount: 24,
    },
    {
      conversationId: 502,
      channelAccountId: 12,
      channel: "zalo",
      accountDisplayName: "Sales Team",
      conversationKind: "direct",
      lastInboundAt: "2026-12-23T00:40:00Z",
      lastMessageAt: "2026-12-23T00:40:00Z",
      messageCount: 6,
    },
  ];

  // Sticky-Reply Guard picks newest lastInboundAt (501) by default
  expect(resolveLatestInboundTarget(targets)?.conversationId).toBe(501);
  expect(resolveComposerTargetForActiveKeys(targets, null, [])?.conversationId).toBe(501);

  // No warning while locked on inbound target (501)
  expect(evaluateStickyReplyMismatch(targets, 501, accMap).mismatch).toBe(false);

  // Warning triggers when user switches to 502 (Sales 01)
  const warn = evaluateStickyReplyMismatch(targets, 502, accMap);
  expect(warn.mismatch).toBe(true);
  expect(warn.warningText).toBe("Khách vừa nhắn vào Zalo · Cá nhân — bạn đang gửi từ Zalo · Sales 01");
  expect(warn.inboundTarget?.conversationId).toBe(501);

  // Header per-account target pills for same-platform multi-account Lead
  const leadItem: InboxItem = {
    key: "lead:90",
    kind: "customer",
    leadId: 90,
    title: "Anh Khoa",
    lastMessagePreview: "Gửi giúp anh báo giá",
    lastMessageAt: "2026-12-23T01:10:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 30, unreadCount: 0 }],
    replyTargets: targets,
  };
  expect(canFilterConversationTargets(leadItem)).toBe(true);
  const opts = resolveTargetFilterOptions(leadItem, accMap);
  expect(opts.map((o) => [o.key, o.label, o.messageCount])).toEqual([
    ["conv:501", "Zalo · Cá nhân", 24],
    ["conv:502", "Zalo · Sales 01", 6],
  ]);

  const msgs: TimelineMessage[] = [
    { id: 1, conversationId: 501, channel: "zalo", direction: "inbound", textContent: "From Cá nhân", occurredAt: "2026-12-23T01:00:00Z", status: "received" },
    { id: 2, conversationId: 502, channel: "zalo", direction: "inbound", textContent: "From Sales 01", occurredAt: "2026-12-23T01:05:00Z", status: "received" },
  ];
  expect(filterMessagesByTargetKeys(msgs, leadItem, ["conv:502"], accMap).map((m) => m.id)).toEqual([2]);

  // Progressive Disclosure on Inbox <List> row: pill appears ONLY when channel has >= 2 accounts
  expect(resolveInboxRowAccountPill(leadItem, accMap, { zalo: 1, whatsapp: 1 })).toBe(null);
  const pill = resolveInboxRowAccountPill(leadItem, accMap, { zalo: 2, whatsapp: 1 });
  expect(pill).toEqual({ accountId: 11, nickname: "Cá nhân", colorTag: "blue" });
});

// =============================================================================
// 4. Headless NSH UI Test: Unified Accounts Hub (Pause/Resume, Meta, Default, Safety, Menu)
// =============================================================================

test("RS #570 UI: Unified Accounts Hub — tabs, +Menu, Pause/Resume, Check, Rename/Color, SetDefault, Safety & Remove", async () => {
  resetAccountsStoreForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  let accounts: ManagedAccount[] = [
    makeManaged({
      id: 11,
      channel: "zalo",
      providerAccountKey: "zalo_sales_01",
      displayName: "Nguyễn Văn A",
      label: "Sales 01",
      colorTag: "blue",
      isDefault: true,
      proxyUrl: "socks5://***@sg.proxy.test:1080",
      ratePolicyJson: '{"dailyCap":50}',
      todayOutbound: 18,
      status: "running",
      workerRunning: true,
    }),
    makeManaged({
      id: 12,
      channel: "zalo",
      providerAccountKey: "zalo_cskh",
      displayName: "Trần Thị B",
      label: "CSKH 02",
      colorTag: "emerald",
      isDefault: false,
      todayOutbound: 4,
      status: "running",
      workerRunning: true,
    }),
    makeManaged({
      id: 21,
      channel: "whatsapp",
      providerAccountKey: "wa_84901",
      displayName: "WA Chính",
      label: "WA Chính",
      colorTag: "amber",
      isDefault: true,
      todayOutbound: 12,
      status: "running",
      workerRunning: true,
    }),
  ];

  const metaUpdates: Array<Record<string, unknown>> = [];
  const pausedIds: number[] = [];
  const resumedIds: number[] = [];
  const defaultIds: number[] = [];
  const healthCalls: Array<Record<string, unknown>> = [];

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => accounts.map((a) => ({ ...a })),
      "Accounts.health": (opts: unknown) => {
        healthCalls.push((opts ?? {}) as Record<string, unknown>);
        return {
          poolMax: 32,
          activeCount: accounts.filter((a) => a.workerRunning).length,
          ephemeralCount: 0,
          accounts: accounts.map((a) => ({
            ...a,
            channelAccountId: a.id,
            state: a.status,
            pid: a.workerPid,
            restartCount: 0,
            backoffUntilMs: 0,
            lastSentAt: null,
          })),
        };
      },
      "Accounts.updateMeta": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        metaUpdates.push(r);
        const id = Number(r.id);
        accounts = accounts.map((a) => {
          if (a.id !== id) return a;
          return {
            ...a,
            label: "label" in r ? (r.label as string | null) : a.label,
            colorTag: typeof r.colorTag === "string" ? (r.colorTag as ManagedAccount["colorTag"]) : a.colorTag,
            proxyUrl: "proxyUrl" in r ? (r.proxyUrl as string | null) : a.proxyUrl,
            ratePolicyJson: typeof r.ratePolicyJson === "string" ? r.ratePolicyJson : a.ratePolicyJson,
          };
        });
        return accounts.find((a) => a.id === id) ?? null;
      },
      "Accounts.setDefault": (req: unknown) => {
        const id = Number((req as { id?: number })?.id ?? req);
        defaultIds.push(id);
        const ch = accounts.find((a) => a.id === id)?.channel;
        accounts = accounts.map((a) => (a.channel === ch ? { ...a, isDefault: a.id === id } : a));
        return accounts.find((a) => a.id === id) ?? null;
      },
      "Accounts.pause": (req: unknown) => {
        const id = Number((req as { id?: number })?.id ?? req);
        pausedIds.push(id);
        accounts = accounts.map((a) =>
          a.id === id ? { ...a, pausedAt: "2026-12-23T01:20:00Z", status: "paused", workerRunning: false, connectionStatus: "paused" } : a,
        );
        return accounts.find((a) => a.id === id) ?? null;
      },
      "Accounts.resume": (req: unknown) => {
        const id = Number((req as { id?: number })?.id ?? req);
        resumedIds.push(id);
        accounts = accounts.map((a) =>
          a.id === id ? { ...a, pausedAt: null, status: "running", workerRunning: true, connectionStatus: "connected" } : a,
        );
        return accounts.find((a) => a.id === id) ?? null;
      },
      "Zalo.accounts": () => [
        { accountKey: "zalo_sales_01", displayName: "Nguyễn Văn A", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
        { accountKey: "zalo_cskh", displayName: "Trần Thị B", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
      ],
      "ConversationNetwork.whatsappAccounts": () => [
        { id: 21, provider_account_key: "wa_84901", display_name: "WA Chính", phone_number: "+84901000111" },
      ],
      "Conversations.directChatAccounts": () =>
        accounts.map((a) => ({ id: a.id, channel: a.channel, providerAccountKey: a.providerAccountKey, displayName: a.displayName, connectionStatus: a.connectionStatus })),
      "Facebook.accounts": () => [],
      "Templates.smtpAccounts": () => [],
    },
  });

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-accounts-hub");
  await app.waitFor("id:settings-tab-all");

  // Default tab is `Tất cả (3)` with unified AccountCards, [Mặc định] badge, quota & masked proxy
  await app.waitUntil(() => has(app, "Tất cả (3)"));
  await app.waitFor("id:account-default-badge-11");
  expect(has(app, "Hôm nay: 18/50 tin")).toBe(true);
  expect(has(app, "Proxy: socks5://***@sg.proxy.test:1080")).toBe(true);
  expect(app.shows("id:settings-wa-21")).toBe(true);

  // `+ Thêm tài khoản` menu on `Tất cả` tab shows all 5 platforms
  await app.press("id:settings-accounts-add");
  await app.waitFor("id:settings-add-menu-zalo");
  expect(app.shows("id:settings-add-menu-whatsapp")).toBe(true);
  expect(app.shows("id:settings-add-menu-telegram")).toBe(true);
  expect(app.shows("id:settings-add-menu-email")).toBe(true);
  expect(app.shows("id:settings-add-menu-facebook")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-add-menu-zalo", { state: "gone" });

  // Pause & Resume on account 12 (`CSKH 02`)
  await app.press("id:account-pause-12");
  await app.waitFor("id:account-resume-12");
  expect(pausedIds).toEqual([12]);
  expect(has(app, "Tạm dừng")).toBe(true);

  await app.press("id:account-resume-12");
  await app.waitFor("id:account-pause-12");
  expect(resumedIds).toEqual([12]);

  // `⋯ Menu` -> Edit nickname & color (6 semantic dots)
  await app.press("id:account-menu-12");
  await app.waitFor("id:account-menu-edit-meta-12");
  await app.press("id:account-menu-edit-meta-12");
  await app.waitFor("id:account-meta-modal");
  await app.clear("id:account-meta-label-input");
  await app.type("id:account-meta-label-input", "VIP Support");
  await app.press("id:account-meta-color-rose");
  await app.press("id:account-meta-save");
  await app.waitFor("id:account-meta-modal", { state: "gone" });
  expect(metaUpdates[0]).toEqual({ id: 12, label: "VIP Support", colorTag: "rose" });
  await app.waitUntil(() => has(app, "VIP Support"));

  // `⋯ Menu` -> Set as default moves [Mặc định] badge from 11 to 12
  await app.press("id:account-menu-12");
  await app.waitFor("id:account-menu-set-default-12");
  await app.press("id:account-menu-set-default-12");
  await app.waitFor("id:account-default-badge-12");
  expect(defaultIds).toEqual([12]);

  // `⋯ Menu` -> Safety settings (proxy + daily cap)
  await app.press("id:account-menu-11");
  await app.waitFor("id:account-menu-safety-11");
  await app.press("id:account-menu-safety-11");
  await app.waitFor("id:account-safety-modal");
  expect(app.shows("id:account-safety-current-proxy")).toBe(true);
  await app.clear("id:account-safety-daily-cap");
  await app.type("id:account-safety-daily-cap", "80");
  await app.press("id:account-safety-save");
  await app.waitFor("id:account-safety-modal", { state: "gone" });
  expect(JSON.parse(String(metaUpdates[1]?.ratePolicyJson))).toEqual({ dailyCap: 80 });
  await app.waitUntil(() => has(app, "Hôm nay: 18/80 tin"));

  // `⋯ Menu` -> Remove confirmation reminds 100% history preserved
  await app.press("id:account-menu-11");
  await app.waitFor("id:account-menu-remove-11");
  await app.press("id:account-menu-remove-11");
  await app.waitFor("id:settings-zalo-confirm-del");
  expect(has(app, "lịch sử hội thoại và khách hàng vẫn được giữ nguyên")).toBe(true);
  expect(has(app, "100%")).toBe(true);
  await app.keyboard.press("escape");
  expect(healthCalls.length).toBeGreaterThan(0);
});

// =============================================================================
// 5. Headless NSH UI Test: Inbox 2-Level Filter, Progressive Disclosure Pill,
//    Header Per-Account Filter, Sticky-Reply Guard & NewChatDialog Grouped Select
// =============================================================================

test("RS #570 UI: Inbox 2-level Popover, Progressive Disclosure pill, Header multi-account toggle, Sticky-Reply Guard & NewChatDialog Select", async () => {
  resetAccountsStoreForTests();
  resetInboxChannelsForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  const accounts: ManagedAccount[] = [
    makeManaged({ id: 11, channel: "zalo", label: "Cá nhân", displayName: "Minh", colorTag: "blue", isDefault: true, status: "running", workerRunning: true }),
    makeManaged({ id: 12, channel: "zalo", label: "Sales 01", displayName: "Sales Team", colorTag: "emerald", isDefault: false, status: "running", workerRunning: true }),
    makeManaged({ id: 21, channel: "whatsapp", label: "WA VN", displayName: "WA Chính", colorTag: "amber", isDefault: true, pausedAt: "2026-12-23T00:00:00Z", status: "paused", workerRunning: false, connectionStatus: "paused" }),
  ];

  const allInboxRows: InboxItem[] = [
    {
      key: "lead:900",
      kind: "customer",
      leadId: 900,
      title: "Anh Khoa Multi-Zalo",
      lastMessagePreview: "Nhắn vào nick Cá nhân",
      lastMessageAt: "2026-12-23T01:15:00Z",
      unreadCount: 2,
      channels: [{ channel: "zalo", messageCount: 30, unreadCount: 2, channelAccountId: 11 }],
      replyTargets: [
        { conversationId: 901, channelAccountId: 11, channel: "zalo", accountDisplayName: "Minh", conversationKind: "direct", lastInboundAt: "2026-12-23T01:15:00Z", lastMessageAt: "2026-12-23T01:15:00Z", messageCount: 24 },
        { conversationId: 902, channelAccountId: 12, channel: "zalo", accountDisplayName: "Sales Team", conversationKind: "direct", lastInboundAt: "2026-12-23T00:30:00Z", lastMessageAt: "2026-12-23T00:30:00Z", messageCount: 6 },
      ],
    },
    {
      key: "lead:901",
      kind: "customer",
      leadId: 901,
      title: "Chị Lan Sales 01",
      lastMessagePreview: "Hỏi giá gói Pro",
      lastMessageAt: "2026-12-23T01:10:00Z",
      unreadCount: 1,
      channels: [{ channel: "zalo", messageCount: 4, unreadCount: 1, channelAccountId: 12 }],
      replyTargets: [
        { conversationId: 903, channelAccountId: 12, channel: "zalo", accountDisplayName: "Sales Team", conversationKind: "direct", lastInboundAt: "2026-12-23T01:10:00Z", lastMessageAt: "2026-12-23T01:10:00Z", messageCount: 4 },
      ],
    },
    {
      key: "lead:902",
      kind: "customer",
      leadId: 902,
      title: "Khách WA 1 Nick",
      lastMessagePreview: "Hello from WA",
      lastMessageAt: "2026-12-23T01:05:00Z",
      unreadCount: 1,
      channels: [{ channel: "whatsapp", messageCount: 3, unreadCount: 1, channelAccountId: 21 }],
      replyTargets: [
        { conversationId: 904, channelAccountId: 21, channel: "whatsapp", accountDisplayName: "WA Chính", conversationKind: "direct", lastInboundAt: "2026-12-23T01:05:00Z", lastMessageAt: "2026-12-23T01:05:00Z", messageCount: 3 },
      ],
    },
    {
      key: "lead:903",
      kind: "customer",
      leadId: 903,
      title: "VIP 4 Đích Gửi",
      lastMessagePreview: "Tin mới nhất",
      lastMessageAt: "2026-12-23T01:00:00Z",
      unreadCount: 0,
      channels: [
        { channel: "zalo", messageCount: 4, unreadCount: 0 },
        { channel: "whatsapp", messageCount: 2, unreadCount: 0 },
        { channel: "telegram", messageCount: 1, unreadCount: 0 },
      ],
      replyTargets: [
        { conversationId: 911, channelAccountId: 11, channel: "zalo", accountDisplayName: "Minh", conversationKind: "direct", lastInboundAt: "2026-12-23T01:00:00Z" },
        { conversationId: 912, channelAccountId: 12, channel: "zalo", accountDisplayName: "Sales Team", conversationKind: "direct" },
        { conversationId: 913, channelAccountId: 21, channel: "whatsapp", accountDisplayName: "WA Chính", conversationKind: "direct" },
        { conversationId: 914, channelAccountId: 31, channel: "telegram", accountDisplayName: "TG Bot", conversationKind: "direct" },
      ],
    },
  ];

  const lead900Msgs: TimelineMessage[] = [
    { id: 7001, conversationId: 901, channel: "zalo", direction: "inbound", textContent: "Tin gửi vào Zalo Cá nhân", occurredAt: "2026-12-23T01:15:00Z", status: "received" },
    { id: 7002, conversationId: 902, channel: "zalo", direction: "inbound", textContent: "Tin gửi vào Zalo Sales 01", occurredAt: "2026-12-23T00:30:00Z", status: "received" },
  ];

  const startDirectCalls: Array<Record<string, unknown>> = [];

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => accounts,
      "Accounts.health": () => ({
        poolMax: 32,
        activeCount: 2,
        ephemeralCount: 0,
        accounts: accounts.map((a) => ({ ...a, channelAccountId: a.id, state: a.status, pid: a.workerPid, restartCount: 0, backoffUntilMs: 0, lastSentAt: null })),
      }),
      "Conversations.directChatAccounts": () =>
        accounts.map((a) => ({ id: a.id, channel: a.channel, displayName: a.displayName, connectionStatus: a.connectionStatus })),
      "Conversations.inboxPage": (rawQuery: unknown, cursor: unknown, limit: unknown) =>
        pageInbox(allInboxRows as unknown as InboxRow[], parseInboxQuery(rawQuery ?? {}), typeof cursor === "string" ? cursor : null, limit),
      "Conversations.inboxCounts": (readKey: unknown, chs: unknown, accIds: unknown) =>
        inboxCounts(
          allInboxRows as unknown as InboxRow[],
          typeof readKey === "string" ? readKey : null,
          Array.isArray(chs) ? chs : undefined,
          Array.isArray(accIds) ? accIds : undefined,
        ),
      "ConversationActions.contactTimeline": (leadId: unknown) => {
        if (Number(leadId) === 900) return { items: lead900Msgs, nextCursor: null };
        return { items: [], nextCursor: null };
      },
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
      "ConversationNetwork.startDirect": (req: unknown) => {
        startDirectCalls.push((req ?? {}) as Record<string, unknown>);
        return { conversationId: 999 };
      },
    },
  });

  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:900", { timeout: 8000 });
  await app.waitFor("id:inbox-account-pill-lead:900", { timeout: 6000 });

  // Progressive Disclosure on <List> rows: Zalo (2 accounts) shows pill; WhatsApp (1 account) stays clean with NO pill!
  expect(app.shows("id:inbox-account-pill-lead:900")).toBe(true);
  expect(app.shows("id:inbox-account-pill-lead:901")).toBe(true);
  expect(app.shows("id:inbox-account-pill-lead:902")).toBe(false);

  // 2-Level InboxChannelFilter Popover
  await app.press("id:inbox-channel-filter");
  await app.waitFor("id:inbox-channel-children-zalo");
  expect(app.shows("id:inbox-account-11")).toBe(true);
  expect(app.shows("id:inbox-account-12")).toBe(true);
  // WhatsApp has 1 account -> NO indented child section!
  expect(app.shows("id:inbox-channel-children-whatsapp")).toBe(false);

  // Tick child account 12 (`Sales 01`) -> narrows inbox to rows belonging to account 12
  await app.press("id:inbox-account-12");
  await app.waitFor("id:inbox-channel-zalo-mixed");
  await app.keyboard.press("escape");
  await app.waitFor("id:inbox-channel-chip");
  expect(has(app, "Zalo · Sales 01")).toBe(true);
  await app.waitUntil(() => app.shows("id:inbox-lead:901") && !app.shows("id:inbox-lead:902"));

  // Clear filter restores all 4 rows
  await app.press("id:inbox-channel-chip-clear");
  await app.waitFor("id:inbox-lead:902");

  // Open multi-Zalo Lead (`lead:900`) -> Header shows per-account toggles (`Zalo · Cá nhân` & `Zalo · Sales 01`)
  await app.press("id:inbox-lead:900");
  await app.waitFor("id:header-channel-filter-conv-901", { timeout: 6000 });
  expect(app.shows("id:header-channel-filter-conv-902")).toBe(true);
  await app.waitFor("id:msg-bubble-7001");
  expect(app.shows("id:msg-bubble-7002")).toBe(true);

  // Toggle off conv 901 -> timeline shows only conv 902 message
  await app.press("id:header-channel-filter-conv-901");
  await app.waitFor("id:msg-bubble-7001", { state: "gone" });
  expect(app.shows("id:msg-bubble-7002")).toBe(true);

  // Restore all in header
  await app.press("id:header-channel-filter-all");
  await app.waitFor("id:msg-bubble-7001");

  // Sticky-Reply Guard in ComposerBox: switch away from latest inbound (901) to 902 -> warning appears
  await app.press("id:composer-target-901");
  expect(app.shows("id:composer-sticky-warning")).toBe(false);
  await app.press("id:composer-target-902");
  await app.waitFor("id:composer-sticky-warning");
  expect(has(app, "Khách vừa nhắn vào Zalo · Cá nhân — bạn đang gửi từ Zalo · Sales 01")).toBe(true);
  // 1-click "Quay lại" reverts to 901 and clears warning
  await app.press("id:composer-sticky-revert");
  await app.waitFor("id:composer-sticky-warning", { state: "gone" });

  // Lead with 4 targets (`> 3`) collapses Composer selector into `<Select>`
  await app.press("id:inbox-lead:903");
  await app.waitFor("id:composer-target-select-trigger", { timeout: 6000 });

  // NewChatDialog: grouped `<Select>` auto-selects `isDefault === true` online account (id 11)
  await app.press("id:new-chat");
  await app.waitFor("id:newchat-account-select-trigger", { timeout: 6000 });
  expect(app.shows("id:newchat-offline")).toBe(false);

  // Open grouped Select, pick paused WhatsApp account (21) -> shows paused warning
  await app.press("id:newchat-account-select-trigger");
  await app.waitFor("id:newchat-account-21");
  await app.press("id:newchat-account-21");
  await app.waitFor("id:newchat-offline");
  expect(has(app, "Tài khoản này đang tạm dừng")).toBe(true);

  // Switch back to online default Zalo (11), fill and submit
  await app.press("id:newchat-account-select-trigger");
  await app.waitFor("id:newchat-account-11");
  await app.press("id:newchat-account-11");
  await app.waitFor("id:newchat-offline", { state: "gone" });
  await app.type("id:newchat-target", "0909123456");
  await app.type("id:newchat-message", "Chào anh/chị");
  await app.press("id:newchat-send");
  await app.waitUntil(() => startDirectCalls.length === 1, { timeout: 4000 });
  expect(startDirectCalls[0]?.channelAccountId).toBe(11);
});
