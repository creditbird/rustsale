/**
 * RS-V4 #370 (M4-UI): where the app finds the pure-Rul Zalo worker sidecar (`rsale-zalo-worker`).
 * Same security rule as `app/engine/locate.ts` and `app/worker/locate.ts`: shipped in the package
 * and started by its exact absolute path, never looked up in PATH.
 */
import { binaryFileName, isAbsolutePath, normalizeBinaryCommand, pickEnvBinary } from "../worker/locate";

/** The file name of the Zalo worker binary, as installed in `/opt/rsale/`. */
export const ZALO_WORKER_FILE = "rsale-zalo-worker";

/**
 * Legacy packaged install dir for channel workers supervised by `rsale-daemon --desktop` since RS #536
 * (pruned from `app/nsh.json` `capabilities.process.execute` in RS #744).
 * Runtime value stays `"/opt/rsale/rsale-zalo-worker"` for unit tests & direct supervisor overrides.
 */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";

export const ZALO_WORKER_PROGRAM = `${LEGACY_RSALE_OPT_DIR}/rsale-zalo-worker`;

export const ZALO_WORKER_ENV = "RSALE_ZALO_WORKER_BIN";
const LEGACY_ZALO_WORKER_ENV = "RUSTSALE_ZALO_WORKER_BIN";

/** Why the Zalo worker cannot start or accept writes. `retry: false` means retrying cannot help. */
export class ZaloWorkerError extends Error {
  constructor(
    readonly code: "SPAWN_FAILED" | "ZALO_WORKER_DEAD" | "ZALO_WORKER_STOPPED" | "ZALO_WORKER_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "ZaloWorkerError";
  }
}

/** Resolves an explicit absolute override (tests/dev), env map override, or the packaged Linux `rsale-zalo-worker` path. */
export function resolveZaloWorkerCommand(
  command: string | undefined,
  platform: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = command ?? pickEnvBinary(env, ZALO_WORKER_ENV, LEGACY_ZALO_WORKER_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new ZaloWorkerError(
        "SPAWN_FAILED",
        `the zalo worker command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return normalizeBinaryCommand(chosen, ZALO_WORKER_FILE, platform);
  }
  if (platform !== "linux") {
    throw new ZaloWorkerError(
      "SPAWN_FAILED",
      `no packaged ${binaryFileName(ZALO_WORKER_FILE, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return ZALO_WORKER_PROGRAM;
}

/** Human-readable spawn failure diagnostic; marks ENOENT/EACCES as non-retryable. */
export function zaloWorkerSpawnMessage(command: string, err: unknown): { message: string; retry: boolean } {
  const code = (err as { code?: unknown } | null)?.code;
  const text = String(err);
  if (code === "ENOENT" || text.includes("ENOENT")) {
    return {
      message: `${ZALO_WORKER_FILE} is missing: nothing at ${command} (reinstall the package, or pass the path of a built zalo worker)`,
      retry: false,
    };
  }
  if (code === "EACCES" || text.includes("EACCES") || code === "ERR_ACCESS_DENIED") {
    return { message: `${command} cannot be run (${text})`, retry: false };
  }
  return { message: `could not start ${command}: ${text}`, retry: true };
}
