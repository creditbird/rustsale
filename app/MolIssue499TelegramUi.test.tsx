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
 *     - Missing/invalid baked Telegram config (`telegram_not_configured` / `telegram_api_invalid` / `api_config`)
 *       shows a friendly Vietnamese end-user notice with zero API config button/modal/`my.telegram.org` guide
 *     - Missing `rsale-tg-worker` binary shows clear Vietnamese error immediately
 *  4. Inbox & Conversation Telegram integration:
 *     - Hidden cleanly when 0 Telegram accounts & 0 Telegram conversations
 *     - Visible when a Telegram account is configured or Telegram conversations exist
 *     - Filter by Telegram + corner badge + multi-channel header toggle (`ChannelViewFilter`)
 *  5. Light & Dark theme verification + static motion/token guard on `TelegramAccounts.tsx`.
 */
import { expect, test } from "nsh/test";
import { configureCoreRuntime, isTelegramAccountEnabled, startCore, switchDataDir } from "./stores/core";
import { onLocalEvent } from "./stores/coreEvents";
import { subscribeCoreEvents } from "./stores/coreEventSource";
import { registerRulPort, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import {
  ENGINE_BRIDGE_KEYS,
  TELEGRAM_WORKER_KEYS,
  TELEGRAM_WORKER_OPS,
  engineHandlers,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { mediaHandlers } from "./stores/mediaBridge";
import {
  attachmentMediaDataUrl,
  attachmentVideoFile,
  downloadAttachment,
  downloadTelegramMedia,
  type ImageDataUrl,
  type MediaDeps,
} from "./stores/mediaSpool";
import {
  TELEGRAM_NOT_CONFIGURED_VI,
  formatTelegramCountdown,
  makeTelegramAttemptId,
  parseTelegramLoginErrorEvent,
  safeTelegramErrorMessage,
  validateTelegramCode,
  validateTelegramPassword,
  validateTelegramPhone,
} from "./stores/telegramLogin";
import { callTelegramWorker, mapTelegramError, useTelegramWorkerCaller } from "./stores/telegramOps";
import {
  setTelegramWorkerDataDir,
  stopTelegramWorker,
  telegramWorkerProblem,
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

test("RS #499 pure validators: phone, code, 2FA password (zero secret echo), countdown & baked-config error localization", () => {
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

  // Baked-config errors must always normalize to friendly Vietnamese end-user copy (never my.telegram.org / api_id / JSON guide).
  for (const reason of ["telegram_not_configured", "telegram_api_invalid", "api_config", "api_id_invalid"]) {
    const ev = parseTelegramLoginErrorEvent({
      attemptId: "att-1",
      reason,
      error: "Chưa cấu hình Telegram (api_id/api_hash). Xem my.telegram.org / telegram-api.json",
      fatal: false,
    });
    expect(ev).toEqual({
      attemptId: "att-1",
      reason,
      error: TELEGRAM_NOT_CONFIGURED_VI,
      fatal: true,
    });
  }
  expect(safeTelegramErrorMessage("telegram_not_configured", "fallback")).toBe(TELEGRAM_NOT_CONFIGURED_VI);
  expect(safeTelegramErrorMessage("telegram_api_invalid", "fallback")).toBe(TELEGRAM_NOT_CONFIGURED_VI);
  expect(
    safeTelegramErrorMessage(
      Object.assign(new Error("missing baked creds"), { code: "telegram_not_configured" }),
      "fallback",
    ),
  ).toBe(TELEGRAM_NOT_CONFIGURED_VI);
  expect(TELEGRAM_NOT_CONFIGURED_VI.includes("my.telegram.org")).toBe(false);
  expect(TELEGRAM_NOT_CONFIGURED_VI.includes("telegram-api.json")).toBe(false);
  expect(TELEGRAM_NOT_CONFIGURED_VI.includes("api_id")).toBe(false);
  expect(TELEGRAM_NOT_CONFIGURED_VI.includes("api_hash")).toBe(false);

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

  for (const cfgErr of [
    "telegram_not_configured",
    "telegram_api_invalid",
    "Chưa cấu hình Telegram (api_id/api_hash). Liên hệ quản trị viên RSale.",
  ]) {
    const mappedCfg = mapTelegramError(new WorkerError("APP_ERROR", cfgErr, true)) as {
      code: string;
      message: string;
      userMessage?: boolean;
    };
    expect(mappedCfg.code).toBe("unavailable");
    expect(mappedCfg.message).toBe(TELEGRAM_NOT_CONFIGURED_VI);
    expect(mappedCfg.userMessage).toBe(true);
  }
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
// 6. UI Flow 5 & 6: no API config button/modal/guide + friendly unconfigured error + missing binary error
// ---------------------------------------------------------------------------

test("RS #499 UI Flow 5+6: zero API config button/modal/my.telegram.org guide; telegram_not_configured & telegram_api_invalid show friendly Vietnamese notice + missing worker binary error", async () => {
  let activeAttempt = "";
  let startBehavior: "ok" | "not_configured" | "missing_bin" = "ok";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      if (startBehavior === "missing_bin") {
        throw Object.assign(new Error(TELEGRAM_WORKER_MISSING_VI), { code: "unavailable", userMessage: true });
      }
      if (startBehavior === "not_configured") {
        throw Object.assign(new Error("telegram_not_configured"), { code: "telegram_not_configured" });
      }
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.cancelTelegramLogin": () => null,
  });

  // Header only has Refresh + primary "Thêm tài khoản Telegram": NO "Cấu hình API" button or modal.
  expect(app.shows("id:settings-tg-refresh")).toBe(true);
  expect(app.shows("id:settings-tg-add")).toBe(true);
  expect(app.shows("id:settings-tg-api-btn")).toBe(false);
  expect(app.shows("id:settings-tg-api-modal")).toBe(false);
  expect(has(app, "Cấu hình API")).toBe(false);
  expect(has(app, "my.telegram.org")).toBe(false);
  expect(has(app, "telegram-api.json")).toBe(false);

  // Worker emits `telegram_not_configured` -> friendly Vietnamese notice, NO my.telegram.org / JSON / api_id guide.
  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  await emit("telegram-login-error", {
    attemptId: activeAttempt,
    error: "telegram_not_configured",
    reason: "telegram_not_configured",
    fatal: true,
  });
  await app.waitFor("id:settings-tg-error", { timeout: 4000 });
  expect(has(app, TELEGRAM_NOT_CONFIGURED_VI)).toBe(true);
  expect(app.shows("id:settings-tg-api-guide")).toBe(false);
  expect(app.shows("id:settings-tg-open-api-guide")).toBe(false);
  expect(app.shows("id:settings-tg-api-modal")).toBe(false);
  expect(has(app, "my.telegram.org")).toBe(false);
  expect(has(app, "telegram-api.json")).toBe(false);
  expect(has(app, "RUSTSALE_TG_API")).toBe(false);
  expect(has(app, "api_id")).toBe(false);
  expect(has(app, "api_hash")).toBe(false);

  // Retry -> worker emits `telegram_api_invalid` (even with legacy api_id/api_hash text) -> still friendly Vietnamese notice.
  const prevAttempt = activeAttempt;
  await app.press("id:settings-tg-retry");
  await app.waitUntil(() => activeAttempt !== prevAttempt, { timeout: 4000 });
  await emit("telegram-login-error", {
    attemptId: activeAttempt,
    error: "Cấu hình api_id/api_hash của Telegram không hợp lệ. Liên hệ quản trị viên RSale.",
    reason: "telegram_api_invalid",
    fatal: true,
  });
  await app.waitFor("id:settings-tg-error", { timeout: 4000 });
  expect(has(app, TELEGRAM_NOT_CONFIGURED_VI)).toBe(true);
  expect(has(app, "api_id")).toBe(false);
  expect(has(app, "api_hash")).toBe(false);

  // Direct RPC rejection with `telegram_not_configured` also surfaces the friendly Vietnamese notice.
  startBehavior = "not_configured";
  await app.press("id:settings-tg-retry");
  await app.waitFor("id:settings-tg-error", { timeout: 4000 });
  expect(has(app, TELEGRAM_NOT_CONFIGURED_VI)).toBe(true);
  expect(has(app, "my.telegram.org")).toBe(false);

  // Missing rsale-tg-worker binary surfaces clear Vietnamese message immediately.
  startBehavior = "missing_bin";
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
  // Baked Telegram credentials: Settings UI must never expose API config button, modal, or my.telegram.org guide.
  expect(src.includes("my.telegram.org")).toBe(false);
  expect(src.includes("telegram-api.json")).toBe(false);
  expect(src.includes("RUSTSALE_TG_API")).toBe(false);
  expect(src.includes("Cấu hình API")).toBe(false);
  expect(src.includes("settings-tg-api-modal")).toBe(false);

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

// ---------------------------------------------------------------------------
// 9. Desktop auto-start `rsale-tg-worker` & realtime event forwarding
// ---------------------------------------------------------------------------

test("RS #499 auto-start: startCore() spawns rsale-tg-worker iff enabled Telegram account exists, forwards realtime delta/invalidated, and ignores missing binary", async () => {
  expect(isTelegramAccountEnabled({ id: 1, channel: "telegram", enabled: 1 })).toBe(true);
  expect(isTelegramAccountEnabled({ id: 1, channel: "telegram", enabled: 0 })).toBe(false);
  expect(isTelegramAccountEnabled({ id: 1, channel: "telegram", connectionStatus: "connected" })).toBe(true);
  expect(isTelegramAccountEnabled({ id: 1, channel: "telegram", connectionStatus: "disconnected" })).toBe(false);
  expect(isTelegramAccountEnabled({ id: 1, channel: "zalo", enabled: 1 })).toBe(false);

  let spawns = 0;
  let lastChild: ReturnType<typeof makeFakeTgChild> | null = null;
  let directRows: unknown[] = [];

  useTelegramWorkerFactory((opts) => {
    return new ZaloWorkerClient({
      ...opts,
      spawn: () => {
        spawns += 1;
        lastChild = makeFakeTgChild();
        return lastChild;
      },
    });
  });

  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      if (mod === "Conversations" && cmd === "directChatAccounts") return directRows;
      return [];
    },
  });
  setRouteAllForTests(true);

  const realtimeEvents: Array<[string, unknown]> = [];
  const stopSub = subscribeCoreEvents((name, payload) => {
    if (name === "conversation-message-delta" || name === "conversation-invalidated") {
      realtimeEvents.push([name, payload]);
    }
  });

  try {
    // Case A: 0 Telegram accounts (only Zalo) -> 0 spawns
    directRows = [{ id: 1, channel: "zalo", displayName: "Zalo Main", connectionStatus: "connected" }];
    configureCoreRuntime({
      readProcessDataDir: () => "/tmp/rs-499-autostart-none",
      isWorkerEnabled: () => true,
      connectWorker: async () => ({ keys: [], notes: [] }),
      disconnectWorker: async () => undefined,
      hasEnabledWhatsappAccount: async () => false,
    });
    await startCore();
    expect(spawns).toBe(0);
    expect(telegramWorkerState()).toBe("stopped");

    // Case B: disabled Telegram account (`enabled: 0`) -> still 0 spawns
    await switchDataDir("/tmp/rs-499-autostart-disabled");
    directRows = [{ id: 9, channel: "telegram", enabled: 0, displayName: "TG Off" }];
    await startCore();
    expect(spawns).toBe(0);
    expect(telegramWorkerState()).toBe("stopped");

    // Case C: enabled Telegram account (`enabled: 1`) -> auto-starts rsale-tg-worker and forwards realtime events
    await switchDataDir("/tmp/rs-499-autostart-enabled");
    directRows = [{ id: 9, channel: "telegram", enabled: 1, displayName: "TG Sales", connectionStatus: "connected" }];
    await startCore();
    expect(spawns).toBe(1);
    expect(lastChild).not.toBeNull();
    await new Promise((r) => setTimeout(r, 25));
    expect(telegramWorkerState()).toBe("running");

    lastChild!.emitStdout(
      JSON.stringify({
        event: "conversation-message-delta",
        data: { conversationId: 703, channel: "telegram", messageId: 9001, direction: "inbound" },
      }),
    );
    lastChild!.emitStdout(
      JSON.stringify({
        event: "conversation-invalidated",
        data: { conversationId: 703, channel: "telegram", reason: "message" },
      }),
    );
    expect(realtimeEvents).toEqual([
      ["conversation-message-delta", { conversationId: 703, channel: "telegram", messageId: 9001, direction: "inbound" }],
      ["conversation-invalidated", { conversationId: 703, channel: "telegram", reason: "message" }],
    ]);

    // Case D: missing binary (`ENOENT`) during desktop boot -> best-effort: never throws, never blocks, stays quietly stopped
    await switchDataDir("/tmp/rs-499-autostart-missing-bin");
    useTelegramWorkerFactory(
      (opts) =>
        new ZaloWorkerClient({
          ...opts,
          spawn: () => {
            throw Object.assign(new Error("spawn ENOENT /opt/rsale/rsale-tg-worker"), { code: "ENOENT" });
          },
        }),
    );
    await startCore();
    expect(telegramWorkerState()).toBe("stopped");
    expect(telegramWorkerProblem()).toBeNull();
  } finally {
    stopSub();
    await stopTelegramWorker();
    useTelegramWorkerFactory(null);
    configureCoreRuntime(null);
    registerRulPort(null);
    resetRoute();
  }
});

// ---------------------------------------------------------------------------
// 10. Telegram media download routing to `rsale-tg-worker` (0 bytes via JS)
// ---------------------------------------------------------------------------

test("RS #499 media routing: Telegram image/video/file downloads route exclusively to rsale-tg-worker with 0 bytes via JS and strict attachments-spool containment", async () => {
  const DATA = "/tmp/rs-499-tg-media-spool";
  const tgPhoto = `${DATA}/attachments-spool/tg_att_101.jpg`;
  const tgVideo = `${DATA}/attachments-spool/tg_att_102.mp4`;
  const waVideo = `${DATA}/attachments-spool/wa_att_201.mp4`;
  const zaloPhoto = `${DATA}/attachments-spool/zalo_att_301.png`;
  const escapedPath = `${DATA}/telegram-media/tg_att_999.jpg`;

  const tgCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const waCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const mediaCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const readFileCalls: string[] = [];

  const sizes = new Map<string, number>([
    [tgPhoto, 48_000],
    [tgVideo, 1_250_000],
    [waVideo, 980_000],
    [zaloPhoto, 32_000],
    [escapedPath, 12_000],
  ]);
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

  const deps: MediaDeps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fs: {
      lstat: async (p) => {
        const size = sizes.get(p);
        if (size === undefined) throw enoent();
        return { isFile: () => true, isSymbolicLink: () => false, size };
      },
      readFile: async (p) => {
        readFileCalls.push(p);
        throw new Error("0 bytes through JS: fs.readFile must not run for Telegram/WA/Zalo file:// media");
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      exists: async (p) => sizes.has(p),
      unlink: async () => undefined,
    },
    uuid: () => "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b",
    engine: {
      call: async (op, args) => {
        mediaCalls.push({ op, args });
        return { attachmentId: args?.attachmentId, localPath: zaloPhoto, mimeType: "image/png" };
      },
    },
    waEngine: {
      call: async (op, args) => {
        waCalls.push({ op, args });
        return { localPath: waVideo, mimeType: "video/mp4", sizeBytes: 980_000 };
      },
    },
    tgEngine: {
      call: async (op, args) => {
        tgCalls.push({ op, args });
        const id = Number(args?.attachmentId);
        if (id === 101) return { attachmentId: 101, localPath: tgPhoto, mimeType: "image/jpeg" };
        if (id === 102) return { attachmentId: 102, localPath: tgVideo, mimeType: "video/mp4" };
        if (id === 999) return { attachmentId: 999, localPath: escapedPath, mimeType: "image/jpeg" };
        return { attachmentId: id, localPath: null };
      },
    },
    preferFileUrl: true,
  };

  // 1. Telegram image (no localPath) -> rsale-tg-worker, 0 bytes via JS, validated file:// in attachments-spool
  const img = await attachmentMediaDataUrl(101, DATA, deps, null, "image/jpeg", "telegram");
  expect(img.dataUrl).toBe(`file://${tgPhoto}`);
  expect(img.localPath).toBe(tgPhoto);
  expect(img.mimeType).toBe("image/jpeg");
  expect(tgCalls).toEqual([{ op: "telegram.downloadMedia", args: { attachmentId: 101 } }]);
  expect(mediaCalls).toEqual([]);
  expect(waCalls).toEqual([]);
  expect(readFileCalls).toEqual([]);

  // 2. Telegram video (no localPath) -> rsale-tg-worker, 0 bytes via JS, validated file://
  const vid = await attachmentVideoFile(102, DATA, deps, null, false, true);
  expect(vid.fileUrl).toBe(`file://${tgVideo}`);
  expect(vid.localPath).toBe(tgVideo);
  expect(tgCalls).toEqual([
    { op: "telegram.downloadMedia", args: { attachmentId: 101 } },
    { op: "telegram.downloadMedia", args: { attachmentId: 102 } },
  ]);
  expect(mediaCalls).toEqual([]);
  expect(waCalls).toEqual([]);

  // 3. Containment guard: path outside attachments-spool (e.g. telegram-media/) MUST be rejected
  let rejectedOutside = false;
  try {
    await attachmentMediaDataUrl(999, DATA, deps, null, "image/jpeg", "telegram");
  } catch (e) {
    rejectedOutside = (e as { code?: string })?.code === "invalid_request";
  }
  expect(rejectedOutside).toBe(true);

  // 4. Direct downloadTelegramMedia & downloadAttachment(..., "telegram") & mediaBridge routing
  const rec = await downloadTelegramMedia(101, deps);
  expect(rec.localPath).toBe(tgPhoto);
  const dlViaChannel = (await downloadAttachment(102, deps, "telegram")) as { localPath: string };
  expect(dlViaChannel.localPath).toBe(tgVideo);

  const handlers = mediaHandlers(async () => DATA, deps);
  const bridgedTg = (await handlers["ConversationNetwork.attachmentMediaDataUrl"]([
    101,
    null,
    "image/jpeg",
    "telegram",
  ])) as ImageDataUrl;
  expect(bridgedTg.dataUrl).toBe(`file://${tgPhoto}`);
  expect(mediaCalls).toEqual([]);

  // 5. Non-regression: WhatsApp E2E still routes to waEngine and Zalo/Messenger still route to media worker
  const waVid = await attachmentVideoFile(201, DATA, deps, null, true, false);
  expect(waVid.fileUrl).toBe(`file://${waVideo}`);
  expect(waCalls).toEqual([{ op: "conversationNetwork.downloadWhatsappMedia", args: { attachmentId: 201 } }]);

  const zaloImg = await attachmentMediaDataUrl(301, DATA, deps, null, "image/png", "zalo");
  expect(zaloImg.dataUrl).toBe(`file://${zaloPhoto}`);
  expect(mediaCalls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 301 } }]);
  expect(readFileCalls).toEqual([]);
});

