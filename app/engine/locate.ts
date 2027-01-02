/**
 * RS-V4 #182 (P2-8) / RS #385 M4b: where the app finds the WhatsApp worker sidecar (`rsale-wa-worker`, pure Rul; it
 * replaces the old Rust `rsale-engine` and answers the same NDJSON ping/op wire). Same rule as the Rul worker
 * (`app/worker/locate.ts`, #241): the worker ships in the package and is started by its absolute path, never looked up
 * in PATH. TSX never reads `process.env` (`check-env-reads.ts`), so `RUSTSALE_WA_WORKER_BIN` (and the legacy
 * `RUSTSALE_ENGINE_BIN`) are honoured by the daemon and the e2e harness, which hand the app an absolute `command`.
 */
import { binaryFileName, isAbsolutePath, normalizeBinaryCommand, pickEnvBinary } from "../worker/locate";

/** The file name of the WhatsApp worker, as `nsh package` and the .deb install it. */
export const ENGINE_FILE = "rsale-wa-worker";

/**
 * Legacy packaged install dir for channel workers supervised by `rsale-daemon --desktop` since RS #536
 * (pruned from `app/nsh.json` `capabilities.process.execute` in RS #744).
 * Runtime value stays `"/opt/rsale/rsale-wa-worker"` for unit tests & direct supervisor overrides.
 */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";

export const ENGINE_PROGRAM = `${LEGACY_RSALE_OPT_DIR}/rsale-wa-worker`;

export const ENGINE_ENV = "RSALE_WA_WORKER_BIN";
const LEGACY_ENGINE_ENV = "RUSTSALE_WA_WORKER_BIN";
const LEGACY_RUST_ENGINE_ENV = "RUSTSALE_ENGINE_BIN";

/** Why the worker cannot start. `retry: false` means starting again cannot help (a missing or unusable file). */
export class EngineError extends Error {
  constructor(
    readonly code: "SPAWN_FAILED" | "ENGINE_DEAD" | "ENGINE_STOPPED" | "ENGINE_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

/** The caller's own absolute command (tests, development builds), optional env map override, or the packaged Linux worker. */
export function resolveEngineCommand(
  command: string | undefined,
  platform: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = command ?? pickEnvBinary(env, ENGINE_ENV, LEGACY_ENGINE_ENV, LEGACY_RUST_ENGINE_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new EngineError("SPAWN_FAILED", `the worker command "${chosen}" is not an absolute path; the app does not look engines up in PATH`, false);
    }
    return normalizeBinaryCommand(chosen, ENGINE_FILE, platform);
  }
  if (platform !== "linux") {
    throw new EngineError("SPAWN_FAILED", `no packaged ${binaryFileName(ENGINE_FILE, platform)} for ${platform}: pass the absolute path of one`, false);
  }
  return ENGINE_PROGRAM;
}

/** The message of a failed start; names the file when the OS says it is not there. */
export function engineSpawnMessage(command: string, err: unknown): { message: string; retry: boolean } {
  const code = (err as { code?: unknown } | null)?.code;
  const text = String(err);
  if (code === "ENOENT" || text.includes("ENOENT")) {
    return { message: `${ENGINE_FILE} is missing: nothing at ${command} (reinstall the package, or pass the path of a built worker)`, retry: false };
  }
  if (code === "EACCES" || text.includes("EACCES") || code === "ERR_ACCESS_DENIED") {
    return { message: `${command} cannot be run (${text})`, retry: false };
  }
  return { message: `could not start ${command}: ${text}`, retry: true };
}
