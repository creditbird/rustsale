// RS #415: the channel account cards in Settings (Zalo, Email, Facebook, WhatsApp): one truthful status badge, Vietnamese errors,
// 1-tap Zalo verify/reconnect, realtime refresh. Headless, against the test core with per-command overrides.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { isZaloAuthExpiredError, localizeChannelError, shouldShowRuntimeBadge } from "./stores/channelAccountStatus";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-mol415-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));
const err = (code: string | number, message: string) => Object.assign(new Error(message), { code });

interface Z { accountKey: string; displayName: string; avatar: null; authStatus: string; authCheckedAt: null; authError: string | null; runtimeStatus: string; lastConnectedAt: null; lastError: string | null }
const zalo = (accountKey: string, authStatus: string, runtimeStatus: string, extra: Partial<Z> = {}): Z => ({
  accountKey, displayName: `Zalo ${accountKey}`, avatar: null, authStatus, authCheckedAt: null, authError: null,
  runtimeStatus, lastConnectedAt: null, lastError: null, ...extra,
});

interface F { channelAccountId: number; pageId: string; pageName: string; avatarUrl: null; tokenStatus: string; grantedScopes: string[]; runtimeStatus: string; lastConnectedAt: null; lastError: string | null; updatedAt: string }
const fb = (pageId: string, tokenStatus: string, runtimeStatus: string, lastError: string | null = null): F => ({
  channelAccountId: Number(pageId.replace(/\D/g, "")) || 1, pageId, pageName: `Trang ${pageId}`, avatarUrl: null, tokenStatus,
  grantedScopes: [], runtimeStatus, lastConnectedAt: null, lastError, updatedAt: "2026-12-17T00:00:00Z",
});

async function openAccounts(tab: "zalo" | "email" | "facebook" | "whatsapp", overrides: Record<string, (...a: unknown[]) => unknown>, entry?: string): Promise<App> {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp({ ...(entry ? { entry } : {}), overrides });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor(`id:settings-tab-${tab}`);
  if (tab !== "zalo") await app.press(`id:settings-tab-${tab}`);
  return app;
}

// ---- pure helpers ----

test("shouldShowRuntimeBadge hides the runtime badge behind a broken login or token", () => {
  for (const s of ["expired", "error", "invalid", "revoked"]) expect(shouldShowRuntimeBadge(s)).toBe(false);
  for (const s of ["valid", "checking", "unknown", ""]) expect(shouldShowRuntimeBadge(s)).toBe(true);
});

test("localizeChannelError maps known English, keeps Vietnamese, and never leaks other English", () => {
  expect(localizeChannelError(null)).toBe(null);
  expect(localizeChannelError("   ")).toBe(null);
  expect(localizeChannelError("Session expired or invalid")).toBe("Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.");
  expect(localizeChannelError("SESSION EXPIRED OR INVALID")).toBe("Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.");
  expect(localizeChannelError("Failed to reconnect Zalo session")).toBe("Không thể kết nối lại phiên Zalo. Vui lòng thử lại hoặc quét mã QR.");
  expect(localizeChannelError("zalo: duplicate connection detected")).toBe("Phiên Zalo bị ngắt do đăng nhập trùng ở thiết bị hoặc cửa sổ khác.");
  expect(localizeChannelError("Zalo session not found")).toBe("Không tìm thấy phiên Zalo trên máy này.");
  expect(localizeChannelError("Page disconnected by user; remote schedule retained on Meta")).toBe("Trang đã được ngắt kết nối (lịch đăng trên Meta vẫn được giữ nguyên).");
  expect(localizeChannelError("Page disconnected by user before delivery confirmation")).toBe("Trang đã ngắt kết nối trước khi xác nhận gửi.");
  expect(localizeChannelError("Page disconnected by user")).toBe("Trang Facebook đã được ngắt kết nối.");
  expect(localizeChannelError("Error validating access token: Session has expired")).toContain("Token Facebook");
  expect(localizeChannelError("Invalid OAuth access token.")).toContain("Token Facebook");
  expect(localizeChannelError("pairing failed")).toBe("Ghép đôi WhatsApp thất bại. Quét lại mã QR.");
  expect(localizeChannelError("Phiên đã hết hạn, hãy quét lại")).toBe("Phiên đã hết hạn, hãy quét lại");
  expect(localizeChannelError("connection reset by peer")).toBe("Kênh báo lỗi. Thử lại sau ít phút; nếu vẫn lỗi, hãy kết nối lại tài khoản.");
});

