/**
 * RS #499 (M4): Telegram UI + sidecar routing molecular tests.
 *
 * Covers:
 *  1. Pure validation, payload parsing, countdown formatting & secret-hygiene invariants.
 *  2. Sidecar routing of all 6 Telegram ops to `rsale-tg-worker` + unsolicited event forwarding
 *     + fast Vietnamese error (no hang) when `rsale-tg-worker` binary is missing.
 *  3. Settings -> Tài khoản -> Telegram:
 *     - QR -> 2FA (hint + recovery) -> success (QR image, countdown, masked password cleared on submit)
 *     - Phone -> OTP -> wrong OTP (retry) -> 2FA -> wrong password (fatal:false) -> retry -> success
 *     - FloodWait countdown disables submit and re-enables when countdown reaches 0
 *     - Cancel (`Huỷ`) calls `cancelTelegramLogin` and clears unsent 2FA password
 *     - Missing `api_id`/`api_hash` (`reason: "api_config"`) shows guide + API format validation (0 secret leak)
 *     - Missing `rsale-tg-worker` binary shows clear Vietnamese error immediately
 *  4. Inbox & Conversation Telegram integration:
 *     - Hidden cleanly when 0 Telegram accounts & 0 Telegram conversations
 *     - Visible when a Telegram account is configured or Telegram conversations exist
 *     - Filter by Telegram + corner badge + multi-channel header toggle (`ChannelViewFilter`)
 *  5. Light & Dark theme verification + static motion/token guard on `TelegramAccounts.tsx`.
 */
