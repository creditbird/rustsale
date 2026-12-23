/**
 * RS #572 (Wave 4 Track 3: Anti-Ban Pro, Multi-Account Rotation & Email OAuth2 UI/UX — NSH v0.10.1 Pure TSX)
 * Unit + real headless NSH UI test suite (`nsh test --trace`).
 */
import { expect, test } from "nsh/test";
import { emitEvent } from "./harness/emitEvent";
import { eventually } from "./testing";
import { openTestApp, startTestCore } from "./test/testCore";
import { CoreError } from "./stores/coreError";
import { useDesktopDaemonCaller } from "./stores/daemon";
import {
  ACCOUNTS_BRIDGE_KEYS,
  EMAIL_BRIDGE_KEYS,
  engineHandlers,
} from "./stores/engineBridge";
import {
  formatCompactQuota,
  normalizeTestProxyResult,
  parseAccountHealth,
  parseRatePolicy,
  serializeRatePolicy,
} from "./stores/accounts";
import {
  emailAuthTypeLabel,
  extractOAuthNotConfigured,
  parseEmailOAuthStatusEvent,
} from "./stores/emailAccounts";
import {
  CHANNELS,
  buildPayload,
  mergeUnifiedRotation,
  newStep,
  parseUnifiedRotation,
} from "./stores/campaigns";
import { campaignHandlers } from "./stores/campaignsWorker";
import {
  emailCampaign,
  formatCircuitBreakerLine,
  parseCircuitBreakerEvent,
  zaloCampaign,
} from "./stores/campaign";
import { Campaigns, Leads, Templates } from "./stores/coreBridge";

