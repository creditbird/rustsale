/**
 * RS #536: where the desktop app finds the unified pure-Rul `rsale-daemon` binary.
 * Same security rule as `app/worker/locate.ts` and `app/telegram/locate.ts`: shipped in the package
 * and started by its exact absolute path, never looked up in PATH.
 */
import { binaryFileName, isAbsolutePath, normalizeBinaryCommand, pickEnvBinary } from "../worker/locate";

/** The file name of the daemon binary, as installed in `/opt/rsale/`. */
export const DAEMON_FILE = "rsale-daemon";

/**
 * Packaged Linux path for `rsale-daemon`.
 * `capabilities.process.execute` in `app/nsh.json` lists this exact string (NSH requires exact match).
 */
export const DAEMON_PROGRAM = "/opt/rsale/rsale-daemon";

/** Optional env-map override keys for test/dev harnesses (non-test app code never reads `process.env`). */
export const RSALE_DAEMON_ENV = "RSALE_DAEMON_BIN";
export const DAEMON_ENV = "RUSTSALE_DAEMON_BIN";

/** Exact spec literal so `check-capabilities.ts` statically verifies `/opt/rsale/rsale-daemon`. */
export const DAEMON_SPEC = {
  fileName: DAEMON_FILE,
  program: "/opt/rsale/rsale-daemon",
  envVar: DAEMON_ENV,
} as const;

/** Why the desktop daemon cannot start or accept writes. `retry: false` means retrying cannot help. */
export class DaemonError extends Error {
  constructor(
    readonly code: "SPAWN_FAILED" | "DAEMON_DEAD" | "DAEMON_STOPPED" | "DAEMON_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

/**
 * Resolves the absolute binary path for `rsale-daemon`.
 * Priority: explicit `command` -> `env?.RUSTSALE_DAEMON_BIN` -> packaged `/opt/rsale/rsale-daemon` on Linux.
 * Rejects bare names and relative paths so PATH never shadows the packaged daemon.
 */
export function resolveDaemonCommand(
  command?: string,
  platform = "linux",
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = command ?? pickEnvBinary(env, RSALE_DAEMON_ENV, DAEMON_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new DaemonError(
        "SPAWN_FAILED",
        `the daemon command "${chosen}" is not an absolute path; the app does not look binaries up in PATH`,
        false,
      );
    }
    return normalizeBinaryCommand(chosen, DAEMON_FILE, platform);
  }
  if (platform !== "linux") {
    throw new DaemonError(
      "SPAWN_FAILED",
      `no packaged ${binaryFileName(DAEMON_FILE, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return DAEMON_SPEC.program;
}

/** Human-readable spawn failure diagnostic; marks ENOENT/EACCES as non-retryable. */
export function daemonSpawnMessage(command: string, err: unknown): { message: string; retry: boolean } {
  const code = (err as { code?: unknown } | null)?.code;
  const text = String(err);
  if (code === "ENOENT" || text.includes("ENOENT")) {
    return {
      message: `${DAEMON_FILE} is missing: nothing at ${command} (reinstall the package, or pass the path of a built daemon)`,
      retry: false,
    };
  }
  if (code === "EACCES" || text.includes("EACCES") || code === "ERR_ACCESS_DENIED") {
    return { message: `${command} cannot be run (${text})`, retry: false };
  }
  return { message: `could not start ${command}: ${text}`, retry: true };
}