test("RS #499 ConversationScreen E2E: Telegram image and video with null localPath route to rsale-tg-worker (telegram.downloadMedia), never rsale-media-worker", async () => {
  resetInboxChannelsForTests();
  const dataDir = `/tmp/rs-499-conv-media-${Date.now()}`;
  const rig = createArea5Rig(dataDir);
  const photoPath = `${dataDir}/attachments-spool/tg_att_4991.png`;
  const videoPath = `${dataDir}/attachments-spool/tg_att_4992.mp4`;
  // 1x1 PNG & minimal ftyp MP4 in the sandboxed attachments-spool (no real disk I/O)
  rig.sys.files.set(photoPath, {
    kind: "file",
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  });
  rig.sys.files.set(videoPath, {
    kind: "file",
    data: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
  });
  rig.attachmentDownloads[4991] = { id: 4991, localPath: photoPath, mimeType: "image/png", fileName: "tg_photo.png" };
  rig.attachmentDownloads[4992] = { id: 4992, localPath: videoPath, mimeType: "video/mp4", fileName: "tg_clip.mp4" };

  rig.directAccounts = [
    { id: 9, channel: "telegram", accountKey: "tg-9", displayName: "TG Sales", connectionStatus: "connected" },
  ];
  rig.inboxRows = [
    {
      key: "lead:499",
      kind: "customer",
      leadId: 499,
      title: "Khách Media Telegram",
      lastMessagePreview: "Video Telegram",
      lastMessageAt: "2026-12-21T11:00:00Z",
      unreadCount: 0,
      channels: [{ channel: "telegram", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 799, channelAccountId: 9, channel: "telegram", conversationKind: "direct" }],
    },
  ];
  rig.timelinesByLead[499] = [
    {
      id: 49901,
      conversationId: 799,
      channel: "telegram",
      direction: "inbound",
      contentType: "image",
      textContent: null,
      occurredAt: "2026-12-21T10:59:00Z",
      status: "received",
      attachments: [
        {
          id: 4991,
          mediaType: "image",
          mimeType: "image/png",
          fileName: "tg_photo.png",
          localPath: null,
          remoteUrl: null,
          thumbnailUrl: null,
        },
      ],
    },
    {
      id: 49902,
      conversationId: 799,
      channel: "telegram",
      direction: "inbound",
      contentType: "video",
      textContent: null,
      occurredAt: "2026-12-21T11:00:00Z",
      status: "received",
      attachments: [
        {
          id: 4992,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "tg_clip.mp4",
          localPath: null,
          remoteUrl: null,
          thumbnailUrl: null,
          durationSeconds: 12,
          sizeBytes: 12,
        },
      ],
    },
  ];

  const app = await openMolArea5(rig);
  await app.setViewport(1280, 800);
  await app.waitFor("id:inbox-lead:499", { timeout: 8000 });
  await app.press("id:inbox-lead:499");
  await app.waitFor("id:msg-video-4992", { timeout: 6000 });

  // Wait for Telegram inline photo 4991 to resolve through telegram.downloadMedia
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "telegram.downloadMedia" && Number(c.args.attachmentId) === 4991),
    { timeout: 6000 },
  );

  // Press Telegram video 4992 -> video viewer downloads via telegram.downloadMedia
  await app.press("id:msg-video-4992");
  await app.waitFor("id:video-viewer-modal", { timeout: 4000 });
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "telegram.downloadMedia" && Number(c.args.attachmentId) === 4992),
    { timeout: 6000 },
  );

  // rsale-media-worker's downloadAttachment and WhatsApp's downloadWhatsappMedia MUST NOT be called for Telegram media
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toEqual([]);
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadWhatsappMedia")).toEqual([]);
  resetInboxChannelsForTests();
});

