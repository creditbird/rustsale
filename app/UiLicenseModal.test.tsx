// Headless UI-46 tests for the license modal after the #230 cut-over: the real `LicenseModal` + `license.ts` facade on
// `harness/LicenseHarness.tsx`, whose fake `rsale-wa-worker` answers the `license.*` ops. Pure TSX: no native module,
// no HTTP stub (the TSX bundle makes no request any more), no stored session, so it runs in the Rust-free
// `app TSX tests (no Rust)` job. The adapter itself is covered by `LicenseEngine.test.ts`.
import { expect, open, test } from "nsh/test";
import { formatLicenseDate, formatVnd, licenseInitials, transferMemoFor } from "./stores/licenseFormat";

const has = (app: Awaited<ReturnType<typeof open>>, s: string) => app.texts().some((t) => t.includes(s));
const opsOf = (app: Awaited<ReturnType<typeof open>>) =>
  (app.texts().find((t) => t.startsWith("ops:")) ?? "").slice(4).trim().split(/\s+/u).filter((x) => x !== "");

test("startup gate blocks dismiss until sign in succeeds, then unlocks and copies the engine's HWID", async () => {
  const app = await open("./harness/LicenseHarness.tsx");
  await app.setViewport(1280, 800);

  // Unauthenticated startup opens the modal in locked gate mode on the Auth tab.
  await app.waitFor("id:license-gate-banner");
  await app.waitFor("id:license-auth-email");
  expect(app.shows("id:license-close")).toBe(false);
  expect(app.shows("id:license-gate-recheck")).toBe(false);
  expect(has(app, "Yêu cầu đăng nhập & kích hoạt bản quyền")).toBe(true);
  expect(has(app, "Cần kích hoạt")).toBe(true);
  expect(opsOf(app)).toContain("license.status");

  // Escape cannot bypass the startup gate.
  await app.keyboard.press("Escape");
  await app.wait(50);
  expect(app.shows("id:license-gate-banner")).toBe(true);

  // Empty submit is refused in the form: the engine gets no signIn.
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-error");
  expect(has(app, "Vui lòng nhập đầy đủ Email và Mật khẩu")).toBe(true);
  expect(opsOf(app)).not.toContain("license.signIn");

  // A valid sign-in unlocks the gate.
  await app.type("id:license-auth-email", "demo@rustsale.test");
  await app.type("id:license-auth-password", "secret123");
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-status-valid");
  await app.waitFor("id:license-close");
  expect(opsOf(app).filter((o) => o === "license.signIn")).toHaveLength(1);
  expect(app.shows("id:license-gate-banner")).toBe(false);
  expect(has(app, "HWID-AAAA-BBBB-CCCC-DDDD")).toBe(true);

  // Copy HWID goes through the NSH clipboard with the engine's hardware id.
  await app.press("id:license-copy-hwid");
  await app.waitUntil(() => app.clipboard() === "HWID-AAAA-BBBB-CCCC-DDDD");
  expect(app.clipboard()).toBe("HWID-AAAA-BBBB-CCCC-DDDD");
});

test("devices tab marks the current device and revokes an old device with inline confirmation", async () => {
  const app = await open("./harness/LicenseHarness.tsx");
  await app.setViewport(1280, 800);
  await app.waitFor("id:license-auth-email");
  await app.type("id:license-auth-email", "demo@rustsale.test");
  await app.type("id:license-auth-password", "secret123");
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-close");

  await app.press("id:license-tab-devices");
  await app.waitFor("id:license-device-dev-current");
  await app.waitFor("id:license-device-dev-old");
  expect(has(app, "Thiết bị hiện tại")).toBe(true);
  expect(has(app, "Laptop cũ")).toBe(true);

  await app.press("id:license-revoke-dev-old");
  await app.waitFor("id:license-confirm-revoke-dev-old");
  await app.press("id:license-confirm-revoke-dev-old");

  await app.waitUntil(() => !app.shows("id:license-device-dev-old"));
  expect(opsOf(app).filter((o) => o === "license.revokeDevice")).toHaveLength(1);
  expect(app.shows("id:license-device-dev-current")).toBe(true);
});

