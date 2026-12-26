/**
 * RS #580: Enterprise Email Reader (Gmail/Outlook/Proton) + Duplicate `Email · Demo Mail` Pill Fix
 * Pure TSX (NSH v0.10.1), 0 Rust, 0 per-row signals, 0 raw hex in TSX.
 *
 * Run: cd app && nsh test --trace EmailEnterpriseReader580.test.tsx
 */
import { expect, test } from "nsh/test";
import { Storage } from "nsh";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { useDesktopDaemonCaller } from "./stores/daemon";
import { engineHandlers } from "./stores/engineBridge";
import { parseEmailMessageMeta } from "./stores/emailAccounts";
import {
  ALLOWED_IMAGE_SENDERS_STORAGE_KEY,
  EMAIL_CSP_ALLOWED,
  EMAIL_CSP_BLOCKED,
  allowImageSender,
  buildForwardDraftText,
  buildReplyAllCc,
  buildSandboxedEmailHtml,
  cleanLegacyEmailSnippet,
  cleanLegacyEmailText,
  extractWebViewDeniedUrl,
  filterEmailAttachments,
  formatForwardSubject,
  isSenderImagesAllowed,
  loadAllowedImageSenders,
  loadEmailHtmlSpool,
  openEmailExternalUrl,
  parseAuthSummary,
  parseEmailSender,
  resetAllowedImageSendersForTests,
  sanitizeEmailHtml,
  sanitizeEmailLinkUrl,
  splitQuotedHtml,
  splitQuotedPlainText,
  useEmailSpoolFsForTests,
  validateCidSpoolPath,
  validateHtmlSpoolPath,
} from "./stores/emailReader";
import {
  canFilterConversationTargets,
  dedupeComposerReplyTargets,
  evaluateStickyReplyMismatch,
  filterMessagesByTargetKeys,
  resolveComposerTargetForActiveKeys,
  resolveTargetFilterOptions,
  type InboxItem,
  type InboxReplyTarget,
} from "./stores/conversationAdv";
import type { ConversationAttachment, TimelineMessage } from "./stores/format";
import { EmailMessageCard } from "./components/conversation/EmailMessageCard";
import { EmailReaderModal } from "./components/conversation/EmailReaderModal";

const dir = `/tmp/rs-580-email-reader-${Date.now()}`;
const has = (app: Awaited<ReturnType<typeof openTestApp>>, text: string) =>
  app.texts().some((t) => t.includes(text));

// 1x1 transparent PNG bytes
const TINY_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  31, 21, 196, 137, 0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

// =============================================================================
// 1. Pure Unit Tests: Extended EmailMessageMeta, Email.syncNow, Legacy Cleaner,
//    Quoted Text, Spool Loader + CID + CSP + Sanitizer + Link Guard + Reply All
// =============================================================================

