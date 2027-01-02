/**
 * RS #740: Per-user local workspace isolation (`<baseDataDir>/users/<user_id>/`) and
 * cross-platform path / `file://` URL helpers (Windows, macOS, Linux).
 *
 * Security invariants:
 * - `user_id` MUST be a canonical lowercase UUID v4/standard 8-4-4-4-12 hex string.
 *   Uppercase letters, whitespace, `..`, `/`, `\`, `:`, NUL, or any non-hex character are refused.
 * - `baseDir` MUST be an absolute path with no control characters, NUL bytes, or `..` segments.
 * - Paths are always constructed via `path.join` / `pathToFileURL` (never hardcoded `/` concatenation
 *   or string `file://${p}` interpolation).
 * - `workspaceEpoch` increments whenever a user signs out or switches accounts so `Shell` remounts
 *   the screen subtree and drops 100% of screen-local signals and caches.
 */
import { signal } from "nsh";
import { isAbsolute, join, normalize } from "path";
import { pathToFileURL } from "url";

/** Strict canonical lowercase UUID regex (`8-4-4-4-12` lowercase hex only). */
export const CANONICAL_USER_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_BACKSLASH_DRIVE_RE = /^[A-Za-z]:\\/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

/** True iff `id` is a canonical lowercase UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`). */
export function isValidUserId(id: unknown): id is string {
  return typeof id === "string" && CANONICAL_USER_ID_RE.test(id);
}

/** True for POSIX (`/a/b`) and Windows (`C:\a\b`, `C:/a/b`) absolute paths, on any host OS. */
export function isCrossPlatformAbsolutePath(p: unknown): p is string {
  if (typeof p !== "string" || p === "" || CONTROL_CHAR_RE.test(p)) return false;
  return isAbsolute(p) || WINDOWS_DRIVE_RE.test(p);
}

/** Validates a base data directory: absolute, no leading/trailing whitespace, no control chars or `..`. */
export function isValidBaseDataDir(dir: unknown): dir is string {
  if (!isCrossPlatformAbsolutePath(dir)) return false;
  if (dir !== dir.trim()) return false;
  if (dir.split(/[/\\]/u).includes("..")) return false;
  return true;
}

/**
 * Joins `base` and path segments via `path.join`, preserving `\` separators when `base` is a
 * backslash-rooted Windows drive path (e.g. `C:\Users\...\com.rsale.crm`) even when tested on POSIX.
 */
