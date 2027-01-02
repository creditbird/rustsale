/**
 * RS #571 (Wave 3): where the app locates the pure-Rul multi-account Email worker (`rsale-email-worker`).
 * Mirrors `app/telegram/locate.ts` and `app/daemon/locate.ts`: shipped in the package and started
 * by its exact absolute path, never looked up in PATH.
 */
import { isAbsolutePath } from "../worker/locate";

/** The file name of the Email worker binary, as installed in `/opt/rsale/`. */
export const EMAIL_WORKER_FILE = "rsale-email-worker";

/**
 * Legacy packaged install dir for channel workers supervised by `rsale-daemon --desktop` since RS #536
 * (pruned from `app/nsh.json` `capabilities.process.execute` in RS #744).
 * Runtime value stays `"/opt/rsale/rsale-email-worker"` for unit tests & direct supervisor overrides.
 */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";

export const EMAIL_WORKER_PROGRAM = `${LEGACY_RSALE_OPT_DIR}/rsale-email-worker`;

/** Optional env-map override key for test/dev harnesses (non-test app code never reads `process.env`). */
export const EMAIL_WORKER_ENV = "RSALE_EMAIL_WORKER_BIN";

/** Silent backward-compatible legacy env key fallback. */
export const EMAIL_WORKER_LEGACY_ENV = "RUSTSALE_EMAIL_WORKER_BIN";

/** Runtime spec kept for legacy supervisor tests (production routes Email via `rsale-daemon --desktop`). */
export const EMAIL_WORKER_SPEC = {
  fileName: EMAIL_WORKER_FILE,
  program: EMAIL_WORKER_PROGRAM,
  envVar: EMAIL_WORKER_ENV,
} as const;

/** Clear Vietnamese message shown when `rsale-email-worker` is not yet installed on this machine. */
export const EMAIL_WORKER_MISSING_VI =
  "Chưa cài thành phần Email (rsale-email-worker) trên máy này. Hãy cập nhật hoặc cài lại gói RSale rồi thử lại.";

/** Clear Vietnamese message shown when `rsale-email-worker` exited or is temporarily unavailable. */
export const EMAIL_WORKER_UNAVAILABLE_VI =
  "Tiến trình Email (rsale-email-worker) tạm thời không sẵn sàng. Vui lòng thử lại sau ít giây.";

/** Why the Email worker cannot start or accept writes. `retry: false` means retrying cannot help. */
export class EmailWorkerError extends Error {
  constructor(
    readonly code: "SPAWN_FAILED" | "EMAIL_WORKER_DEAD" | "EMAIL_WORKER_STOPPED" | "EMAIL_WORKER_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "EmailWorkerError";
  }
}

/**
 * Resolves the absolute binary path for `rsale-email-worker`.
 * Priority: explicit `command` -> `env?.RSALE_EMAIL_WORKER_BIN` -> `env?.RUSTSALE_EMAIL_WORKER_BIN` -> packaged `/opt/rsale/rsale-email-worker` on Linux.
 */
export function resolveEmailWorkerCommand(
  command?: string,
  platform = "linux",
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const envVal = env?.[EMAIL_WORKER_ENV]?.trim() || env?.[EMAIL_WORKER_LEGACY_ENV]?.trim();
  const chosen = command ?? (envVal !== undefined && envVal !== "" ? envVal : undefined);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new EmailWorkerError(
        "SPAWN_FAILED",
        `the email worker command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return chosen;
  }
  if (platform !== "linux") {
    throw new EmailWorkerError(
      "SPAWN_FAILED",
      `no packaged ${EMAIL_WORKER_FILE} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return EMAIL_WORKER_SPEC.program;
}

/** True when a spawn/supervisor failure text indicates the `rsale-email-worker` binary is missing or unexecutable. */
export function isMissingEmailWorkerText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("enoent") ||
    lower.includes("is missing") ||
    lower.includes("no such file") ||
    lower.includes("eacces") ||
    lower.includes("err_access_denied") ||
    lower.includes("cannot be run") ||
    lower.includes("no packaged rsale-email-worker") ||
    lower.includes("chưa cài thành phần email") ||
    lower.includes("rsale-email-worker")
  );
}
