/**
 * RS #499 (M4): single entry point for calling NDJSON ops on the pure-Rul `rsale-tg-worker` sidecar.
 *
 * Mirrors `app/stores/zaloOps.ts`: lazily starts `rsale-tg-worker` on first Telegram op, fails immediately
 * with a clear Vietnamese message when the binary is not yet installed on this machine (never hangs), and
 * preserves Vietnamese domain errors emitted by `rsale-tg-worker`.
 */
import {
  TELEGRAM_WORKER_MISSING_VI,
  TELEGRAM_WORKER_UNAVAILABLE_VI,
  TelegramWorkerError,
  isMissingTelegramWorkerText,
} from "../telegram/locate";
import { WorkerError } from "../worker/errors";
import { TELEGRAM_NOT_CONFIGURED_VI, localizeChannelError } from "./channelAccountStatus";
import { CoreError, asCoreError, isTransientLock } from "./coreError";
import { onLocalEvent } from "./coreEvents";
import { callDesktopDaemon } from "./daemon";
import {
  hasTelegramWorkerFactoryOverride,
  startTelegramWorker,
  telegramWorkerClient,
  telegramWorkerProblem,
  telegramWorkerState,
} from "./telegramWorker";

/** One NDJSON op call to `rsale-tg-worker`. */
export type TelegramWorkerCall = (
  op: string,
  args?: Record<string, unknown>,
  o?: { timeoutMs?: number },
) => Promise<unknown>;

/** Max wait for a starting `rsale-tg-worker` before failing cleanly (`WORKER_EXITED`, `maybeRan: false`). */
export const TELEGRAM_WORKER_READY_WAIT_MS = 10_000;
/** RS #499 / #543: client timeout for `telegram.downloadMedia` / `conversationNetwork.downloadAttachment` via MTProto (up to 100 MiB videos). */
export const TELEGRAM_MEDIA_CALL_TIMEOUT_MS = 180_000;
/** RS #553: fast client timeout for `telegram.streamMedia` (opens local loopback HTTP Range endpoint without downloading the whole file). */
export const TELEGRAM_STREAM_CALL_TIMEOUT_MS = 30_000;
const READY_STEP_MS = 50;

const VIETNAMESE_TEXT = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/iu;