const dir = `/tmp/rs-572-w4-ui-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

// =============================================================================
// 1. Pure Unit Tests: Health/Circuit Breaker, RatePolicy, Proxy Masking, OAuth2, Rotation, Bridge
// =============================================================================

test("RS #572 unit: parseAccountHealth, parseRatePolicy/serializeRatePolicy, proxy masking & circuit breaker formatting", () => {
  const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
  const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();

  const openHealth = parseAccountHealth(
    JSON.stringify({
      circuit_state: "open",
      reason_code: "FLOOD_WAIT",
      reason_vi: "Zalo tạm giới hạn gửi tin (FloodWait 30 phút)",
      cooldown_until: futureIso,
      tripped_at: "2026-12-23T01:00:00Z",
      consecutive_failures: 3,
    }),
  );
  expect(openHealth.circuitState).toBe("open");
  expect(openHealth.isCoolingDown).toBe(true);
  expect(openHealth.reasonCode).toBe("FLOOD_WAIT");
  expect(openHealth.reasonVi).toContain("FloodWait");
  expect(openHealth.consecutiveFailures).toBe(3);
  expect(openHealth.cooldownUntilTimeLabel).not.toBeNull();

  // Expired cooldown -> not cooling down anymore
  const expiredHealth = parseAccountHealth(
    JSON.stringify({ circuit_state: "open", cooldown_until: pastIso, reason_vi: "Cũ" }),
  );
  expect(expiredHealth.isCoolingDown).toBe(false);

  // Convenience fields fallback when healthJson is empty
  const convHealth = parseAccountHealth("{}", {
    circuitState: "open",
    cooldownUntil: futureIso,
    circuitReasonVi: "Lỗi 401 phiên hết hạn",
  });
  expect(convHealth.isCoolingDown).toBe(true);
  expect(convHealth.reasonVi).toBe("Lỗi 401 phiên hết hạn");

  // Malformed JSON never throws
  expect(parseAccountHealth("{broken").circuitState).toBe("closed");

  // RatePolicy camelCase + snake_case aliases including minDelaySecs / daily_limit / cold_daily_limit
  const parsedSnake = parseRatePolicy(
    JSON.stringify({
      daily_limit: 60,
      cold_daily_limit: 25,
      min_delay_secs: 12,
      quiet_hours_start: "22:00",
      quiet_hours_end: "07:30",
    }),
  );
  expect(parsedSnake).toEqual({
    dailyCap: 60,
    coldDailyCap: 25,
    minDelaySecs: 12,
    quietHoursStart: "22:00",
    quietHoursEnd: "07:30",
  });

  const mergedPolicy = serializeRatePolicy('{"keepKey":42,"daily_limit":10}', {
    dailyCap: 80,
    coldDailyCap: 30,
    minDelaySecs: 9,
    quietHoursStart: "21:30",
    quietHoursEnd: "07:00",
  });
  const parsedMerged = JSON.parse(mergedPolicy) as Record<string, unknown>;
  expect(parsedMerged.keepKey).toBe(42);
  expect(parseRatePolicy(mergedPolicy)).toEqual({
    dailyCap: 80,
    coldDailyCap: 30,
    minDelaySecs: 9,
    quietHoursStart: "21:30",
    quietHoursEnd: "07:00",
  });
  expect(formatCompactQuota(18, mergedPolicy)).toBe("18/80 tin");

  // Proxy result never leaks credentials
  const proxyRes = normalizeTestProxyResult({
    ok: false,
    latencyMs: 0,
    scheme: "socks5",
    maskedProxy: "socks5://alice:supersecret@10.0.0.5:1080",
    message: "Failed connecting via socks5://alice:supersecret@10.0.0.5:1080",
  });
  expect(proxyRes.maskedProxy).toBe("socks5://***@10.0.0.5:1080");
  expect(proxyRes.message).not.toContain("supersecret");
  expect(proxyRes.message).toContain("socks5://***@10.0.0.5:1080");

  // OAuth2 helpers
  const notCfg = extractOAuthNotConfigured(
    { code: "OAUTH_NOT_CONFIGURED", message: "OAUTH_NOT_CONFIGURED: Chưa đặt RSALE_GOOGLE_OAUTH_CLIENT_ID" },
    "google",
  );
  expect(notCfg?.envVar).toBe("RSALE_GOOGLE_OAUTH_CLIENT_ID");
  expect(notCfg?.message).toContain("RSALE_GOOGLE_OAUTH_CLIENT_ID");
  expect(emailAuthTypeLabel("oauth2_google")).toBe("OAuth2 Google");
  expect(emailAuthTypeLabel("oauth2_microsoft")).toBe("OAuth2 Microsoft 365");
  expect(emailAuthTypeLabel("app_password")).toBe("App Password");

  const oauthEv = parseEmailOAuthStatusEvent({
    attemptId: "att-1",
    provider: "oauth2_google",
    status: "success",
    channelAccountId: 88,
    email: "sales@creditbird.vn",
    message: "Thành công",
  });
  expect(oauthEv?.status).toBe("success");
  expect(oauthEv?.channelAccountId).toBe(88);

  // Unified campaign channels + rotation JSON merge preserving existing keys
  expect(CHANNELS.some((c) => c.id === "telegram")).toBe(true);
  const mergedSchedule = mergeUnifiedRotation('{"timezone":"Asia/Ho_Chi_Minh","window":"day"}', {
    strategy: "sticky",
    account_ids: { zalo: [10, 11], telegram: [22] },
  });
  const parsedSchedule = JSON.parse(mergedSchedule) as Record<string, unknown>;
  expect(parsedSchedule.timezone).toBe("Asia/Ho_Chi_Minh");
  expect(parsedSchedule.window).toBe("day");
  expect(parseUnifiedRotation(mergedSchedule)).toEqual({
    strategy: "sticky",
    account_ids: { zalo: [10, 11], telegram: [22] },
  });
  const built = buildPayload(
    "Chiến dịch đa kênh",
    "",
    [{ ...newStep(1), channel: "telegram", template_content: "Xin chào" }],
    {
      id: 9,
      name: "Old",
      description: null,
      channel_type: "omnichannel",
      status: "DRAFT",
      audience_filter_json: null,
      schedule_config_json: '{"keepMe":true}',
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
    },
    { strategy: "sticky", account_ids: { telegram: [22] } },
  );
  const builtSched = JSON.parse(built.campaign.schedule_config_json ?? "{}") as Record<string, unknown>;
  expect(builtSched.keepMe).toBe(true);
  expect(parseUnifiedRotation(built.campaign.schedule_config_json)).toEqual({
    strategy: "sticky",
    account_ids: { telegram: [22] },
  });

  // Circuit breaker event parsing & Vietnamese sentence
  const cbEv = parseCircuitBreakerEvent({
    channel: "zalo",
    channelAccountId: 5,
    accountLabel: "Zalo Sales 01",
    reasonCode: "RATE_LIMIT",
    reasonVi: "Chạm hạn mức 50 tin/ngày",
    cooldownUntil: futureIso,
    failoverAccountId: 6,
    campaignPaused: false,
    message: "",
  });
  expect(cbEv).not.toBeNull();
  expect(formatCircuitBreakerLine(cbEv!)).toContain("Zalo Sales 01");
  expect(formatCircuitBreakerLine(cbEv!)).toContain("#6");
});

test("RS #572 unit: engineBridge & campaignsWorker wire Wave 4 RPCs and rotation args cleanly", async () => {
  const daemonCalls: Array<{ target: string; op: string; args?: Record<string, unknown> }> = [];
  const utilCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const zaloCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];

  useDesktopDaemonCaller(async (target, op, args) => {
    daemonCalls.push({ target, op, args });
    return { ok: true };
  });
  try {
    expect(ACCOUNTS_BRIDGE_KEYS).toContain("Accounts.testProxy");
    expect(EMAIL_BRIDGE_KEYS).toContain("Email.startOAuth");
    expect(EMAIL_BRIDGE_KEYS).toContain("Email.cancelOAuth");

    const h = engineHandlers(undefined, {
      zaloCall: async (op, args) => {
        zaloCalls.push({ op, args });
        return { queued: 2, skipped: 0 };
      },
      utilCall: async (op, args) => {
        utilCalls.push({ op, args });
        return null;
      },
    });
    await h["Accounts.testProxy"]([{ id: 4, proxyUrl: "socks5://1.2.3.4:1080" }]);
    await h["Email.startOAuth"]([{ provider: "google", label: "Sales Gmail" }]);
    await h["Email.cancelOAuth"]([{ attemptId: "att-99" }]);
    await h["Campaigns.startZaloOutreach"]([["imei-1", "imei-2"], 7, [1, 2], true, 5, 30, 3, [10, 11], "sticky"]);
    await h["Campaigns.sendEmailOutreach"]([3, 9, [1, 2], [501, 502], "sticky"]);

    expect(daemonCalls.map((c) => `${c.target}:${c.op}`)).toEqual([
      "daemon:accounts.testProxy",
      "email:email.startOAuth",
      "email:email.cancelOAuth",
    ]);
    expect(zaloCalls[0]?.args).toMatchObject({
      imeis: ["imei-1", "imei-2"],
      accountIds: [10, 11],
      strategy: "sticky",
    });
    expect(utilCalls[0]?.args).toMatchObject({
      smtp_id: 3,
      template_id: 9,
      lead_ids: [1, 2],
      accountIds: [501, 502],
      strategy: "sticky",
    });

    // campaignsWorker forwards `rotation_strategy`
    const workerCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
    const ch = campaignHandlers({
      call: async (op, args) => {
        workerCalls.push({ op, args });
        return 42;
      },
    });
    await ch["Campaigns.createWhatsappCampaign"]([
      { name: "WA Rot", assigned_account_ids: [1, 2], rotation_strategy: "sticky" },
    ]);
    expect(workerCalls[0]?.args).toMatchObject({
      name: "WA Rot",
      assigned_account_ids: [1, 2],
      rotation_strategy: "sticky",
    });
  } finally {
    useDesktopDaemonCaller(null);
  }
});

// =============================================================================
// 2. Headless UI: AccountCard (quota + Circuit Breaker) & AccountSafetyModal + testProxy
// =============================================================================

test("RS #572 UI: AccountCard shows quota + Circuit Breaker badge; AccountSafetyModal tests proxy without leaking secret & saves full policy", async () => {
  await startTestCore(dir);
  const futureIso = new Date(Date.now() + 45 * 60_000).toISOString();
  const proxyTests: unknown[] = [];
  const metaUpdates: unknown[] = [];

  const mockAcc = {
    id: 701,
    channel: "zalo",
    providerAccountKey: "zalo-safety-1",
    displayName: "Nguyễn Sales",
    label: "Zalo Sales 01",
    colorTag: "blue",
    isDefault: true,
    enabled: true,
    pausedAt: null,
    proxyUrl: "socks5://***@sg-proxy.local:1080",
    ratePolicyJson: JSON.stringify({
      dailyCap: 50,
      coldDailyCap: 20,
      minDelaySecs: 6,
      quietHoursStart: "22:00",
      quietHoursEnd: "07:00",
    }),
    healthJson: JSON.stringify({
      circuit_state: "open",
      reason_code: "ZALO_RATE_LIMIT",
      reason_vi: "Zalo tạm giới hạn tần suất (lỗi 122)",
      cooldown_until: futureIso,
      consecutive_failures: 2,
    }),
    circuitState: "open",
    cooldownUntil: futureIso,
    circuitReasonVi: "Zalo tạm giới hạn tần suất (lỗi 122)",
    connectionStatus: "connected",
    workerRunning: true,
    workerPid: 4321,
    todayOutbound: 18,
    todayColdOutbound: 5,
    todayFailed: 1,
    status: "running",
  };

  const app = await openTestApp({
    overrides: {
      "Accounts.list": () => [mockAcc],
      "Accounts.health": () => ({ poolMax: 32, activeCount: 1, ephemeralCount: 0, accounts: [mockAcc] }),
      "Zalo.accounts": () => [
        {
          accountKey: "zalo-safety-1",
          displayName: "Nguyễn Sales",
          avatar: null,
          authStatus: "valid",
          authCheckedAt: null,
          authError: null,
          runtimeStatus: "connected",
          lastConnectedAt: "2026-12-23T01:00:00Z",
          lastError: null,
        },
      ],
      "Accounts.testProxy": (args: Record<string, unknown>) => {
        proxyTests.push(args);
        return {
          ok: true,
          latencyMs: 37,
          scheme: "socks5",
          maskedProxy: "socks5://***@sg2.proxy.vn:1080",
          message: "Kết nối proxy socks5://***@sg2.proxy.vn:1080 thành công (37 ms).",
        };
      },
      "Accounts.updateMeta": (args: Record<string, unknown>) => {
        metaUpdates.push(args);
        return { ...mockAcc, ...args };
      },
    },
  });
  await app.setViewport(1280, 900);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-zalo-zalo-safety-1");

  // AccountCard renders today's quota badge & Circuit Breaker cooldown badge
  await app.waitFor("id:account-quota-701");
  expect(has(app, "18/50 tin")).toBe(true);
  await app.waitFor("id:account-circuit-badge-701");
  expect(has(app, "Tạm nghỉ chống chặn")).toBe(true);

  // Clicking the Circuit Breaker badge opens AccountSafetyModal directly
  await app.press("id:account-circuit-badge-701");
  await app.waitFor("id:account-safety-modal");
  expect(has(app, "Trạng thái an toàn hôm nay")).toBe(true);
  expect(has(app, "18/50 tin")).toBe(true);
  expect(has(app, "5/20 tin lạnh")).toBe(true);
  expect(has(app, "Zalo tạm giới hạn tần suất (lỗi 122)")).toBe(true);

  // Enter proxy URL with credentials & click "Kiểm tra proxy" -> latency shown, secret never echoed in result
  await app.type("id:account-safety-proxy-input", "socks5://admin:TopSecret99@sg2.proxy.vn:1080");
  await app.press("id:account-safety-test-proxy");
  await app.waitFor("id:account-safety-proxy-result");
  expect(proxyTests).toHaveLength(1);
  expect(has(app, "37 ms")).toBe(true);
  const resultTexts = app.texts().filter((t) => t.includes("37 ms"));
  expect(resultTexts.some((t) => t.includes("TopSecret99"))).toBe(false);

  // Update minDelaySecs & quiet hours -> Save
  await app.clear("id:account-safety-min-delay");
  await app.type("id:account-safety-min-delay", "12");
  await app.clear("id:account-safety-quiet-start");
  await app.type("id:account-safety-quiet-start", "21:30");
  await app.clear("id:account-safety-quiet-end");
  await app.type("id:account-safety-quiet-end", "07:30");
  await app.press("id:account-safety-save");
  await eventually(async () => metaUpdates.length === 1);

  const saved = metaUpdates[0] as { id: number; proxyUrl: string; ratePolicyJson: string };
  expect(saved.id).toBe(701);
  expect(saved.proxyUrl).toBe("socks5://admin:TopSecret99@sg2.proxy.vn:1080");
  const savedPolicy = parseRatePolicy(saved.ratePolicyJson);
  expect(savedPolicy.dailyCap).toBe(50);
  expect(savedPolicy.coldDailyCap).toBe(20);
  expect(savedPolicy.minDelaySecs).toBe(12);
  expect(savedPolicy.quietHoursStart).toBe("21:30");
  expect(savedPolicy.quietHoursEnd).toBe("07:30");
});

// =============================================================================
// 3. Headless UI: AccountsHub Email OAuth2 (happy path, cancel, OAUTH_NOT_CONFIGURED fallback)
// =============================================================================

test("RS #572 UI: AccountsHub Email Modal OAuth2 happy path, cancel, and OAUTH_NOT_CONFIGURED fallback to App Password", async () => {
  await startTestCore(dir);
  const startCalls: unknown[] = [];
  const cancelCalls: unknown[] = [];
  let mode: "ok" | "not_configured" = "not_configured";
  const eventQueue: Array<{ name: string; payload: unknown }> = [];
  const emailListData: unknown[] = [];

  const app = await openTestApp({
    entry: "./harness/EventApp.tsx",
    overrides: {
      "Email.list": () => [...emailListData],
      "Email.startOAuth": (args: Record<string, unknown>) => {
        startCalls.push(args);
        if (mode === "not_configured") {
          throw new CoreError(
            "OAUTH_NOT_CONFIGURED",
            "Chưa cấu hình RSALE_GOOGLE_OAUTH_CLIENT_ID hoặc email-oauth.json cho Google OAuth2.",
          );
        }
        return {
          attemptId: `oauth-attempt-${startCalls.length}`,
          provider: args.provider === "microsoft" ? "oauth2_microsoft" : "oauth2_google",
          authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo",
          redirectUri: "http://127.0.0.1:43111/oauth2/callback",
          expiresInSecs: 180,
        };
      },
      "Email.cancelOAuth": (args: Record<string, unknown>) => {
        cancelCalls.push(args);
        return { cancelled: true };
      },
      "Test.customEvent": () => eventQueue.shift() ?? null,
    },
  });
  await app.setViewport(1280, 900);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-email");
  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-add");
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-email-oauth-google");
  await app.waitFor("id:settings-email-oauth-microsoft");

  // Case A: OAUTH_NOT_CONFIGURED -> friendly Vietnamese notice + 1-tap fallback to App Password (fills Gmail preset)
  await app.press("id:settings-email-oauth-google");
  await app.waitFor("id:settings-email-oauth-not-configured");
  expect(has(app, "RSALE_GOOGLE_OAUTH_CLIENT_ID")).toBe(true);
  expect(has(app, "email-oauth.json")).toBe(true);
  await app.press("id:settings-email-oauth-fallback-app-password");
  await app.waitUntil(() => !app.shows("id:settings-email-oauth-not-configured"));
  expect(has(app, "App Password")).toBe(true);

  // Case B: Microsoft 365 OAuth2 start -> waiting state -> Cancel button calls Email.cancelOAuth
  mode = "ok";
  await app.press("id:settings-email-oauth-microsoft");
  await app.waitFor("id:settings-email-oauth-waiting");
  expect(has(app, "Đang chờ xác nhận trong trình duyệt…")).toBe(true);
  await app.press("id:settings-email-oauth-cancel");
  await eventually(async () => cancelCalls.length === 1);
  expect(cancelCalls[0]).toEqual({ attemptId: "oauth-attempt-2" });
  await app.waitUntil(() => !app.shows("id:settings-email-oauth-waiting"));

  // Case C: Google OAuth2 happy path -> receives email-oauth-status success -> closes modal & reloads list
  await app.press("id:settings-email-oauth-google");
  await app.waitFor("id:settings-email-oauth-waiting");
  emailListData.push({
    id: 901,
    channelAccountId: 901,
    legacySmtpServerId: null,
    name: "Google Workspace Sales",
    label: "Sales Gmail",
    colorTag: "blue",
    isDefault: true,
    enabled: true,
    pausedAt: null,
    authType: "oauth2_google",
    fromEmail: "sales@creditbird.vn",
    fromName: "CreditBird Sales",
    smtpHost: "smtp.gmail.com",
    smtpPort: 587,
    smtpSecurity: "STARTTLS",
    smtpUsername: "sales@creditbird.vn",
    imapEnabled: true,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecurity: "TLS",
    imapUsername: "sales@creditbird.vn",
    syncFolders: ["INBOX"],
    signatureText: "",
    hasPassword: true,
    connectionStatus: "connected",
    lastError: null,
    lastUidValidity: null,
    lastUid: 0,
  });
  eventQueue.push({
    name: "email-oauth-status",
    payload: {
      attemptId: "oauth-attempt-3",
      provider: "oauth2_google",
      status: "success",
      channelAccountId: 901,
      email: "sales@creditbird.vn",
      message: "Kết nối Google OAuth2 thành công (sales@creditbird.vn)",
    },
  });
  await emitEvent(app, "custom-event");
  await app.waitUntil(() => !app.shows("id:settings-email-modal"));
  await app.waitFor("id:settings-smtp-901");
  expect(has(app, "OAuth2 Google")).toBe(true);
  expect(has(app, "sales@creditbird.vn")).toBe(true);
});

// =============================================================================
// 4. Headless UI: MultiAccountSelector + all 4 Outreach/Campaign screens + Circuit Breaker logs
// =============================================================================

test("RS #572 UI: MultiAccountSelector & Circuit Breaker rendering across Zalo, WhatsApp, Email & Unified Campaign screens", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const futureIso = new Date(Date.now() + 20 * 60_000).toISOString();

  const zaloTplId = (await Campaigns.createOutreachTemplate(`Mẫu W4Z ${stamp}`, "Chào [name]", null)) as number;
  const emailTplId = (await Templates.createEmailTemplate(
    `Mẫu W4E ${stamp}`,
    "Chào {{name}}",
    "Nội dung gửi đa tài khoản",
  )) as number;
  const leadId = (await Leads.add({
    name: `Lead W4 ${stamp}`,
    phone: "0901234567",
    email: `lead-w4-${stamp}@example.vn`,
    status: "New",
  })) as number;

  const zaloRunCalls: unknown[][] = [];
  const emailRunCalls: unknown[][] = [];
  const waCreateCalls: unknown[] = [];
  const unifiedSaveCalls: unknown[][] = [];
  const eventQueue: Array<{ name: string; payload: unknown }> = [];

  const managedList = [
    {
      id: 101,
      channel: "zalo",
      providerAccountKey: "z-key-1",
      displayName: "Zalo 1",
      label: "Zalo Sales 01",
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
      todayOutbound: 12,
      todayColdOutbound: 4,
      todayFailed: 0,
      status: "running",
    },
    {
      id: 102,
      channel: "zalo",
      providerAccountKey: "z-key-2",
      displayName: "Zalo 2",
      label: "Zalo Sales 02",
      colorTag: "emerald",
      isDefault: false,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":50}',
      healthJson: JSON.stringify({
        circuit_state: "open",
        reason_code: "FLOOD_WAIT",
        reason_vi: "Zalo tạm nghỉ 20 phút do giới hạn tần suất",
        cooldown_until: futureIso,
      }),
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 1102,
      todayOutbound: 49,
      todayColdOutbound: 20,
      todayFailed: 2,
      status: "running",
    },
    {
      id: 201,
      channel: "whatsapp",
      providerAccountKey: "wa-key-1",
      displayName: "WA 1",
      label: "WA Sales VN",
      colorTag: "emerald",
      isDefault: true,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":80}',
      healthJson: "{}",
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 1201,
      todayOutbound: 22,
      todayColdOutbound: 6,
      todayFailed: 0,
      status: "running",
    },
    {
      id: 202,
      channel: "whatsapp",
      providerAccountKey: "wa-key-2",
      displayName: "WA 2",
      label: "WA Global UAE",
      colorTag: "amber",
      isDefault: false,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":80}',
      healthJson: JSON.stringify({
        circuit_state: "open",
        reason_code: "WA_COOLDOWN",
        reason_vi: "WhatsApp đang nghỉ chống chặn",
        cooldown_until: futureIso,
      }),
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 1202,
      todayOutbound: 70,
      todayColdOutbound: 15,
      todayFailed: 1,
      status: "running",
    },
    {
      id: 301,
      channel: "email",
      providerAccountKey: "email:sales1@creditbird.vn",
      displayName: "Email 1",
      label: "Gmail Sales 1",
      colorTag: "blue",
      isDefault: true,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":100}',
      healthJson: "{}",
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 0,
      todayOutbound: 15,
      todayColdOutbound: 5,
      todayFailed: 0,
      status: "running",
    },
    {
      id: 302,
      channel: "email",
      providerAccountKey: "email:sales2@creditbird.vn",
      displayName: "Email 2",
      label: "M365 Sales 2",
      colorTag: "violet",
      isDefault: false,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":100}',
      healthJson: "{}",
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 0,
      todayOutbound: 31,
      todayColdOutbound: 10,
      todayFailed: 0,
      status: "running",
    },
    {
      id: 401,
      channel: "telegram",
      providerAccountKey: "tg-401",
      displayName: "TG Bot Sales",
      label: "Telegram CSKH",
      colorTag: "cyan",
      isDefault: true,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: '{"dailyCap":60}',
      healthJson: "{}",
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 1401,
      todayOutbound: 9,
      todayColdOutbound: 2,
      todayFailed: 0,
      status: "running",
    },
  ];

  const app = await openTestApp({
    overrides: {
      "Accounts.list": (opts?: { channel?: string }) =>
        opts?.channel ? managedList.filter((a) => a.channel === opts.channel) : managedList,
      "Zalo.accounts": () => [
        { accountKey: "z-key-1", displayName: "Zalo 1", authStatus: "valid", runtimeStatus: "connected", lastError: null },
        { accountKey: "z-key-2", displayName: "Zalo 2", authStatus: "valid", runtimeStatus: "connected", lastError: null },
      ],
      "ConversationNetwork.whatsappAccounts": () => [
        { id: 201, provider_account_key: "wa-key-1", display_name: "WA 1", phone_number: "+84901111111" },
        { id: 202, provider_account_key: "wa-key-2", display_name: "WA 2", phone_number: "+971501111111" },
      ],
      "Campaigns.whatsappCampaigns": () => [
        {
          id: 88,
          name: `WA Paused ${stamp}`,
          template_id: null,
          status: "paused",
          total_recipients: 10,
          sent_count: 4,
          delivered_count: 4,
          read_count: 2,
          failed_count: 1,
          skipped_count: 0,
          assigned_account_ids: [201, 202],
          rotation_strategy: "sticky",
          pause_reason: "Tất cả tài khoản WhatsApp đều đang cooldown chống chặn.",
          rate_limit_min_delay_secs: 8,
          rate_limit_max_delay_secs: 20,
          burst_limit_per_batch: 25,
          burst_pause_secs: 60,
          quiet_hours_enabled: false,
          quiet_hours_start: "22:00",
          quiet_hours_end: "07:30",
          timezone: "Asia/Ho_Chi_Minh",
          last_heartbeat_at: null,
          started_at: null,
          completed_at: null,
          created_at: "2026-12-23T01:00:00Z",
          updated_at: "2026-12-23T01:05:00Z",
        },
      ],
      "Email.list": () => [
        {
          id: 301,
          channelAccountId: 301,
          legacySmtpServerId: 31,
          name: "Gmail Sales 1",
          label: "Gmail Sales 1",
          colorTag: "blue",
          isDefault: true,
          enabled: true,
          pausedAt: null,
          authType: "oauth2_google",
          fromEmail: "sales1@creditbird.vn",
          fromName: "Sales 1",
          smtpHost: "smtp.gmail.com",
          smtpPort: 587,
          smtpSecurity: "STARTTLS",
          smtpUsername: "sales1@creditbird.vn",
          imapEnabled: true,
          imapHost: "imap.gmail.com",
          imapPort: 993,
          imapSecurity: "TLS",
          imapUsername: "sales1@creditbird.vn",
          syncFolders: ["INBOX"],
          signatureText: "",
          hasPassword: true,
          connectionStatus: "connected",
          lastError: null,
          lastUidValidity: null,
          lastUid: 0,
        },
        {
          id: 302,
          channelAccountId: 302,
          legacySmtpServerId: 32,
          name: "M365 Sales 2",
          label: "M365 Sales 2",
          colorTag: "violet",
          isDefault: false,
          enabled: true,
          pausedAt: null,
          authType: "app_password",
          fromEmail: "sales2@creditbird.vn",
          fromName: "Sales 2",
          smtpHost: "smtp.office365.com",
          smtpPort: 587,
          smtpSecurity: "STARTTLS",
          smtpUsername: "sales2@creditbird.vn",
          imapEnabled: false,
          imapHost: "",
          imapPort: 993,
          imapSecurity: "TLS",
          imapUsername: "",
          syncFolders: ["INBOX"],
          signatureText: "",
          hasPassword: true,
          connectionStatus: "connected",
          lastError: null,
          lastUidValidity: null,
          lastUid: 0,
        },
      ],
      "Campaigns.startZaloOutreach": (...args: unknown[]) => {
        zaloRunCalls.push(args);
        return { queued: 1, skipped: 0, skipped_leads: [] };
      },
      "Campaigns.sendEmailOutreach": (...args: unknown[]) => {
        emailRunCalls.push(args);
        return null;
      },
      "Campaigns.createWhatsappCampaign": (req: Record<string, unknown>) => {
        waCreateCalls.push(req);
        return 89;
      },
      "Campaigns.populateWhatsappCampaignRecipients": () => 1,
      "Campaigns.saveUnifiedCampaign": (...args: unknown[]) => {
        unifiedSaveCalls.push(args);
        return 77;
      },
    },
  });
  await app.setViewport(1280, 900);

  // ---- Screen 1: Zalo Outreach ----
  await app.press("id:nav-outreach");
  await app.waitFor("id:zalo-account-z-key-1");
  await app.waitFor("id:zalo-account-z-key-2");
  expect(has(app, "12/50 tin")).toBe(true);
  expect(has(app, "Cooldown chống chặn")).toBe(true);
  await app.press("id:zalo-account-z-key-2"); // select second Zalo account
  await app.press("id:zalo-multi-strategy-sticky");
  await app.type("id:zalo-search", `Lead W4 ${stamp}`);
  await app.waitUntil(() => has(app, "Đã chọn 1 / 1 lead"));
  await app.press(`id:zalo-tpl-${zaloTplId}`);
  await app.press("id:zalo-run");
  await eventually(async () => zaloRunCalls.length === 1);
  expect(zaloRunCalls[0][0]).toEqual(["z-key-1", "z-key-2"]);
  expect(zaloRunCalls[0][7]).toEqual([101, 102]);
  expect(zaloRunCalls[0][8]).toBe("sticky");
  zaloCampaign.abort();

  // ---- Screen 2: WhatsApp Outreach ----
  await app.press("id:nav-whatsapp_outreach");
  await app.waitFor("id:wa-campaign-88");
  await app.waitFor("id:wa-strategy-badge-88");
  await app.waitFor("id:wa-pause-reason-88");
  expect(has(app, "Tất cả tài khoản WhatsApp đều đang cooldown chống chặn.")).toBe(true);

  await app.press("id:wa-new");
  await app.waitFor("id:wa-account-201");
  await app.waitFor("id:wa-account-202");
  expect(has(app, "22/80 tin")).toBe(true);
  expect(has(app, "Cooldown chống chặn")).toBe(true);
  await app.press("id:wa-account-202");
  await app.press("id:wa-multi-strategy-sticky");
  await app.type("id:wa-name", `WA Multi ${stamp}`);
  await app.press("id:wa-mode-manual");
  await app.type("id:wa-manual", "0901234567");
  await app.press("id:wa-create-submit");
  await eventually(async () => waCreateCalls.length === 1);
  expect(waCreateCalls[0]).toMatchObject({
    name: `WA Multi ${stamp}`,
    assigned_account_ids: [201, 202],
    rotation_strategy: "sticky",
  });

  // ---- Screen 3: Email Outreach ----
  await app.press("id:nav-email_outreach");
  await app.waitFor("id:email-smtp-31");
  await app.waitFor("id:email-smtp-32");
  expect(has(app, "OAuth2 Google")).toBe(true);
  expect(has(app, "App Password")).toBe(true);
  expect(has(app, "15/100 tin")).toBe(true);
  await app.press("id:email-smtp-32"); // select second email account
  await app.press("id:email-multi-strategy-sticky");
  await app.press(`id:email-tpl-${emailTplId}`);
  await app.type("id:email-search", `Lead W4 ${stamp}`);
  await app.waitUntil(() => has(app, "Đã chọn 1 / 1 lead"));
  await app.press("id:email-run");
  await eventually(async () => emailRunCalls.length === 1);
  expect(emailRunCalls[0]).toEqual([31, emailTplId, [leadId], [301, 302], "sticky"]);
  emailCampaign.abort();

  // ---- Screen 4: Unified Campaign Center ----
  await app.press("id:nav-campaign_center");
  await app.waitFor("id:cc-new");
  await app.press("id:cc-new");
  await app.waitFor("id:cc-name");
  await app.type("id:cc-name", `Unified W4 ${stamp}`);
  await app.type("id:cc-step-1-content", "Xin chào {{name}} trên Zalo");
  await app.press("id:cc-add-step");
  await app.waitFor("id:cc-step-2-ch-telegram");
  await app.press("id:cc-step-2-ch-telegram");
  await app.type("id:cc-step-2-content", "Nhắc lại qua Telegram");

  await app.waitFor("id:cc-rotation-section");
  await app.waitFor("id:cc-rot-zalo-acc-101");
  await app.waitFor("id:cc-rot-telegram-acc-401");
  await app.press("id:cc-rotation-strategy-sticky");
  await app.press("id:cc-rot-zalo-acc-101");
  await app.press("id:cc-rot-zalo-acc-102");
  await app.press("id:cc-rot-telegram-acc-401");
  await app.press("id:cc-save");
  await eventually(async () => unifiedSaveCalls.length === 1);

  const savedCampaign = unifiedSaveCalls[0][0] as { name: string; schedule_config_json: string | null };
  expect(savedCampaign.name).toBe(`Unified W4 ${stamp}`);
  const savedRot = parseUnifiedRotation(savedCampaign.schedule_config_json);
  expect(savedRot).toEqual({
    strategy: "sticky",
    account_ids: { zalo: [101, 102], telegram: [401] },
  });

  // ---- Realtime Circuit Breaker events rendering across all 4 screens (EventApp) ----
  const evApp = await openTestApp({
    entry: "./harness/EventApp.tsx",
    overrides: {
      "Test.customEvent": () => eventQueue.shift() ?? null,
    },
  });
  await evApp.setViewport(1280, 900);

  await evApp.press("id:nav-outreach");
  await evApp.waitFor("id:zalo-search");
  eventQueue.push({
    name: "outreach-circuit-breaker",
    payload: {
      channel: "zalo",
      channelAccountId: 102,
      accountLabel: "Zalo Sales 02",
      reasonCode: "FLOOD_WAIT",
      reasonVi: "Chạm ngưỡng chống chặn Zalo",
      cooldownUntil: futureIso,
      failoverAccountId: 101,
      campaignPaused: false,
      message: "Zalo Sales 02 kích hoạt chống chặn — tự chuyển sang Zalo Sales 01.",
    },
  });
  await emitEvent(evApp, "custom-event");
  await evApp.waitUntil(() => has(evApp, "Zalo Sales 02 kích hoạt chống chặn"));
  expect(has(evApp, "Chống chặn")).toBe(true);

  await evApp.press("id:nav-whatsapp_outreach");
  await evApp.waitFor("id:wa-search");
  eventQueue.push({
    name: "outreach-circuit-breaker",
    payload: {
      channel: "whatsapp",
      channelAccountId: 202,
      accountLabel: "WA Global UAE",
      reasonCode: "WA_COOLDOWN",
      reasonVi: "WhatsApp tạm nghỉ chống chặn",
      cooldownUntil: futureIso,
      failoverAccountId: 201,
      campaignPaused: false,
      message: "WA Global UAE tạm nghỉ chống chặn — chuyển sang WA Sales VN.",
    },
  });
  await emitEvent(evApp, "custom-event");
  await evApp.waitFor("id:wa-circuit-alerts");
  await evApp.waitUntil(() => has(evApp, "WA Global UAE tạm nghỉ chống chặn"));

  await evApp.press("id:nav-email_outreach");
  await evApp.waitFor("id:email-search");
  eventQueue.push({
    name: "outreach-circuit-breaker",
    payload: {
      channel: "email",
      channelAccountId: 301,
      accountLabel: "Gmail Sales 1",
      reasonCode: "SMTP_QUOTA",
      reasonVi: "Vượt hạn mức gửi Gmail hôm nay",
      cooldownUntil: futureIso,
      failoverAccountId: 302,
      campaignPaused: false,
      message: "Gmail Sales 1 tạm nghỉ chống chặn — chuyển sang M365 Sales 2.",
    },
  });
  await emitEvent(evApp, "custom-event");
  await evApp.waitUntil(() => has(evApp, "Gmail Sales 1 tạm nghỉ chống chặn"));

  await evApp.press("id:nav-campaign_center");
  await evApp.waitFor("id:cc-new");
  await evApp.waitFor("id:cc-circuit-alerts");
  expect(has(evApp, "Gmail Sales 1 tạm nghỉ chống chặn")).toBe(true);
});
