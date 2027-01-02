// Headless UI tests for the simplified Google-only Account modal (RS #738): the real `LicenseModal` + `license.ts`
// facade on `harness/LicenseHarness.tsx`, whose fake `rsale-license-worker` answers the 5 `license.*` ops.
// Pure TSX: no native module, no HTTP stub, no stored session, zero tabs/plans/VietQR/HWID/email-password.
import { expect, open, test } from "nsh/test";
import { formatLicenseDate, licenseInitials } from "./stores/licenseFormat";

const has = (app: Awaited<ReturnType<typeof open>>, s: string) => app.texts().some((t) => t.includes(s));
const opsOf = (app: Awaited<ReturnType<typeof open>>) =>
  (app.texts().find((t) => t.startsWith("ops:")) ?? "").slice(4).trim().split(/\s+/u).filter((x) => x !== "");

test("startup gate blocks dismiss until Google OAuth completes, then shows email, signed-in status, recheck & logout", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_google_mode: "complete" },
  });
  await app.setViewport(1280, 800);

  // Unauthenticated startup opens the modal in locked gate mode with a single Google sign-in CTA (no tabs/password/plans).
  await app.waitFor("id:license-gate-banner");
  await app.waitFor("id:license-auth-google");
  expect(app.shows("id:license-modal-close")).toBe(false);
  expect(app.shows("id:license-gate-recheck")).toBe(false);
  expect(app.shows("id:license-tab-status")).toBe(false);
  expect(app.shows("id:license-auth-email")).toBe(false);
  expect(has(app, "Tài khoản")).toBe(true);
  expect(has(app, "Yêu cầu đăng nhập tài khoản Google")).toBe(true);
  expect(has(app, "Cần đăng nhập")).toBe(true);
  expect(opsOf(app)).toContain("license.status");
  expect(opsOf(app)).not.toContain("license.plans");

  // Escape cannot bypass the startup gate.
  await app.keyboard.press("Escape");
  await app.wait(50);
  expect(app.shows("id:license-gate-banner")).toBe(true);

  // Google OAuth sign-in completes via license-changed + license-google-auth, unlocking the modal.
  await app.press("id:license-auth-google");
  await app.waitFor("id:license-status-valid");
  await app.waitFor("id:license-user-email");
  await app.waitFor("id:license-modal-close");
  expect(opsOf(app)).toContain("license.signInWithGoogle");
  expect(app.shows("id:license-google-pending")).toBe(false);
  expect(app.shows("id:license-gate-banner")).toBe(false);
  expect(has(app, "google-demo@rsale.test")).toBe(true);
  expect(has(app, "Đã đăng nhập")).toBe(true);
  expect(has(app, "Đăng nhập bằng Google thành công!")).toBe(true);
  expect(app.shows("id:license-recheck")).toBe(true);
  expect(app.shows("id:license-logout")).toBe(true);

  // Recheck triggers license.refresh cleanly.
  const refreshesBefore = opsOf(app).filter((o) => o === "license.refresh").length;
  await app.press("id:license-recheck");
  await app.waitUntil(() => opsOf(app).filter((o) => o === "license.refresh").length === refreshesBefore + 1);
  expect(app.shows("id:license-status-valid")).toBe(true);

  // Modal can be closed once authenticated.
  await app.press("id:license-modal-close");
  await app.waitFor("id:license-modal", { state: "gone" });
});

test("sign out goes to the worker and re-enables the Google sign-in gate", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_initial_state: "signed_in" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:open-license");
  await app.press("id:open-license");
  await app.waitFor("id:license-logout");
  expect(has(app, "google-demo@rsale.test")).toBe(true);
  expect(app.shows("id:license-modal-close")).toBe(true);

  await app.press("id:license-logout");
  await app.waitFor("id:license-auth-google");
  await app.waitFor("id:license-gate-banner");
  expect(opsOf(app)).toContain("license.signOut");
  expect(app.shows("id:license-logout")).toBe(false);
  expect(app.shows("id:license-modal-close")).toBe(false);
});

test("unconfigured local self-build shows AGPL-3.0 local mode banner and closes freely", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_initial_state: "unconfigured" },
  });
  await app.setViewport(1280, 800);

  // Startup gate does not open the modal on an unconfigured build.
  await app.waitFor("id:open-license");
  await app.wait(50);
  expect(app.shows("id:license-modal")).toBe(false);

  await app.press("id:open-license");
  await app.waitFor("id:license-unconfigured-banner");
  await app.waitFor("id:license-modal-close");
  expect(has(app, "Chế độ cục bộ miễn phí (AGPL-3.0)")).toBe(true);
  expect(app.shows("id:license-auth-google")).toBe(false);
  expect(app.shows("id:license-gate-banner")).toBe(false);

  await app.press("id:license-modal-close");
  await app.waitFor("id:license-modal", { state: "gone" });
});

test("offline_grace session shows signed-in status with subtle offline grace note", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_initial_state: "offline_grace" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:open-license");
  await app.press("id:open-license");
  await app.waitFor("id:license-status-valid");
  await app.waitFor("id:license-offline-grace");
  expect(has(app, "google-demo@rsale.test")).toBe(true);
  expect(has(app, "Đã đăng nhập")).toBe(true);
  expect(app.shows("id:license-modal-close")).toBe(true);
});

test("connection error shows connection-error copy and inline recheck, then unlocks on recovery", async () => {
  const app = await open("./harness/LicenseHarness.tsx", {
    storage: { license_harness_error_refreshes: "1" },
  });
  await app.setViewport(1280, 800);

  await app.waitFor("id:license-gate-banner");
  await app.waitFor("id:license-gate-recheck");
  expect(app.shows("id:license-modal-close")).toBe(false);
  expect(has(app, "Không thể kết nối máy chủ tài khoản")).toBe(true);
  expect(has(app, "Vui lòng kiểm tra kết nối mạng và thử lại.")).toBe(true);
  expect(has(app, "Lỗi kết nối")).toBe(true);

  const refreshesBefore = opsOf(app).filter((o) => o === "license.refresh").length;
  await app.press("id:license-gate-recheck");
  await app.waitFor("id:license-modal-close");
  await app.waitFor("id:license-status-valid");
  expect(opsOf(app).filter((o) => o === "license.refresh")).toHaveLength(refreshesBefore + 1);
  expect(app.shows("id:license-gate-banner")).toBe(false);
  expect(app.shows("id:license-gate-recheck")).toBe(false);
  expect(app.shows("id:license-gate-badge")).toBe(false);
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

test("license format helpers format dates and initials safely", () => {
  expect(formatLicenseDate(null)).toBe("—");
  expect(formatLicenseDate("invalid-date")).toBe("invalid-date");
  expect(formatLicenseDate("2027-01-15T00:00:00Z")).toBe("15/01/2027");
  expect(licenseInitials("nguyen.an@example.com")).toBe("NA");
  expect(licenseInitials("admin@example.com")).toBe("AD");
  expect(licenseInitials(null)).toBe("RS");
});
