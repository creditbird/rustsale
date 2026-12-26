/**
 * RS #580 R2: regression tests for Alice's R1 blockers (B1 gate, B2 dark paper, B3 sanitizer + zero-click, N4).
 * Pure TSX (NSH), 0 Rust.
 *
 * Run: cd app && nsh test --trace EmailSecurityR2580.test.tsx
 */
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { hasEnterpriseEmailMeta, parseEmailMessageMeta } from "./stores/emailAccounts";
import {
  buildSandboxedEmailHtml,
  decodeEntitiesForScan,
  extractWebViewDeniedUrl,
  isDangerousEmailUrl,
  sanitizeEmailCss,
  sanitizeEmailHtml,
  stripRemoteImagesForNative,
} from "./stores/emailReader";
import { EmailLinkConfirm, emailLinkDisplay } from "./components/conversation/EmailLinkConfirm";
import { EmailMessageCard } from "./components/conversation/EmailMessageCard";
import { EmailReaderModal } from "./components/conversation/EmailReaderModal";
import { ConversationScreen } from "./screens/ConversationScreen";
import type { InboxItem } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";

const dir = `/tmp/rs-580-r2-${Date.now()}`;

// ---------------------------------------------------------------------------
// B3: sanitizeEmailHtml payloads
// ---------------------------------------------------------------------------

const lower = (s: string) => s.toLowerCase();

test("RS #580 R2 B3: non-doctype <!...> constructs, comments and conditional comments are removed", () => {
  const payloads = [
    `<!--><img src=x onerror=alert(1)>-->`,
    `<!--[if mso]><script>alert(1)</script><![endif]-->ok`,
    `<![CDATA[<script>alert(1)</script>]]>`,
    `<!x><script>alert(1)</script>`,
    `<<!x>script>alert(1)</script>`,
    `<scr<script>ipt>alert(1)</scr</script>ipt>`,
    `<?xml version="1.0"?><script>alert(1)</script>`,
  ];
  for (const p of payloads) {
    const out = lower(sanitizeEmailHtml(p));
    expect(out.includes("<script")).toBe(false);
    expect(out.includes("onerror")).toBe(false);
    expect(out.includes("alert(1)</")).toBe(false);
  }
  expect(sanitizeEmailHtml("<!DOCTYPE html><p>hi</p>").includes("hi")).toBe(true);
});

test("RS #580 R2 B3: form / link / ALL meta (incl. meta refresh) / base / input are removed", () => {
  const out = lower(
    sanitizeEmailHtml(
      `<form action="https://evil.test"><input name=a><button>go</button></form>` +
        `<link rel=stylesheet href="https://evil.test/a.css"><meta http-equiv="refresh" content="0;url=https://evil.test">` +
        `<meta charset="utf-8"><base href="https://evil.test/"><p>keep</p>`,
    ),
  );
  for (const tag of ["<form", "<input", "<button", "<link", "<meta", "<base"]) {
    expect(out.includes(tag)).toBe(false);
  }
  expect(out.includes("keep")).toBe(true);
});

