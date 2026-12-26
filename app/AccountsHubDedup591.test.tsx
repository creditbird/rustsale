/**
 * RS #591: Bidirectional deduplication in AccountsHub (Zalo + Email including legacy channelAccountId=0 fallback)
 * and hiding synthetic technical keys (`zalo_2`, `whatsapp_3`, `telegram_5`, `email_6`, `wa_3`, `tg_5`)
 * while preserving real provider keys (`tg_1000000001`, Zalo UID, WhatsApp phone).
 *
 * Pure NSH TSX, 0 Rust.
 */
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import {
  accountNickname,
  isSyntheticAccountKey,
  normalizeManagedAccount,
  resetAccountsStoreForTests,
  type ManagedAccount,
} from "./stores/accounts";
import {
  emailManagedOf,
  legacySmtpToEmailAccount,
  resolveEmailAccountBindings,
  type EmailAccountItem,
} from "./stores/emailAccounts";
import { resolveZaloAccountBindings } from "./components/settings/AccountsHub";

const dir = `/tmp/rs-591-dedup-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

function makeManaged(partial: Partial<ManagedAccount> & { id: number; channel: string }): ManagedAccount {
  return {
    id: partial.id,
    channel: partial.channel,
    providerAccountKey: partial.providerAccountKey ?? `${partial.channel}_${partial.id}`,
    displayName: partial.displayName ?? "",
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
    workerPid: partial.workerPid ?? 0,
    todayOutbound: partial.todayOutbound ?? 0,
    todayColdOutbound: partial.todayColdOutbound ?? 0,
    todayFailed: partial.todayFailed ?? 0,
    status: partial.status ?? "running",
  };
}

function makeEmailRow(partial: Partial<EmailAccountItem> & { id: number; fromEmail: string }): EmailAccountItem {
  return {
    id: partial.id,
    channelAccountId: partial.channelAccountId ?? partial.id,
    legacySmtpServerId: partial.legacySmtpServerId ?? null,
    name: partial.name ?? partial.fromEmail,
    label: partial.label ?? null,
    colorTag: partial.colorTag ?? "slate",
    isDefault: partial.isDefault ?? false,
    enabled: partial.enabled ?? true,
    pausedAt: partial.pausedAt ?? null,
    authType: partial.authType ?? "app_password",
    fromEmail: partial.fromEmail,
    fromName: partial.fromName ?? "",
    smtpHost: partial.smtpHost ?? "smtp.gmail.com",
    smtpPort: partial.smtpPort ?? 587,
    smtpSecurity: partial.smtpSecurity ?? "STARTTLS",
    smtpUsername: partial.smtpUsername ?? partial.fromEmail,
    imapEnabled: partial.imapEnabled ?? false,
    imapHost: partial.imapHost ?? "",
    imapPort: partial.imapPort ?? 993,
    imapSecurity: partial.imapSecurity ?? "TLS",
    imapUsername: partial.imapUsername ?? "",
    syncFolders: partial.syncFolders ?? ["INBOX"],
    signatureText: partial.signatureText ?? "",
    hasPassword: partial.hasPassword ?? true,
    connectionStatus: partial.connectionStatus ?? "connected",
    lastError: partial.lastError ?? null,
    lastUidValidity: partial.lastUidValidity ?? null,
    lastUid: partial.lastUid ?? 0,
  };
}

// =============================================================================
// 1. Unit Tests: isSyntheticAccountKey, accountNickname, emailManagedOf & Bindings
// =============================================================================

test("RS #591 unit: isSyntheticAccountKey distinguishes synthetic fallback keys from real Telegram UIDs", () => {
  // Synthetic full-channel fallback keys
  expect(isSyntheticAccountKey("telegram_5", 5)).toBe(true);
  expect(isSyntheticAccountKey("telegram_5")).toBe(true);
  expect(isSyntheticAccountKey("whatsapp_3", 3)).toBe(true);
  expect(isSyntheticAccountKey("whatsapp_3")).toBe(true);
  expect(isSyntheticAccountKey("zalo_2", 2)).toBe(true);
  expect(isSyntheticAccountKey("email_6", 6)).toBe(true);
  expect(isSyntheticAccountKey("messenger_4", 4)).toBe(true);

  // Synthetic short-prefix fallback keys matching account id
  expect(isSyntheticAccountKey("tg_5", 5)).toBe(true);
  expect(isSyntheticAccountKey("tg_5")).toBe(true);
  expect(isSyntheticAccountKey("wa_3", 3)).toBe(true);
  expect(isSyntheticAccountKey("wa_3")).toBe(true);

  // Real Telegram UID (10 digits) with id=5 MUST NOT be treated as synthetic
  expect(isSyntheticAccountKey("tg_1000000001", 5)).toBe(false);
  expect(isSyntheticAccountKey("tg_1000000001")).toBe(false);

  // Other real keys MUST NOT be treated as synthetic
  expect(isSyntheticAccountKey("wa_84901", 21)).toBe(false);
  expect(isSyntheticAccountKey("1000000000000000001", 2)).toBe(false);
  expect(isSyntheticAccountKey("email:demo.user@example.com", 6)).toBe(false);
  expect(isSyntheticAccountKey("zalo_sales_01", 11)).toBe(false);
  expect(isSyntheticAccountKey("")).toBe(false);
  expect(isSyntheticAccountKey(null)).toBe(false);

  // normalizeManagedAccount + accountNickname never leak synthetic keys when displayName is missing
  const fallbackTg = normalizeManagedAccount({ id: 5, channel: "telegram", connectionStatus: "connected" });
  expect(fallbackTg?.providerAccountKey).toBe("telegram_5");
  expect(fallbackTg?.displayName).toBe("");
  expect(accountNickname(fallbackTg!)).toBe("Tài khoản #5");

  const realTg = normalizeManagedAccount({
    id: 5,
    channel: "telegram",
    providerAccountKey: "tg_1000000001",
    connectionStatus: "connected",
  });
  expect(realTg?.displayName).toBe("tg_1000000001");
  expect(accountNickname(realTg!)).toBe("tg_1000000001");
});

test("RS #591 unit: emailManagedOf & resolveEmailAccountBindings handle legacy channelAccountId=0 without over-dedup", () => {
  const legacyItem = legacySmtpToEmailAccount({
    id: 1,
    name: "Demo Mail",
    host: "smtp.gmail.com",
    port: 587,
    username: "demo.user@example.com",
    from_email: "demo.user@example.com",
    from_name: "Demo User",
    security: "STARTTLS",
  })!;
  expect(legacyItem.channelAccountId).toBe(0);

  // (a) Matches legacy row by normalized fromEmail (`email:<addr>` or bare `<addr>`)
  const managedByAddr = makeManaged({
    id: 6,
    channel: "email",
    providerAccountKey: "email:DEMO.USER@EXAMPLE.COM",
    displayName: "Khác tên",
    isDefault: true,
  });
  const matchedByAddr = emailManagedOf(legacyItem, [managedByAddr]);
  expect(matchedByAddr.id).toBe(6);
  expect(matchedByAddr.isDefault).toBe(true);
  expect(matchedByAddr.providerAccountKey).toBe("email:DEMO.USER@EXAMPLE.COM");

  // (b) Matches legacy row by name / fromName when managed fell back to synthetic `email_6`
  const managedFallback = makeManaged({
    id: 6,
    channel: "email",
    providerAccountKey: "email_6",
    displayName: "  demo mail ",
    colorTag: "emerald",
  });
  const matchedFallback = emailManagedOf(legacyItem, [managedFallback]);
  expect(matchedFallback.id).toBe(6);
  expect(matchedFallback.colorTag).toBe("emerald");
  // Synthetic `email_6` is upgraded to real `email:<fromEmail>`
  expect(matchedFallback.providerAccountKey).toBe("email:demo.user@example.com");

  const bindingFallback = resolveEmailAccountBindings([legacyItem], [managedFallback]);
  expect(bindingFallback.matchedManagedIds.has(6)).toBe(true);
  expect(bindingFallback.extraManaged).toHaveLength(0);

  // (c) Does NOT over-dedup a distinct managed email with a different real address even if displayName matches
  const distinctManaged = makeManaged({
    id: 7,
    channel: "email",
    providerAccountKey: "email:other@creditbird.vn",
    displayName: "Demo Mail",
  });
  const bindingMulti = resolveEmailAccountBindings([legacyItem], [managedFallback, distinctManaged]);
  expect(bindingMulti.matchedManagedIds.has(6)).toBe(true);
  expect(bindingMulti.matchedManagedIds.has(7)).toBe(false);
  expect(bindingMulti.extraManaged.map((a) => a.id)).toEqual([7]);
});

test("RS #591 unit: resolveZaloAccountBindings deduplicates synthetic zalo_2 while keeping distinct Zalo accounts", () => {
  const z1 = { accountKey: "1000000000000000001", displayName: "Hello World" };
  const z2 = { accountKey: "1999888777666555444", displayName: "Sales Team" };
  const m1Fallback = makeManaged({ id: 2, channel: "zalo", providerAccountKey: "zalo_2", displayName: "Hello World" });
  const m2Real = makeManaged({ id: 9, channel: "zalo", providerAccountKey: "1999888777666555444", displayName: "Sales Team" });

  const b1 = resolveZaloAccountBindings([z1, z2], [m1Fallback, m2Real]);
  expect(b1.byAccountKey.get(z1.accountKey)?.id).toBe(2);
  expect(b1.byAccountKey.get(z2.accountKey)?.id).toBe(9);
  expect(b1.extraManaged).toHaveLength(0);

  // Distinct real key in managed with same displayName must NOT be merged into another real Zalo row
  const mOtherSameName = makeManaged({ id: 10, channel: "zalo", providerAccountKey: "999999999999999", displayName: "Hello World" });
  const b2 = resolveZaloAccountBindings([z1], [mOtherSameName]);
  expect(b2.byAccountKey.get(z1.accountKey)).toBeUndefined();
  expect(b2.extraManaged.map((a) => a.id)).toEqual([10]);
});

// =============================================================================
// 2. UI Test: Live Daemon Mode (4 Real Accounts, Real Keys Preserved)
// =============================================================================

test("RS #591 UI: live daemon mode shows Tất cả (4) with 0 duplicates and preserves tg_1000000001 & phone", async () => {
  resetAccountsStoreForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  const liveManaged: ManagedAccount[] = [
    makeManaged({ id: 2, channel: "zalo", providerAccountKey: "1000000000000000001", displayName: "Hello World", isDefault: true }),
    makeManaged({ id: 3, channel: "whatsapp", providerAccountKey: "84901234567", displayName: "WA Shop", isDefault: true }),
    makeManaged({ id: 5, channel: "telegram", providerAccountKey: "tg_1000000001", displayName: "Demo TG", isDefault: true }),
    makeManaged({ id: 6, channel: "email", providerAccountKey: "email:demo.user@example.com", displayName: "Demo Mail", isDefault: true }),
  ];

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => liveManaged,
      "Accounts.health": () => ({
        poolMax: 32,
        activeCount: 4,
        ephemeralCount: 0,
        accounts: liveManaged.map((a) => ({ ...a, channelAccountId: a.id, state: "running", pid: 1000 + a.id, restartCount: 0, backoffUntilMs: 0, lastSentAt: null })),
      }),
      "Zalo.accounts": () => [
        { accountKey: "1000000000000000001", displayName: "Hello World", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
      ],
      "ConversationNetwork.whatsappAccounts": () => [
        { id: 3, provider_account_key: "84901234567", display_name: "WA Shop", phone_number: "+84901234567" },
      ],
      "Conversations.directChatAccounts": () =>
        liveManaged.map((a) => ({
          id: a.id,
          channel: a.channel,
          providerAccountKey: a.providerAccountKey,
          displayName: a.displayName,
          connectionStatus: "connected",
        })),
      "Email.list": () => [
        makeEmailRow({ id: 6, channelAccountId: 6, legacySmtpServerId: 1, name: "Demo Mail", fromEmail: "demo.user@example.com", fromName: "Demo User", imapEnabled: true, imapHost: "imap.gmail.com" }),
      ],
      "Facebook.accounts": () => [],
    },
  });

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-accounts-hub");
  await app.waitUntil(() => has(app, "Tất cả (4)"));

  expect(app.shows("id:settings-zalo-1000000000000000001")).toBe(true);
  expect(app.shows("id:settings-wa-3")).toBe(true);
  expect(app.shows("id:settings-tg-account-5")).toBe(true);
  expect(app.shows("id:settings-smtp-1")).toBe(true);

  // No duplicate extra cards
  expect(app.shows("id:settings-account-2")).toBe(false);
  expect(app.shows("id:settings-account-3")).toBe(false);
  expect(app.shows("id:settings-account-5")).toBe(false);
  expect(app.shows("id:settings-account-6")).toBe(false);

  // Real Telegram UID & WhatsApp phone preserved
  expect(has(app, "tg_1000000001")).toBe(true);
  expect(has(app, "+84901234567")).toBe(true);
  expect(has(app, "1000000000000000001")).toBe(true);
  expect(has(app, "demo.user@example.com")).toBe(true);
});

// =============================================================================
// 3. UI Test: Exact #591 Fallback Failure Mode (No Duplicates, No Synthetic Keys)
// =============================================================================

test("RS #591 UI: fallback mode (Accounts.list & Email.list fail) shows Tất cả (4) with 0 duplicates and 0 synthetic keys", async () => {
  resetAccountsStoreForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => {
        throw Object.assign(new Error("daemon unavailable"), { code: "unavailable" });
      },
      "Email.list": () => {
        throw Object.assign(new Error("daemon unavailable"), { code: "unavailable" });
      },
      "Zalo.accounts": () => [
        { accountKey: "1000000000000000001", displayName: "Hello World", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
      ],
      "ConversationNetwork.whatsappAccounts": () => [
        { id: 3, provider_account_key: "84901234567", display_name: "WA Shop", phone_number: "+84901234567" },
      ],
      // Exact #591 fallback payload: missing `providerAccountKey`, causing normalizeManagedAccount to synthesize
      // `zalo_2`, `whatsapp_3`, `telegram_5`, `email_6`
      "Conversations.directChatAccounts": () => [
        { id: 2, channel: "zalo", displayName: "Hello World", connectionStatus: "connected" },
        { id: 3, channel: "whatsapp", displayName: "WA Shop", connectionStatus: "connected" },
        { id: 5, channel: "telegram", displayName: "Demo TG", connectionStatus: "connected" },
        { id: 6, channel: "email", displayName: "Demo Mail", connectionStatus: "connected" },
      ],
      // Legacy SMTP fallback row -> `channelAccountId = 0`, `imapEnabled = false`
      "Templates.smtpAccounts": () => [
        {
          id: 1,
          name: "Demo Mail",
          host: "smtp.gmail.com",
          port: 587,
          username: "demo.user@example.com",
          from_email: "demo.user@example.com",
          from_name: "Demo User",
          security: "STARTTLS",
        },
      ],
      "Facebook.accounts": () => [],
    },
  });

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-accounts-hub");
  await app.waitUntil(() => has(app, "Tất cả (4)"));

  expect(has(app, "Tất cả (6)")).toBe(false);
  expect(app.shows("id:settings-zalo-1000000000000000001")).toBe(true);
  expect(app.shows("id:settings-wa-3")).toBe(true);
  expect(app.shows("id:settings-tg-account-5")).toBe(true);
  expect(app.shows("id:settings-smtp-1")).toBe(true);

  // Zero duplicate extra cards for Zalo or Email (or any other channel)
  expect(app.shows("id:settings-account-2")).toBe(false);
  expect(app.shows("id:settings-account-3")).toBe(false);
  expect(app.shows("id:settings-account-5")).toBe(false);
  expect(app.shows("id:settings-account-6")).toBe(false);

  // Zero synthetic technical keys rendered anywhere on screen
  for (const forbidden of ["zalo_2", "email_6", "whatsapp_3", "wa_3", "telegram_5", "tg_5"]) {
    expect(has(app, forbidden)).toBe(false);
  }
  expect(has(app, "Hello World")).toBe(true);
  expect(has(app, "Demo Mail")).toBe(true);
  expect(has(app, "Demo TG")).toBe(true);
  expect(has(app, "+84901234567")).toBe(true);

  // Verify individual Zalo & Email tabs also show 0 duplicates and 0 synthetic keys
  await app.press("id:settings-tab-zalo");
  await app.waitFor("id:settings-zalo-1000000000000000001");
  expect(app.shows("id:settings-account-2")).toBe(false);
  expect(has(app, "zalo_2")).toBe(false);

  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-1");
  expect(app.shows("id:settings-account-6")).toBe(false);
  expect(has(app, "email_6")).toBe(false);
});

// =============================================================================
// 4. UI Test: Multi-Account Same Channel (No Over-Deduplication)
// =============================================================================

test("RS #591 UI: 2 Zalo + 2 Email accounts in fallback mode render all 4 cards with 0 over-dedup", async () => {
  resetAccountsStoreForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => {
        throw Object.assign(new Error("daemon unavailable"), { code: "unavailable" });
      },
      "Email.list": () => {
        throw Object.assign(new Error("daemon unavailable"), { code: "unavailable" });
      },
      "Zalo.accounts": () => [
        { accountKey: "1000000000000000001", displayName: "Zalo Sales 01", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
        { accountKey: "1900111222333444555", displayName: "Zalo CSKH 02", avatar: null, authStatus: "valid", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null },
      ],
      "ConversationNetwork.whatsappAccounts": () => [],
      "Conversations.directChatAccounts": () => [
        { id: 2, channel: "zalo", displayName: "Zalo Sales 01", connectionStatus: "connected" },
        { id: 8, channel: "zalo", displayName: "Zalo CSKH 02", connectionStatus: "connected" },
        { id: 6, channel: "email", displayName: "Sales Gmail", connectionStatus: "connected" },
        { id: 9, channel: "email", displayName: "Support Gmail", connectionStatus: "connected" },
      ],
      "Templates.smtpAccounts": () => [
        { id: 11, name: "Sales Gmail", host: "smtp.gmail.com", port: 587, username: "sales@creditbird.vn", from_email: "sales@creditbird.vn", from_name: "CreditBird", security: "STARTTLS" },
        { id: 12, name: "Support Gmail", host: "smtp.gmail.com", port: 587, username: "support@creditbird.vn", from_email: "support@creditbird.vn", from_name: "CreditBird", security: "STARTTLS" },
      ],
      "Facebook.accounts": () => [],
    },
  });

  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-accounts-hub");
  await app.waitUntil(() => has(app, "Tất cả (4)"));

  expect(app.shows("id:settings-zalo-1000000000000000001")).toBe(true);
  expect(app.shows("id:settings-zalo-1900111222333444555")).toBe(true);
  expect(app.shows("id:settings-smtp-11")).toBe(true);
  expect(app.shows("id:settings-smtp-12")).toBe(true);

  expect(app.shows("id:settings-account-2")).toBe(false);
  expect(app.shows("id:settings-account-8")).toBe(false);
  expect(app.shows("id:settings-account-6")).toBe(false);
  expect(app.shows("id:settings-account-9")).toBe(false);

  for (const forbidden of ["zalo_2", "zalo_8", "email_6", "email_9"]) {
    expect(has(app, forbidden)).toBe(false);
  }
});