test("RS #580 unit: extended EmailMessageMeta, Email.syncNow backfill forwarding & inlineCid attachment filter", async () => {
  const meta = parseEmailMessageMeta({
    content: {
      subject: "Báo giá Enterprise 2027",
      from: "Minh Anh <minhanh@example.com>",
      fromName: "Nguyễn Minh Anh",
      to: "sales@creditbird.vn, ops@creditbird.vn",
      cc: "cfo@example.com, sales@creditbird.vn",
      replyTo: "reply@example.com",
      dateHeader: "Wed, 23 Dec 2026 07:30:00 +0700",
      htmlSpoolPath: `email-html-spool/${SHA_A}.html`,
      hasHtml: true,
      isRichHtml: true,
      hasRemoteImages: true,
      cidMap: { "<Logo@Acme>": `attachments-spool/${SHA_B}.png` },
      listUnsubscribe: "https://example.com/unsubscribe?id=42",
      authSummary: "spf=pass; dkim=pass; dmarc=pass",
      htmlVersion: 2,
    },
  });

  expect(meta).not.toBeNull();
  expect(meta?.fromName).toBe("Nguyễn Minh Anh");
  expect(meta?.htmlSpoolPath).toBe(`email-html-spool/${SHA_A}.html`);
  expect(meta?.hasHtml).toBe(true);
  expect(meta?.isRichHtml).toBe(true);
  expect(meta?.hasRemoteImages).toBe(true);
  expect(meta?.cidMap).toEqual({ "logo@acme": `attachments-spool/${SHA_B}.png` });
  expect(meta?.listUnsubscribe).toBe("https://example.com/unsubscribe?id=42");
  expect(meta?.authSummary).toBe("spf=pass; dkim=pass; dmarc=pass");
  expect(meta?.htmlVersion).toBe(2);

  // Auth summary badges
  const badges = parseAuthSummary(meta?.authSummary);
  expect(badges.map((b) => [b.protocol, b.status])).toEqual([
    ["SPF", "pass"],
    ["DKIM", "pass"],
    ["DMARC", "pass"],
  ]);

  // Inline CID attachment hidden (both via metadataJson.inlineCid AND localPath fallback when worker omits metadataJson); regular PDF preserved
  const atts: ConversationAttachment[] = [
    {
      id: 1,
      mediaType: "image",
      mimeType: "image/png",
      fileName: "logo.png",
      metadataJson: JSON.stringify({ inlineCid: "logo@acme" }),
    },
    {
      id: 3,
      mediaType: "image",
      mimeType: "image/png",
      fileName: "logo-no-meta.png",
      localPath: `attachments-spool/${SHA_B}.png`,
    },
    {
      id: 2,
      mediaType: "file",
      mimeType: "application/pdf",
      fileName: "bao-gia.pdf",
      sizeBytes: 120_000,
    },
  ];
  const visible = filterEmailAttachments(atts, meta?.cidMap);
  expect(visible.map((a) => a.id)).toEqual([2]);

  // Reply All CC excludes sender & own email accounts
  expect(buildReplyAllCc(meta, ["sales@creditbird.vn"])).toBe("ops@creditbird.vn, cfo@example.com");
  expect(formatForwardSubject("Fwd: FW: Báo giá Q1")).toBe("Fwd: Báo giá Q1");
  expect(parseEmailSender(meta, "Fallback")).toEqual({ name: "Nguyễn Minh Anh", email: "minhanh@example.com" });

  // Email.syncNow forwards accountId, backfillHtml, backfillLimit
  const daemonCalls: Array<{ target: string; op: string; args?: Record<string, unknown> }> = [];
  useDesktopDaemonCaller(async (target, op, args) => {
    daemonCalls.push({ target, op, args });
    return { ok: true, syncedAccounts: 1, fetchedMessages: 2, backfilledMessages: 15 };
  });
  try {
    const h = engineHandlers();
    const res = (await h["Email.syncNow"]([
      { accountId: 501, backfillHtml: true, backfillLimit: 25 },
    ])) as Record<string, unknown>;
    expect(res.backfilledMessages).toBe(15);
    expect(daemonCalls[0]).toEqual({
      target: "email",
      op: "email.syncNow",
      args: { accountId: 501, backfillHtml: true, backfillLimit: 25 },
    });
  } finally {
    useDesktopDaemonCaller(null);
  }
});

