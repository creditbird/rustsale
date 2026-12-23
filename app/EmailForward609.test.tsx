/**
 * RS #609: Dedicated Email Forward Dialog (`ForwardEmailDialog` + `emailForward.ts` + `ConversationScreen` wiring)
 * Pure NSH TSX, 0 Rust, 0 raw hex, 0 `ring-focus`, 0 per-row signals.
 *
 * Run: cd app && nsh test --trace EmailForward609.test.tsx
 */
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { isValidEmailAddress, validateCcList } from "./stores/emailAccounts";
import {
  collectEmailRecipientSuggestions,
  executeForwardEmail,
  forwardableEmailAttachments,
  hasEmailHeaderControlChars,
  validateForwardEmailForm,
  type ExecuteForwardEmailDeps,
} from "./stores/emailForward";
import type { InboxItem } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";
import type { DirectChatAccount } from "./stores/inboxFilter";
import { ForwardEmailDialog } from "./components/conversation/ForwardEmailDialog";

const dir = `/tmp/rs-609-email-forward-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

const EMAIL_ACC_501: DirectChatAccount = {
  id: 501,
  channel: "email",
  displayName: "sales@creditbird.vn",
  label: "Sales Gmail",
  colorTag: "blue",
  isDefault: true,
  connectionStatus: "connected",
  status: "running",
  workerRunning: true,
};

const EMAIL_ACC_502: DirectChatAccount = {
  id: 502,
  channel: "email",
  displayName: "support@creditbird.vn",
  label: "Support Gmail",
  colorTag: "emerald",
  isDefault: false,
  connectionStatus: "connected",
  status: "running",
  workerRunning: true,
};

// =============================================================================
// 1. Unit Tests: CR/LF/NUL Guards, Form Validation, Suggestions & Attachment Filter
// =============================================================================

test("RS #609 unit: CR/LF/NUL guard on isValidEmailAddress, validateCcList & validateForwardEmailForm", () => {
  expect(hasEmailHeaderControlChars("normal@acme.vn")).toBe(false);
  expect(hasEmailHeaderControlChars("bad\r\nBcc: evil@x.com")).toBe(true);
  expect(hasEmailHeaderControlChars("bad\nline")).toBe(true);
  expect(hasEmailHeaderControlChars("bad\0nul")).toBe(true);

  // isValidEmailAddress blocks CR/LF/NUL even at edges
  expect(isValidEmailAddress("alice@acme.vn")).toBe(true);
  expect(isValidEmailAddress("alice@acme.vn\r\n")).toBe(false);
  expect(isValidEmailAddress("\nalice@acme.vn")).toBe(false);
  expect(isValidEmailAddress("ali\0ce@acme.vn")).toBe(false);

  // validateCcList blocks header injection inside display name before `<addr>`
  expect(validateCcList("Alice <alice@acme.vn>, bob@acme.vn")).toBe(null);
  expect(validateCcList("Alice\r\nBcc: evil@x.com <alice@acme.vn>")).not.toBe(null);
  expect(validateCcList("Alice\nBcc: evil@x.com <alice@acme.vn>")).not.toBe(null);
  expect(validateCcList("Alice\0 <alice@acme.vn>")).not.toBe(null);

  // Form validation
  expect(
    validateForwardEmailForm({
      account: null,
      to: "to@acme.vn",
      subject: "Fwd: Test",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: { ...EMAIL_ACC_501, channel: "zalo" },
      to: "to@acme.vn",
      subject: "Fwd: Test",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: EMAIL_ACC_501,
      to: "not-an-email",
      subject: "Fwd: Test",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: EMAIL_ACC_501,
      to: "to@acme.vn\r\nBcc: evil@x.com",
      subject: "Fwd: Test",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: EMAIL_ACC_501,
      to: "to@acme.vn",
      cc: "Alice\r\nBcc: evil@x.com <alice@acme.vn>",
      subject: "Fwd: Test",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: EMAIL_ACC_501,
      to: "to@acme.vn",
      subject: "Fwd: Test\r\nBcc: evil@x.com",
      body: "Hello",
    }).ok,
  ).toBe(false);

  expect(
    validateForwardEmailForm({
      account: EMAIL_ACC_501,
      to: "to@acme.vn",
      subject: "Fwd: Test",
      body: "   ",
      attachmentIds: [],
    }).ok,
  ).toBe(false);

  // Empty body IS allowed when >= 1 attachment is kept
  const emptyBodyWithAtt = validateForwardEmailForm({
    account: EMAIL_ACC_501,
    to: " to@acme.vn ",
    displayName: " Anh Nam ",
    cc: " cfo@acme.vn ",
    subject: " Fwd: Hợp đồng ",
    body: "   ",
    attachmentIds: [701],
  });
  expect(emptyBodyWithAtt.ok).toBe(true);
  if (emptyBodyWithAtt.ok) {
    expect(emptyBodyWithAtt.value).toEqual({
      channelAccountId: 501,
      to: "to@acme.vn",
      displayName: "Anh Nam",
      cc: "cfo@acme.vn",
      subject: "Fwd: Hợp đồng",
      body: "",
      attachmentIds: [701],
    });
  }

  // >16 attachments rejected
  const tooMany = validateForwardEmailForm({
    account: EMAIL_ACC_501,
    to: "to@acme.vn",
    subject: "Fwd: Many",
    body: "See attached",
    attachmentIds: Array.from({ length: 17 }, (_, i) => i + 1),
  });
  expect(tooMany.ok).toBe(false);
});

test("RS #609 unit: collectEmailRecipientSuggestions dedups inbox + leads, filters & respects excludeEmails", () => {
  const inboxItems: InboxItem[] = [
    {
      key: "lead:1",
      title: "Lan Phạm",
      lastMessagePreview: "Hi",
      lastMessageAt: "2026-12-23T06:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "email", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 10, channelAccountId: 501, channel: "email", conversationKind: "email_thread" }],
      participants: [{ identityId: 1, externalId: "lan@partner.vn", displayName: "Lan Phạm", participantRole: "member" }],
    },
    {
      key: "conv:11",
      title: "ops@beta.vn",
      lastMessagePreview: "Note",
      lastMessageAt: "2026-12-23T06:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "email", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 11, channelAccountId: 501, channel: "email", conversationKind: "email_thread" }],
      participants: [],
    },
    {
      // Non-email Zalo conversation must be ignored
      key: "conv:12",
      title: "Zalo Only",
      lastMessagePreview: "Hi",
      lastMessageAt: "2026-12-23T06:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 12, channelAccountId: 11, channel: "zalo", conversationKind: "direct" }],
      participants: [{ identityId: 2, externalId: "0901234567", displayName: "Zalo Only", participantRole: "member" }],
    },
  ];

  const leads = [
    { id: 100, name: "Lan Phạm", company: "Partner JSC", email: "LAN@PARTNER.VN" }, // duplicate case-insensitive
    { id: 101, name: "Trần Minh", company: "Gamma Tech", email: "minh@gamma.vn" },
    { id: 102, name: "Bad Lead", company: "NoEmail", email: "invalid-email" },
    { id: 103, name: "Self", company: "CreditBird", email: "sales@creditbird.vn" },
  ];

  const all = collectEmailRecipientSuggestions(inboxItems, leads, "", ["sales@creditbird.vn"]);
  expect(all.map((s) => s.email.toLowerCase())).toEqual(["lan@partner.vn", "ops@beta.vn", "minh@gamma.vn"]);
  // Duplicate inbox+lead enriches subtitle with company name
  expect(all[0]?.subtitle).toBe("Partner JSC");

  const filteredByName = collectEmailRecipientSuggestions(inboxItems, leads, "minh");
  expect(filteredByName.map((s) => s.email)).toEqual(["minh@gamma.vn"]);

  const filteredByCompany = collectEmailRecipientSuggestions(inboxItems, leads, "gamma");
  expect(filteredByCompany.map((s) => s.email)).toEqual(["minh@gamma.vn"]);
});

test("RS #609 unit: forwardableEmailAttachments strips inline CID, text/link & invalid rows", () => {
  const msg = {
    attachments: [
      { id: 1, mediaType: "image", mimeType: "image/png", fileName: "logo.png", metadataJson: JSON.stringify({ inlineCid: "brand-logo" }) },
      { id: 2, mediaType: "file", mimeType: "application/pdf", fileName: "hop-dong.pdf", sizeBytes: 120_000 },
      { id: 3, mediaType: "image", mimeType: "image/jpeg", fileName: "photo.jpg", sizeBytes: 80_000 },
      { id: 4, mediaType: "text", mimeType: "text/plain", attachmentType: "text" },
      { id: 5, mediaType: "link", mimeType: "", attachmentType: "link" },
      { id: 0, mediaType: "file", mimeType: "application/pdf", fileName: "zero.pdf" },
    ],
  } as unknown as TimelineMessage;

  const kept = forwardableEmailAttachments(msg, { cidMap: { "brand-logo": "attachments-spool/aaa.png" } });
  expect(kept.map((a) => a.id)).toEqual([2, 3]);
});

// =============================================================================
// 2. Unit Tests: executeForwardEmail Contract (0 / 1 / 3 attachments + Rollback)
// =============================================================================

function makeForwardRig(opts: {
  startDirect?: (args: Record<string, unknown>) => unknown;
  stage?: (convId: number, attId: number) => unknown;
  discard?: (stagedId: string) => unknown;
  sendMessage?: (args: Record<string, unknown>) => unknown;
} = {}) {
  const calls: Array<{ op: string; args: unknown }> = [];
  const deps: ExecuteForwardEmailDeps = {
    startDirect: async (args) => {
      calls.push({ op: "startDirect", args });
      if (opts.startDirect) return opts.startDirect(args);
      return { conversationId: 9001, messageId: 99001, channelAccountId: args.channelAccountId, status: "queued" };
    },
    stageFromAttachment: async (convId, attId) => {
      calls.push({ op: "stageFromAttachment", args: [convId, attId] });
      if (opts.stage) return opts.stage(convId, attId);
      return { stagedAttachmentId: `st-${convId}-${attId}` };
    },
    discardStagedAttachment: async (stagedId) => {
      calls.push({ op: "discardStagedAttachment", args: stagedId });
      if (opts.discard) return opts.discard(stagedId);
      return { ok: true };
    },
    sendMessage: async (args) => {
      calls.push({ op: "sendMessage", args });
      if (opts.sendMessage) return opts.sendMessage(args);
      return { messageId: 99002, status: "queued" };
    },
  };
  return { calls, deps };
}

test("RS #609 unit: executeForwardEmail with 0 attachments uses single startDirect with disableThreading", async () => {
  const rig = makeForwardRig();
  const res = await executeForwardEmail(
    {
      channelAccountId: 501,
      to: "dest@partner.vn",
      displayName: "Chị Lan",
      cc: "boss@partner.vn",
      subject: "Fwd: Báo giá",
      body: "Anh xem giúp em.\n\n---------- Thư được chuyển tiếp ----------",
      attachmentIds: [],
    },
    rig.deps,
  );

  expect(rig.calls.map((c) => c.op)).toEqual(["startDirect"]);
  expect(rig.calls[0]?.args).toEqual({
    channelAccountId: 501,
    channel: "email",
    phoneOrExternalId: "dest@partner.vn",
    target: "dest@partner.vn",
    displayName: "Chị Lan",
    subject: "Fwd: Báo giá",
    cc: "boss@partner.vn",
    initialMessage: "Anh xem giúp em.\n\n---------- Thư được chuyển tiếp ----------",
    text: "Anh xem giúp em.\n\n---------- Thư được chuyển tiếp ----------",
    disableThreading: true,
  });
  expect(res).toEqual({
    conversationId: 9001,
    messageId: 99001,
    channelAccountId: 501,
    status: "queued",
    stagedAttachmentIds: [],
  });
});

test("RS #609 unit: executeForwardEmail with 1 attachment sets both stagedAttachmentIds and stagedAttachmentId", async () => {
  const rig = makeForwardRig({
    startDirect: () => ({ conversationId: 9002, status: "created" }),
  });
  const res = await executeForwardEmail(
    {
      channelAccountId: 502,
      to: "dest@partner.vn",
      subject: "Fwd: Tài liệu",
      body: "Gửi bạn 1 file",
      attachmentIds: [701],
    },
    rig.deps,
  );

  expect(rig.calls.map((c) => c.op)).toEqual(["startDirect", "stageFromAttachment", "sendMessage"]);
  const startArgs = rig.calls[0]?.args as Record<string, unknown>;
  expect("initialMessage" in startArgs).toBe(false);
  expect("text" in startArgs).toBe(false);
  expect(startArgs.disableThreading).toBe(true);

  expect(rig.calls[1]?.args).toEqual([9002, 701]);
  expect(rig.calls[2]?.args).toEqual({
    conversationId: 9002,
    channelAccountId: 502,
    channel: "email",
    text: "Gửi bạn 1 file",
    subject: "Fwd: Tài liệu",
    stagedAttachmentIds: ["st-9002-701"],
    stagedAttachmentId: "st-9002-701",
    disableThreading: true,
  });
  expect(res.conversationId).toBe(9002);
  expect(res.stagedAttachmentIds).toEqual(["st-9002-701"]);
});

test("RS #609 unit: executeForwardEmail with 3 attachments stages sequentially and sends 1 multipart email", async () => {
  const rig = makeForwardRig({
    startDirect: () => ({ conversationId: 9003, status: "created" }),
  });
  const res = await executeForwardEmail(
    {
      channelAccountId: 501,
      to: "team@partner.vn",
      cc: "cfo@partner.vn",
      subject: "Fwd: 3 tệp",
      body: "Gửi đủ 3 tệp",
      attachmentIds: [701, 702, 703],
    },
    rig.deps,
  );

  expect(rig.calls.map((c) => c.op)).toEqual([
    "startDirect",
    "stageFromAttachment",
    "stageFromAttachment",
    "stageFromAttachment",
    "sendMessage",
  ]);
  expect(rig.calls[1]?.args).toEqual([9003, 701]);
  expect(rig.calls[2]?.args).toEqual([9003, 702]);
  expect(rig.calls[3]?.args).toEqual([9003, 703]);

  const sendArgs = rig.calls[4]?.args as Record<string, unknown>;
  expect(sendArgs.stagedAttachmentIds).toEqual(["st-9003-701", "st-9003-702", "st-9003-703"]);
  expect("stagedAttachmentId" in sendArgs).toBe(false);
  expect(sendArgs.disableThreading).toBe(true);
  expect(sendArgs.cc).toBe("cfo@partner.vn");
  expect(res.stagedAttachmentIds).toEqual(["st-9003-701", "st-9003-702", "st-9003-703"]);
});

test("RS #609 unit: executeForwardEmail rolls back staged attachments and NEVER sends when staging fails or returns empty id", async () => {
  // Case A: 2nd attachment throws
  const rigA = makeForwardRig({
    startDirect: () => ({ conversationId: 9004, status: "created" }),
    stage: (_conv, att) => {
      if (att === 702) throw { code: "forward_media_unavailable" };
      return { stagedAttachmentId: `st-9004-${att}` };
    },
  });
  let errA: string | null = null;
  try {
    await executeForwardEmail(
      {
        channelAccountId: 501,
        to: "dest@partner.vn",
        subject: "Fwd: Fail",
        body: "Body",
        attachmentIds: [701, 702, 703],
      },
      rigA.deps,
    );
  } catch (e) {
    errA = e instanceof Error ? e.message : String(e);
  }
  expect(errA).not.toBe(null);
  expect(errA).toContain("chưa được gửi");
  expect(rigA.calls.map((c) => c.op)).toEqual([
    "startDirect",
    "stageFromAttachment",
    "stageFromAttachment",
    "discardStagedAttachment",
  ]);
  expect(rigA.calls[3]?.args).toBe("st-9004-701");
  expect(rigA.calls.some((c) => c.op === "sendMessage")).toBe(false);

  // Case B: 3rd attachment returns missing stagedAttachmentId
  const rigB = makeForwardRig({
    startDirect: () => ({ conversationId: 9005, status: "created" }),
    stage: (_conv, att) => {
      if (att === 703) return {};
      return { stagedAttachmentId: `st-9005-${att}` };
    },
  });
  let errB: string | null = null;
  try {
    await executeForwardEmail(
      {
        channelAccountId: 501,
        to: "dest@partner.vn",
        subject: "Fwd: Missing ID",
        body: "Body",
        attachmentIds: [701, 702, 703],
      },
      rigB.deps,
    );
  } catch (e) {
    errB = e instanceof Error ? e.message : String(e);
  }
  expect(errB).not.toBe(null);
  expect(rigB.calls.filter((c) => c.op === "discardStagedAttachment").map((c) => c.args)).toEqual([
    "st-9005-701",
    "st-9005-702",
  ]);
  expect(rigB.calls.some((c) => c.op === "sendMessage")).toBe(false);
});

// =============================================================================
// 3. Static Invariants: 0 raw hex, 0 ring-focus, 0 per-row signals
// =============================================================================

test("RS #609 static invariants: ForwardEmailDialog has 0 raw hex, 0 ring-focus, 0 per-row signals", () => {
  const fnSrc = ForwardEmailDialog.toString();
  expect(/#[0-9a-fA-F]{3,8}\b/u.test(fnSrc)).toBe(false);
  expect(fnSrc.includes("ring-focus")).toBe(false);
  expect(fnSrc.includes("cursor-pointer")).toBe(true);
  // Everything from the root `<Modal testID="forward-email-dialog">` downward (including `<Each>` & `renderItem`)
  // must contain 0 `signal(` or `effect(` calls (zero per-row signals).
  const modalIdx = fnSrc.indexOf("forward-email-dialog");
  expect(modalIdx).toBeGreaterThan(0);
  const jsxTreeSrc = fnSrc.slice(modalIdx);
  expect(/\bsignal\s*\(/u.test(jsxTreeSrc)).toBe(false);
  expect(/\beffect\s*\(/u.test(jsxTreeSrc)).toBe(false);
});

// =============================================================================
// 4. Headless NSH UI Tests: All 3 Forward Entry Points, Account Switching,
//    Suggestions + Validation, Attachment Removal + Staging + Sending, and 0-Att Nav
// =============================================================================

test("RS #609 UI: 3 forward entry points, account default/switch, suggestions/validation, multi-att forward & 0-att navigation", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const startDirectCalls: Array<Record<string, unknown>> = [];
  const stageCalls: Array<{ conversationId: number; attachmentId: number }> = [];
  const sendMessageCalls: Array<Record<string, unknown>> = [];

  const originalInboxItem: InboxItem = {
    key: "lead:9101",
    kind: "customer",
    leadId: 9101,
    title: "Nguyễn Minh Anh",
    lastMessagePreview: "Nhờ chuyển tiếp hợp đồng",
    lastMessageAt: "2026-12-23T08:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "email", messageCount: 1, unreadCount: 0, channelAccountId: 502 }],
    replyTargets: [
      {
        conversationId: 910,
        channelAccountId: 502,
        channel: "email",
        accountDisplayName: "Support Gmail",
        conversationKind: "email_thread",
        lastInboundAt: "2026-12-23T08:00:00Z",
        messageCount: 1,
      },
    ],
    participants: [
      { identityId: 101, externalId: "minhanh@acme.vn", displayName: "Nguyễn Minh Anh", participantRole: "member" },
    ],
  };

  const existingPartnerInboxItem: InboxItem = {
    key: "lead:9102",
    kind: "customer",
    leadId: 9102,
    title: "Phạm Thị Lan",
    lastMessagePreview: "Hẹn gặp sáng mai",
    lastMessageAt: "2026-12-23T07:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "email", messageCount: 1, unreadCount: 0, channelAccountId: 501 }],
    replyTargets: [
      {
        conversationId: 911,
        channelAccountId: 501,
        channel: "email",
        accountDisplayName: "Sales Gmail",
        conversationKind: "email_thread",
        lastInboundAt: "2026-12-23T07:00:00Z",
        messageCount: 1,
      },
    ],
    participants: [
      { identityId: 102, externalId: "lan@partner.vn", displayName: "Phạm Thị Lan", participantRole: "member" },
    ],
  };

  const inboxItems: InboxItem[] = [originalInboxItem, existingPartnerInboxItem];
  const timelines = new Map<number, TimelineMessage[]>();

  // Message received on account 502 (NON-default, while 501 is default!) with 1 inline CID + 2 real attachments
  const originalMsg: TimelineMessage = {
    id: 9601,
    conversationId: 910,
    channelAccountId: 502,
    channel: "email",
    direction: "inbound",
    contentType: "text",
    textContent: "Anh gửi em bộ tài liệu hợp đồng 2027 để chuyển tiếp cho pháp chế nhé.",
    content: {
      subject: "Hợp đồng Enterprise 2027",
      from: "Nguyễn Minh Anh <minhanh@acme.vn>",
      fromName: "Nguyễn Minh Anh",
      to: "support@creditbird.vn",
      dateHeader: "Wed, 23 Dec 2026 15:00:00 +0700",
      cidMap: { "sig-logo": "attachments-spool/inline-logo.png" },
      htmlVersion: 2,
    },
    occurredAt: "2026-12-23T08:00:00Z",
    status: "received",
    senderDisplayName: "Nguyễn Minh Anh",
    attachments: [
      {
        id: 8001,
        mediaType: "image",
        mimeType: "image/png",
        fileName: "sig-logo.png",
        sizeBytes: 4096,
        metadataJson: JSON.stringify({ inlineCid: "sig-logo" }),
      },
      {
        id: 8002,
        mediaType: "file",
        mimeType: "application/pdf",
        fileName: "hop-dong-2027.pdf",
        sizeBytes: 256_000,
        localPath: "attachments-spool/hop-dong-2027.pdf",
      },
      {
        id: 8003,
        mediaType: "file",
        mimeType: "application/pdf",
        fileName: "phu-luc-gia.pdf",
        sizeBytes: 128_000,
        localPath: "attachments-spool/phu-luc-gia.pdf",
      },
    ],
    reactions: [],
  };

  timelines.set(910, [originalMsg]);
  timelines.set(911, [
    {
      id: 9602,
      conversationId: 911,
      channelAccountId: 501,
      channel: "email",
      direction: "inbound",
      contentType: "text",
      textContent: "Hẹn gặp sáng mai.",
      content: { subject: "Lịch họp", from: "lan@partner.vn", to: "sales@creditbird.vn" },
      occurredAt: "2026-12-23T07:00:00Z",
      status: "received",
      attachments: [],
      reactions: [],
    },
  ]);

  let nextNewConvId = 9950;

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 840,
    overrides: {
      "Conversations.directChatAccounts": () => [EMAIL_ACC_501, EMAIL_ACC_502],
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
        {
          id: 502,
          channel: "email",
          providerAccountKey: "email:support@creditbird.vn",
          displayName: "support@creditbird.vn",
          label: "Support Gmail",
          colorTag: "emerald",
          isDefault: false,
          enabled: true,
          connectionStatus: "connected",
          workerRunning: true,
          status: "running",
        },
      ],
      "Email.list": () => [
        {
          id: 501,
          channelAccountId: 501,
          name: "Sales Gmail",
          label: "Sales Gmail",
          colorTag: "blue",
          isDefault: true,
          enabled: true,
          fromEmail: "sales@creditbird.vn",
          connectionStatus: "connected",
        },
        {
          id: 502,
          channelAccountId: 502,
          name: "Support Gmail",
          label: "Support Gmail",
          colorTag: "emerald",
          isDefault: false,
          enabled: true,
          fromEmail: "support@creditbird.vn",
          connectionStatus: "connected",
        },
      ],
      "Leads.page": () => ({
        items: [
          { id: 301, name: "Trần Pháp Chế", company: "CreditBird Legal", email: "legal@creditbird.vn" },
        ],
        nextCursor: null,
      }),
      "Conversations.inboxPage": () => ({
        items: [...inboxItems],
        total: inboxItems.length,
        nextCursor: null,
        hasMore: false,
      }),
      "Conversations.inboxCounts": () => ({
        unread: 0,
        waiting: 0,
        byChannel: { email: inboxItems.length },
        present: ["email"],
      }),
      "ConversationActions.contactTimeline": (leadId: unknown) => {
        const lid = Number(leadId);
        if (lid === 9101) return { items: timelines.get(910) ?? [], nextCursor: null };
        if (lid === 9102) return { items: timelines.get(911) ?? [], nextCursor: null };
        return { items: [], nextCursor: null };
      },
      "Conversations.timeline": (convId: unknown) => ({
        items: timelines.get(Number(convId)) ?? [],
        nextCursor: null,
      }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
      "ConversationNetwork.startDirect": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        startDirectCalls.push(r);
        const convId = ++nextNewConvId;
        const targetEmail = String(r.target ?? r.phoneOrExternalId ?? "");
        const displayName = typeof r.displayName === "string" && r.displayName !== "" ? r.displayName : targetEmail;
        const accId = Number(r.channelAccountId ?? 501);
        const newInboxRow: InboxItem = {
          key: `conversation:${convId}`,
          kind: "unknown",
          conversationId: convId,
          title: displayName,
          lastMessagePreview: String(r.subject ?? "Chuyển tiếp"),
          lastMessageAt: "2026-12-23T08:10:00Z",
          unreadCount: 0,
          channels: [{ channel: "email", messageCount: 1, unreadCount: 0, channelAccountId: accId }],
          replyTargets: [
            {
              conversationId: convId,
              channelAccountId: accId,
              channel: "email",
              accountDisplayName: accId === 502 ? "Support Gmail" : "Sales Gmail",
              conversationKind: "email_thread",
              lastInboundAt: "2026-12-23T08:10:00Z",
              messageCount: 1,
            },
          ],
          participants: [{ identityId: convId, externalId: targetEmail, displayName, participantRole: "member" }],
        };
        inboxItems.unshift(newInboxRow);
        timelines.set(convId, [
          {
            id: convId * 10,
            conversationId: convId,
            channelAccountId: accId,
            channel: "email",
            direction: "outbound",
            contentType: "text",
            textContent: String(r.text ?? r.initialMessage ?? "Đang gửi tệp đính kèm"),
            content: {
              subject: String(r.subject ?? ""),
              from: accId === 502 ? "support@creditbird.vn" : "sales@creditbird.vn",
              to: targetEmail,
              ...(typeof r.cc === "string" ? { cc: r.cc } : {}),
              htmlVersion: 2,
            },
            occurredAt: "2026-12-23T08:10:00Z",
            status: "queued",
            attachments: [],
            reactions: [],
          },
        ]);
        const hasBody = typeof r.initialMessage === "string" || typeof r.text === "string";
        return {
          conversationId: convId,
          ...(hasBody ? { messageId: convId * 10 } : {}),
          channelAccountId: accId,
          status: hasBody ? "queued" : "created",
        };
      },
      "ConversationNetwork.stageFromAttachment": (convId: unknown, attId: unknown) => {
        const c = Number(convId);
        const a = Number(attId);
        stageCalls.push({ conversationId: c, attachmentId: a });
        return { stagedAttachmentId: `staged-${c}-${a}` };
      },
      "ConversationNetwork.discardStagedAttachment": () => ({ ok: true }),
      "ConversationActions.sendMessage": (req: unknown) => {
        const r = (req ?? {}) as Record<string, unknown>;
        sendMessageCalls.push(r);
        return { messageId: 99801, status: "queued" };
      },
    },
  });

  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:9101", { timeout: 8000 });
  await app.press("id:inbox-lead:9101");
  await app.waitFor("id:email-card-9601", { timeout: 8000 });

  // Capture ComposerBox values BEFORE any Forward click to verify ComposerBox is NEVER overwritten
  await app.waitFor("id:composer-email-subject", { timeout: 4000 });
  const initialComposerSubject = app.value("id:composer-email-subject");
  expect(initialComposerSubject).toBe("Re: Hợp đồng Enterprise 2027");

  // --- Entry Point 1: EmailMessageCard Header button (`email-forward-9601`) ---
  await app.press("id:email-forward-9601");
  await app.waitFor("id:forward-email-dialog", { timeout: 4000 });
  await app.waitFor("id:forward-email-account-select-trigger", { timeout: 4000 });
  expect(app.value("id:forward-email-subject")).toBe("Fwd: Hợp đồng Enterprise 2027");
  expect(app.value("id:forward-email-body")).toContain("Thư được chuyển tiếp");
  expect(app.value("id:composer-email-subject")).toBe(initialComposerSubject);
  expect(app.value("id:composer")).toBe("");
  // Default sending account MUST match message's channelAccountId (502 Support Gmail, NOT 501 Sales Gmail!)
  expect(has(app, "Email · Support Gmail")).toBe(true);
  await app.press("id:forward-email-cancel");
  await app.waitFor("id:forward-email-dialog", { state: "gone" });

  // --- Entry Point 2: EmailReaderModal button (`email-modal-forward`) ---
  await app.press("id:email-more-btn-9601");
  await app.waitFor("id:email-menu-fullscreen-9601", { timeout: 4000 });
  await app.press("id:email-menu-fullscreen-9601");
  await app.waitFor("id:email-reader-modal", { timeout: 4000 });
  await app.press("id:email-modal-forward");
  await app.waitFor("id:email-reader-modal", { state: "gone" });
  await app.waitFor("id:forward-email-dialog", { timeout: 4000 });
  expect(app.value("id:forward-email-subject")).toBe("Fwd: Hợp đồng Enterprise 2027");
  expect(app.value("id:composer")).toBe("");
  await app.press("id:forward-email-cancel");
  await app.waitFor("id:forward-email-dialog", { state: "gone" });

  // --- Entry Point 3: EmailMessageCard Footer button (`email-footer-forward-9601`) ---
  await app.press("id:email-footer-forward-9601");
  await app.waitFor("id:forward-email-dialog", { timeout: 4000 });
  await app.waitFor("id:forward-email-account-select-trigger", { timeout: 4000 });

  // Inline CID attachment (8001) MUST be hidden; genuine attachments (8002 & 8003) MUST be shown
  expect(app.shows("id:forward-email-att-8001")).toBe(false);
  expect(app.shows("id:forward-email-att-8002")).toBe(true);
  expect(app.shows("id:forward-email-att-8003")).toBe(true);

  // Switch sending account from 502 -> 501 (Sales Gmail)
  await app.press("id:forward-email-account-select-trigger");
  await app.waitFor("id:forward-email-account-501", { timeout: 4000 });
  await app.press("id:forward-email-account-501");

  // Validation guards: invalid To, invalid CC -> 0 RPC calls
  await app.type("id:forward-email-to", "sai-dinh-dang");
  await app.press("id:forward-email-submit");
  await app.waitFor("id:forward-email-error", { timeout: 4000 });
  expect(has(app, "email người nhận")).toBe(true);
  expect(startDirectCalls.length).toBe(0);

  // Pick quick suggestion from existing Email inbox conversation (`lan@partner.vn`)
  await app.clear("id:forward-email-to");
  await app.type("id:forward-email-to", "lan@partner");
  await app.waitFor("id:forward-email-suggestion-0", { timeout: 4000 });
  await app.press("id:forward-email-suggestion-0");
  expect(app.value("id:forward-email-to")).toBe("lan@partner.vn");

  // Then switch to Lead suggestion (`legal@creditbird.vn`)
  await app.clear("id:forward-email-to");
  await app.type("id:forward-email-to", "legal");
  await app.waitFor("id:forward-email-suggestion-0", { timeout: 4000 });
  await app.press("id:forward-email-suggestion-0");
  expect(app.value("id:forward-email-to")).toBe("legal@creditbird.vn");

  // Invalid CC rejected
  await app.type("id:forward-email-cc", "khong-hop-le");
  await app.press("id:forward-email-submit");
  await app.waitFor("id:forward-email-error", { timeout: 4000 });
  expect(has(app, "CC không hợp lệ")).toBe(true);
  expect(startDirectCalls.length).toBe(0);

  // Fix CC to valid value
  await app.clear("id:forward-email-cc");
  await app.type("id:forward-email-cc", "cfo@creditbird.vn");

  // Remove attachment 8003 -> keep ONLY 8002
  await app.press("id:forward-email-att-remove-8003");
  await app.waitFor("id:forward-email-att-8003", { state: "gone" });
  expect(app.shows("id:forward-email-att-8002")).toBe(true);

  // Submit with 1 remaining attachment (8002) -> startDirect (NO initialMessage/text) + stageFromAttachment(8002) + sendMessage
  await app.press("id:forward-email-submit");
  await app.waitFor("id:forward-email-dialog", { state: "gone", timeout: 6000 });
  await app.waitUntil(() => sendMessageCalls.length === 1, { timeout: 4000 });

  expect(startDirectCalls.length).toBe(1);
  expect(startDirectCalls[0]?.channelAccountId).toBe(501);
  expect(startDirectCalls[0]?.target).toBe("legal@creditbird.vn");
  expect(startDirectCalls[0]?.target).not.toBe("minhanh@acme.vn");
  expect(startDirectCalls[0]?.displayName).toBe("Trần Pháp Chế");
  expect(startDirectCalls[0]?.subject).toBe("Fwd: Hợp đồng Enterprise 2027");
  expect(startDirectCalls[0]?.cc).toBe("cfo@creditbird.vn");
  expect(startDirectCalls[0]?.disableThreading).toBe(true);
  expect("initialMessage" in startDirectCalls[0]!).toBe(false);
  expect("text" in startDirectCalls[0]!).toBe(false);

  expect(stageCalls).toEqual([{ conversationId: 9951, attachmentId: 8002 }]);
  expect(sendMessageCalls[0]?.conversationId).toBe(9951);
  expect(sendMessageCalls[0]?.channelAccountId).toBe(501);
  expect(sendMessageCalls[0]?.stagedAttachmentIds).toEqual(["staged-9951-8002"]);
  expect(sendMessageCalls[0]?.stagedAttachmentId).toBe("staged-9951-8002");
  expect(sendMessageCalls[0]?.disableThreading).toBe(true);
  expect(String(sendMessageCalls[0]?.text ?? "")).toContain("Thư được chuyển tiếp");

  // --- Scenario 5: 0-attachment forward to brand-new email -> 1 startDirect + switches to new conversation ---
  await app.press("id:inbox-lead:9101");
  await app.waitFor("id:email-card-9601", { timeout: 6000 });
  await app.press("id:email-footer-forward-9601");
  await app.waitFor("id:forward-email-dialog", { timeout: 4000 });
  await app.waitFor("id:forward-email-account-select-trigger", { timeout: 4000 });

  // Remove BOTH attachments -> 0 attachments left
  await app.press("id:forward-email-att-remove-8002");
  await app.press("id:forward-email-att-remove-8003");
  await app.waitFor("id:forward-email-att-empty", { timeout: 4000 });

  // Type a brand-new email directly (no suggestion clicked)
  await app.type("id:forward-email-to", "moi@external.vn");
  await app.press("id:forward-email-submit");
  await app.waitFor("id:forward-email-dialog", { state: "gone", timeout: 6000 });
  await app.waitUntil(() => startDirectCalls.length === 2, { timeout: 4000 });

  // 0 attachments -> NO new sendMessage call, NO new stageFromAttachment call
  expect(sendMessageCalls.length).toBe(1);
  expect(stageCalls.length).toBe(1);
  expect(startDirectCalls[1]?.channelAccountId).toBe(502); // kept default original account 502!
  expect(startDirectCalls[1]?.target).toBe("moi@external.vn");
  expect(startDirectCalls[1]?.disableThreading).toBe(true);
  expect(String(startDirectCalls[1]?.initialMessage ?? "")).toContain("Thư được chuyển tiếp");
  expect(String(startDirectCalls[1]?.text ?? "")).toContain("Thư được chuyển tiếp");

  // App automatically refreshes inbox & navigates straight to the newly created conversation (9952)
  await app.waitFor("id:inbox-conversation:9952", { timeout: 6000 });
  await app.waitFor("id:email-card-99520", { timeout: 6000 });
});