let caller: TelegramWorkerCall | null = null;
let sleepFn: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Tests only: answer every Telegram worker op with `fake` (`null` restores the real sidecar). */
export function useTelegramWorkerCaller(fake: TelegramWorkerCall | null, sleep?: (ms: number) => Promise<void>): void {
  caller = fake;
  sleepFn = sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** True while a test has installed a custom caller via `useTelegramWorkerCaller`. */
export function hasTelegramWorkerCallerOverride(): boolean {
  return caller !== null;
}

function userCoreError(code: string, message: string): CoreError {
  return Object.assign(new CoreError(code, message), { userMessage: true });
}

function missingOrDeadError(detail: string | null): WorkerError {
  const msg = detail !== null && detail.trim() !== "" ? detail : "rsale-tg-worker is unavailable";
  return new WorkerError("WORKER_DEAD", msg, false);
}

/**
 * Maps any transport or domain error from `rsale-tg-worker` into a `CoreError`:
 * - missing/unexecutable binary -> `CoreError("unavailable", TELEGRAM_WORKER_MISSING_VI)` (`userMessage: true`)
 * - Vietnamese domain error from `tgw_ops.wl` (`APP_ERROR`) -> kept intact (`userMessage: true`)
 * - dead/exited/timeout worker -> `CoreError("unavailable", TELEGRAM_WORKER_UNAVAILABLE_VI)` (`userMessage: true`)
 */
export function mapTelegramError(e: unknown): unknown {
  if (e instanceof CoreError) return e;
  if (e instanceof TelegramWorkerError) {
    const msg = isMissingTelegramWorkerText(e.message) ? TELEGRAM_WORKER_MISSING_VI : TELEGRAM_WORKER_UNAVAILABLE_VI;
    return userCoreError("unavailable", msg);
  }
  if (!(e instanceof WorkerError)) return e;
  if (isTransientLock(e.message)) return new CoreError("unavailable", e.message);
  const prob = telegramWorkerProblem() ?? "";
  if (isMissingTelegramWorkerText(e.message) || isMissingTelegramWorkerText(prob)) {
    return userCoreError("unavailable", TELEGRAM_WORKER_MISSING_VI);
  }
  if (e.code === -105) {
    return userCoreError("unavailable", TELEGRAM_WORKER_UNAVAILABLE_VI);
  }
  if (e.code === -104) {
    return new CoreError("unsupported_op", e.message);
  }
  if (e.code === "APP_ERROR") {
    const text = e.message.trim();
    if (text !== "" && localizeChannelError(text) === TELEGRAM_NOT_CONFIGURED_VI) {
      return userCoreError("unavailable", TELEGRAM_NOT_CONFIGURED_VI);
    }
    if (text !== "" && VIETNAMESE_TEXT.test(text)) {
      return userCoreError("invalid_request", text);
    }
    return asCoreError(e);
  }
  if (e.code === "WORKER_DEAD" || e.code === "WORKER_EXITED" || e.code === "WORKER_CLOSED" || e.code === "TIMEOUT") {
    return userCoreError("unavailable", TELEGRAM_WORKER_UNAVAILABLE_VI);
  }
  return asCoreError(e);
}

async function readyClient(): Promise<ReturnType<typeof telegramWorkerClient>> {
  let waited = 0;
  let triedStart = false;
  for (;;) {
    let c: ReturnType<typeof telegramWorkerClient>;
    try {
      c = telegramWorkerClient();
    } catch (e) {
      throw missingOrDeadError(e instanceof Error ? e.message : String(e));
    }
    // If the binary already failed permanently (e.g. ENOENT missing on this host), fail immediately: never hang or loop.
    if (c.state === "dead" && c.deadIsPermanent) {
      throw missingOrDeadError(telegramWorkerProblem() ?? "rsale-tg-worker is missing");
    }
    const st = c.state;
    if (st === "stopped" || (st === "dead" && !triedStart)) {
      triedStart = true;
      startTelegramWorker();
    } else if (st === "dead") {
      throw missingOrDeadError(telegramWorkerProblem() ?? `telegram worker is ${st}`);
    }
    if (c.state === "running") return c;
    if (c.state === "dead") {
      throw missingOrDeadError(telegramWorkerProblem() ?? `telegram worker is ${c.state}`);
    }
    if (waited >= TELEGRAM_WORKER_READY_WAIT_MS) {
      throw new WorkerError("WORKER_EXITED", `telegram worker is ${telegramWorkerState()}`, false);
    }
    await sleepFn(READY_STEP_MS);
    waited += READY_STEP_MS;
  }
}

/** Runs one NDJSON op on `tg` (`rsale-daemon --desktop`, or test override when installed). Rejects with `WorkerError`. */
export async function callTelegramWorker(
  op: string,
  args?: Record<string, unknown>,
  o: { timeoutMs?: number } = {},
): Promise<unknown> {
  if (caller !== null) return caller(op, args, o);
  if (hasTelegramWorkerFactoryOverride()) {
    const c = await readyClient();
    return c.call(op, args, o);
  }
  return callDesktopDaemon("tg", op, args, o);
}

/**
 * RS #499 (M4): runs a Telegram media op (`telegram.downloadMedia` / `conversationNetwork.downloadAttachment`)
 * on `rsale-tg-worker` with a generous MTProto download timeout and normalized `CoreError` mapping.
 */
export async function callTelegramMediaWorker(
  op: string,
  args?: Record<string, unknown>,
  o: { timeoutMs?: number } = {},
): Promise<unknown> {
  try {
    return await callTelegramWorker(op, args, { timeoutMs: o.timeoutMs ?? TELEGRAM_MEDIA_CALL_TIMEOUT_MS });
  } catch (e) {
    throw mapTelegramError(e);
  }
}

/** Subscribes to unsolicited events emitted by `rsale-tg-worker` (routed via `emitCoreEvent`). */
export function onTelegramWorkerEvent(handler: (name: string, data: unknown) => void): () => void {
  return onLocalEvent(handler);
}