test("isZaloAuthExpiredError knows provider_auth, -307 and an expired-session message, and nothing else", () => {
  expect(isZaloAuthExpiredError(err("provider_auth", "x"))).toBe(true);
  expect(isZaloAuthExpiredError(err(-307, "x"))).toBe(true);
  expect(isZaloAuthExpiredError(err("internal", "worker said -307"))).toBe(true);
  expect(isZaloAuthExpiredError(err("internal", "Session expired"))).toBe(true);
  expect(isZaloAuthExpiredError(err("internal", "Phiên đã hết hạn"))).toBe(true);
  expect(isZaloAuthExpiredError(err("unavailable", "socket closed"))).toBe(false);
  expect(isZaloAuthExpiredError(null)).toBe(false);
});

// ---- Zalo ----

test("Zalo (a): a valid, connected account shows both badges", async () => {
  const app = await openAccounts("zalo", { "Zalo.accounts": () => [zalo("z1", "valid", "connected")] });
  await app.waitFor("id:settings-zalo-z1");
  expect(has(app, "Hợp lệ")).toBe(true);
  expect(has(app, "Đang chạy")).toBe(true);
});

test("Zalo (b)+(c): an expired account with a stale 'connected' runtime shows only 'Hết hạn' and a Vietnamese error", async () => {
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => [
      zalo("z1", "expired", "connected", { authError: "Session expired or invalid" }),
      zalo("z2", "error", "connected", { lastError: "duplicate connection" }),
    ],
  });
  await app.waitFor("id:settings-zalo-z1");
  await app.waitFor("id:settings-zalo-error-z1");
  expect(has(app, "Hết hạn")).toBe(true);
  expect(has(app, "Lỗi xác thực")).toBe(true);
  expect(has(app, "Đang chạy")).toBe(false);
  expect(has(app, "Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.")).toBe(true);
  expect(has(app, "Phiên Zalo bị ngắt do đăng nhập trùng ở thiết bị hoặc cửa sổ khác.")).toBe(true);
  expect(has(app, "Session expired or invalid")).toBe(false);
  expect(has(app, "duplicate connection")).toBe(false);
});

test("Zalo (d): Kiểm tra on a valid session says it works (success)", async () => {
  let verified = 0;
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => [zalo("z1", "valid", "connected")],
    "Zalo.verifySession": () => { verified += 1; return { is_valid: true, error_message: null }; },
  });
  await app.waitFor("id:settings-zalo-verify-z1");
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => has(app, "Phiên Zalo đang hoạt động bình thường"));
  expect(verified).toBe(1);
  expect(has(app, "Đã kiểm tra phiên Zalo")).toBe(false);
});

test("Zalo (e): Kiểm tra on an expired session warns, never the old green toast (is_valid false, or authStatus expired after reload)", async () => {
  let rows = [zalo("z1", "valid", "connected")];
  let mode: "invalid" | "reloaded" = "invalid";
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => rows,
    "Zalo.verifySession": () => {
      if (mode === "reloaded") { rows = [zalo("z1", "expired", "connected")]; return { is_valid: true }; }
      return { is_valid: false, error_message: "Session expired or invalid" };
    },
  });
  await app.waitFor("id:settings-zalo-verify-z1");
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => has(app, "Phiên Zalo đã hết hạn — bấm Kết nối lại để quét mã QR"));
  expect(has(app, "đang hoạt động bình thường")).toBe(false);
  expect(has(app, "Đã kiểm tra phiên Zalo")).toBe(false);

  mode = "reloaded";
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => has(app, "Hết hạn"));
  await app.waitUntil(() => has(app, "Phiên Zalo đã hết hạn — bấm Kết nối lại để quét mã QR"));
  expect(has(app, "đang hoạt động bình thường")).toBe(false);
});

