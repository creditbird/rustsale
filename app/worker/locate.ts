/**
 * RS-V4 #241 & RS #742: where the app finds the Rul worker shared library (`librsale_worker.{so,dylib,dll}`)
 * for in-process `nsh-rul` (`RLFX` v1) execution, plus legacy binary-locator helpers shared by sidecars
 * (`app/engine/locate.ts`, `app/zalo/locate.ts`, `app/telegram/locate.ts`, `app/email/locate.ts`,
 * `app/daemon/locate.ts`, `app/sidecars/rulSidecar.ts`) and `transport: "process"` tests.
 *
 * Security rule: never load by bare name or relative path (no PATH / LD_LIBRARY_PATH implicit lookup).
 * Non-test code under `app/` never reads `process.env` directly (`check-env-reads.ts`).
 */
import { WorkerError } from "./errors";

/** Legacy child-process worker file name (kept for `transport: "process"` test compatibility). */
export const WORKER_FILE = "rsale-rul-worker";

/**
 * Legacy packaged Linux binary path for `transport: "process"` compatibility tests.
 * Production `app/` uses in-process `nsh-rul` (`WORKER_LIB_PROGRAM`) and `app/nsh.json`
 * does not grant `/opt/rsale/rsale-rul-worker` in `capabilities.process.execute` (RS #742).
 */
export const WORKER_PROGRAM = "/opt/rsale/rsale-rul-worker";

/** Optional env-map override keys for legacy `transport: "process"` harnesses. */
export const WORKER_ENV = "RSALE_WORKER_BIN";
const LEGACY_WORKER_ENV = "RUSTSALE_WORKER_BIN";

/** Base stem of the in-process Rul worker shared library (`RS #742`). */
export const WORKER_LIB_BASE = "librsale_worker";

/** Default packaged Linux path for the in-process Rul worker shared library (`RS #742`). */
export const WORKER_LIB_PROGRAM = "/opt/rsale/librsale_worker.so";

/** Optional env-map override key for the in-process Rul worker library (`RSALE_WORKER_LIB`). */
export const WORKER_LIB_ENV = "RSALE_WORKER_LIB";
/** Silent backward-compatible legacy env-map fallback key. */
const LEGACY_WORKER_LIB_ENV = "RUSTSALE_WORKER_LIB";

/** `/x`, `C:\x` and `C:/x`; a bare name, relative path, UNC path, or control char is not. */
export function isAbsolutePath(path: string): boolean {
  if (typeof path !== "string" || path === "" || /[\u0000-\u001f\u007f]/u.test(path)) return false;
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);
}

/** Platform shared library filename for `librsale_worker` (`.so` Linux, `.dylib` macOS/darwin, `.dll` Windows). */
export function workerLibFileName(platform: string): string {
  if (platform === "macos" || platform === "darwin") return `${WORKER_LIB_BASE}.dylib`;
  if (platform === "windows" || platform === "win32") return `${WORKER_LIB_BASE}.dll`;
  return `${WORKER_LIB_BASE}.so`;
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
 * Normalizes an absolute shared-library override when the final path segment is the bare stem
 * `librsale_worker` without its platform extension (`.so` / `.dylib` / `.dll`).
 */
export function normalizeLibPath(libPath: string, platform: string): string {
  const slash = Math.max(libPath.lastIndexOf("/"), libPath.lastIndexOf("\\"));
  const base = slash >= 0 ? libPath.slice(slash + 1) : libPath;
  if (base.toLowerCase() === WORKER_LIB_BASE) {
    const ext = workerLibFileName(platform).slice(WORKER_LIB_BASE.length);
    return `${libPath}${ext}`;
  }
  return libPath;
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

/**
 * Builds an absolute shared-library path under `installDir` for any desktop platform
 * (Linux `/opt/rsale/librsale_worker.so`, macOS `/Applications/RSale.app/Contents/MacOS/librsale_worker.dylib`,
 * Windows `C:\Program Files\RSale\librsale_worker.dll`).
 */
export function packagedLibPath(installDir: string, platform: string): string {
  if (!isAbsolutePath(installDir)) {
    throw new WorkerError(
      "SPAWN_FAILED",
      `the install directory "${installDir}" is not an absolute path`,
      false,
    );
  }
  const cleanDir = installDir.replace(/[/\\]+$/u, "");
  const sep = (platform === "windows" || platform === "win32") && /^[A-Za-z]:\\/u.test(installDir) ? "\\" : "/";
  return `${cleanDir}${sep}${workerLibFileName(platform)}`;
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
 * Resolves the absolute shared-library path for the in-process `nsh-rul` worker (`RS #742`):
 * explicit `libPath` -> `env.RSALE_WORKER_LIB` -> silent fallback `env.RUSTSALE_WORKER_LIB`
 * -> Linux default `/opt/rsale/librsale_worker.so`.
 * Rejects bare names, relative paths, control characters, and non-Linux platforms without an explicit path.
 */
export function resolveWorkerLibPath(
  libPath: string | undefined,
  platform: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = libPath ?? pickEnvBinary(env, WORKER_LIB_ENV, LEGACY_WORKER_LIB_ENV);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new WorkerError(
        "SPAWN_FAILED",
        `the worker library path "${chosen}" is not an absolute path; bare and relative library paths are refused`,
        false,
      );
    }
    return normalizeLibPath(chosen, platform);
  }
  if (platform !== "linux") {
    throw new WorkerError(
      "SPAWN_FAILED",
      `no packaged ${workerLibFileName(platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return WORKER_LIB_PROGRAM;
}

/**
 * The command a legacy `transport: "process"` pool starts: the caller's own (tests and development builds pass the
 * path of a worker they built, which must be absolute), optional env override (`RSALE_WORKER_BIN` / legacy
 * `RUSTSALE_WORKER_BIN`), or the legacy Linux path. Throws `SPAWN_FAILED` for a bare or relative command and for a
 * platform without a default.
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

/** Diagnostic message when loading the in-process `librsale_worker` shared library fails. */
export function libLoadFailureMessage(libPath: string, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return `could not load worker library ${libPath}: ${text}`;
}
