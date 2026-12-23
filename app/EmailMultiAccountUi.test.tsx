/**
 * RS #571 (Wave 3: 2-Way Multi-Account Email UI/UX — NSH v0.10.1 Pure TSX, 0 Rust)
 * Unit + real headless NSH UI test suite (`nsh test --trace`).
 */
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { CoreError } from "./stores/coreError";
import { registerRulPort, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import {
  EMAIL_PROVIDER_PRESETS,
  detectEmailPreset,
  extractThreadEmailSubject,
  formatReplySubject,
  isValidEmailAddress,
  loadEmailAccountsWithFallback,
  normalizeEmailTestResult,
  parseCcList,
  parseEmailMessageMeta,
  presetById,
  validateCcList,
  validateEmailAccountForm,
  type EmailAccountItem,
} from "./stores/emailAccounts";
import { engineHandlers, EMAIL_BRIDGE_KEYS } from "./stores/engineBridge";
import { useDesktopDaemonCaller } from "./stores/daemon";
import { parseDirectChat, type DirectChatAccount } from "./stores/inboxFilter";
import { isEmailThreadConversation } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";

const dir = `/tmp/rs-571-email-ui-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

// =============================================================================
// 1. Pure Unit Tests: Presets, Validation, RFC 5322 Subject/CC, content_json
// =============================================================================

test("RS #571 unit: 4 provider presets, validation, Re: dedup, CC parsing & content_json meta", () => {
  expect(EMAIL_PROVIDER_PRESETS.map((p) => p.id)).toEqual(["gmail", "outlook", "zoho", "custom"]);

  const gmail = presetById("gmail");
  expect(gmail.smtpHost).toBe("smtp.gmail.com");
  expect(gmail.smtpPort).toBe(587);
  expect(gmail.smtpSecurity).toBe("STARTTLS");
  expect(gmail.imapEnabled).toBe(true);
  expect(gmail.imapHost).toBe("imap.gmail.com");
  expect(gmail.imapPort).toBe(993);
  expect(gmail.imapSecurity).toBe("TLS");
  expect(gmail.hint).toContain("App Password");

  const outlook = presetById("outlook");
  expect(outlook.smtpHost).toBe("smtp.office365.com");
  expect(outlook.imapHost).toBe("outlook.office365.com");

  const zoho = presetById("zoho");
  expect(zoho.smtpHost).toBe("smtp.zoho.com");
  expect(zoho.smtpPort).toBe(465);
  expect(zoho.smtpSecurity).toBe("TLS");
  expect(zoho.imapHost).toBe("imap.zoho.com");

  expect(detectEmailPreset("smtp.gmail.com")).toBe("gmail");
  expect(detectEmailPreset("smtp.office365.com")).toBe("outlook");
  expect(detectEmailPreset("smtp.zoho.com")).toBe("zoho");
  expect(detectEmailPreset("mail.company.vn")).toBe("custom");

  // Form validation
  expect(
    validateEmailAccountForm({
      name: "Sales",
      smtpHost: "smtp.gmail.com",
      smtpPort: "587",
      fromEmail: "sales@creditbird.vn",
      imapEnabled: true,
      imapHost: "",
      imapPort: "993",
    }),
  ).toContain("IMAP host");
  expect(
    validateEmailAccountForm({
      name: "Sales",
      smtpHost: "smtp.gmail.com",
      smtpPort: "587",
      fromEmail: "not-an-email",
      imapEnabled: false,
      imapHost: "",
      imapPort: "993",
    }),
  ).toContain("định dạng");
  expect(
    validateEmailAccountForm({
      name: "Sales",
      smtpHost: "smtp.gmail.com",
      smtpPort: "587",
      fromEmail: "sales@creditbird.vn",
      imapEnabled: true,
      imapHost: "imap.gmail.com",
      imapPort: "993",
    }),
  ).toBe(null);

  // Subject Re: dedup
  expect(formatReplySubject("Báo giá Q1")).toBe("Re: Báo giá Q1");
  expect(formatReplySubject("Re: Báo giá Q1")).toBe("Re: Báo giá Q1");
  expect(formatReplySubject("RE: re: Re[2]: Báo giá Q1")).toBe("Re: Báo giá Q1");
  expect(formatReplySubject("   ")).toBe("");

  // Email address & CC list validation
  expect(isValidEmailAddress("ceo@partner.vn")).toBe(true);
  expect(isValidEmailAddress("bad@")).toBe(false);
  expect(parseCcList("a@co.vn, b@co.vn, A@co.vn")).toEqual(["a@co.vn", "b@co.vn"]);
  expect(validateCcList("a@co.vn, b@co.vn")).toBe(null);
  expect(validateCcList("a@co.vn, invalid-cc")).not.toBe(null);

  // content_json parsing (object, JSON string, malformed JSON)
  const metaObj = parseEmailMessageMeta({
    content: {
      subject: "Hợp đồng 2027",
      cc: "cfo@acme.vn",
      from: "khach@acme.vn",
      to: "sales@creditbird.vn",
      messageId: "<m1@acme.vn>",
      inReplyTo: "<m0@creditbird.vn>",
    },
  });
  expect(metaObj?.subject).toBe("Hợp đồng 2027");
  expect(metaObj?.cc).toBe("cfo@acme.vn");
  expect(metaObj?.from).toBe("khach@acme.vn");
  expect(metaObj?.to).toBe("sales@creditbird.vn");

  const metaStr = parseEmailMessageMeta({
    content: null,
    content_json: JSON.stringify({ subject: "Từ JSON string", cc: ["x@co.vn", "y@co.vn"] }),
  });
  expect(metaStr?.subject).toBe("Từ JSON string");
  expect(metaStr?.cc).toBe("x@co.vn, y@co.vn");

  expect(parseEmailMessageMeta({ content: null, content_json: "{broken-json" })).toBe(null);

  // Thread subject extraction (newest message wins)
  const threadMsgs: TimelineMessage[] = [
    {
      id: 1,
      channel: "email",
      direction: "inbound",
      textContent: "Hello",
      content: { subject: "Chủ đề cũ" },
      occurredAt: "2026-12-23T01:00:00Z",
      status: "received",
    },
    {
      id: 2,
      channel: "email",
      direction: "outbound",
      textContent: "Reply",
      content: { subject: "Re: Chủ đề mới" },
      occurredAt: "2026-12-23T02:00:00Z",
      status: "sent",
    },
  ];
  expect(extractThreadEmailSubject(threadMsgs, "khach@acme.vn")).toBe("Re: Chủ đề mới");
  expect(extractThreadEmailSubject([], "khach@acme.vn")).toBe("");
  expect(isEmailThreadConversation({ channels: [{ channel: "email", messageCount: 2, unreadCount: 0 }], replyTargets: [] })).toBe(true);

  // parseDirectChat for Email vs Zalo
  const emailAcc: DirectChatAccount = { id: 501, channel: "email", displayName: "sales@creditbird.vn", connectionStatus: "connected" };
  const badEmail = parseDirectChat(emailAcc, "not-email", "An", "Xin chào");
  expect(badEmail.ok).toBe(false);
  const badCc = parseDirectChat(emailAcc, "khach@acme.vn", "An", "Xin chào", { subject: "Chào", cc: "bad-cc" });
  expect(badCc.ok).toBe(false);
  const goodEmail = parseDirectChat(emailAcc, " khach@acme.vn ", " Anh An ", " Nội dung ", {
    subject: " Báo giá Q1 ",
    cc: " cfo@acme.vn ",
  });
  expect(goodEmail.ok).toBe(true);
  if (goodEmail.ok) {
    expect(goodEmail.value).toEqual({
      channelAccountId: 501,
      channel: "email",
      phoneOrExternalId: "khach@acme.vn",
      target: "khach@acme.vn",
      displayName: "Anh An",
      initialMessage: "Nội dung",
      text: "Nội dung",
      subject: "Báo giá Q1",
      cc: "cfo@acme.vn",
    });
  }

  // Test result normalization
  const norm = normalizeEmailTestResult({
    ok: true,
    smtp: { ok: true, replyCode: 250, message: "OK" },
    imap: { ok: true, skipped: false, mailboxCount: 12, message: "OK" },
    message: "All good",
  });
  expect(norm.ok).toBe(true);
  expect(norm.smtp.replyCode).toBe(250);
  expect(norm.imap.mailboxCount).toBe(12);
});

test("RS #571 unit: engineBridge wires Email.* RPCs to daemon target 'email' and loadEmailAccountsWithFallback degrades safely", async () => {
  const seen: Array<{ target: string; op: string; args?: Record<string, unknown> }> = [];
  useDesktopDaemonCaller(async (target, op, args) => {
    seen.push({ target, op, args });
    if (op === "email.list") return [];
    if (op === "email.delete") return { ok: true, id: 7, historyPreserved: true };
    if (op === "email.syncNow") return { ok: true, syncedAccounts: 1, fetchedMessages: 3 };
    return { ok: true };
  });
  try {
    expect(EMAIL_BRIDGE_KEYS).toEqual([
      "Email.list",
      "Email.save",
      "Email.delete",
      "Email.testConnection",
      "Email.syncNow",
      "Email.startOAuth",
      "Email.cancelOAuth",
    ]);
    const h = engineHandlers();
    await h["Email.list"]([{ includeDisabled: false }]);
    await h["Email.save"]([{ fromEmail: "a@b.vn", smtpHost: "smtp.b.vn" }]);
    await h["Email.delete"]([{ id: 7 }]);
    await h["Email.testConnection"]([{ smtpHost: "smtp.b.vn", imapEnabled: true, imapHost: "imap.b.vn" }]);
    await h["Email.syncNow"]([{ channelAccountId: 7 }]);
    expect(seen.map((s) => `${s.target}:${s.op}`)).toEqual([
      "email:email.list",
      "email:email.save",
      "email:email.delete",
      "email:email.testConnection",
      "email:email.syncNow",
    ]);
  } finally {
    useDesktopDaemonCaller(null);
  }

  // Safe fallback to Templates.smtpAccounts when Email.list is unavailable
  resetRoute();
  setRouteAllForTests(true);
  registerRulPort({
    async call(module, command) {
      const k = `${module}.${command}`;
      if (k === "Email.list") throw new Error("unsupported op");
      if (k === "Templates.smtpAccounts") {
        return [{ id: 9, name: "Legacy SMTP", host: "smtp.old.vn", port: 587, username: "u", from_email: "old@co.vn", from_name: "Old", security: "STARTTLS" }];
      }
      return [];
    },
  });
  try {
    const res = await loadEmailAccountsWithFallback();
    expect(res.usedFallback).toBe(true);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.fromEmail).toBe("old@co.vn");
    expect(res.items[0]?.imapEnabled).toBe(false);
  } finally {
    resetRoute();
  }
});

// =============================================================================
// 2. Headless UI Test: AccountsHub Email Presets, IMAP Switch, Secret Scrub, TestConnection
// =============================================================================

test("RS #571 UI: AccountsHub Email presets, IMAP switch, masked password scrub, testConnection & save/delete", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const savedPayloads: Array<Record<string, unknown>> = [];
  const testPayloads: Array<Record<string, unknown>> = [];
  const deletedIds: number[] = [];
  let storedEmails: EmailAccountItem[] = [];

  const app = await openTestApp({
    overrides: {
      "Email.list": () => storedEmails,
      "Templates.smtpAccounts": () =>
        storedEmails.map((e) => ({
          id: e.legacySmtpServerId ?? e.id,
          name: e.name,
          host: e.smtpHost,
          port: e.smtpPort,
          username: e.smtpUsername,
          from_email: e.fromEmail,
          from_name: e.fromName,
          security: e.smtpSecurity,
        })),
      "Email.testConnection": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        testPayloads.push(r);
        return {
          ok: true,
          smtp: { ok: true, replyCode: 250, message: "SMTP Gmail kết nối thành công" },
          imap: r.imapEnabled
            ? { ok: true, skipped: false, mailboxCount: 8, message: "IMAP Gmail sẵn sàng" }
            : { ok: true, skipped: true, message: "Chưa bật IMAP" },
          message: "OK",
        };
      },
      "Email.save": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        savedPayloads.push(r);
        const item: EmailAccountItem = {
          id: 501,
          channelAccountId: 501,
          legacySmtpServerId: 41,
          name: String(r.name ?? "Sales Gmail"),
          label: "Sales Gmail",
          colorTag: "blue",
          isDefault: true,
          enabled: true,
          pausedAt: null,
          authType: "app_password",
          fromEmail: String(r.fromEmail ?? "sales@creditbird.vn"),
          fromName: String(r.fromName ?? "CreditBird Sales"),
          smtpHost: String(r.smtpHost ?? "smtp.gmail.com"),
          smtpPort: Number(r.smtpPort ?? 587),
          smtpSecurity: "STARTTLS",
          smtpUsername: String(r.smtpUsername ?? "sales@creditbird.vn"),
          imapEnabled: r.imapEnabled === true,
          imapHost: String(r.imapHost ?? "imap.gmail.com"),
          imapPort: Number(r.imapPort ?? 993),
          imapSecurity: "TLS",
          imapUsername: String(r.imapUsername ?? "sales@creditbird.vn"),
          syncFolders: Array.isArray(r.syncFolders) ? (r.syncFolders as string[]) : ["INBOX"],
          signatureText: String(r.signatureText ?? ""),
          hasPassword: true,
          connectionStatus: "connected",
          lastError: null,
          lastUidValidity: 1001,
          lastUid: 55,
        };
        storedEmails = [item];
        return item;
      },
      "Email.delete": (req: unknown) => {
        const id = Number((req as { id?: number } | null)?.id ?? 0);
        deletedIds.push(id);
        storedEmails = storedEmails.filter((e) => e.id !== id);
        return { ok: true, id, historyPreserved: true };
      },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-email");
  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-add");
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-email-presets");

  // 1-tap Gmail preset fills SMTP + IMAP + shows App Password hint
  await app.press("id:settings-email-preset-gmail");
  await app.waitFor("id:settings-email-preset-hint");
  expect(has(app, "App Password")).toBe(true);
  await app.waitFor("id:settings-email-imap-section");

  // Toggle IMAP Switch OFF -> IMAP section collapses; toggle ON -> reappears
  await app.press("id:settings-email-imap-switch");
  await app.waitUntil(() => !app.shows("id:settings-email-imap-section"), { timeout: 3000 });
  await app.press("id:settings-email-imap-switch");
  await app.waitFor("id:settings-email-imap-section");

  // Enter credentials + signature & verify password scrubbing on cancel
  await app.type("id:settings-smtp-name", "Sales Gmail");
  await app.type("id:settings-smtp-from-email", "sales@creditbird.vn");
  await app.type("id:settings-smtp-password", "abcd-efgh-ijkl-mnop");
  await app.type("id:settings-email-signature", "Trân trọng,\nCreditBird");

  // Test SMTP & IMAP connection
  await app.press("id:settings-smtp-test");
  await app.waitFor("id:settings-smtp-test-result");
  await app.waitFor("id:settings-email-test-smtp");
  await app.waitFor("id:settings-email-test-imap");
  expect(testPayloads.length).toBe(1);
  expect(testPayloads[0]?.smtpHost).toBe("smtp.gmail.com");
  expect(testPayloads[0]?.imapEnabled).toBe(true);
  expect(testPayloads[0]?.imapHost).toBe("imap.gmail.com");
  expect(has(app, "SMTP Gmail kết nối thành công")).toBe(true);
  expect(has(app, "IMAP Gmail sẵn sàng")).toBe(true);

  // Close modal with Cancel -> reopen -> password was scrubbed (saving with empty password sends no password key)
  await app.press("id:settings-smtp-cancel");
  await app.waitUntil(() => !app.shows("id:settings-email-presets"), { timeout: 3000 });
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-email-presets");
  await app.press("id:settings-email-preset-gmail");
  await app.type("id:settings-smtp-name", "Sales Gmail");
  await app.type("id:settings-smtp-from-email", "sales@creditbird.vn");
  await app.type("id:settings-email-signature", "Trân trọng,\nCreditBird");
  await app.press("id:settings-smtp-save");
  await app.waitUntil(() => savedPayloads.length === 1, { timeout: 4000 });
  expect(savedPayloads[0]?.password).toBeUndefined();
  expect(savedPayloads[0]?.imapEnabled).toBe(true);
  expect(savedPayloads[0]?.signatureText).toBe("Trân trọng,\nCreditBird");

  // Card displays IMAP 2 chiều badge & delete reminds 100% history preserved
  await app.waitFor("id:settings-smtp-41");
  expect(has(app, "IMAP 2 chiều")).toBe(true);
  await app.press("id:settings-smtp-del-41");
  await app.waitFor("id:settings-smtp-confirm-del");
  expect(has(app, "100% lịch sử hội thoại")).toBe(true);
  await app.press("id:settings-smtp-confirm-del");
  await app.waitUntil(() => deletedIds.includes(501), { timeout: 4000 });
});

test("RS #571 UI (N1): Email.save unavailable never falls back to plaintext Templates.saveSmtpServer and shows Vietnamese error", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const legacySaveCalls: unknown[] = [];
  let emailSaveAttempts = 0;

  const app = await openTestApp({
    overrides: {
      "Email.list": () => [],
      "Templates.smtpAccounts": () => [],
      "Email.save": () => {
        emailSaveAttempts += 1;
        throw new CoreError("unavailable", "email worker unavailable");
      },
      "Templates.saveSmtpServer": (server: unknown) => {
        legacySaveCalls.push(server);
        return 999;
      },
    },
  });

  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-email");
  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-add");
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-email-presets");

  // Case 1: Custom SMTP (IMAP off) with plaintext password -> must NOT fall back to Templates.saveSmtpServer
  await app.type("id:settings-smtp-name", "Sales Secure");
  await app.type("id:settings-smtp-host", "smtp.secure.vn");
  await app.type("id:settings-smtp-from-email", "sales@secure.vn");
  await app.type("id:settings-smtp-password", "super-secret-plaintext");
  await app.press("id:settings-smtp-save");

  await app.waitUntil(() => emailSaveAttempts === 1, { timeout: 4000 });
  await app.waitFor("id:settings-smtp-error");
  expect(legacySaveCalls.length).toBe(0);
  expect(app.shows("id:settings-email-presets")).toBe(true);
  expect(has(app, "chưa sẵn sàng")).toBe(true);

  // Case 2: Gmail preset (IMAP on) with App Password -> still 0 legacy fallback calls & clear error
  await app.press("id:settings-email-preset-gmail");
  await app.type("id:settings-smtp-password", "abcd-efgh-ijkl-mnop");
  await app.press("id:settings-smtp-save");

  await app.waitUntil(() => emailSaveAttempts === 2, { timeout: 4000 });
  await app.waitFor("id:settings-smtp-error");
  expect(legacySaveCalls.length).toBe(0);
  expect(app.shows("id:settings-email-presets")).toBe(true);
  expect(has(app, "chưa sẵn sàng")).toBe(true);
});

// =============================================================================
// 3. Headless UI Test: ConversationScreen email_thread + Composer Subject/CC
// =============================================================================

test("RS #571 UI: ConversationScreen displays email_thread metadata & Composer forwards Re: Subject + CC", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const sentMessages: Array<Record<string, unknown>> = [];
  const emailInboxRow = {
    key: "conversation:880",
    kind: "customer",
    leadId: null,
    conversationId: 880,
    identityId: 880,
    title: "Nguyễn Minh Anh",
    lastMessagePreview: "Nhờ team gửi giúp báo giá gói Enterprise",
    lastMessageAt: "2026-12-23T06:00:00Z",
    unreadCount: 1,
    channels: [{ channel: "email", messageCount: 1, unreadCount: 1, channelAccountId: 501 }],
    replyTargets: [
      {
        conversationId: 880,
        channelAccountId: 501,
        channel: "email",
        accountDisplayName: "Sales Gmail",
        conversationKind: "email_thread",
        lastInboundAt: "2026-12-23T06:00:00Z",
        lastMessageAt: "2026-12-23T06:00:00Z",
        messageCount: 1,
      },
    ],
  };

  const timelineItems: TimelineMessage[] = [
    {
      id: 9901,
      conversationId: 880,
      channelAccountId: 501,
      channel: "email",
      direction: "inbound",
      contentType: "text",
      textContent: "Chào team, nhờ gửi báo giá gói Enterprise 2027 nhé.",
      content: {
        subject: "Re: Báo giá gói Enterprise 2027",
        from: "minhanh@acme.vn",
        to: "sales@creditbird.vn",
        cc: "cfo@acme.vn",
        messageId: "<msg-9901@acme.vn>",
      },
      occurredAt: "2026-12-23T06:00:00Z",
      status: "received",
      senderDisplayName: "Nguyễn Minh Anh",
      attachments: [
        {
          id: 7701,
          mediaType: "file",
          mimeType: "application/pdf",
          fileName: "yeu-cau-bao-gia.pdf",
          sizeBytes: 245760,
          localPath: "attachments-spool/email-att-7701.pdf",
        },
      ],
      reactions: [],
    },
  ];

  const app = await openTestApp({
    overrides: {
      "Accounts.list": () => [
        {
          id: 501,
          channel: "email",
          providerAccountKey: "email:sales@creditbird.vn",
          displayName: "sales@creditbird.vn",
          label: "Sales Gmail",
          colorTag: "blue",
          isDefault: true,
          enabled: true,
          connectionStatus: "connected",
          workerRunning: true,
          status: "running",
        },
      ],
      "Conversations.inboxPage": () => ({ items: [emailInboxRow], total: 1, nextCursor: null, hasMore: false }),
      "Conversations.inboxCounts": () => ({ unread: 1, waiting: 1, byChannel: { email: 1 }, present: ["email"] }),
      "Conversations.timeline": () => ({ items: timelineItems, nextCursor: null, hasMore: false }),
      "ConversationActions.contactTimeline": () => ({ items: timelineItems, nextCursor: null, hasMore: false }),
      "ConversationActions.identityTimeline": () => ({ items: timelineItems, nextCursor: null, hasMore: false }),
      "ConversationActions.sendMessage": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        sentMessages.push(r);
        return {
          id: 9902,
          conversationId: 880,
          channel: "email",
          direction: "outbound",
          textContent: String(r.text ?? ""),
          content: { subject: r.subject, cc: r.cc },
          occurredAt: "2026-12-23T06:05:00Z",
          status: "sent",
        };
      },
    },
  });

  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-conversation:880", { timeout: 8000 });
  await app.press("id:inbox-conversation:880");

  // Header subject & Email bubble metadata + attachment card
  await app.waitFor("id:chat-email-subject");
  await app.waitFor("id:msg-email-header-9901");
  await app.waitFor("id:msg-email-subject-9901");
  await app.waitFor("id:msg-email-meta-9901");
  await app.waitFor("id:msg-email-cc-9901");
  await app.waitFor("id:msg-file-7701");
  expect(has(app, "Re: Báo giá gói Enterprise 2027")).toBe(true);
  expect(has(app, "CC: cfo@acme.vn")).toBe(true);
  expect(has(app, "yeu-cau-bao-gia.pdf")).toBe(true);

  // Composer automatically opens Email Subject bar (no duplicate Re: Re:) and CC toggle works
  await app.waitFor("id:composer-email-bar");
  await app.waitFor("id:composer-email-subject");
  expect(app.shows("id:composer-email-cc-row")).toBe(false);
  await app.press("id:composer-email-cc-toggle");
  await app.waitFor("id:composer-email-cc-row");
  await app.type("id:composer-email-cc", "director@creditbird.vn");
  await app.type("id:composer", "Em gửi anh bản báo giá chi tiết ạ.");
  await app.press("id:send");

  await app.waitUntil(() => sentMessages.length === 1, { timeout: 4000 });
  expect(sentMessages[0]?.subject).toBe("Re: Báo giá gói Enterprise 2027");
  expect(sentMessages[0]?.cc).toBe("director@creditbird.vn");
  expect(sentMessages[0]?.text).toBe("Em gửi anh bản báo giá chi tiết ạ.");
});

// =============================================================================
// 4. Headless UI Test: NewChatDialog Email Channel Support
// =============================================================================

test("RS #571 UI: NewChatDialog lists enabled Email accounts, validates email & sends Subject + CC", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const startDirectCalls: Array<Record<string, unknown>> = [];
  const app = await openTestApp({
    overrides: {
      "Conversations.directChatAccounts": () => [
        { id: 11, channel: "zalo", displayName: "Zalo Sales", connectionStatus: "connected" },
      ],
      "Accounts.list": () => [
        { id: 11, channel: "zalo", displayName: "Zalo Sales", label: "Zalo Sales", colorTag: "blue", isDefault: true, enabled: true, connectionStatus: "connected", workerRunning: true, status: "running" },
      ],
      "Email.list": () => [
        {
          id: 501,
          channelAccountId: 501,
          legacySmtpServerId: 41,
          name: "Sales Gmail",
          label: "Sales Gmail",
          colorTag: "emerald",
          isDefault: true,
          enabled: true,
          pausedAt: null,
          authType: "app_password",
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
        },
      ],
      "ConversationNetwork.startDirect": (req: unknown) => {
        startDirectCalls.push((req ?? {}) as Record<string, unknown>);
        return { conversationId: 999 };
      },
    },
  });

  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:new-chat", { timeout: 8000 });
  await app.press("id:new-chat");
  await app.waitFor("id:newchat-account-select-trigger", { timeout: 6000 });

  // Switch to Email account in grouped <Select>
  await app.press("id:newchat-account-select-trigger");
  await app.waitFor("id:newchat-account-501");
  await app.press("id:newchat-account-501");

  // Email-specific Subject and CC inputs appear
  await app.waitFor("id:newchat-email-subject");
  await app.waitFor("id:newchat-email-cc");

  // Invalid recipient email is rejected clearly
  await app.type("id:newchat-target", "khong-phai-email");
  await app.type("id:newchat-message", "Xin chào");
  await app.press("id:newchat-send");
  await app.waitFor("id:newchat-error");
  expect(has(app, "email người nhận")).toBe(true);
  expect(startDirectCalls.length).toBe(0);

  // Valid recipient email + Subject + CC succeeds
  await app.clear("id:newchat-target");
  await app.type("id:newchat-target", "ceo@partner.vn");
  await app.type("id:newchat-name", "Anh Nam");
  await app.type("id:newchat-email-subject", "Đề xuất hợp tác 2027");
  await app.type("id:newchat-email-cc", "ops@creditbird.vn");
  await app.press("id:newchat-send");

  await app.waitUntil(() => startDirectCalls.length === 1, { timeout: 4000 });
  expect(startDirectCalls[0]?.channelAccountId).toBe(501);
  expect(startDirectCalls[0]?.channel).toBe("email");
  expect(startDirectCalls[0]?.target).toBe("ceo@partner.vn");
  expect(startDirectCalls[0]?.displayName).toBe("Anh Nam");
  expect(startDirectCalls[0]?.text).toBe("Xin chào");
  expect(startDirectCalls[0]?.subject).toBe("Đề xuất hợp tác 2027");
  expect(startDirectCalls[0]?.cc).toBe("ops@creditbird.vn");
});