test("Zalo (e2): Kiểm tra during a network drop shows the network warning, neither 'hết hạn' nor 'hoạt động bình thường'", async () => {
  const net = "Không kiểm tra được phiên Zalo do lỗi mạng. Vui lòng thử lại.";
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => [zalo("z1", "valid", "connected")],
    "Zalo.verifySession": () => ({ is_valid: false, error_message: net }),
  });
  await app.waitFor("id:settings-zalo-verify-z1");
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => app.texts().some((t) => t === net));
  expect(has(app, "Phiên Zalo đã hết hạn")).toBe(false);
  expect(has(app, "đang hoạt động bình thường")).toBe(false);
  expect(has(app, "Hợp lệ")).toBe(true);
});

test("Zalo (f): Kết nối lại on an expired account opens the QR dialog in one tap, without calling the worker", async () => {
  let reconnects = 0;
  let qrStarts = 0;
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => [zalo("z1", "expired", "disconnected")],
    "Zalo.reconnect": () => { reconnects += 1; return { status: "ok" }; },
    "Zalo.startQrLogin": () => { qrStarts += 1; return null; },
  });
  await app.waitFor("id:settings-zalo-reconnect-z1");
  await app.press("id:settings-zalo-reconnect-z1");
  await app.waitFor("id:settings-zalo-qr");
  await eventually(async () => qrStarts === 1);
  expect(reconnects).toBe(0);
  expect(has(app, "Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại")).toBe(true);
});

test("Zalo (g): Kết nối lại on a 'valid' account that fails with provider_auth (-307) opens the QR dialog by itself; other failures do not", async () => {
  let failure: Error = err("provider_auth", "provider_auth: session expired");
  let qrStarts = 0;
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => [zalo("z1", "valid", "disconnected")],
    "Zalo.reconnect": () => { throw failure; },
    "Zalo.startQrLogin": () => { qrStarts += 1; return null; },
  });
  await app.waitFor("id:settings-zalo-reconnect-z1");
  failure = err("unavailable", "socket closed");
  await app.press("id:settings-zalo-reconnect-z1");
  await app.waitUntil(() => has(app, "Dịch vụ tạm thời chưa sẵn sàng"));
  expect(app.shows("id:settings-zalo-qr")).toBe(false);
  expect(qrStarts).toBe(0);

  failure = err(-307, "worker: -307");
  await app.press("id:settings-zalo-reconnect-z1");
  await app.waitFor("id:settings-zalo-qr");
  await eventually(async () => qrStarts === 1);
  await app.waitUntil(() => has(app, "Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại"));
});

test("Zalo (h): conversation-invalidated zalo/account_status reloads the cards; other Zalo reasons do not", async () => {
  let calls = 0;
  let rows = [zalo("z1", "valid", "connected")];
  const app = await openAccounts("zalo", { "Zalo.accounts": () => { calls += 1; return rows; } }, "./harness/EventApp.tsx");
  await app.waitFor("id:settings-zalo-z1");
  expect(has(app, "Đang chạy")).toBe(true);
  const base = calls;

  rows = [zalo("z1", "expired", "connected")];
  await app.press("id:emit-zalo-message");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(calls).toBe(base);

  await app.press("id:emit-zalo-account-status");
  await app.waitUntil(() => has(app, "Hết hạn"));
  expect(calls).toBeGreaterThan(base);
  expect(has(app, "Đang chạy")).toBe(false);
});