export function joinCrossPlatform(base: string, ...segments: string[]): string {
  const joined = join(base, ...segments);
  return WINDOWS_BACKSLASH_DRIVE_RE.test(base) ? joined.replace(/\//gu, "\\") : joined;
}

/**
 * Normalizes a POSIX or Windows path into `{ root, parts }` for cross-platform containment checks.
 * Returns `null` for relative paths, control chars, or any `..` traversal segment.
 */
function parseNormalizedCrossPath(p: string): { root: string; parts: string[]; isWindows: boolean } | null {
  if (!isCrossPlatformAbsolutePath(p)) return null;
  const rawSegments = p.split(/[/\\]/u);
  if (rawSegments.includes("..")) return null;

  if (WINDOWS_DRIVE_RE.test(p)) {
    const drive = (p[0] ?? "").toLowerCase();
    const rest = p.slice(2);
    const parts = rest.split(/[/\\]/u).filter((s) => s !== "" && s !== ".");
    return { root: `${drive}:`, parts, isWindows: true };
  }

  const norm = normalize(p);
  const parts = norm.split(/[/\\]/u).filter((s) => s !== "" && s !== ".");
  return { root: "/", parts, isWindows: false };
}

/**
 * Returns the relative path segments of `candidate` strictly inside `root` (non-empty),
 * or `null` if `candidate` is equal to `root`, outside `root`, on another drive, relative,
 * or contains `..` / control characters. Handles both POSIX and Windows separators safely.
 */
export function relativeSegmentsInside(root: string, candidate: string): string[] | null {
  const base = parseNormalizedCrossPath(root);
  const target = parseNormalizedCrossPath(candidate);
  if (base === null || target === null) return null;
  if (base.root !== target.root) return null;
  if (target.parts.length <= base.parts.length) return null;
  for (let i = 0; i < base.parts.length; i += 1) {
    const b = base.isWindows ? base.parts[i]!.toLowerCase() : base.parts[i]!;
    const t = base.isWindows ? target.parts[i]!.toLowerCase() : target.parts[i]!;
    if (b !== t) return null;
  }
  return target.parts.slice(base.parts.length);
}

/** True iff `candidate` is strictly inside `root` (works consistently on Linux, macOS, and Windows paths). */
export function isPathStrictlyInside(candidate: string, root: string): boolean {
  return relativeSegmentsInside(root, candidate) !== null;
}

/**
 * Splits a POSIX or Windows path into its parent folder and final base name (handling both `/` and `\`).
 * Returns `null` if the path has no parent directory.
 */
export function splitParentAndBase(filePath: string): { parent: string; base: string } | null {
  if (typeof filePath !== "string" || filePath === "" || CONTROL_CHAR_RE.test(filePath)) return null;
  const trimmed = filePath.replace(/[/\\]+$/u, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slash < 0) return null;
  const base = trimmed.slice(slash + 1);
  if (base === "") return null;
  const parent = slash === 0 ? "/" : trimmed.slice(0, slash);
  return { parent, base };
}

/**
 * Compares two absolute paths for equality after cross-platform normalization (case-insensitive on
 * Windows drive letters, separator-normalized).
 */
export function sameNormalizedPath(a: string, b: string): boolean {
  const pa = parseNormalizedCrossPath(a);
  const pb = parseNormalizedCrossPath(b);
  if (pa === null || pb === null) return false;
  if (pa.root !== pb.root || pa.parts.length !== pb.parts.length) return false;
  for (let i = 0; i < pa.parts.length; i += 1) {
    const sa = pa.isWindows ? pa.parts[i]!.toLowerCase() : pa.parts[i]!;
    const sb = pb.isWindows ? pb.parts[i]!.toLowerCase() : pb.parts[i]!;
    if (sa !== sb) return false;
  }
  return true;
}

/**
 * Converts a local absolute path (POSIX or Windows) into a canonical RFC 8089 `file://` URL using
 * `pathToFileURL` from `"url"` (with a faithful Windows drive fallback when evaluated on a POSIX host).
 */
export function toFileUrl(localPath: string): string {
  if (!isCrossPlatformAbsolutePath(localPath)) {
    throw new Error(`cannot convert non-absolute path to file URL: "${localPath}"`);
  }
  if (WINDOWS_DRIVE_RE.test(localPath) && !isAbsolute(localPath)) {
    const drive = (localPath[0] ?? "").toUpperCase();
    const rest = localPath.slice(2).replace(/\\/gu, "/");
    const encoded = rest
      .split("/")
      .filter((seg, idx) => !(idx === 0 && seg === ""))
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `file:///${drive}:/${encoded}`;
  }
  return pathToFileURL(localPath).href;
}

/**
 * Resolves the per-user isolated workspace directory: `<baseDir>/users/<userId>`.
 * Strictly validates that `baseDir` is an absolute path and `userId` is a canonical lowercase UUID.
 */
export function resolveUserDataDir(baseDir: string, userId: string): string {
  if (!isValidBaseDataDir(baseDir)) {
    throw new Error("base data directory must be a valid absolute path");
  }
  if (!isValidUserId(userId)) {
    throw new Error("user_id must be a canonical lowercase UUID");
  }
  return joinCrossPlatform(baseDir, "users", userId);
}

/** Result returned by `license.prepareUserWorkspace`. */
export interface PrepareUserWorkspaceResult {
  user_id: string;
  data_dir: string;
  migrated: boolean;
}

export type PrepareUserWorkspaceFn = (userId: string) => Promise<PrepareUserWorkspaceResult>;

/** Monotonic epoch bumped whenever user memory state is wiped so `Shell` remounts all screens cleanly. */
export const workspaceEpoch = signal(0);
/** Canonical `user_id` of the currently active isolated workspace, or `null` in unconfigured / signed-out mode. */
export const activeWorkspaceUserId = signal<string | null>(null);
/** True iff the active workspace (per-user or unconfigured local) is ready for screens and background runtimes. */
export const workspaceReady = signal(false);
/** Safe Vietnamese diagnostic when workspace preparation fails closed, or `null` when healthy. */
export const workspaceError = signal<string | null>(null);

let prepareOverride: PrepareUserWorkspaceFn | null = null;
const memoryResetters = new Set<() => void>();

/** Registers an acyclic store-level RAM reset callback invoked by `resetAllUserMemoryState()`. */
export function registerUserMemoryResetter(fn: () => void): () => void {
  memoryResetters.add(fn);
  return () => {
    memoryResetters.delete(fn);
  };
}

/** Runs every registered store-level RAM reset callback without throwing. */
export function runRegisteredUserMemoryResetters(): void {
  for (const fn of memoryResetters) {
    try {
      fn();
    } catch {
      /* reset must never fail or block subsequent state resets */
    }
  }
}

/** Increments `workspaceEpoch` so `<Each of={[workspaceEpoch()]}>` in `Shell` drops every mounted screen. */
export function bumpWorkspaceEpoch(): number {
  const next = workspaceEpoch() + 1;
  workspaceEpoch.set(next);
  return next;
}

/** Tests only: inject a pure-TSX workspace preparer without spawning `rsale-license-worker`. */
export function usePrepareUserWorkspace(fn: PrepareUserWorkspaceFn | null): void {
  prepareOverride = fn;
}

/** Returns the active DI hook for `prepareUserWorkspace`, if installed by tests. */
export function getPrepareUserWorkspaceOverride(): PrepareUserWorkspaceFn | null {
  return prepareOverride;
}
