/**
 * RS-V4 #370 (M4-UI): where the app finds the pure-Rul Zalo worker sidecar (`rustsale-zalo-worker`).
 * Same security rule as `app/engine/locate.ts` and `app/worker/locate.ts`: shipped in the package
 * and started by its exact absolute path, never looked up in PATH.
 */
import { isAbsolutePath } from "../worker/locate";

/** The file name of the Zalo worker binary, as installed in `/opt/rustsale-v4/`. */
export const ZALO_WORKER_FILE = "rustsale-zalo-worker";

/**
 * Packaged Linux path for `rustsale-zalo-worker`.
 * `capabilities.process.execute` in `app/nsh.json` lists this exact string (NSH requires exact match).
 */
export const ZALO_WORKER_PROGRAM = "/opt/rustsale-v4/rustsale-zalo-worker";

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

/** Resolves an explicit absolute override (tests/dev) or the packaged Linux `rustsale-zalo-worker` path. */
export function resolveZaloWorkerCommand(command: string | undefined, platform: string): string {
  if (command !== undefined) {
    if (!isAbsolutePath(command)) {
      throw new ZaloWorkerError(
        "SPAWN_FAILED",
        `the zalo worker command "${command}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return command;
  }
  if (platform !== "linux") {
    throw new ZaloWorkerError(
      "SPAWN_FAILED",
      `no packaged ${ZALO_WORKER_FILE} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return command ?? "/opt/rustsale-v4/rustsale-zalo-worker";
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
