/**
 * RS #499 (M4): where the app finds the pure-Rul Telegram worker sidecar (`rsale-tg-worker`).
 * Mirrors `app/zalo/locate.ts` and `app/sidecars/rulSidecar.ts`: shipped in the package and started
 * by its exact absolute path, never looked up in PATH.
 */
import { binaryFileName, isAbsolutePath, normalizeBinaryCommand, pickEnvBinary } from "../worker/locate";

/** The file name of the Telegram worker binary, as installed in `/opt/rsale/`. */
export const TELEGRAM_WORKER_FILE = "rsale-tg-worker";

/**
 * Legacy packaged install dir for channel workers supervised by `rsale-daemon --desktop` since RS #536
 * (pruned from `app/nsh.json` `capabilities.process.execute` in RS #744).
 * Runtime value stays `"/opt/rsale/rsale-tg-worker"` for unit tests & direct supervisor overrides.
 */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";

export const TELEGRAM_WORKER_PROGRAM = `${LEGACY_RSALE_OPT_DIR}/rsale-tg-worker`;

/** Optional env-map override keys for test/dev harnesses (non-test app code never reads `process.env`). */
export const RSALE_TELEGRAM_WORKER_ENV = "RSALE_TG_WORKER_BIN";
export const TELEGRAM_WORKER_ENV = "RUSTSALE_TG_WORKER_BIN";

/** Runtime spec kept for legacy supervisor tests (production routes Telegram via `rsale-daemon --desktop`). */
export const TELEGRAM_WORKER_SPEC = {
  fileName: TELEGRAM_WORKER_FILE,
  program: TELEGRAM_WORKER_PROGRAM,
  envVar: TELEGRAM_WORKER_ENV,
} as const;

/** Clear Vietnamese message shown when `rsale-tg-worker` is not yet installed on this machine. */
export const TELEGRAM_WORKER_MISSING_VI =
  "Chưa cài thành phần Telegram (rsale-tg-worker) trên máy này. Hãy cập nhật hoặc cài lại gói RSale rồi thử lại.";

/** Clear Vietnamese message shown when `rsale-tg-worker` exited or is temporarily unavailable. */
export const TELEGRAM_WORKER_UNAVAILABLE_VI =
  "Tiến trình Telegram (rsale-tg-worker) tạm thời không sẵn sàng. Vui lòng thử lại sau ít giây.";

/** Why the Telegram worker cannot start or accept writes. `retry: false` means retrying cannot help. */
export class TelegramWorkerError extends Error {
  constructor(
    readonly code: "SPAWN_FAILED" | "TG_WORKER_DEAD" | "TG_WORKER_STOPPED" | "TG_WORKER_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "TelegramWorkerError";
  }
}

/**
 * Resolves the absolute binary path for `rsale-tg-worker`.
 * Priority: explicit `command` -> `env?.RUSTSALE_TG_WORKER_BIN` -> packaged `/opt/rsale/rsale-tg-worker` on Linux.
 */
export function resolveTelegramWorkerCommand(
  command?: string,
  platform = "linux",
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = command ?? pickEnvBinary(env, RSALE_TELEGRAM_WORKER_ENV, TELEGRAM_WORKER_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new TelegramWorkerError(
        "SPAWN_FAILED",
        `the telegram worker command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return normalizeBinaryCommand(chosen, TELEGRAM_WORKER_FILE, platform);
  }
  if (platform !== "linux") {
    throw new TelegramWorkerError(
      "SPAWN_FAILED",
      `no packaged ${binaryFileName(TELEGRAM_WORKER_FILE, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return TELEGRAM_WORKER_SPEC.program;
}

/** True when a spawn/supervisor failure text indicates the `rsale-tg-worker` binary is missing or unexecutable. */
export function isMissingTelegramWorkerText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("enoent") ||
    lower.includes("is missing") ||
    lower.includes("no such file") ||
    lower.includes("eacces") ||
    lower.includes("err_access_denied") ||
    lower.includes("cannot be run") ||
    lower.includes("no packaged rsale-tg-worker") ||
    lower.includes("chưa cài thành phần telegram")
  );
}