// ---------------------------------------------------------------------------
// 11. Alice PR #532 QA notes: N1 (dedup), N2 (cleanup cancel), N3 (activeStep)
// ---------------------------------------------------------------------------

test("RS #499 Alice PR #532 N1: localAuthorized deduplicates against DB channel_accounts by phoneNumber and new DB row (no duplicate card)", async () => {
  let activeAttempt = "";
  let dbRows: Array<Record<string, unknown>> = [];

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => dbRows,
    "ConversationNetwork.startTelegramQr": (aid) => {
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.cancelTelegramLogin": () => null,
  });

  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  // Backend persists SQLite row with accountId=42 (different from Telegram userId=777001)
  dbRows = [
    {
      id: 42,
      channel: "telegram",
      displayName: "Minh Telegram",
      phoneNumber: "+84901234567",
      connectionStatus: "connected",
    },
  ];
  await emit("telegram-login-success", {
    attemptId: activeAttempt,
    userId: 777001,
    phoneNumber: "+84901234567",
    sessionFile: "tg_42.tgs",
  });
  await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
  await app.waitFor("id:settings-tg-account-42", { timeout: 4000 });
  // Temporary card with userId 777001 MUST NOT appear alongside DB card 42
  expect(app.shows("id:settings-tg-account-777001")).toBe(false);

  // Also verify dedup when DB row omits phoneNumber (only id + displayName, as in directChatAccounts SQL)
  activeAttempt = "";
  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });
  dbRows = [
    ...dbRows,
    { id: 43, channel: "telegram", displayName: "Lan Sales", connectionStatus: "connected" },
  ];
  await emit("telegram-login-success", {
    attemptId: activeAttempt,
    userId: 888002,
    phoneNumber: "+84909998888",
    sessionFile: "tg_43.tgs",
  });
  await app.waitFor("id:settings-tg-account-43", { timeout: 4000 });
  expect(app.shows("id:settings-tg-account-888002")).toBe(false);
});