test("RS #580 unit: fallback cleaner, quoted text splitter (plain + HTML), HTML spool + cid + CSP + link guard", async () => {
  // Legacy MSO garbage + broken `">` + Vietnamese entities + control char `&#x8;`
  const dirty = `96 <!--[if mso]><xml><o:PixelsPerInch>96</o:PixelsPerInch></xml><![endif]--> "> Xin ch&agrave;o anh,&nbsp;C&acirc;u trả lời&#x8; c&#x1EE7;a em &#273;&acirc;y.`;
  const cleaned = cleanLegacyEmailText(dirty);
  expect(cleaned).toBe("Xin chào anh, Câu trả lời của em đây.");
  expect(cleanLegacyEmailSnippet(dirty)).toBe("Xin chào anh, Câu trả lời của em đây.");
  // Normal leading number in business message must NOT be stripped
  expect(cleanLegacyEmailText("96 triệu đồng trọn gói")).toBe("96 triệu đồng trọn gói");

  // Quoted text splitting: English, Vietnamese, Outlook separator, > block
  const enSplit = splitQuotedPlainText("Cảm ơn anh nhé!\n\nOn Wed, Dec 23, 2026 at 10:00 AM Minh <m@example.com> wrote:\n> Báo giá cũ");
  expect(enSplit.main).toBe("Cảm ơn anh nhé!");
  expect(enSplit.quoted).toContain("On Wed, Dec 23");

  const viSplit = splitQuotedPlainText("Đã nhận đủ hồ sơ.\n\nVào 10:15 Th 4, 23 thg 12 2026 An <an@co.vn> đã viết:\n> Gửi anh hồ sơ");
  expect(viSplit.main).toBe("Đã nhận đủ hồ sơ.");
  expect(viSplit.quoted).toContain("đã viết:");

  const origSplit = splitQuotedPlainText("OK chốt lịch.\n-----Original Message-----\nFrom: a@b.vn\nHi");
  expect(origSplit.main).toBe("OK chốt lịch.");
  expect(origSplit.quoted).toContain("Original Message");

  // HTML quote splitting (`.gmail_quote` and `<blockquote>`)
  const htmlSplit = splitQuotedHtml(
    `<p>Chào team, xem lịch họp nhé.</p><div class="gmail_quote"><div>On Tue wrote:</div><blockquote>Old reply</blockquote></div>`,
  );
  expect(htmlSplit.mainHtml).toContain("Chào team, xem lịch họp nhé.");
  expect(htmlSplit.mainHtml).not.toContain("Old reply");
  expect(htmlSplit.quotedHtml).toContain("Old reply");

  // Path validation
  expect(validateHtmlSpoolPath(`email-html-spool/${SHA_A}.html`)).toBe(`email-html-spool/${SHA_A}.html`);
  expect(validateHtmlSpoolPath("../etc/passwd")).toBeNull();
  expect(validateHtmlSpoolPath("email-html-spool/short.html")).toBeNull();
  expect(validateCidSpoolPath(`attachments-spool/${SHA_B}.png`)).toBe(`attachments-spool/${SHA_B}.png`);
  expect(validateCidSpoolPath("attachments-spool/../evil.png")).toBeNull();

  // Defense-in-depth sanitizer + CSP + Outlook Paper
  const xssHtml =
    `<base href="https://evil.test"><meta http-equiv="Content-Security-Policy" content="default-src *">` +
    `<script>alert(1)</script><iframe src="https://evil.test"></iframe>` +
    `<a href="javascript:alert(2)" onclick="steal()">Bad</a>` +
    `<p onload="evil()">Nội dung sạch</p><img src="https://cdn.example.com/banner.png">`;
  const safeHtml = sanitizeEmailHtml(xssHtml);
  expect(safeHtml).not.toContain("<script");
  expect(safeHtml).not.toContain("<iframe");
  expect(safeHtml).not.toContain("<base");
  expect(safeHtml).not.toContain("onclick");
  expect(safeHtml).not.toContain("onload");
  expect(safeHtml).not.toContain("javascript:");
  expect(safeHtml).toContain("Nội dung sạch");

  const docBlocked = buildSandboxedEmailHtml(safeHtml, { allowRemoteImages: false, paperMode: "light" });
  expect(docBlocked).toContain(EMAIL_CSP_BLOCKED);
  expect(docBlocked).toContain("color-scheme: light");

  const docAllowedDark = buildSandboxedEmailHtml(safeHtml, { allowRemoteImages: true, paperMode: "dark" });
  expect(docAllowedDark).toContain(EMAIL_CSP_ALLOWED);
  expect(docAllowedDark).toContain("color-scheme: dark");

  // Spool loader + CID inline image resolution using in-memory fake fs
  const htmlBytes = new TextEncoder().encode(
    `<html><body><img src="cid:logo@acme"><p>Hello CID</p><img src="https://cdn.example.com/pic.jpg"></body></html>`,
  );
  const loaded = await loadEmailHtmlSpool(
    `email-html-spool/${SHA_A}.html`,
    { "logo@acme": `attachments-spool/${SHA_B}.png` },
    "/fake-data",
    {
      async lstat(p) {
        if (p.endsWith(`${SHA_A}.html`)) return { isFile: () => true, isSymbolicLink: () => false, size: htmlBytes.byteLength };
        if (p.endsWith(`${SHA_B}.png`)) return { isFile: () => true, isSymbolicLink: () => false, size: TINY_PNG.byteLength };
        throw new Error("ENOENT");
      },
      async readFile(p) {
        if (p.endsWith(`${SHA_A}.html`)) return htmlBytes;
        if (p.endsWith(`${SHA_B}.png`)) return TINY_PNG;
        throw new Error("ENOENT");
      },
    },
  );
  expect(loaded).not.toBeNull();
  expect(loaded?.resolvedCidCount).toBe(1);
  expect(loaded?.sanitizedHtml).toContain("data:image/png;base64,");
  expect(loaded?.hasRemoteImages).toBe(true);

  // WebView onError (ERR_ACCESS_DENIED) link extraction & strict scheme validation
  expect(extractWebViewDeniedUrl({ code: "ERR_ACCESS_DENIED", url: "https://creditbird.vn/pricing" })).toBe(
    "https://creditbird.vn/pricing",
  );
  expect(
    extractWebViewDeniedUrl({
      code: "ERR_ACCESS_DENIED",
      message: "Navigation to https://example.com/docs?a=1 refused by capabilities",
    }),
  ).toBe("https://example.com/docs?a=1");
  expect(
    extractWebViewDeniedUrl({
      code: "ERR_ACCESS_DENIED",
      message: "Blocked navigation mailto:sales@creditbird.vn?subject=Hello",
    }),
  ).toBe("mailto:sales@creditbird.vn?subject=Hello");
  expect(extractWebViewDeniedUrl({ code: "ERR_ACCESS_DENIED", url: "javascript:alert(1)" })).toBeNull();
  expect(extractWebViewDeniedUrl({ code: "ERR_ACCESS_DENIED", url: "file:///etc/passwd" })).toBeNull();
  expect(sanitizeEmailLinkUrl("data:text/html,<script>1</script>")).toBeNull();
  expect(sanitizeEmailLinkUrl("-https://evil.test")).toBeNull();

  // Safe mailto + https opener via argv array
  const runCalls: Array<{ program: string; args: string[] }> = [];
  const fakeDeps = {
    platform: "linux",
    run: async (program: string, args: string[]) => {
      runCalls.push({ program, args });
      return { code: 0, signal: null, stdout: "", stderr: "" };
    },
  };
  expect((await openEmailExternalUrl("https://creditbird.vn/demo", fakeDeps)).opened).toBe(true);
  expect((await openEmailExternalUrl("mailto:ceo@example.com?subject=Hi", fakeDeps)).opened).toBe(true);
  expect((await openEmailExternalUrl("javascript:alert(1)", fakeDeps)).opened).toBe(false);
  expect(runCalls).toEqual([
    { program: "xdg-open", args: ["https://creditbird.vn/demo"] },
    { program: "xdg-open", args: ["mailto:ceo@example.com?subject=Hi"] },
  ]);

  // Persistent sender whitelist (`rsale.email.allowedImageSenders`)
  resetAllowedImageSendersForTests();
  await Storage.removeItem(ALLOWED_IMAGE_SENDERS_STORAGE_KEY);
  expect(isSenderImagesAllowed("newsletter@stripe.com")).toBe(false);
  await allowImageSender("Stripe <newsletter@stripe.com>");
  expect(isSenderImagesAllowed("newsletter@stripe.com")).toBe(true);
  resetAllowedImageSendersForTests();
  await loadAllowedImageSenders();
  expect(isSenderImagesAllowed("newsletter@stripe.com")).toBe(true);
  await Storage.removeItem(ALLOWED_IMAGE_SENDERS_STORAGE_KEY);

  // Forward draft builder
  const fwdText = buildForwardDraftText(
    { textContent: "96  Xin chào", occurredAt: "2026-12-23T06:00:00Z", senderDisplayName: "An" },
    { subject: "Hợp đồng", from: "an@example.com", to: "sales@creditbird.vn", cc: null, replyTo: null, messageId: null, inReplyTo: null, references: null },
  );
  expect(fwdText).toContain("Thư được chuyển tiếp");
  expect(fwdText).toContain("Xin chào");
});

