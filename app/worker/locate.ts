/**
 * RS-V4 #241: where the app finds the Rul worker. The worker ships in the package, so the app starts it by its
 * absolute path and never looks it up in PATH: a same-named program earlier in PATH (for example one in
 * `~/.local/bin`) must not run in its place.
 */
import { WorkerError } from "./errors";

/** The file name of the worker, as `nsh package` and the .deb / .rpm install it. */
export const WORKER_FILE = "rsale-rul-worker";

/**
 * Where the Linux package installs the worker: next to the runner in the install folder
 * (packaging/linux/common.sh, `INSTALL_DIR`). `capabilities.process.execute` in app/nsh.json lists exactly this
 * path (NSH matches the command string exactly), and scripts/v4/nsh-capabilities checks the two agree.
 */
export const WORKER_PROGRAM = "/opt/rsale/rsale-rul-worker";

/** Optional env-map override keys for test/dev harnesses (non-test app code never reads `process.env`). */
export const WORKER_ENV = "RSALE_WORKER_BIN";
const LEGACY_WORKER_ENV = "RUSTSALE_WORKER_BIN";

/** `/x`, `C:\x` and `C:/x`; a bare name, relative path, or control char is not. */
export function isAbsolutePath(path: string): boolean {
  if (typeof path !== "string" || path === "" || /[\u0000-\u001f\u007f]/u.test(path)) return false;
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);
}

/** Appends `.exe` on `platform === "windows"` when not already present (case-insensitive). */
export function binaryFileName(baseName: string, platform: string): string {
  if (platform === "windows" && !baseName.toLowerCase().endsWith(".exe")) {
    return `${baseName}.exe`;
  }
  return baseName;
}

/**
 * Normalizes an absolute binary override for the target OS: on Windows, appends `.exe` when the final
 * path segment equals `baseName` without `.exe` (supporting both `C:\...\rsale-x` and `C:/.../rsale-x`).
 */
export function normalizeBinaryCommand(command: string, baseName: string, platform: string): string {
  if (platform !== "windows") return command;
  const slash = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
  const base = slash >= 0 ? command.slice(slash + 1) : command;
  if (base.toLowerCase() === baseName.toLowerCase() && !base.toLowerCase().endsWith(".exe")) {
    return `${command}.exe`;
  }
  return command;
}

/**
 * Builds an absolute binary path under `installDir` for any desktop platform
 * (Linux `/opt/rsale/<bin>`, macOS `/Applications/RSale.app/Contents/MacOS/<bin>`, Windows `C:\...\<bin>.exe`).
 */
export function packagedBinaryPath(installDir: string, baseName: string, platform: string): string {
  if (!isAbsolutePath(installDir)) {
    throw new WorkerError(
      "SPAWN_FAILED",
      `the install directory "${installDir}" is not an absolute path`,
      false,
    );
  }
  const cleanDir = installDir.replace(/[/\\]+$/u, "");
  const sep = platform === "windows" && /^[A-Za-z]:\\/u.test(installDir) ? "\\" : "/";
  return `${cleanDir}${sep}${binaryFileName(baseName, platform)}`;
}

/** Picks the first non-empty env override from an explicit env map (`RSALE_*` first, legacy `RUSTSALE_*` fallback). */
export function pickEnvBinary(
  env: Readonly<Record<string, string | undefined>> | undefined,
  ...keys: string[]
): string | undefined {
  if (env === undefined) return undefined;
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val !== undefined && val !== "") return val;
  }
  return undefined;
}

/**
 * The command a pool starts: the caller's own (tests and development builds pass the path of a worker they built,
 * which must be absolute), optional env override (`RSALE_WORKER_BIN` / legacy `RUSTSALE_WORKER_BIN`), or the worker
 * of the installed package. Throws `SPAWN_FAILED` for a bare or relative command and for a platform without a default.
 */
export function resolveWorkerCommand(
  command: string | undefined,
  platform: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = command ?? pickEnvBinary(env, WORKER_ENV, LEGACY_WORKER_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new WorkerError(
        "SPAWN_FAILED",
        `the worker command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return normalizeBinaryCommand(chosen, WORKER_FILE, platform);
  }
  if (platform !== "linux") {
    throw new WorkerError(
      "SPAWN_FAILED",
      `no packaged ${binaryFileName(WORKER_FILE, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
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
