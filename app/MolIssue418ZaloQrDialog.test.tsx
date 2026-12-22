// RS #418 + #420: the Zalo QR dialog keeps its live code when closed for a moment, and a code that expires (100 s, worker -311 `qr_expired`)
// is replaced by itself at most 3 times in a row. Headless, against the test core; core events arrive through `harness/EventApp.tsx`.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { isZaloQrExpiredError, zaloQrErrorMessage, ZALO_QR_ERROR_FALLBACK } from "./stores/channelAccountStatus";
import { mapEngineError } from "./stores/engineBridge";
import { WorkerError } from "./worker/errors";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { emitEvent } from "./harness/emitEvent";

const dir = `/tmp/rustsale-v4-mol418-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));
const err = (code: string, message: string) => Object.assign(new Error(message), { code });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openZalo(overrides: Record<string, (...a: unknown[]) => unknown>): Promise<App> {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp({ entry: "./harness/EventApp.tsx", overrides: { "Zalo.accounts": () => [], ...overrides } });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-zalo");
  await app.press("id:settings-tab-zalo");
  return app;
}


/**
 * Presses a button whose handler awaits a `startQrLogin` that stays open: a step waits for the app's calls to settle, so the
 * press is not awaited here; the test settles it later with `settle()`.
 */
function tapper() {
  const pending: Promise<unknown>[] = [];
  return {
    tap: async (app: App, selector: string) => { pending.push(app.press(selector)); await pause(250); },
    settle: async () => { await Promise.all(pending); },
  };
}

/** A `startQrLogin` that stays open until the test settles it, like the worker waiting for the scan. */
function gate() {
  let release: (v: unknown) => void = () => undefined;
  let fail: (e: Error) => void = () => undefined;
  const promise = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  return { promise, release, fail };
}

test("isZaloQrExpiredError knows -311 with qr_expired and nothing else", () => {
  expect(isZaloQrExpiredError(err("invalid_request", "qr_expired"))).toBe(true);
  expect(isZaloQrExpiredError(err("internal", "worker: -311 qr_expired"))).toBe(true);
  expect(isZaloQrExpiredError(err("invalid_request", "Mã QR đã hết hạn"))).toBe(true);
  expect(isZaloQrExpiredError(err("invalid_request", "bad payload"))).toBe(false);
  expect(isZaloQrExpiredError(err("unavailable", "socket closed"))).toBe(false);
  expect(isZaloQrExpiredError(err("provider_auth", "Session expired"))).toBe(false);
  expect(isZaloQrExpiredError(null)).toBe(false);
});

test("Zalo QR (a): closing the dialog while the login waits keeps the live code and the scanned status for the next open", async () => {
  const g = gate();
  let qrStarts = 0;
  const t = tapper();
  const app = await openZalo({ "Zalo.startQrLogin": () => { qrStarts += 1; return g.promise; } });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await eventually(async () => qrStarts === 1);
  await emitEvent(app, "emit-zalo-qr-code");
  await app.waitFor("id:settings-zalo-qr-image");

  await app.press("id:settings-zalo-qr-close");
  await app.waitUntil(() => !app.shows("id:settings-zalo-qr"));
  // Events that arrive while the dialog is closed still update it.
  await emitEvent(app, "emit-zalo-qr-scanned");
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  expect(app.shows("id:settings-zalo-qr-image")).toBe(true);
  expect(has(app, "Đã quét bởi Nguyễn An. Xác nhận trên điện thoại.")).toBe(true);
  expect(qrStarts).toBe(1);

  g.release(null);
  await t.settle();
});

test("Zalo QR (b): a code that arrives while the dialog is closed is shown when it is reopened", async () => {
  const g = gate();
  const t = tapper();
  const app = await openZalo({ "Zalo.startQrLogin": () => g.promise });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await app.press("id:settings-zalo-qr-close");
  await app.waitUntil(() => !app.shows("id:settings-zalo-qr"));
  await emitEvent(app, "emit-zalo-qr-code");
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr-image");
  expect(has(app, "Quét mã bằng ứng dụng Zalo trên điện thoại.")).toBe(true);
  g.release(null);
  await t.settle();
});

test("Zalo QR (c): expiry + worker -311 renews the code by itself, at most 3 times, without a red error or toast, then asks for a manual retry", async () => {
  let qrStarts = 0;
  const app = await openZalo({
    "Zalo.startQrLogin": () => { qrStarts += 1; throw err("invalid_request", "qr_expired"); },
  });
  await app.press("id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await app.waitUntil(() => has(app, "Mã QR đã hết hạn nhiều lần"));
  // 1 first start + 3 automatic renewals, never a fifth.
  await pause(400);
  expect(qrStarts).toBe(4);
  expect(has(app, "Không đăng nhập được Zalo")).toBe(false);
  expect(app.shows("id:settings-zalo-qr-retry")).toBe(true);

  // The manual retry starts a fresh series.
  await app.press("id:settings-zalo-qr-retry");
  await app.waitUntil(() => qrStarts === 8);
  await pause(400);
  expect(qrStarts).toBe(8);
  expect(has(app, "Không đăng nhập được Zalo")).toBe(false);
});

test("Zalo QR (d): an expiry event + -311 while the dialog is open drops the dead code, shows the waiting text and requests one new code", async () => {
  const g = gate();
  let qrStarts = 0;
  const t = tapper();
  const app = await openZalo({
    "Zalo.startQrLogin": () => { qrStarts += 1; return qrStarts === 1 ? g.promise : null; },
  });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await emitEvent(app, "emit-zalo-qr-code");
  await app.waitFor("id:settings-zalo-qr-image");

  await emitEvent(app, "emit-zalo-qr-expired");
  await app.waitUntil(() => !app.shows("id:settings-zalo-qr-image"));
  expect(has(app, "Mã QR cũ đã hết hạn, đang tạo mã mới…")).toBe(true);
  g.fail(err("invalid_request", "qr_expired"));
  await t.settle();
  await app.wait(300);
  expect(qrStarts).toBe(2);
  expect(has(app, "Không đăng nhập được Zalo")).toBe(false);
  expect(app.shows("id:settings-zalo-qr-error")).toBe(false);
  expect(app.shows("id:settings-zalo-qr")).toBe(true);

  // The renewed login delivers its new code.
  await emitEvent(app, "emit-zalo-qr-code");
  await app.waitFor("id:settings-zalo-qr-image");
});

test("Zalo QR (e): expiry while the dialog is closed does not start a new login by itself", async () => {
  const g = gate();
  let qrStarts = 0;
  const t = tapper();
  const app = await openZalo({
    "Zalo.startQrLogin": () => { qrStarts += 1; return qrStarts === 1 ? g.promise : null; },
  });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await emitEvent(app, "emit-zalo-qr-code");
  await app.waitFor("id:settings-zalo-qr-image");
  await app.press("id:settings-zalo-qr-close");
  await app.waitUntil(() => !app.shows("id:settings-zalo-qr"));

  await emitEvent(app, "emit-zalo-qr-expired");
  g.fail(err("invalid_request", "qr_expired"));
  await pause(400);
  expect(qrStarts).toBe(1);
  expect(app.shows("id:settings-zalo-qr")).toBe(false);

  // The next press starts a clean login: no old code, no old error.
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await eventually(async () => qrStarts === 2);
  expect(app.shows("id:settings-zalo-qr-image")).toBe(false);
  expect(app.shows("id:settings-zalo-qr-error")).toBe(false);
  await t.settle();
});

test("Zalo QR (f): a successful login closes the dialog and clears the code even while startQrLogin is still pending", async () => {
  const g = gate();
  let qrStarts = 0;
  const t = tapper();
  const app = await openZalo({ "Zalo.startQrLogin": () => { qrStarts += 1; return g.promise; } });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await emitEvent(app, "emit-zalo-qr-code");
  await app.waitFor("id:settings-zalo-qr-image");

  await emitEvent(app, "emit-zalo-qr-success");
  await app.waitUntil(() => !app.shows("id:settings-zalo-qr"));
  await app.waitUntil(() => has(app, "Đã thêm tài khoản Zalo"));

  // Reopening while the call is still open shows an empty, clean dialog: no stale code.
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  expect(app.shows("id:settings-zalo-qr-image")).toBe(false);
  expect(app.shows("id:settings-zalo-qr-error")).toBe(false);
  g.release(null);
  await t.settle();
});

test("Zalo QR (g): a decline keeps its own message instead of the generic failure", async () => {
  const g = gate();
  const t = tapper();
  const app = await openZalo({ "Zalo.startQrLogin": () => g.promise });
  await t.tap(app, "id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr");
  await emitEvent(app, "emit-zalo-qr-declined");
  await app.waitUntil(() => has(app, "Bạn đã từ chối đăng nhập trên điện thoại."));
  g.fail(err("internal", "declined"));
  await pause(300);
  expect(has(app, "Bạn đã từ chối đăng nhập trên điện thoại.")).toBe(true);
  expect(has(app, "Không đăng nhập được Zalo")).toBe(false);
  await t.settle();
});

test("Zalo QR (h): a worker -310 on startQrLogin never reads as a message-recall failure; the dialog shows the login error and no stale status", async () => {
  let qrStarts = 0;
  const app = await openZalo({
    "Zalo.startQrLogin": () => {
      qrStarts += 1;
      // The real mapping of the shared table: -310 is `recall_not_allowed`.
      throw mapEngineError(new WorkerError(-310, "Không đăng nhập được Zalo. Vui lòng thử lại.", true));
    },
  });
  await app.press("id:settings-zalo-add");
  await app.waitFor("id:settings-zalo-qr-error");
  expect(qrStarts).toBe(1);
  expect(app.texts().filter((t) => t === "Không đăng nhập được Zalo. Thử lại.").length).toBeGreaterThanOrEqual(1);
  expect(has(app, "thu hồi")).toBe(false);
  expect(has(app, "Đang kết nối Zalo…")).toBe(false);
  expect(app.shows("id:settings-zalo-qr-retry")).toBe(true);
});

const WORKER_310 = (): Error => mapEngineError(new WorkerError(-310, "Không đăng nhập được Zalo. Vui lòng thử lại.", true)) as Error;

test("RS #420 zaloQrErrorMessage: only the worker's Vietnamese diagnostic shapes pass; everything else is the generic sentence", () => {
  const ok = [
    "Đăng nhập Zalo thất bại (mã -9 / API 18022). Thử lại.",
    "Đăng nhập Zalo thất bại (mã -9 / HTTP 200 / API 18022). Thử lại.",
    "Đăng nhập Zalo thất bại (mã -6). Thử lại.",
    "Không đăng nhập được Zalo (mã 12 / HTTP 403). Thử lại.",
  ];
  for (const message of ok) expect(zaloQrErrorMessage({ message })).toBe(message);
  const bad: unknown[] = [
    undefined, null, "", 42, {}, [], { message: 7 }, { message: "" }, { message: "   " },
    { message: "login failed" },
    { message: "Đăng nhập Zalo thất bại. Thử lại. zpw_sek=AbCdEf" },
    { message: "Đăng nhập Zalo thất bại (mã -9) zpw_sek=AbCdEf. Thử lại." },
    { message: "Đăng nhập Zalo thất bại (mã -9 / http://x.example/a). Thử lại." },
    { message: "Đăng nhập Zalo thất bại (mã -9 / API 1=2). Thử lại." },
    { message: "Đăng nhập Zalo thất bại (cookie abc). Thử lại." },
    { message: "Đăng nhập Zalo thất bại (mã -9).\nThử lại." },
    { message: "Đăng nhập Zalo thất bại (mã -9).\r\nThử lại." },
    { message: `Đăng nhập Zalo thất bại (mã -9 / API ${"1".repeat(200)}). Thử lại.` },
    { message: " Đăng nhập Zalo thất bại (mã -9). Thử lại." },
    { message: "Đăng nhập Zalo thất bại (mã -9). Thử lại. Extra" },
  ];
  for (const payload of bad) expect(zaloQrErrorMessage(payload)).toBe(ZALO_QR_ERROR_FALLBACK);
  expect(ZALO_QR_ERROR_FALLBACK).toBe("Đăng nhập Zalo thất bại. Thử lại.");
});

for (const [label, button, shown] of [
  ["mã + API", "emit-zalo-qr-error-code", "Đăng nhập Zalo thất bại (mã -9 / API 18022). Thử lại."],
  ["mã + HTTP + API", "emit-zalo-qr-error-http", "Đăng nhập Zalo thất bại (mã -9 / HTTP 200 / API 18022). Thử lại."],
  ["chỉ mã", "emit-zalo-qr-error-bare", "Đăng nhập Zalo thất bại (mã -6). Thử lại."],
] as const) {
  test(`RS #420 (a) ${label}: zalo-qr-error shows the diagnostic code and the -310 that follows does not overwrite it or read as a recall failure`, async () => {
    const g = gate();
    const t = tapper();
    const app = await openZalo({ "Zalo.startQrLogin": () => g.promise });
    await t.tap(app, "id:settings-zalo-add");
    await app.waitFor("id:settings-zalo-qr");
    await emitEvent(app, button);
    await app.waitUntil(() => has(app, shown));
    expect(has(app, "Đang kết nối Zalo…")).toBe(false);

    g.fail(WORKER_310());
    await t.settle();
    await pause(300);
    expect(app.texts().filter((x) => x === shown).length).toBeGreaterThanOrEqual(1);
    expect(has(app, "thu hồi")).toBe(false);
    expect(has(app, "Đang kết nối Zalo…")).toBe(false);
    expect(app.shows("id:settings-zalo-qr-retry")).toBe(true);
  });
}