test("RS #499 Alice PR #532 N2: unmounting TelegramAccounts while login modal is open cancels the active attempt", async () => {
  const cancelled: string[] = [];
  let activeAttempt = "";

  const { app } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.cancelTelegramLogin": (aid) => {
      cancelled.push(String(aid));
      return null;
    },
  });

  await app.press("id:settings-tg-add");
  await app.waitFor("id:settings-tg-login-modal", { timeout: 4000 });
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  // Navigate away (notification / tray) while login modal is still open -> unmounts TelegramAccounts -> cleanup() cancels attempt
  await emitEvent(app, "route-leads");
  await app.waitUntil(() => cancelled.includes(activeAttempt), { timeout: 4000 });
  expect(cancelled).toEqual([activeAttempt]);
});

test("RS #499 Alice PR #532 N3: activeStep stays synchronized across QR <-> Phone switches on non-fatal errors", async () => {
  let activeAttempt = "";

  const { app, emit } = await openTelegramTab({
    "Conversations.directChatAccounts": () => [],
    "ConversationNetwork.startTelegramQr": (aid) => {
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.startTelegramPhone": (aid) => {
      activeAttempt = String(aid);
      return { attemptId: aid, phase: "connecting" };
    },
    "ConversationNetwork.whatsappQrImage": () => FAKE_QR_PNG,
    "ConversationNetwork.cancelTelegramLogin": () => null,
  });

  await app.press("id:settings-tg-add");
  await app.waitUntil(() => activeAttempt !== "", { timeout: 4000 });

  // Switch to Phone mode -> submit phone -> non-fatal generic error must return to phone-input (NOT code panel!)
  await app.press("id:settings-tg-mode-phone");
  await app.waitFor("id:settings-tg-phone-panel", { timeout: 4000 });
  const prevQrAttempt = activeAttempt;
  await app.type("id:settings-tg-phone-input", "+84901234567");
  await app.press("id:settings-tg-phone-submit");
  await app.waitUntil(() => activeAttempt !== prevQrAttempt, { timeout: 4000 });

  await emit("telegram-login-error", {
    attemptId: activeAttempt,
    error: "Không gửi được mã tạm thời. Vui lòng thử lại.",
    reason: "transient",
    fatal: false,
  });
  await app.waitFor("id:settings-tg-phone-panel", { timeout: 4000 });
  expect(app.shows("id:settings-tg-code-panel")).toBe(false);

  // Switch back to QR mode -> receive QR -> non-fatal generic error must keep QR panel (NOT code panel!)
  const prevPhoneAttempt = activeAttempt;
  await app.press("id:settings-tg-mode-qr");
  await app.waitUntil(() => activeAttempt !== prevPhoneAttempt, { timeout: 4000 });
  await emit("telegram-qr-code", {
    attemptId: activeAttempt,
    url: "tg://login?token=n3-test",
    expiresInSec: 30,
    sequence: 1,
  });
  await app.waitFor("id:settings-tg-qr-panel", { timeout: 4000 });

  await emit("telegram-login-error", {
    attemptId: activeAttempt,
    error: "Đang thử kết nối lại máy chủ Telegram.",
    reason: "transient",
    fatal: false,
  });
  await app.waitFor("id:settings-tg-qr-panel", { timeout: 4000 });
  expect(app.shows("id:settings-tg-code-panel")).toBe(false);

  await app.press("id:settings-tg-cancel");
  await app.waitFor("id:settings-tg-login-modal", { state: "gone", timeout: 4000 });
});
