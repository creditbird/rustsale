/**
 * RS-V4 #182 (P2-8): where the app finds the engine sidecar. Same rule as the Rul worker (`app/worker/locate.ts`,
 * #241): the engine ships in the package and is started by its absolute path, never looked up in PATH.
 */
import { isAbsolutePath } from "../worker/locate";

/** The file name of the engine, as `nsh package` and the .deb install it. */
export const ENGINE_FILE = "rustsale-engine";

/**
 * Where the Linux package installs the engine: next to the runner in the install folder (packaging/linux/common.sh).
 * `capabilities.process.execute` in app/nsh.json lists exactly this path (NSH matches the command string exactly).
 */
export const ENGINE_PROGRAM = "/opt/rustsale-v4/rustsale-engine";

/** Why the engine cannot start. `retry: false` means starting again cannot help (a missing or unusable file). */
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

/** The caller's own absolute command (tests, development builds), or the engine of the installed package. */
export function resolveEngineCommand(command: string | undefined, platform: string): string {
  if (command !== undefined) {
    if (!isAbsolutePath(command)) {
      throw new EngineError("SPAWN_FAILED", `the engine command "${command}" is not an absolute path; the app does not look engines up in PATH`, false);
    }
    return command;
  }
  if (platform !== "linux") {
    throw new EngineError("SPAWN_FAILED", `no packaged ${ENGINE_FILE} for ${platform}: pass the absolute path of one`, false);
  }
  return ENGINE_PROGRAM;
}

/** The message of a failed start; names the file when the OS says it is not there. */
export function engineSpawnMessage(command: string, err: unknown): { message: string; retry: boolean } {
  const code = (err as { code?: unknown } | null)?.code;
  const text = String(err);
  if (code === "ENOENT" || text.includes("ENOENT")) {
    return { message: `${ENGINE_FILE} is missing: nothing at ${command} (reinstall the package, or pass the path of a built engine)`, retry: false };
  }
  if (code === "EACCES" || text.includes("EACCES") || code === "ERR_ACCESS_DENIED") {
    return { message: `${command} cannot be run (${text})`, retry: false };
  }
  return { message: `could not start ${command}: ${text}`, retry: true };
}
