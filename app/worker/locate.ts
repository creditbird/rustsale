/**
 * RS-V4 #241: where the app finds the Rul worker. The worker ships in the package, so the app starts it by its
 * absolute path and never looks it up in PATH: a same-named program earlier in PATH (for example one in
 * `~/.local/bin`) must not run in its place.
 */
import { WorkerError } from "./errors";

/** The file name of the worker, as `nsh package` and the .deb / .rpm install it. */
export const WORKER_FILE = "rustsale-rul-worker";

/**
 * Where the Linux package installs the worker: next to the runner in the install folder
 * (packaging/linux/common.sh, `INSTALL_DIR`). `capabilities.process.execute` in app/nsh.json lists exactly this
 * path (NSH matches the command string exactly), and scripts/v4/nsh-capabilities checks the two agree.
 */
export const WORKER_PROGRAM = "/opt/rustsale-v4/rustsale-rul-worker";

/** `/x`, `C:\x` and `C:/x`; a bare name or a relative path (resolved through PATH or the cwd) is not. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);
}

/**
 * The command a pool starts: the caller's own (tests and development builds pass the path of a worker they built,
 * which must be absolute), or the worker of the installed package. Throws `SPAWN_FAILED` for a bare or relative
 * command and for a platform the package has no worker for.
 */
export function resolveWorkerCommand(command: string | undefined, platform: string): string {
  if (command !== undefined) {
    if (!isAbsolutePath(command)) {
      throw new WorkerError(
        "SPAWN_FAILED",
        `the worker command "${command}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return command;
  }
  if (platform !== "linux") {
    throw new WorkerError("SPAWN_FAILED", `no packaged ${WORKER_FILE} for ${platform}: pass the absolute path of one`, false);
  }
  return WORKER_PROGRAM;
}

/** The message of a failed start: names the file and the fix when the OS says it is not there. */
export function spawnFailureMessage(command: string, err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const text = String(err);
  if (code === "ENOENT" || text.includes("ENOENT")) {
    return `${WORKER_FILE} is missing: nothing at ${command} (reinstall the package, or pass the path of a built worker)`;
  }
  return `could not start ${command}: ${text}`;
}