test("a payment order is created by the engine, the memo is copied, and cancelling stops the engine's polling", async () => {
  const app = await open("./harness/LicenseHarness.tsx");
  await app.setViewport(1280, 800);
  await app.waitFor("id:license-auth-email");
  await app.type("id:license-auth-email", "demo@rustsale.test");
  await app.type("id:license-auth-password", "secret123");
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-close");

  await app.press("id:license-tab-upgrade");
  await app.waitFor("id:license-plan-enterprise");
  await app.press("id:license-plan-enterprise");
  await app.waitFor("id:license-create-payment");
  await app.press("id:license-create-payment");
  await app.waitFor("id:license-payment-panel");
  await app.waitFor("id:license-payment-qr");
  expect(opsOf(app)).toContain("license.createPayment");

  await app.press("id:license-copy-memo");
  await app.waitUntil(() => app.clipboard() === transferMemoFor(123456789));
  expect(app.clipboard()).toBe(transferMemoFor(123456789));

  await app.press("id:license-cancel-payment");
  await app.waitUntil(() => !app.shows("id:license-payment-panel"));
  expect(opsOf(app)).toContain("license.stopPaymentPolling");
});

test("sign out goes to the engine and keeps the gate; register mode submits a signup", async () => {
  const app = await open("./harness/LicenseHarness.tsx");
  await app.setViewport(1280, 800);
  await app.waitFor("id:license-auth-email");
  await app.type("id:license-auth-email", "demo@rustsale.test");
  await app.type("id:license-auth-password", "secret123");
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-close");

  await app.press("id:license-tab-auth");
  await app.waitFor("id:license-logout");
  await app.press("id:license-logout");
  await app.waitFor("id:license-auth-email");
  expect(opsOf(app)).toContain("license.signOut");
  expect(app.shows("id:license-gate-banner")).toBe(true);

  await app.press("id:license-auth-toggle");
  await app.type("id:license-auth-email", "new@rustsale.test");
  await app.type("id:license-auth-password", "newpass123");
  await app.press("id:license-auth-submit");
  await app.waitFor("id:license-success");
  expect(opsOf(app)).toContain("license.register");
  expect(has(app, "Đăng ký thành công")).toBe(true);
});

test("connection error shows connection-error copy and inline recheck from every tab, then unlocks on recovery", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_error_refreshes: "1" },
  });
  await app.setViewport(1280, 800);

  // Startup verification fails with reason === "error": shows connection-error copy, not activation prompt.
  await app.waitFor("id:license-gate-banner");
  await app.waitFor("id:license-gate-recheck");
  expect(app.shows("id:license-close")).toBe(false);
  expect(has(app, "Không thể kết nối máy chủ xác thực bản quyền")).toBe(true);
  expect(has(app, "Vui lòng kiểm tra kết nối mạng và thử lại.")).toBe(true);
  expect(has(app, "Yêu cầu đăng nhập & kích hoạt bản quyền")).toBe(false);
  expect(has(app, "Lỗi kết nối")).toBe(true);
  expect(has(app, "Cần kích hoạt")).toBe(false);

  // Status tab invalid box shows the connection-error title and hint.
  await app.waitFor("id:license-status-invalid");
  expect(has(app, "Vui lòng kiểm tra kết nối mạng và bấm Kiểm tra lại.")).toBe(true);
  expect(has(app, "Vui lòng đăng nhập, gia hạn gói bản quyền hoặc thu hồi thiết bị cũ trong tab Thiết bị.")).toBe(false);

  // Switch to the Auth tab: inline recheck button on the gate banner remains visible and actionable.
  await app.press("id:license-tab-auth");
  await app.waitFor("id:license-auth-email");
  expect(app.shows("id:license-gate-banner")).toBe(true);
  expect(app.shows("id:license-gate-recheck")).toBe(true);
  expect(has(app, "Yêu cầu đăng nhập & kích hoạt bản quyền")).toBe(false);

  // Pressing the inline recheck button sends license.refresh and unlocks once the server recovers.
  const refreshesBefore = opsOf(app).filter((o) => o === "license.refresh").length;
  await app.press("id:license-gate-recheck");
  await app.waitFor("id:license-close");
  expect(opsOf(app).filter((o) => o === "license.refresh")).toHaveLength(refreshesBefore + 1);
  expect(app.shows("id:license-gate-banner")).toBe(false);
  expect(app.shows("id:license-gate-recheck")).toBe(false);
  expect(app.shows("id:license-gate-badge")).toBe(false);
});

