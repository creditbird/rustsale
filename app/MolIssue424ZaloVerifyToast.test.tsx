// RS #424: "Kiểm tra" on a Zalo card must not say "đang hoạt động bình thường" while the card shows a dropped connection.
import { expect, test } from "nsh/test";
import { zaloVerifyIsHealthy } from "./screens/SettingsScreen";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-mol424-${Date.now()}`;
type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

const acct = (authStatus: string, runtimeStatus: string, lastError: string | null) => ({
  accountKey: "z1", displayName: "Zalo z1", avatar: null, authStatus, authCheckedAt: null, authError: null,
  runtimeStatus, lastConnectedAt: null, lastError,
});

async function open(overrides: Record<string, (...a: unknown[]) => unknown>): Promise<App> {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp({ overrides });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-zalo-verify-z1");
  return app;
}

test("zaloVerifyIsHealthy: only a valid login + connected runtime + no error counts as healthy", () => {
  const ok = acct("valid", "connected", null);
  expect(zaloVerifyIsHealthy({ is_valid: true }, ok as never)).toBe(true);
  expect(zaloVerifyIsHealthy(null, ok as never)).toBe(true);
  expect(zaloVerifyIsHealthy({ is_valid: false }, ok as never)).toBe(false);
  expect(zaloVerifyIsHealthy({ is_valid: true }, acct("valid", "disconnected", null) as never)).toBe(false);
  expect(zaloVerifyIsHealthy({ is_valid: true }, acct("valid", "connected", "Zalo lỗi") as never)).toBe(false);
  expect(zaloVerifyIsHealthy({ is_valid: true }, acct("expired", "connected", null) as never)).toBe(false);
  expect(zaloVerifyIsHealthy({ is_valid: true, error_message: "x" }, ok as never)).toBe(false);
});

test("Kiểm tra: login valid + runtime disconnected + red lastError -> warning, never the green 'bình thường' toast", async () => {
  const app = await open({
    "Zalo.accounts": () => [acct("valid", "disconnected", "connection reset by peer")],
    "Zalo.verifySession": () => ({ is_valid: true, error_message: null }),
  });
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => has(app, "Phiên Zalo còn hiệu lực nhưng kết nối đang bị ngắt"));
  expect(has(app, "đang hoạt động bình thường")).toBe(false);
});

test("Kiểm tra: login valid + runtime connected + no error -> the green toast", async () => {
  const app = await open({
    "Zalo.accounts": () => [acct("valid", "connected", null)],
    "Zalo.verifySession": () => ({ is_valid: true, error_message: null }),
  });
  await app.press("id:settings-zalo-verify-z1");
  await app.waitUntil(() => has(app, "Phiên Zalo đang hoạt động bình thường"));
  expect(has(app, "kết nối đang bị ngắt")).toBe(false);
});