for (const [label, button] of [
  ["English text", "emit-zalo-qr-error-english"],
  ["a token (zpw_sek=...)", "emit-zalo-qr-error-token"],
  ["a URL (http://...)", "emit-zalo-qr-error-url"],
  ["a message that is too long", "emit-zalo-qr-error-long"],
  ["a message with a line break", "emit-zalo-qr-error-newline"],
  ["an empty message", "emit-zalo-qr-error-empty"],
  ["no message", "emit-zalo-qr-error-nomsg"],
] as const) {
  test(`RS #420 (b) ${label}: zalo-qr-error falls back to the generic sentence and leaks nothing`, async () => {
    const g = gate();
    const t = tapper();
    const app = await openZalo({ "Zalo.startQrLogin": () => g.promise });
    await t.tap(app, "id:settings-zalo-add");
    await app.waitFor("id:settings-zalo-qr");
    await emitEvent(app, button);
    await app.waitUntil(() => has(app, ZALO_QR_ERROR_FALLBACK));
    expect(has(app, "zpw_")).toBe(false);
    expect(has(app, "://")).toBe(false);
    expect(has(app, "login failed")).toBe(false);
    expect(has(app, "evil.example")).toBe(false);
    expect(has(app, "mã -9")).toBe(false);

    g.fail(WORKER_310());
    await t.settle();
    await pause(300);
    expect(has(app, ZALO_QR_ERROR_FALLBACK)).toBe(true);
    expect(has(app, "thu hồi")).toBe(false);
    expect(has(app, "Đang kết nối Zalo…")).toBe(false);
  });
}