test("Zalo (i): the [🗑] dialog says the history is kept, removes only the session and confirms in kind", async () => {
  let deleted: string[] = [];
  let rows = [zalo("z1", "valid", "connected")];
  const app = await openAccounts("zalo", {
    "Zalo.accounts": () => rows,
    "Zalo.deleteSession": (key: unknown) => { deleted.push(String(key)); rows = []; return null; },
  });
  await app.waitFor("id:settings-zalo-del-z1");
  await app.press("id:settings-zalo-del-z1");
  await app.waitFor("id:settings-zalo-confirm-del");
  expect(has(app, "Phiên đăng nhập")).toBe(false);
  expect(has(app, "lịch sử hội thoại và khách hàng vẫn được giữ nguyên")).toBe(true);
  await app.press("id:settings-zalo-confirm-del");
  await eventually(async () => deleted.length === 1);
  expect(deleted[0]).toBe("z1");
  await app.waitUntil(() => has(app, "Đã gỡ phiên Zalo (lịch sử hội thoại vẫn được giữ nguyên)"));
  await app.waitUntil(() => !app.shows("id:settings-zalo-z1"));
});

// ---- Facebook ----

test("Facebook: a valid connected page shows both badges; a broken token hides 'Đang chạy' and the error is Vietnamese", async () => {
  const app = await openAccounts("facebook", {
    "Facebook.accounts": () => [
      fb("p1", "valid", "connected"),
      fb("p2", "expired", "connected", "Page disconnected by user"),
      fb("p3", "invalid", "connected", "Error validating access token"),
      fb("p4", "revoked", "connected"),
    ],
  });
  await app.waitFor("id:settings-fb-p4");
  expect(has(app, "Token hợp lệ")).toBe(true);
  expect(has(app, "Token hết hạn")).toBe(true);
  expect(has(app, "Token không hợp lệ")).toBe(true);
  expect(has(app, "Token bị thu hồi")).toBe(true);
  // Exactly one "Đang chạy": the valid page's.
  expect(app.texts().filter((t) => t === "Đang chạy").length).toBe(1);
  await app.waitFor("id:settings-fb-error-p2");
  expect(has(app, "Trang Facebook đã được ngắt kết nối.")).toBe(true);
  expect(has(app, "Page disconnected by user")).toBe(false);
  expect(has(app, "Error validating access token")).toBe(false);
});

test("Facebook: the add dialog refuses an empty form and a page is removed through the dialog", async () => {
  let rows = [fb("p1", "valid", "connected")];
  const removed: string[] = [];
  const app = await openAccounts("facebook", {
    "Facebook.accounts": () => rows,
    "Facebook.deleteAccount": (id: unknown) => { removed.push(String(id)); rows = []; return null; },
  });
  await app.waitFor("id:settings-fb-add");
  await app.press("id:settings-fb-add");
  await app.waitFor("id:settings-fb-discover-token");
  await app.press("id:settings-fb-save");
  await app.waitFor("id:settings-fb-error");
  expect(removed.length).toBe(0);

  // The add dialog (its backdrop covers the page) is still open on its error: close it as a user does, then delete the page.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:settings-fb-discover-token"));
  await app.press("id:settings-fb-del-p1");
  await app.waitFor("id:settings-fb-confirm-del");
  await app.press("id:settings-fb-confirm-del");
  await eventually(async () => removed.length === 1);
  expect(removed[0]).toBe("p1");
  await app.waitUntil(() => !app.shows("id:settings-fb-p1"));
});

// ---- Email (SMTP) ----