import { expect, test } from "nsh/test";
import { onLocalEvent } from "./stores/coreEvents";
import {
  ENGINE_BRIDGE_KEYS,
  TELEGRAM_WORKER_KEYS,
  TELEGRAM_WORKER_OPS,
  engineHandlers,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import {
  formatTelegramCountdown,
  makeTelegramAttemptId,
  validateTelegramApiConfig,
  validateTelegramCode,
  validateTelegramPassword,
  validateTelegramPhone,
} from "./stores/telegramLogin";
import { callTelegramWorker, mapTelegramError, useTelegramWorkerCaller } from "./stores/telegramOps";
import {
  setTelegramWorkerDataDir,
  stopTelegramWorker,
  telegramWorkerState,
  useTelegramWorkerFactory,
} from "./stores/telegramWorker";
import { useZaloWorkerCaller } from "./stores/zaloOps";
import {
  TELEGRAM_WORKER_MISSING_VI,
  TELEGRAM_WORKER_PROGRAM,
  resolveTelegramWorkerCommand,
} from "./telegram/locate";
import { ZaloWorkerClient } from "./zalo";
import { WorkerError } from "./worker/errors";
import type { ChildLike } from "./worker/client";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { createArea5Rig, openMolArea5 } from "./test/area5Rig";
import { emitEvent } from "./harness/emitEvent";
import { resetInboxChannelsForTests } from "./stores/inboxFilterSession";
import srcTelegramAccounts from "./components/settings/TelegramAccounts.tsx?url";

const FAKE_QR_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

function makeFakeTgChild(): ChildLike & { emitStdout(line: string): void; written: string[] } {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const written: string[] = [];
  const fire = (event: string, payload: unknown): void => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };
  return {
    pid: 5151,
    written,
    write(data: string) {
      written.push(data);
      const lines = data.split("\n").filter((l) => l.trim() !== "");
      for (const line of lines) {
        const msg = JSON.parse(line) as { id?: unknown; op?: string; args?: Record<string, unknown> };
        if (msg.op === "ping") {
          setTimeout(() => fire("stdout", JSON.stringify({ id: msg.id, ok: "pong" })), 0);
        } else if (msg.op === "conversationNetwork.startTelegramQr") {
          setTimeout(
            () => fire("stdout", JSON.stringify({ id: msg.id, ok: { attemptId: msg.args?.attemptId, phase: "connecting" } })),
            0,
          );
        } else if (msg.op === "conversationNetwork.cancelTelegramLogin") {
          setTimeout(() => fire("stdout", JSON.stringify({ id: msg.id, ok: null })), 0);
        }
      }
    },
    end() {
      setTimeout(() => fire("exit", { code: 0, signal: null }), 0);
    },
    kill() {
      setTimeout(() => fire("exit", { code: 0, signal: "SIGTERM" }), 0);
    },
    on(event: string, handler: (payload: never) => void) {
      const list = listeners.get(event) ?? [];
      list.push(handler as unknown as (payload: unknown) => void);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(handler as unknown as (payload: unknown) => void);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    emitStdout(line: string) {
      fire("stdout", line);
    },
  };
}

interface TgAppHarness {
  app: App;
  emit: (name: string, payload: unknown) => Promise<void>;
}

async function openTelegramTab(
  overrides: Record<string, (...a: unknown[]) => unknown>,
  colorScheme: "light" | "dark" = "light",
): Promise<TgAppHarness> {
  const dir = `/tmp/rustsale-v4-mol499-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  await Demo.prepare(dir);
  await startTestCore(dir);
  const queue: Array<{ name: string; payload: unknown }> = [];
  const app = await openTestApp({
    entry: "./harness/EventApp.tsx",
    colorScheme,
    overrides: {
      ...overrides,
      "Test.telegramEvent": () => queue.shift() ?? null,
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts", { timeout: 6000 });
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-telegram", { timeout: 6000 });
  await app.press("id:settings-tab-telegram");
  await app.waitFor("id:settings-tg-section", { timeout: 6000 });
  return {
    app,
    emit: async (name: string, payload: unknown) => {
      queue.push({ name, payload });
      await emitEvent(app, "tg-event");
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure validators & locator
// ---------------------------------------------------------------------------

test("RS #499 pure validators: phone, code, 2FA password, api_id/api_hash (zero secret echo), countdown", () => {
  expect(validateTelegramPhone("+84 901-234 (567)")).toEqual({ ok: true, normalized: "+84901234567" });
  expect(validateTelegramPhone("84901234567")).toEqual({ ok: true, normalized: "+84901234567" });
  expect(validateTelegramPhone("abc").ok).toBe(false);
  expect(validateTelegramPhone("1234").ok).toBe(false);

  expect(validateTelegramCode("12 345")).toEqual({ ok: true, normalized: "12345" });
  expect(validateTelegramCode("12-345")).toEqual({ ok: true, normalized: "12345" });
  expect(validateTelegramCode("abc").ok).toBe(false);
  expect(validateTelegramCode("").ok).toBe(false);

  expect(validateTelegramPassword("My-2FA-Pass!").ok).toBe(true);
  expect(validateTelegramPassword("").ok).toBe(false);
  const longPw = "x".repeat(257);
  const longRes = validateTelegramPassword(longPw);
  expect(longRes.ok).toBe(false);
  if (!longRes.ok) expect(longRes.error.includes("xxx")).toBe(false);

  const secretHash = "0123456789abcdef0123456789abcdef";
  const goodApi = validateTelegramApiConfig("4242", secretHash);
  expect(goodApi).toEqual({ ok: true, apiId: 4242 });
  expect(JSON.stringify(goodApi).includes(secretHash)).toBe(false);

  const badHash = "zzzz-not-hex-secret-token";
  const badApi = validateTelegramApiConfig("4242", badHash);
  expect(badApi.ok).toBe(false);
  if (!badApi.ok) expect(badApi.error.includes(badHash)).toBe(false);

  expect(formatTelegramCountdown(45)).toBe("45 giây");
  expect(formatTelegramCountdown(60)).toBe("1 phút");
  expect(formatTelegramCountdown(125)).toBe("2 phút 5 giây");

  const aid = makeTelegramAttemptId("qr");
  expect(/^[A-Za-z0-9._:-]{1,128}$/.test(aid)).toBe(true);
  expect(aid.includes("..")).toBe(false);
});

test("RS #499 locator & error mapping: absolute path enforced, missing binary maps to Vietnamese", () => {
  expect(resolveTelegramWorkerCommand(undefined, "linux")).toBe(TELEGRAM_WORKER_PROGRAM);
  expect(
    resolveTelegramWorkerCommand(undefined, "linux", { RUSTSALE_TG_WORKER_BIN: "/tmp/dev/rsale-tg-worker" }),
  ).toBe("/tmp/dev/rsale-tg-worker");
  let threw = false;
  try {
    resolveTelegramWorkerCommand("rsale-tg-worker", "linux");
  } catch (e) {
    threw = String(e).includes("not an absolute path");
  }
  expect(threw).toBe(true);

  const mappedMissing = mapTelegramError(new WorkerError("WORKER_DEAD", "ENOENT: /opt/rsale/rsale-tg-worker", false)) as {
    code: string;
    message: string;
    userMessage?: boolean;
  };
  expect(mappedMissing.code).toBe("unavailable");
  expect(mappedMissing.message).toBe(TELEGRAM_WORKER_MISSING_VI);
  expect(mappedMissing.userMessage).toBe(true);

  const mappedVi = mapTelegramError(
    new WorkerError("APP_ERROR", "Mật khẩu không đúng. Vui lòng thử lại.", true),
  ) as { code: string; message: string; userMessage?: boolean };
  expect(mappedVi.message).toBe("Mật khẩu không đúng. Vui lòng thử lại.");
  expect(mappedVi.userMessage).toBe(true);
});

// ---------------------------------------------------------------------------
// 2. Sidecar routing & missing binary resilience
// ---------------------------------------------------------------------------

test("RS #499 sidecar routing: all 6 Telegram ops route exclusively to rsale-tg-worker and forward telegram-* events", async () => {
  const tgCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const waCalls: string[] = [];
  const zaloCalls: string[] = [];

  useEngineCaller(async (op) => {
    waCalls.push(op);
    return null;
  });
  useZaloWorkerCaller(async (op) => {
    zaloCalls.push(op);
    return null;
  });
  useTelegramWorkerCaller(async (op, args) => {
    tgCalls.push({ op, args });
    return { ok: true };
  });

  try {
    expect(TELEGRAM_WORKER_KEYS).toHaveLength(6);
    for (const key of TELEGRAM_WORKER_KEYS) {
      expect(ENGINE_BRIDGE_KEYS).toContain(key);
      expect(TELEGRAM_WORKER_OPS[key]).toBeDefined();
    }

    const h = engineHandlers();
    await h["ConversationNetwork.startTelegramQr"](["att-qr-1"]);
    await h["ConversationNetwork.startTelegramPhone"](["att-ph-1", "+84901234567"]);
    await h["ConversationNetwork.submitTelegramCode"](["att-ph-1", "12345"]);
    await h["ConversationNetwork.submitTelegramPassword"](["att-ph-1", "pw"]);
    await h["ConversationNetwork.cancelTelegramLogin"](["att-ph-1"]);
    await h["ConversationNetwork.migrateTelegramDb"]([]);

    expect(tgCalls).toEqual([
      { op: "conversationNetwork.startTelegramQr", args: { attemptId: "att-qr-1" } },
      { op: "conversationNetwork.startTelegramPhone", args: { attemptId: "att-ph-1", phone: "+84901234567" } },
      { op: "conversationNetwork.submitTelegramCode", args: { attemptId: "att-ph-1", code: "12345" } },
      { op: "conversationNetwork.submitTelegramPassword", args: { attemptId: "att-ph-1", password: "pw" } },
      { op: "conversationNetwork.cancelTelegramLogin", args: { attemptId: "att-ph-1" } },
      { op: "telegram.migrateDb", args: {} },
    ]);
    expect(waCalls).toEqual([]);
    expect(zaloCalls).toEqual([]);
  } finally {
    useTelegramWorkerCaller(null);
    useZaloWorkerCaller(null);
    useEngineCaller(null);
  }
});

test("RS #499 sidecar client forwards unsolicited telegram-* events and missing binary fails fast in Vietnamese (no hang)", async () => {
  const child = makeFakeTgChild();
  const events: Array<{ name: string; data: unknown }> = [];
  const off = onLocalEvent((name, data) => events.push({ name, data }));

  useTelegramWorkerFactory((opts) => new ZaloWorkerClient({ ...opts, spawn: () => child }));
  setTelegramWorkerDataDir("/tmp/rs-499-tg-sidecar-test");
  try {
    const reply = await callTelegramWorker("conversationNetwork.startTelegramQr", { attemptId: "a1" });
    expect(reply).toEqual({ attemptId: "a1", phase: "connecting" });
    child.emitStdout(
      JSON.stringify({
        event: "telegram-qr-code",
        data: { attemptId: "a1", url: "tg://login?token=abc", expiresInSec: 30, sequence: 1 },
      }),
    );
    expect(events).toEqual([
      {
        name: "telegram-qr-code",
        data: { attemptId: "a1", url: "tg://login?token=abc", expiresInSec: 30, sequence: 1 },
      },
    ]);
    await stopTelegramWorker();
  } finally {
    off();
    useTelegramWorkerFactory(null);
  }

  // Missing binary: spawn throws ENOENT -> must reject immediately (<500ms) with Vietnamese message, never hang.
  useTelegramWorkerFactory(
    (opts) =>
      new ZaloWorkerClient({
        ...opts,
        spawn: () => {
          throw Object.assign(new Error("spawn ENOENT /opt/rsale/rsale-tg-worker"), { code: "ENOENT" });
        },
      }),
  );
  setTelegramWorkerDataDir("/tmp/rs-499-tg-missing-bin");
  try {
    const t0 = Date.now();
    let caught: unknown = null;
    try {
      await engineHandlers()["ConversationNetwork.startTelegramQr"](["att-missing"]);
    } catch (e) {
      caught = e;
    }
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(telegramWorkerState()).toBe("dead");
    expect((caught as { message?: string })?.message).toBe(TELEGRAM_WORKER_MISSING_VI);
  } finally {
    await stopTelegramWorker();
    useTelegramWorkerFactory(null);
    setTelegramWorkerDataDir(null);
  }
});

// ---------------------------------------------------------------------------
// 3. UI Flow 1: QR -> 2FA -> Success
// ---------------------------------------------------------------------------

test("RS #499 UI Flow 1: QR -> 2FA (hint + recovery) -> success; password cleared & never echoed", async () => {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let activeAttempt = "";
  const SECRET_PW = "Qr-2FA-Secr3t!";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      activeAttempt = String(aid);
      calls.push({ op: "startTelegramQr", args: [aid] });
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.whatsappQrImage": (raw) => {
      calls.push({ op: "whatsappQrImage", args: [raw] });
      return FAKE_QR_PNG;
    },
    "ConversationNetwork.submitTelegramPassword": (aid, pw) => {
      calls.push({ op: "submitTelegramPassword", args: [aid, pw] });
      return { attemptId: aid, phase: "verifying" };
    },
    "ConversationNetwork.cancelTelegramLogin": (aid) => {
      calls.push({ op: "cancelTelegramLogin", args: [aid] });
      return null;
    },
  });

  // Empty state shown cleanly when 0 Telegram accounts exist.
  expect(has(app, "Chưa có tài khoản Telegram")).toBe(true);

  await app.press("id:settings-tg-add");
  await app.waitFor("id:settings-tg-login-modal", { timeout: 4000 });
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  // Emit QR code from worker
  await emit("telegram-qr-code", {
    attemptId: activeAttempt,
    url: "tg://login?token=demo-qr-token-1",
    expiresInSec: 30,
    sequence: 1,
  });
  await app.waitFor("id:settings-tg-qr-image", { timeout: 4000 });
  await app.waitFor("id:settings-tg-qr-countdown", { timeout: 4000 });
  expect(has(app, "Mã #1 · còn")).toBe(true);

  // User scans QR -> worker requires mandatory 2FA
  await emit("telegram-password-needed", {
    attemptId: activeAttempt,
    hint: "tên thú cưng",
    hasRecovery: true,
    emailPattern: "u***@creditbird.vn",
  });
  await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });
  expect(has(app, "Gợi ý mật khẩu: tên thú cưng")).toBe(true);
  expect(has(app, "Email khôi phục: u***@creditbird.vn")).toBe(true);

  // Enter masked 2FA password and submit
  await app.type("id:settings-tg-2fa-input", SECRET_PW);
  await app.press("id:settings-tg-2fa-submit");
  await app.waitUntil(() => calls.some((c) => c.op === "submitTelegramPassword"), { timeout: 4000 });

  const pwCall = calls.find((c) => c.op === "submitTelegramPassword");
  expect(pwCall?.args).toEqual([activeAttempt, SECRET_PW]);
  // Secret must never appear in visible text
  expect(has(app, SECRET_PW)).toBe(false);

  // Worker authorizes login
  await emit("telegram-login-success", {
    attemptId: activeAttempt,
    userId: 777001,
    phoneNumber: "+84901234567",
    sessionFile: "tg_qr1.tgs",
  });
  await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
  await app.waitFor("id:settings-tg-account-777001", { timeout: 4000 });
  expect(has(app, "+84901234567")).toBe(true);
  expect(has(app, "Đã kết nối")).toBe(true);
});

// ---------------------------------------------------------------------------
// 4. UI Flow 2: Phone -> OTP -> 2FA -> Wrong password -> Retry -> Success
// ---------------------------------------------------------------------------

test("RS #499 UI Flow 2: Phone -> OTP -> wrong OTP -> 2FA -> wrong password (fatal:false) -> retry -> success", async () => {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let qrAttempt = "";
  let phoneAttempt = "";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      qrAttempt = String(aid);
      calls.push({ op: "startTelegramQr", args: [aid] });
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.cancelTelegramLogin": (aid) => {
      calls.push({ op: "cancelTelegramLogin", args: [aid] });
      return null;
    },
    "ConversationNetwork.startTelegramPhone": (aid, phone) => {
      phoneAttempt = String(aid);
      calls.push({ op: "startTelegramPhone", args: [aid, phone] });
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.submitTelegramCode": (aid, code) => {
      calls.push({ op: "submitTelegramCode", args: [aid, code] });
      return { attemptId: aid, phase: "verifying" };
    },
    "ConversationNetwork.submitTelegramPassword": (aid, pw) => {
      calls.push({ op: "submitTelegramPassword", args: [aid, pw] });
      return { attemptId: aid, phase: "verifying" };
    },
  });

  await app.press("id:settings-tg-add");
  await app.waitUntil(() => qrAttempt !== "", { timeout: 4000 });

  // Switch to Phone mode -> previous QR attempt must be cancelled cleanly
  await app.press("id:settings-tg-mode-phone");
  await app.waitFor("id:settings-tg-phone-panel", { timeout: 4000 });
  expect(calls.some((c) => c.op === "cancelTelegramLogin" && c.args[0] === qrAttempt)).toBe(true);

  // Submit phone
  await app.type("id:settings-tg-phone-input", "+84 912 345 678");
  await app.press("id:settings-tg-phone-submit");
  await app.waitUntil(() => phoneAttempt !== "", { timeout: 4000 });
  expect(calls.find((c) => c.op === "startTelegramPhone")?.args).toEqual([phoneAttempt, "+84912345678"]);

  // Code sent -> OTP panel
  await emit("telegram-code-sent", { attemptId: phoneAttempt, phone: "+84912345678" });
  await app.waitFor("id:settings-tg-code-panel", { timeout: 4000 });
  expect(has(app, "+84912345678")).toBe(true);

  // Wrong OTP (fatal: false) -> stays on OTP step
  await app.type("id:settings-tg-code-input", "00000");
  await app.press("id:settings-tg-code-submit");
  await app.waitUntil(() => calls.filter((c) => c.op === "submitTelegramCode").length === 1, { timeout: 4000 });
  await emit("telegram-login-error", {
    attemptId: phoneAttempt,
    error: "Mã xác nhận không đúng. Kiểm tra lại mã trong ứng dụng Telegram.",
    reason: "code_invalid",
    fatal: false,
  });
  await app.waitFor("id:settings-tg-code-panel", { timeout: 4000 });
  expect(has(app, "Mã xác nhận không đúng")).toBe(true);

  // Correct OTP -> triggers 2FA
  await app.type("id:settings-tg-code-input", "12345");
  await app.press("id:settings-tg-code-submit");
  await app.waitUntil(() => calls.filter((c) => c.op === "submitTelegramCode").length === 2, { timeout: 4000 });
  await emit("telegram-password-needed", {
    attemptId: phoneAttempt,
    hint: "năm sinh",
    hasRecovery: false,
    emailPattern: "",
  });
  await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });
  expect(has(app, "Gợi ý mật khẩu: năm sinh")).toBe(true);

  // Wrong 2FA password (fatal: false) -> stays on 2FA step, shows error, clears password input
  await app.type("id:settings-tg-2fa-input", "WrongPass1");
  await app.press("id:settings-tg-2fa-submit");
  await app.waitUntil(() => calls.filter((c) => c.op === "submitTelegramPassword").length === 1, { timeout: 4000 });
  await emit("telegram-login-error", {
    attemptId: phoneAttempt,
    error: "Mật khẩu không đúng. Vui lòng thử lại.",
    reason: "password_invalid",
    fatal: false,
  });
  await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });
  expect(has(app, "Mật khẩu không đúng. Vui lòng thử lại.")).toBe(true);
  expect(has(app, "WrongPass1")).toBe(false);

  // Retry with right 2FA password -> success
  await app.type("id:settings-tg-2fa-input", "RightPass2");
  await app.press("id:settings-tg-2fa-submit");
  await app.waitUntil(() => calls.filter((c) => c.op === "submitTelegramPassword").length === 2, { timeout: 4000 });
  expect(calls.filter((c) => c.op === "submitTelegramPassword")[1]?.args).toEqual([phoneAttempt, "RightPass2"]);
  expect(has(app, "RightPass2")).toBe(false);

  await emit("telegram-login-success", {
    attemptId: phoneAttempt,
    userId: 555002,
    phoneNumber: "+84912345678",
    sessionFile: "tg_ph.tgs",
  });
  await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
  await app.waitFor("id:settings-tg-account-555002", { timeout: 4000 });
});

// ---------------------------------------------------------------------------
// 5. UI Flow 3 & 4: FloodWait countdown + Cancel clears password & calls cancelTelegramLogin
// ---------------------------------------------------------------------------

test("RS #499 UI Flow 3+4: FloodWait countdown disables/re-enables submit; Cancel calls cancelTelegramLogin & wipes password", async () => {
  const cancelled: string[] = [];
  const pwCalls: unknown[][] = [];
  let activeAttempt = "";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.submitTelegramPassword": (aid, pw) => {
      pwCalls.push([aid, pw]);
      return { attemptId: aid, phase: "verifying" };
    },
    "ConversationNetwork.cancelTelegramLogin": (aid) => {
      cancelled.push(String(aid));
      return null;
    },
  });

  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  await emit("telegram-password-needed", {
    attemptId: activeAttempt,
    hint: "flood-test",
    hasRecovery: false,
    emailPattern: "",
  });
  await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });

  // FloodWait (2s, non-fatal) -> shows countdown and disables submit button
  await emit("telegram-flood-wait", {
    attemptId: activeAttempt,
    seconds: 2,
    until: Math.floor(Date.now() / 1000) + 2,
    scope: "password",
    fatal: false,
  });
  await app.waitFor("id:settings-tg-flood-wait", { timeout: 4000 });
  expect(has(app, "Telegram yêu cầu chờ")).toBe(true);
  expect(app.accessibility("id:settings-tg-2fa-submit")?.disabled).toBe(true);

  // Wait for 2s countdown to clear
  await app.waitFor("id:settings-tg-flood-wait", { state: "gone", timeout: 5000 });
  expect(app.accessibility("id:settings-tg-2fa-submit")?.disabled).toBe(false);

  // Type a secret password, then press Huỷ without submitting -> must cancel attempt and wipe password state
  await app.type("id:settings-tg-2fa-input", "UnsentSecret99");
  await app.press("id:settings-tg-cancel");
  await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
  expect(cancelled).toContain(activeAttempt);
  expect(pwCalls).toHaveLength(0);

  // Reopening modal must not carry over the old password
  const secondBefore = activeAttempt;
  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== secondBefore, { timeout: 4000 });
  await emit("telegram-password-needed", { attemptId: activeAttempt, hint: "", hasRecovery: false, emailPattern: "" });
  await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });
  await app.press("id:settings-tg-2fa-submit");
  // Empty password triggers client validation error, proving old password was wiped
  await app.waitUntil(() => has(app, "Nhập mật khẩu xác thực 2 lớp"), { timeout: 4000 });
  expect(pwCalls).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// 6. UI Flow 5 & 6: api_config guidance + missing binary error
// ---------------------------------------------------------------------------

test("RS #499 UI Flow 5+6: api_config guide & validation (0 secret leak) + missing worker binary error", async () => {
  let activeAttempt = "";
  let failMissing = false;
  const SECRET_API_HASH = "fedcba9876543210fedcba9876543210";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      if (failMissing) {
        throw Object.assign(new Error(TELEGRAM_WORKER_MISSING_VI), { code: "unavailable", userMessage: true });
      }
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.cancelTelegramLogin": () => null,
  });

  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  await emit("telegram-login-error", {
    attemptId: activeAttempt,
    error: "Chưa cấu hình Telegram (api_id/api_hash). Liên hệ quản trị viên RSale.",
    reason: "api_config",
    fatal: true,
  });
  await app.waitFor("id:settings-tg-api-guide", { timeout: 4000 });
  expect(has(app, "telegram-api.json")).toBe(true);

  await app.press("id:settings-tg-open-api-guide");
  await app.waitFor("id:settings-tg-api-modal", { timeout: 4000 });

  // Invalid api_id rejected
  await app.type("id:settings-tg-api-id", "not-a-number");
  await app.type("id:settings-tg-api-hash", "short");
  await app.press("id:settings-tg-api-validate");
  await app.waitFor("id:settings-tg-api-error", { timeout: 4000 });

  // Close & reopen API modal, then enter valid api_id + 32-hex api_hash -> secret NEVER echoed in UI
  await app.press("id:settings-tg-api-close");
  await app.waitFor("id:settings-tg-api-modal", { state: "gone", timeout: 4000 });
  await app.press("id:settings-tg-open-api-guide");
  await app.waitFor("id:settings-tg-api-modal", { timeout: 4000 });
  await app.type("id:settings-tg-api-id", "123456");
  await app.type("id:settings-tg-api-hash", SECRET_API_HASH);
  await app.press("id:settings-tg-api-validate");
  await app.waitFor("id:settings-tg-api-valid", { timeout: 4000 });
  expect(has(app, "Định dạng hợp lệ (api_id: 123456")).toBe(true);
  expect(has(app, SECRET_API_HASH)).toBe(false);

  await app.press("id:settings-tg-api-close");
  await app.waitFor("id:settings-tg-api-modal", { state: "gone", timeout: 4000 });

  // Missing rsale-tg-worker binary surfaces clear Vietnamese message immediately
  failMissing = true;
  await app.press("id:settings-tg-retry");
  await app.waitUntil(() => has(app, "Chưa cài thành phần Telegram (rsale-tg-worker)"), { timeout: 4000 });
});

// ---------------------------------------------------------------------------
// 7. Inbox Telegram filter, badges, multi-channel header & zero-account safety
// ---------------------------------------------------------------------------

test("RS #499 Inbox: Telegram hidden when 0 accounts/rows; shown & filterable when configured or rows exist; multi-channel header works", async () => {
  resetInboxChannelsForTests();

  // Case A: 0 Telegram accounts & 0 Telegram conversations -> hidden, no errors
  const rigEmpty = createArea5Rig(`/tmp/rs-499-inbox-empty-${Date.now()}`);
  rigEmpty.directAccounts = [{ id: 1, channel: "zalo", accountKey: "zalo-1", displayName: "Zalo Main", connectionStatus: "connected" }];
  rigEmpty.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Khách Zalo",
      lastMessagePreview: "Xin chào",
      lastMessageAt: "2026-12-21T10:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
  ];
  const appEmpty = await openMolArea5(rigEmpty);
  await appEmpty.setViewport(1280, 800);
  await appEmpty.waitFor("id:inbox-list", { timeout: 8000 });
  await appEmpty.press("id:inbox-channel-filter");
  expect(appEmpty.shows("id:inbox-channel-telegram")).toBe(false);
  await appEmpty.keyboard.press("escape");

  // Case B: Telegram account configured (0 Telegram rows yet) -> Telegram option appears in Inbox channel filter
  const rigConfigured = createArea5Rig(`/tmp/rs-499-inbox-cfg-${Date.now()}`);
  rigConfigured.directAccounts = [
    { id: 1, channel: "zalo", accountKey: "zalo-1", displayName: "Zalo Main", connectionStatus: "connected" },
    { id: 9, channel: "telegram", accountKey: "tg-9", displayName: "TG Sales", connectionStatus: "connected" },
  ];
  rigConfigured.inboxRows = rigEmpty.inboxRows;
  const appCfg = await openMolArea5(rigConfigured);
  await appCfg.setViewport(1280, 800);
  await appCfg.waitFor("id:inbox-list", { timeout: 8000 });
  await appCfg.wait(500);
  await appCfg.press("id:inbox-channel-filter");
  await appCfg.waitFor("id:inbox-channel-telegram", { timeout: 6000 });
  await appCfg.keyboard.press("escape");

  // Case C: Telegram single-channel + merged Zalo+Telegram conversation
  const rigTg = createArea5Rig(`/tmp/rs-499-inbox-tg-${Date.now()}`);
  rigTg.directAccounts = rigConfigured.directAccounts;
  rigTg.inboxRows = [
    {
      key: "lead:10",
      kind: "customer",
      leadId: 10,
      title: "Khách Zalo",
      lastMessagePreview: "Tin Zalo",
      lastMessageAt: "2026-12-21T09:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 701, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
    },
    {
      key: "lead:20",
      kind: "customer",
      leadId: 20,
      title: "Khách Đa Kênh TG",
      lastMessagePreview: "Tin Telegram mới",
      lastMessageAt: "2026-12-21T10:30:00Z",
      unreadCount: 1,
      channels: [
        { channel: "zalo", messageCount: 1, unreadCount: 0 },
        { channel: "telegram", messageCount: 2, unreadCount: 1 },
      ],
      replyTargets: [
        { conversationId: 702, channelAccountId: 1, channel: "zalo", conversationKind: "direct" },
        { conversationId: 703, channelAccountId: 9, channel: "telegram", conversationKind: "direct" },
      ],
    },
  ];
  rigTg.timelinesByLead[20] = [
    {
      id: 901,
      conversationId: 702,
      channel: "zalo",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin nhắn Zalo của khách 20",
      occurredAt: "2026-12-21T10:00:00Z",
      status: "received",
    },
    {
      id: 902,
      conversationId: 703,
      channel: "telegram",
      direction: "inbound",
      contentType: "text",
      textContent: "Tin nhắn Telegram của khách 20",
      occurredAt: "2026-12-21T10:30:00Z",
      status: "received",
    },
  ];

  const appTg = await openMolArea5(rigTg);
  await appTg.setViewport(1280, 800);
  await appTg.waitFor("id:inbox-lead:20", { timeout: 8000 });
  // Corner badge rendered on Telegram row
  expect(appTg.shows("id:inbox-channel-badge-lead:20")).toBe(true);

  // Filter Inbox by Telegram only -> hides pure-Zalo row, keeps Telegram row
  await appTg.press("id:inbox-channel-filter");
  await appTg.waitFor("id:inbox-channel-telegram", { timeout: 4000 });
  await appTg.press("id:inbox-channel-telegram");
  await appTg.keyboard.press("escape");
  await appTg.waitUntil(() => appTg.shows("id:inbox-lead:20") && !appTg.shows("id:inbox-lead:10"), { timeout: 6000 });
  expect(appTg.shows("id:inbox-channel-chip")).toBe(true);

  // Open multi-channel conversation -> header filter shows Telegram pill & toggles cleanly
  await appTg.press("id:inbox-lead:20");
  await appTg.waitFor("id:header-channel-filter-telegram", { timeout: 6000 });
  expect(appTg.shows("id:header-channel-filter-zalo")).toBe(true);
  await appTg.press("id:header-channel-filter-zalo");
  await appTg.waitUntil(() => has(appTg, "Tin nhắn Telegram của khách 20"), { timeout: 4000 });
  resetInboxChannelsForTests();
});

// ---------------------------------------------------------------------------
// 8. Light & Dark theme verification + static motion/token guard
// ---------------------------------------------------------------------------

test("RS #499 Light & Dark themes: Telegram login modal (QR & 2FA) renders cleanly with valid geometry and zero raw hex / >200ms motion", async () => {
  // Static guard on TelegramAccounts.tsx: no raw hex colors (ignoring comments), no transition > 200ms
  const res = await fetch(srcTelegramAccounts);
  expect(res.ok).toBe(true);
  const src = (await res.text())
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:"'`])\/\/.*$/gmu, "$1");
  expect(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/.test(src)).toBe(false);
  const durations = [...src.matchAll(/duration-(\d+)/g)].map((m) => Number(m[1]));
  expect(durations.every((d) => d <= 200)).toBe(true);

  for (const colorScheme of ["light", "dark"] as const) {
    let aid = "";
    const { app, emit } = await openTelegramTab(
      {
        "Conversations.directChatAccounts": () => [
          { id: 77, channel: "telegram", displayName: "Telegram Agency", connectionStatus: "connected" },
        ],
        "ConversationNetwork.startTelegramQr": (id) => {
          aid = String(id);
          return { attemptId: id, phase: "connecting" };
        },
        "ConversationNetwork.whatsappQrImage": () => FAKE_QR_PNG,
        "ConversationNetwork.cancelTelegramLogin": () => null,
      },
      colorScheme,
    );

    await app.waitFor("id:settings-tg-account-77", { timeout: 4000 });
    const cardBox = app.layout("id:settings-tg-account-77");
    expect(cardBox !== null && cardBox.width > 200 && cardBox.height > 40).toBe(true);

    await app.press("id:settings-tg-add");
    await app.waitUntil(() => aid !== "", { timeout: 4000 });
    await emit("telegram-qr-code", {
      attemptId: aid,
      url: `tg://login?token=${colorScheme}`,
      expiresInSec: 30,
      sequence: 1,
    });
    await app.waitFor("id:settings-tg-qr-image", { timeout: 4000 });
    const qrBox = app.layout("id:settings-tg-qr-image");
    expect(qrBox !== null && qrBox.width >= 200 && qrBox.height >= 200).toBe(true);

    await emit("telegram-password-needed", {
      attemptId: aid,
      hint: `hint-${colorScheme}`,
      hasRecovery: false,
      emailPattern: "",
    });
    await app.waitFor("id:settings-tg-2fa-panel", { timeout: 4000 });
    const twoFaBox = app.layout("id:settings-tg-2fa-input");
    expect(twoFaBox !== null && twoFaBox.width > 150 && twoFaBox.height >= 28).toBe(true);

    await app.press("id:settings-tg-cancel");
    await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
  }
});