// =============================================================================
// 2. Pure Unit Tests: Duplicate `Email · Demo Mail` Pill Fix
// =============================================================================

test("RS #580 unit: deduplicate same-(channel, channelAccountId) replyTargets in filter bar & composer", () => {
  const accMap = new Map([
    [501, { id: 501, channel: "email", label: "Demo Mail", displayName: "demo.user@example.com", colorTag: "blue" }],
    [502, { id: 502, channel: "email", label: "Sales Gmail", displayName: "sales@creditbird.vn", colorTag: "emerald" }],
  ]);

  // Case 1: 1 contact with 4 email_threads ALL belonging to the SAME account (501: Demo Mail)
  const sameAccountTargets: InboxReplyTarget[] = [
    { conversationId: 1001, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T01:00:00Z", messageCount: 3, unreadCount: 1 },
    { conversationId: 1002, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T03:00:00Z", messageCount: 5, unreadCount: 0 },
    { conversationId: 1003, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T02:00:00Z", messageCount: 2, unreadCount: 2 },
    { conversationId: 1004, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T00:30:00Z", messageCount: 1, unreadCount: 0 },
  ];
  const singleAccEmailLead: InboxItem = {
    key: "lead:5801",
    kind: "customer",
    leadId: 5801,
    title: "Khách 4 Thread Email",
    lastMessagePreview: "Xin báo giá",
    lastMessageAt: "2026-12-23T03:00:00Z",
    unreadCount: 3,
    channels: [{ channel: "email", messageCount: 11, unreadCount: 3, channelAccountId: 501 }],
    replyTargets: sameAccountTargets,
  };

  const singleOpts = resolveTargetFilterOptions(singleAccEmailLead, accMap);
  expect(singleOpts).toHaveLength(1);
  expect(singleOpts[0]?.conversationIds).toEqual([1001, 1002, 1003, 1004]);
  // Only 1 option -> filter bar MUST auto-hide!
  expect(canFilterConversationTargets(singleAccEmailLead, accMap)).toBe(false);

  // Composer deduplicates 4 threads of account 501 into 1 single target (keeping selectedTargetId or newest)
  const dedupedDefault = dedupeComposerReplyTargets(sameAccountTargets, null);
  expect(dedupedDefault).toHaveLength(1);
  expect(dedupedDefault[0]?.conversationId).toBe(1002); // newest lastInboundAt
  const dedupedSelected = dedupeComposerReplyTargets(sameAccountTargets, 1003);
  expect(dedupedSelected).toHaveLength(1);
  expect(dedupedSelected[0]?.conversationId).toBe(1003); // preserves explicitly chosen thread

  // Sticky-Reply Guard does NOT falsely warn between two threads of the SAME account 501
  expect(evaluateStickyReplyMismatch(sameAccountTargets, 1003, accMap).mismatch).toBe(false);

  // Case 2: 2 DISTINCT Email accounts (501 with 2 threads + 502 with 2 threads) -> EXACTLY 2 distinct pills!
  const twoAccountTargets: InboxReplyTarget[] = [
    { conversationId: 2001, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T04:00:00Z", messageCount: 4, unreadCount: 1 },
    { conversationId: 2002, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T02:00:00Z", messageCount: 3, unreadCount: 0 },
    { conversationId: 2003, channelAccountId: 502, channel: "email", accountDisplayName: "Sales Gmail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T03:00:00Z", messageCount: 6, unreadCount: 2 },
    { conversationId: 2004, channelAccountId: 502, channel: "email", accountDisplayName: "Sales Gmail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T01:00:00Z", messageCount: 2, unreadCount: 0 },
  ];
  const twoAccLead: InboxItem = {
    key: "lead:5802",
    kind: "customer",
    leadId: 5802,
    title: "Khách 2 Tài khoản Email",
    lastMessagePreview: "Trao đổi hợp đồng",
    lastMessageAt: "2026-12-23T04:00:00Z",
    unreadCount: 3,
    channels: [{ channel: "email", messageCount: 15, unreadCount: 3 }],
    replyTargets: twoAccountTargets,
  };

  expect(canFilterConversationTargets(twoAccLead, accMap)).toBe(true);
  const twoOpts = resolveTargetFilterOptions(twoAccLead, accMap);
  expect(twoOpts).toHaveLength(2);
  expect(twoOpts.map((o) => [o.label, o.messageCount, o.unreadCount, o.conversationIds])).toEqual([
    ["Email · Demo Mail", 7, 1, [2001, 2002]],
    ["Email · Sales Gmail", 8, 2, [2003, 2004]],
  ]);

  // Filtering by account 502 (`conv:2003`) keeps messages from BOTH threads 2003 and 2004!
  const sampleMsgs: TimelineMessage[] = [
    { id: 1, conversationId: 2001, channelAccountId: 501, channel: "email", direction: "inbound", textContent: "t1", occurredAt: "2026-12-23T01:00:00Z", status: "received" },
    { id: 2, conversationId: 2002, channelAccountId: 501, channel: "email", direction: "inbound", textContent: "t2", occurredAt: "2026-12-23T02:00:00Z", status: "received" },
    { id: 3, conversationId: 2003, channelAccountId: 502, channel: "email", direction: "inbound", textContent: "t3", occurredAt: "2026-12-23T03:00:00Z", status: "received" },
    { id: 4, conversationId: 2004, channelAccountId: 502, channel: "email", direction: "inbound", textContent: "t4", occurredAt: "2026-12-23T04:00:00Z", status: "received" },
  ];
  expect(filterMessagesByTargetKeys(sampleMsgs, twoAccLead, ["conv:2003"], accMap).map((m) => m.id)).toEqual([3, 4]);
  expect(resolveComposerTargetForActiveKeys(twoAccountTargets, 2001, ["conv:2003"])?.channelAccountId).toBe(502);
  expect(dedupeComposerReplyTargets(twoAccountTargets, 2004).map((t) => [t.channelAccountId, t.conversationId])).toEqual([
    [501, 2001],
    [502, 2004],
  ]);
  expect(evaluateStickyReplyMismatch(twoAccountTargets, 2003, accMap).mismatch).toBe(true);
});

// =============================================================================
// 3. Static Architecture Invariants: 0 Per-Row Signals, 0 Raw Hex in TSX
// =============================================================================

test("RS #580 static: EmailMessageCard has 0 per-row signals & 0 raw hex; EmailReaderModal has 0 raw hex", () => {
  const cardSrc = EmailMessageCard.toString();
  const modalSrc = EmailReaderModal.toString();
  const rawHexRe = /#[0-9a-fA-F]{3,8}\b/;

  expect(/\bsignal\s*\(/.test(cardSrc)).toBe(false);
  expect(/\beffect\s*\(/.test(cardSrc)).toBe(false);
  expect(rawHexRe.test(cardSrc)).toBe(false);
  expect(rawHexRe.test(modalSrc)).toBe(false);
  expect(cardSrc.includes("cursor-pointer")).toBe(true);
});

// =============================================================================
// 4. Full Headless NSH UI + Trace Test: Enterprise Email Card, Accordion,
//    Quoted `•••`, Details Popover, Fullscreen Modal, Reply All, Deduped Pills
// =============================================================================

test("RS #580 UI: Enterprise Email Reader card, accordion, quote toggle, details popover, modal, Reply All & deduped pills", async () => {
  resetAllowedImageSendersForTests();
  await Demo.prepare(dir);
  await startTestCore(dir);

  // Provide in-memory spool files for `email-html-spool` & `attachments-spool` (both are strictly read-only in nsh.json)
  const sampleRichHtml = new TextEncoder().encode(
    `<html><body><h2>Báo giá Gói Enterprise 2027</h2><img src="cid:brand-logo" alt="Logo"/><p>Xin chào anh Tri, xem chi tiết tại <a href="https://creditbird.vn/enterprise">CreditBird Enterprise</a>.</p><img src="https://cdn.creditbird.vn/hero.jpg"/></body></html>`,
  );
  useEmailSpoolFsForTests({
    async lstat(p) {
      if (p.endsWith(`email-html-spool/${SHA_A}.html`)) {
        return { isFile: () => true, isSymbolicLink: () => false, size: sampleRichHtml.byteLength };
      }
      if (p.endsWith(`attachments-spool/${SHA_B}.png`)) {
        return { isFile: () => true, isSymbolicLink: () => false, size: TINY_PNG.byteLength };
      }
      throw new Error("ENOENT");
    },
    async readFile(p) {
      if (p.endsWith(`email-html-spool/${SHA_A}.html`)) return sampleRichHtml;
      if (p.endsWith(`attachments-spool/${SHA_B}.png`)) return TINY_PNG;
      throw new Error("ENOENT");
    },
  });

  const singleAccEmailLead: InboxItem = {
    key: "lead:8801",
    kind: "customer",
    leadId: 8801,
    title: "Nguyễn Minh Anh",
    lastMessagePreview: `96 <!--[if mso]>junk<![endif]--> "> Xin ch&agrave;o anh,&nbsp;b&aacute;o gi&aacute;&#x8; Enterprise`,
    lastMessageAt: "2026-12-23T07:30:00Z",
    unreadCount: 1,
    channels: [{ channel: "email", messageCount: 3, unreadCount: 1, channelAccountId: 501 }],
    replyTargets: [
      { conversationId: 881, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T05:00:00Z", messageCount: 1 },
      { conversationId: 882, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T06:00:00Z", messageCount: 1 },
      { conversationId: 883, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T07:30:00Z", messageCount: 1 },
    ],
  };

  const twoAccEmailLead: InboxItem = {
    key: "lead:8802",
    kind: "customer",
    leadId: 8802,
    title: "Trần Hải Nam (2 Tài khoản)",
    lastMessagePreview: "Xác nhận lịch demo",
    lastMessageAt: "2026-12-23T07:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "email", messageCount: 4, unreadCount: 0 }],
    replyTargets: [
      { conversationId: 891, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T07:00:00Z", messageCount: 2 },
      { conversationId: 892, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T06:30:00Z", messageCount: 1 },
      { conversationId: 893, channelAccountId: 502, channel: "email", accountDisplayName: "Support Gmail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T06:00:00Z", messageCount: 1 },
    ],
  };

  const threadMessages: TimelineMessage[] = [
    {
      id: 9501,
      conversationId: 881,
      channelAccountId: 501,
      channel: "email",
      direction: "inbound",
      contentType: "text",
      textContent: `96 "> Ch&agrave;o team, cho b&ecirc;n m&igrave;nh h&#x1ECF;i gi&aacute;.\n\nOn Tue, Dec 22, 2026 at 9:00 AM Sales <demo.user@example.com> wrote:\n> Lịch sử trích dẫn cũ ở đây`,
      content: {
        subject: "Hỏi báo giá gói Enterprise",
        from: "Nguyễn Minh Anh <minhanh@example.com>",
        fromName: "Nguyễn Minh Anh",
        to: "demo.user@example.com",
        dateHeader: "Tue, 22 Dec 2026 09:30:00 +0700",
        htmlVersion: 0,
      },
      occurredAt: "2026-12-22T02:30:00Z",
      status: "received",
      senderDisplayName: "Nguyễn Minh Anh",
      attachments: [],
      reactions: [],
    },
    {
      id: 9502,
      conversationId: 882,
      channelAccountId: 501,
      channel: "email",
      direction: "outbound",
      contentType: "text",
      textContent: "Em gửi anh khung giá sơ bộ ạ.\n\nVào 10:00 Th 3, 22 thg 12 2026 Minh Anh đã viết:\n> Cho bên mình hỏi giá",
      content: {
        subject: "Re: Hỏi báo giá gói Enterprise",
        from: "Demo Mail <demo.user@example.com>",
        to: "minhanh@example.com",
        dateHeader: "Tue, 22 Dec 2026 10:15:00 +0700",
      },
      occurredAt: "2026-12-22T03:15:00Z",
      status: "sent",
      senderDisplayName: "Demo Mail",
      attachments: [],
      reactions: [],
    },
    {
      id: 9503,
      conversationId: 883,
      channelAccountId: 501,
      channel: "email",
      direction: "inbound",
      contentType: "text",
      textContent: "Cảm ơn em, anh xem bản HTML chi tiết và file PDF đính kèm nhé.",
      content: {
        subject: "Re: Hỏi báo giá gói Enterprise",
        from: "Nguyễn Minh Anh <minhanh@example.com>",
        fromName: "Nguyễn Minh Anh",
        to: "demo.user@example.com, legal@example.com",
        cc: "cfo@example.com",
        replyTo: "minhanh@example.com",
        dateHeader: "Wed, 23 Dec 2026 14:30:00 +0700",
        htmlSpoolPath: `email-html-spool/${SHA_A}.html`,
        hasHtml: true,
        isRichHtml: true,
        hasRemoteImages: true,
        cidMap: { "brand-logo": `attachments-spool/${SHA_B}.png` },
        listUnsubscribe: "https://example.com/unsubscribe?u=1",
        authSummary: "spf=pass; dkim=pass; dmarc=pass",
        htmlVersion: 2,
      },
      occurredAt: "2026-12-23T07:30:00Z",
      status: "received",
      senderDisplayName: "Nguyễn Minh Anh",
      attachments: [
        {
          id: 7501,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "brand-logo.png",
          metadataJson: JSON.stringify({ inlineCid: "brand-logo" }),
        },
        {
          id: 7502,
          mediaType: "file",
          mimeType: "application/pdf",
          fileName: "bao-gia-enterprise.pdf",
          sizeBytes: 312_000,
          localPath: "attachments-spool/bao-gia.pdf",
        },
      ],
      reactions: [],
    },
  ];

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => [
        {
          id: 501,
          channel: "email",
          providerAccountKey: "email:demo.user@example.com",
          displayName: "demo.user@example.com",
          label: "Demo Mail",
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
      "Conversations.inboxPage": () => ({
        items: [singleAccEmailLead, twoAccEmailLead],
        total: 2,
        nextCursor: null,
        hasMore: false,
      }),
      "Conversations.inboxCounts": () => ({
        unread: 1,
        waiting: 1,
        byChannel: { email: 1 },
        present: ["email"],
      }),
      "ConversationActions.contactTimeline": (leadId: unknown) => {
        if (Number(leadId) === 8801) return { items: threadMessages, nextCursor: null };
        return {
          items: [
            {
              id: 9601,
              conversationId: 891,
              channelAccountId: 501,
              channel: "email",
              direction: "inbound",
              textContent: "Tin từ Demo Mail",
              content: { subject: "Demo 1", from: "nam@partner.test", to: "demo.user@example.com" },
              occurredAt: "2026-12-23T07:00:00Z",
              status: "received",
            },
            {
              id: 9602,
              conversationId: 893,
              channelAccountId: 502,
              channel: "email",
              direction: "inbound",
              textContent: "Tin từ Support Gmail",
              content: { subject: "Demo 2", from: "nam@partner.test", to: "support@creditbird.vn" },
              occurredAt: "2026-12-23T06:00:00Z",
              status: "received",
            },
          ],
          nextCursor: null,
        };
      },
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
    },
  });

  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:8801", { timeout: 8000 });

  // Inbox sidebar snippet MUST be cleaned of MSO `96`, `<!--[if mso]>`, `">`, `&agrave;`, `&#x8;`
  expect(has(app, "Xin chào anh, báo giá Enterprise")).toBe(true);
  expect(has(app, "<!--[if mso]>")).toBe(false);

  // Open single-account 3-thread Email Lead
  await app.press("id:inbox-lead:8801");
  await app.waitFor("id:email-card-9503", { timeout: 8000 });

  // Duplicate pill bug fixed: 3 threads on SAME account -> header filter & composer pill bar BOTH hidden!
  expect(app.shows("id:header-channel-filter")).toBe(false);
  expect(app.shows("id:composer-channel-selector")).toBe(false);

  // Gmail Thread Accordion: older 2 messages collapsed 1-line, newest expanded!
  expect(app.shows("id:email-collapsed-9501")).toBe(true);
  expect(app.shows("id:email-collapsed-9502")).toBe(true);
  expect(app.shows("id:email-card-9503")).toBe(true);

  // Inline CID attachment (7501) hidden; real PDF attachment (7502) visible!
  expect(app.shows("id:msg-img-7501")).toBe(false);
  expect(app.shows("id:msg-file-7502")).toBe(true);
  expect(has(app, "bao-gia-enterprise.pdf")).toBe(true);

  // Expand older message 9501 -> legacy cleaned text shown & quoted text hidden behind `•••`
  await app.press("id:email-collapsed-9501");
  await app.waitFor("id:email-card-9501", { timeout: 4000 });
  await app.waitFor("id:email-quote-toggle-9501", { timeout: 4000 });
  expect(app.shows("id:email-quote-body-9501")).toBe(false);
  await app.press("id:email-quote-toggle-9501");
  await app.waitFor("id:email-quote-body-9501", { timeout: 4000 });

  // Open `Chi tiết thư` Popover on 9503 -> displays Từ, Đến, CC, Reply-To, SPF/DKIM/DMARC badges
  await app.press("id:email-details-btn-9503");
  await app.waitFor("id:email-details-popover-9503", { timeout: 4000 });
  expect(app.shows("id:email-auth-spf-9503")).toBe(true);
  expect(app.shows("id:email-auth-dkim-9503")).toBe(true);
  expect(app.shows("id:email-auth-dmarc-9503")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:email-details-popover-9503", { state: "gone" });

  // Open `⋯` Menu -> verify Unsubscribe, Fullscreen, Mode, Copy -> open Fullscreen Modal
  await app.press("id:email-more-btn-9503");
  await app.waitFor("id:email-more-menu-9503", { timeout: 4000 });
  expect(app.shows("id:email-menu-unsubscribe-9503")).toBe(true);
  expect(app.shows("id:email-menu-mode-9503")).toBe(true);
  await app.press("id:email-menu-fullscreen-9503");
  await app.waitFor("id:email-reader-modal", { timeout: 4000 });
  expect(has(app, "Re: Hỏi báo giá gói Enterprise")).toBe(true);
  await app.press("id:email-modal-close");
  await app.waitFor("id:email-reader-modal", { state: "gone" });

  // Footer quick button `[Trả lời tất cả]` populates Subject (`Re:`) + CC (`legal@example.com, cfo@example.com`, excluding own `demo.user@example.com`)
  await app.press("id:email-footer-reply-all-9503");
  await app.waitFor("id:composer-email-cc-row", { timeout: 4000 });
  expect(app.value("id:composer-email-subject")).toBe("Re: Hỏi báo giá gói Enterprise");
  expect(app.value("id:composer-email-cc")).toBe("legal@example.com, cfo@example.com");

  // Footer quick button `[Chuyển tiếp]` opens dedicated ForwardEmailDialog with `Fwd:` + forwarded draft (does NOT overwrite ComposerBox!)
  await app.press("id:email-footer-forward-9503");
  await app.waitFor("id:forward-email-dialog", { timeout: 4000 });
  expect(app.value("id:forward-email-subject")).toBe("Fwd: Hỏi báo giá gói Enterprise");
  expect(app.value("id:forward-email-body")).toContain("Thư được chuyển tiếp");
  // ComposerBox stays untouched on the previous Reply All values
  expect(app.value("id:composer-email-subject")).toBe("Re: Hỏi báo giá gói Enterprise");
  expect(app.value("id:composer-email-cc")).toBe("legal@example.com, cfo@example.com");
  expect(app.value("id:composer")).toBe("");
  await app.press("id:forward-email-cancel");
  await app.waitFor("id:forward-email-dialog", { state: "gone" });

  // Switch to 2-Email-Account Lead -> EXACTLY 2 distinct pills in header (`891` & `893`), zero duplicate `892`!
  await app.press("id:inbox-lead:8802");
  await app.waitFor("id:header-channel-filter-conv-891", { timeout: 6000 });
  expect(app.shows("id:header-channel-filter-conv-893")).toBe(true);
  expect(app.shows("id:header-channel-filter-conv-892")).toBe(false);
  expect(app.shows("id:composer-channel-selector")).toBe(true);
  expect(app.shows("id:composer-target-891")).toBe(true);
  expect(app.shows("id:composer-target-893")).toBe(true);
  expect(app.shows("id:composer-target-892")).toBe(false);
  useEmailSpoolFsForTests(null);
});