test("Email: the list, validation, connection test, edit and delete stay stable", async () => {
  let rows = [{ id: 5, name: "SMTP chính", host: "smtp.example.test", port: 587, username: "u", from_email: "a@example.test", from_name: "A", security: "STARTTLS" }];
  const saved: unknown[] = [];
  const removed: number[] = [];
  const app = await openAccounts("email", {
    "Templates.smtpAccounts": () => rows,
    "Templates.saveSmtpServer": (server: unknown) => { saved.push(server); return null; },
    "Templates.testSmtpConnection": () => null,
    "Templates.deleteSmtpServer": (id: unknown) => { removed.push(Number(id)); rows = []; return null; },
  });
  await app.waitFor("id:settings-smtp-5");
  expect(has(app, "SMTP chính")).toBe(true);

  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-smtp-name");
  await app.press("id:settings-smtp-save");
  await app.waitFor("id:settings-smtp-error");
  expect(has(app, "Cần nhập tên tài khoản")).toBe(true);
  expect(saved.length).toBe(0);
  await app.type("id:settings-smtp-host", "smtp.mail.test");
  await app.press("id:settings-smtp-test");
  await app.waitUntil(() => has(app, "Kết nối được smtp.mail.test:587."));

  await app.press("Huỷ");
  await app.waitUntil(() => !app.shows("id:settings-smtp-name"));
  await app.press("id:settings-smtp-del-5");
  await app.waitFor("id:settings-smtp-confirm-del");
  await app.press("id:settings-smtp-confirm-del");
  await eventually(async () => removed.length === 1);
  expect(removed[0]).toBe(5);
  await app.waitUntil(() => !app.shows("id:settings-smtp-5"));
});

test("Email: editing an account opens it filled and saves it through the core", async () => {
  const rows = [{ id: 5, name: "SMTP chính", host: "smtp.example.test", port: 587, username: "u", from_email: "a@example.test", from_name: "A", security: "STARTTLS" }];
  const saved: unknown[] = [];
  const app = await openAccounts("email", {
    "Templates.smtpAccounts": () => rows,
    "Templates.saveSmtpServer": (server: unknown) => { saved.push(server); return null; },
  });
  await app.waitFor("id:settings-smtp-edit-5");
  await app.press("id:settings-smtp-edit-5");
  await app.waitFor("id:settings-smtp-name");
  await app.press("id:settings-smtp-save");
  await eventually(async () => saved.length === 1);
});

// ---- WhatsApp ----

test("WhatsApp: a connected account shows one 'Đã kết nối' badge, a disconnected one asks for the QR again, and both can be removed", async () => {
  let connected = [{ id: 1, provider_account_key: "wa-1", display_name: "Kho WA", phone_number: "84900000001" }];
  let direct = [
    { id: 1, channel: "whatsapp", displayName: "Kho WA", connectionStatus: "connected" },
    { id: 2, channel: "whatsapp", displayName: "WA cũ", connectionStatus: "disconnected" },
  ];
  let qrStarts = 0;
  const disconnected: number[] = [];
  const app = await openAccounts("whatsapp", {
    "ConversationNetwork.whatsappAccounts": () => connected,
    "Conversations.directChatAccounts": () => direct,
    "ConversationNetwork.startWhatsappQr": () => { qrStarts += 1; return null; },
    "ConversationNetwork.cancelWhatsappQr": () => null,
    "ConversationNetwork.disconnectWhatsappAccount": (id: unknown) => {
      const n = Number(id);
      disconnected.push(n);
      connected = connected.filter((a) => a.id !== n);
      direct = direct.filter((a) => a.id !== n);
      return null;
    },
  });
  await app.waitFor("id:settings-wa-1");
  await app.waitFor("id:settings-wa-reauth-2");
  // RS #570 Wave 2: unified AccountCard status across all 5 channels uses "Đang chạy" for connected accounts.
  expect(app.texts().filter((t) => t === "Đang chạy").length).toBe(1);
  expect(has(app, "Cần quét lại QR")).toBe(true);

  await app.press("id:settings-wa-reauth-qr-2");
  await app.waitFor("id:settings-wa-qr");
  await eventually(async () => qrStarts === 1);
  await app.press("id:settings-wa-qr >> Đóng");
  await app.waitUntil(() => !app.shows("id:settings-wa-qr"));

  await app.press("id:settings-wa-del-1");
  await app.waitFor("id:settings-wa-confirm-del");
  await app.press("id:settings-wa-confirm-del");
  await eventually(async () => disconnected.includes(1));
  await app.waitUntil(() => !app.shows("id:settings-wa-1"));
  expect(app.shows("id:settings-wa-reauth-2")).toBe(true);
});