test("RS #580 R2 B3: on* handlers glued after whitespace, slash, quote or tab are all stripped", () => {
  const payloads = [
    `<img src=x onerror=alert(1)>`,
    `<img/src=x/onerror=alert(1)>`,
    `<img src="x"onerror="alert(1)">`,
    `<img src='x'onerror='alert(1)'>`,
    `<img\tsrc=x\tonerror=alert(1)>`,
    `<svg/onload=alert(1)>`,
    `<a href="#" ONCLICK="alert(1)">x</a>`,
    `<body onload=alert(1)>`,
  ];
  for (const p of payloads) {
    const out = lower(sanitizeEmailHtml(p));
    // no event-handler attribute survives (an `onerror=` inside a quoted value, as in `src="x/onerror=..."`, is inert text)
    expect(/[\s"']on[a-z]+\s*=/u.test(out)).toBe(false);
  }
});

test("RS #580 R2 B3: entity-encoded javascript:/vbscript:/data:text/html/data:image/svg+xml URLs are neutralised (even without ;)", () => {
  const bad = [
    `<a href="&#106avascript:alert(1)">x</a>`,
    `<a href="&#x6A;avascript:alert(1)">x</a>`,
    `<a href="&#0000106avascript:alert(1)">x</a>`,
    `<a href="java&Tab;script:alert(1)">x</a>`,
    `<a href="java&#9;script&colon;alert(1)">x</a>`,
    `<a href="javascript&colon;alert(1)">x</a>`,
    `<a href=" jav\tascript:alert(1)">x</a>`,
    `<a href="vbscript:msgbox(1)">x</a>`,
    `<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>`,
    `<iframe src="data:text/html,<script>alert(1)</script>"></iframe>`,
    `<img src="data:image/svg+xml;base64,PHN2Zy8+">`,
    `<object data="javascript:alert(1)"></object>`,
  ];
  for (const p of bad) {
    const out = lower(sanitizeEmailHtml(p));
    expect(out.includes("javascript")).toBe(false);
    expect(out.includes("vbscript")).toBe(false);
    expect(out.includes("data:text/html")).toBe(false);
    expect(out.includes("data:image/svg")).toBe(false);
    expect(out.includes("<iframe")).toBe(false);
    expect(out.includes("<object")).toBe(false);
  }
  // Harmless URLs stay.
  expect(sanitizeEmailHtml(`<a href="https://creditbird.vn/x">x</a>`).includes("https://creditbird.vn/x")).toBe(true);
  expect(sanitizeEmailHtml(`<img src="data:image/png;base64,AAAA">`).includes("data:image/png")).toBe(true);
  expect(isDangerousEmailUrl("javascript&colon;alert(1)")).toBe(true);
  expect(isDangerousEmailUrl("https://ok.test")).toBe(false);
  expect(decodeEntitiesForScan("&#106avascript&colon;").toLowerCase()).toBe("javascript:");
});

test("RS #580 R2 B3: CSS position:fixed|absolute, @import, behavior:, expression( are filtered (style tag and style attr)", () => {
  const css = [
    `position:fixed;top:0;left:0;width:100%`,
    `position : absolute`,
    `po\\73ition:fixed`,
    `@import url(https://evil.test/a.css);`,
    `behavior:url(x.htc)`,
    `width:expression(alert(1))`,
    `background:url(javascript:alert(1))`,
  ];
  for (const c of css) {
    const outAttr = lower(sanitizeEmailHtml(`<div style="${c}">x</div>`));
    const outTag = lower(sanitizeEmailHtml(`<style>${c}</style><p>x</p>`));
    for (const out of [outAttr, outTag]) {
      expect(/position\s*:\s*(fixed|absolute)/u.test(out)).toBe(false);
      expect(out.includes("@import")).toBe(false);
      expect(out.includes("behavior")).toBe(false);
      expect(out.includes("expression(")).toBe(false);
      expect(out.includes("javascript:")).toBe(false);
    }
  }
  expect(lower(sanitizeEmailCss("color:red;width:expression(alert(1))")).includes("alert")).toBe(false);
  expect(sanitizeEmailCss("color:red")).toBe("color:red");
});

// ---------------------------------------------------------------------------
// B3: zero-click link guard
// ---------------------------------------------------------------------------

test("RS #580 R2 B3 zero-click: onError ERR_ACCESS_DENIED only records a pending link; opening happens in confirmEmailLink", () => {
  const src = ConversationScreen.toString();
  const start = src.indexOf("handleEmailWebViewError = ");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("confirmEmailLink = ", start);
  expect(end).toBeGreaterThan(start);
  const body = src.slice(start, end);
  expect(body.includes("openEmailExternalUrl")).toBe(false);
  expect(body.includes("emailPendingLink")).toBe(true);
  const confirmBody = src.slice(end, end + 400);
  expect(confirmBody.includes("openEmailExternalUrl")).toBe(true);
  // a denied navigation still yields a safe url; javascript: yields none
  expect(extractWebViewDeniedUrl({ code: "ERR_ACCESS_DENIED", url: "https://creditbird.vn/a" })).toBe("https://creditbird.vn/a");
  expect(extractWebViewDeniedUrl({ code: "ERR_ACCESS_DENIED", url: "javascript:alert(1)" })).toBe(null);
});

test("RS #580 R2 B3 zero-click: EmailLinkConfirm shows host, Mở/Hủy test ids; modal & card use it; 0 raw hex", () => {
  const confirmSrc = EmailLinkConfirm.toString();
  expect(confirmSrc.includes("-open")).toBe(true);
  expect(confirmSrc.includes("-cancel")).toBe(true);
  expect(/#[0-9a-fA-F]{3,8}\b/u.test(confirmSrc)).toBe(false);
  expect(emailLinkDisplay("https://creditbird.vn/path?q=1").includes("creditbird.vn")).toBe(true);
  expect(emailLinkDisplay(`https://x.test/${"a".repeat(300)}`).length).toBeLessThan(120);
  expect(EmailReaderModal.toString().includes("EmailLinkConfirm")).toBe(true);
});

// ---------------------------------------------------------------------------
// B2: dark paper CSS
// ---------------------------------------------------------------------------

test("RS #580 R2 B2: dark paper forces readable ink on every node, see-through paper, [bgcolor] surface and link colour", () => {
  const dark = buildSandboxedEmailHtml(`<p style="color:#181A20">x</p>`, { allowRemoteImages: false, paperMode: "dark" });
  expect(dark.includes("body, body * { color:")).toBe(true);
  expect(dark.includes("border-color")).toBe(true);
  expect(dark.includes("background-color: transparent !important")).toBe(true);
  expect(dark.includes("[bgcolor]")).toBe(true);
  expect(dark.includes("a, a * { color:")).toBe(true);
  // CTA buttons (a with inline background) get the dark surface so link-blue never lands on a brand colour
  expect(dark.includes('a[style*="background"]')).toBe(true);
  const light = buildSandboxedEmailHtml(`<p>x</p>`, { allowRemoteImages: false, paperMode: "light" });
  expect(light.includes("body, body * { color:")).toBe(false);
});

// ---------------------------------------------------------------------------
// N4: remote <img> never reaches the standby TextView
// ---------------------------------------------------------------------------

test("RS #580 R2 N4: stripRemoteImagesForNative drops remote/protocol-relative/srcset images but keeps data: images", () => {
  const html =
    `<p>a</p><img src="https://t.test/p.gif"><img src='//t.test/p.gif'><img src=" HTTP://t.test/p.gif">` +
    `<img srcset="https://t.test/a.png 1x"><img src="data:image/png;base64,AAAA"><p>b</p>`;
  const out = stripRemoteImagesForNative(html);
  expect(out.toLowerCase().includes("t.test")).toBe(false);
  expect(out.includes("data:image/png")).toBe(true);
  expect(out.includes("<p>a</p>")).toBe(true);
  expect(EmailMessageCard.toString().includes("stripRemoteImagesForNative")).toBe(true);
  expect(EmailReaderModal.toString().includes("stripRemoteImagesForNative")).toBe(true);
});

// ---------------------------------------------------------------------------
// B1: only real emails (with email metadata) get the enterprise card
// ---------------------------------------------------------------------------

test("RS #580 R2 B1: hasEnterpriseEmailMeta gate", () => {
  const none = parseEmailMessageMeta({ content: {} } as unknown as TimelineMessage);
  expect(hasEnterpriseEmailMeta(none)).toBe(false);
  const v2 = parseEmailMessageMeta({ content: { htmlVersion: 2 } } as unknown as TimelineMessage);
  expect(hasEnterpriseEmailMeta(v2)).toBe(true);
  const subj = parseEmailMessageMeta({ content: { subject: "Hi" } } as unknown as TimelineMessage);
  expect(hasEnterpriseEmailMeta(subj)).toBe(true);
  const from = parseEmailMessageMeta({ content: { fromName: "A" } } as unknown as TimelineMessage);
  expect(hasEnterpriseEmailMeta(from)).toBe(true);
});

test("RS #580 R2 B1 UI: email-channel message WITHOUT metadata keeps MessageBubble; WITH metadata gets the card; collapsed keeps status", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);

  const lead: InboxItem = {
    key: "lead:8901",
    kind: "customer",
    leadId: 8901,
    title: "Khách Email",
    lastMessagePreview: "Tin",
    lastMessageAt: "2026-12-23T07:30:00Z",
    unreadCount: 0,
    channels: [{ channel: "email", messageCount: 3, unreadCount: 0, channelAccountId: 501 }],
    replyTargets: [
      { conversationId: 901, channelAccountId: 501, channel: "email", accountDisplayName: "Demo Mail", conversationKind: "email_thread", lastInboundAt: "2026-12-23T07:30:00Z", messageCount: 3 },
    ],
  };
  const msgs: TimelineMessage[] = [
    {
      id: 9701, conversationId: 901, channelAccountId: 501, channel: "email", direction: "outbound",
      contentType: "text", textContent: "Tin email không metadata", occurredAt: "2026-12-23T05:00:00Z",
      status: "sent", attachments: [], reactions: [],
    },
    {
      id: 9702, conversationId: 901, channelAccountId: 501, channel: "email", direction: "outbound",
      contentType: "text", textContent: "Thư thật cũ", occurredAt: "2026-12-23T06:00:00Z", status: "failed",
      content: { subject: "Báo giá", from: "demo.user@example.com", fromName: "Demo User", to: "a@example.com", htmlVersion: 2 },
      attachments: [], reactions: [],
    },
    {
      id: 9703, conversationId: 901, channelAccountId: 501, channel: "email", direction: "inbound",
      contentType: "text", textContent: "Thư thật mới", occurredAt: "2026-12-23T07:30:00Z", status: "received",
      content: { subject: "Re: Báo giá", from: "a@example.com", fromName: "A", to: "demo.user@example.com", htmlVersion: 2 },
      attachments: [], reactions: [],
    },
  ];

  const app = await openTestApp({
    platform: "linux",
    width: 1280,
    height: 820,
    overrides: {
      "Accounts.list": () => [
        { id: 501, channel: "email", providerAccountKey: "email:demo.user@example.com", displayName: "demo.user@example.com", label: "Demo Mail", colorTag: "blue", isDefault: true, enabled: true, connectionStatus: "connected", workerRunning: true, status: "running" },
      ],
      "Conversations.inboxPage": () => ({ items: [lead], total: 1, nextCursor: null, hasMore: false }),
      "Conversations.inboxCounts": () => ({ unread: 0, waiting: 0, byChannel: { email: 1 }, present: ["email"] }),
      "ConversationActions.contactTimeline": () => ({ items: msgs, nextCursor: null }),
      "ConversationActions.pinnedMessages": () => [],
      "ConversationActions.quickTemplates": () => [],
    },
  });

  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-lead:8901", { timeout: 8000 });
  await app.press("id:inbox-lead:8901");
  await app.waitFor("id:email-card-9703", { timeout: 8000 });

  // No metadata -> plain bubble, no card/collapsed row
  expect(app.shows("id:email-card-9701")).toBe(false);
  expect(app.shows("id:email-collapsed-9701")).toBe(false);
  // Real email: older collapsed, newest expanded
  expect(app.shows("id:email-collapsed-9702")).toBe(true);
  expect(app.shows("id:email-card-9703")).toBe(true);
  // Collapsed row keeps status test id (failed)
  expect(app.shows("id:msg-status-9702")).toBe(true);
});