test("license format helpers format VND, dates, memo and initials safely", () => {
  expect(formatVnd(199000)).toBe("199.000 VND");
  expect(formatVnd(499000)).toBe("499.000 VND");
  expect(formatVnd(Number.NaN)).toBe("0 VND");
  expect(transferMemoFor(123456789)).toBe("RS SEVQR TKPRS 123456789");
  expect(formatLicenseDate(null)).toBe("—");
  expect(formatLicenseDate("invalid-date")).toBe("invalid-date");
  expect(licenseInitials("nguyen.an@example.com")).toBe("NA");
  expect(licenseInitials("admin@example.com")).toBe("AD");
  expect(licenseInitials(null)).toBe("RS");
});

test("Google OAuth sign-in shows pending state, unlocks gate on completion, syncs devices and switches to status", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "complete" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:license-auth-google");
  await app.press("id:license-auth-google");

  // Completion emits license-changed + license-google-auth completed, unlocking the modal and switching to status.
  await app.waitFor("id:license-status-valid");
  await app.waitFor("id:license-close");
  expect(opsOf(app)).toContain("license.signInWithGoogle");
  expect(app.shows("id:license-google-pending")).toBe(false);
  expect(app.shows("id:license-gate-banner")).toBe(false);
  expect(has(app, "Đăng nhập bằng Google thành công!")).toBe(true);

  // Synced devices are available in the Devices tab after completion's loadStatus().
  await app.press("id:license-tab-devices");
  await app.waitFor("id:license-device-dev-current");
  expect(app.shows("id:license-device-dev-old")).toBe(true);
});

test("Google OAuth waiting state supports copying the auth link and canceling cleanly", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "pending" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:license-auth-google");
  await app.press("id:license-auth-google");
  await app.waitFor("id:license-google-pending");
  await app.waitFor("id:license-google-copy-url");
  await app.waitFor("id:license-google-cancel");
  expect(has(app, "Đang chờ xác nhận từ trình duyệt…")).toBe(true);

  await app.press("id:license-google-copy-url");
  await app.waitUntil(
    () => app.clipboard() === "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=pkce-demo",
  );
  expect(app.clipboard()).toBe(
    "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=pkce-demo",
  );

  await app.press("id:license-google-cancel");
  await app.waitUntil(() => !app.shows("id:license-google-pending"));
  expect(opsOf(app)).toContain("license.cancelGoogleSignIn");
  expect(app.shows("id:license-error")).toBe(false);
});

test("Google OAuth surfaces static Vietnamese errors on denied callback and timeout", async () => {
  const deniedApp = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "error_denied" },
  });
  await deniedApp.setViewport(1280, 800);
  await deniedApp.waitFor("id:license-auth-google");
  await deniedApp.press("id:license-auth-google");
  await deniedApp.waitFor("id:license-error");
  expect(has(deniedApp, "Đăng nhập Google bị huỷ hoặc từ chối quyền truy cập.")).toBe(true);
  expect(deniedApp.shows("id:license-google-pending")).toBe(false);

  const timeoutApp = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "timeout" },
  });
  await timeoutApp.setViewport(1280, 800);
  await timeoutApp.waitFor("id:license-auth-google");
  await timeoutApp.press("id:license-auth-google");
  await timeoutApp.waitFor("id:license-error");
  expect(has(timeoutApp, "Hết thời gian chờ xác nhận đăng nhập Google. Vui lòng thử lại.")).toBe(true);
  expect(timeoutApp.shows("id:license-google-pending")).toBe(false);
});

test("Google OAuth fail-closed sanitizer hides copy-link button when auth_url uses an unsafe scheme", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "unsafe_url" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:license-auth-google");
  await app.press("id:license-auth-google");
  await app.waitFor("id:license-google-pending");
  await app.waitFor("id:license-google-cancel");
  expect(app.shows("id:license-google-copy-url")).toBe(false);
});
