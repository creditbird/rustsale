/**
 * RS-V4 P2 (#185, plan §3.1): the "GAP" functions of the legacy native module, done in TSX.
 *
 * - Notification and autostart use the first-class NSH APIs (`Notifications`, `Application.launchAtLogin`),
 *   which NSH 0.8.x ships; no shell-out is needed.
 * - Open file, save attachment and CSV export have no NSH API, so they use `process.run` (argv array, no shell)
 *   and `fs/promises`, under the safety rules of the plan:
 *   1. writes happen only inside `<dataDir>/exports` (never a path chosen by a remote sender);
 *   2. `process.run` always gets an argv array, the path is one entry of it, never part of a command string;
 *   3. a path to open must stay inside the attachment spool (absolute, no `..`, no NUL, no symlink on the way,
 *      a regular file), and the file name of an attachment is sanitised like `sanitize_suggested_filename`;
 *   4. notification and autostart take no text from outside.
 *
 * Every function takes its system calls from `GapDeps`, so a test can fake them; the real ones are `realDeps()`.
 */
import { Notifications } from "nsh";
import { Application } from "nsh/desktop";
import { isAbsolute, join, normalize, relative } from "path";
import fsPromises from "fs/promises";
import process from "process";
import { overBytes } from "../worker/errors";
import { callUtilWorker } from "./rulSidecars";
import { type NotificationSound, type ShownNote, sharedNotificationSound } from "./notificationSound";

/** A failure with the native code the screens already know (`invalid_request`, `not_found`, `unavailable`, `internal`). */
export class GapError extends Error {
  readonly code: string;
  /** True when `message` is a Vietnamese sentence meant for the person: `failure()` shows it as is. */
  readonly userMessage: boolean;
  constructor(code: string, message: string, userMessage = false) {
    super(message);
    this.name = "GapError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

/**
 * The code of a refused file call: NSH denied `fs` for a path outside `capabilities.fs` (`ERR_ACCESS_DENIED`). The
 * screens answer it with a sentence of its own (`MESSAGE_FOR_CODE` in `stores/core.ts`), not the raw error.
 */
export const DATA_FOLDER_DENIED = "data_folder_denied";

/** Whether `e` is NSH refusing a file path that no `fs` grant covers. */
export function isFsDenied(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, permission } = e as { code?: unknown; permission?: unknown };
  return code === "ERR_ACCESS_DENIED" && (permission === undefined || permission === "fs");
}

/** `e` as it leaves a shim: a refused file call becomes `data_folder_denied`, every other error stays as it is. */
function asGapFailure(e: unknown): unknown {
  return isFsDenied(e) ? new GapError(DATA_FOLDER_DENIED, "the data folder is outside the area the app may read or write") : e;
}

/** The part of `fs/promises` the shims use. */
export interface GapFs {
  lstat(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  exists(path: string): Promise<boolean>;
  /** Optional (the open-cache sweep uses them when the system has them; a stand-in without them skips the sweep). */
  readdir?(path: string): Promise<string[]>;
  unlink?(path: string): Promise<void>;
  rmdir?(path: string): Promise<void>;
}

/** What `process.run` answers. */
export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** What `system.openDetached` of the util worker takes: a file, a folder or an http(s) URL, opened without waiting for the viewer. */
export interface OpenDetachedRequest {
  kind: "file" | "folder" | "url";
  target: string;
  dataDir?: string;
}

/** `system.openDetached`: the viewer is started detached, so the call answers at once (Linux; `xdg-open` stays tied to the app otherwise). */
export type OpenDetached = (req: OpenDetachedRequest) => Promise<{ opened: true }>;

/** `-120..-123` are bad input or a refused path (`invalid_request`); `-124`, `-125` and anything else are `unavailable`. */
function openDetachedFailure(e: unknown): GapError {
  if (e instanceof GapError) return e;
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "number" && code >= -123 && code <= -120) {
    return new GapError("invalid_request", e instanceof Error ? e.message : "the request was refused");
  }
  return new GapError("unavailable", "cannot open with the system");
}

/** Linux only: the util worker's detached launcher with the 10 s limit of the contract. */
export function utilOpenDetached(): OpenDetached {
  return async (req) => {
    const res = (await callUtilWorker("system.openDetached", { ...req }, { timeoutMs: 10_000 })) as { opened?: unknown } | null;
    if (res === null || typeof res !== "object" || res.opened !== true) {
      throw new GapError("unavailable", "the system did not open it");
    }
    return { opened: true };
  };
}

/** Opens through the detached launcher when the platform has one, else through `process.run` (macOS, Windows, a test stand-in). */
export async function openWith(
  deps: { platform: string; run: GapDeps["run"]; openDetached?: OpenDetached },
  kind: OpenDetachedRequest["kind"],
  target: string,
  dataDir: string | undefined,
  failure: string,
): Promise<void> {
  if (deps.platform === "linux" && deps.openDetached !== undefined) {
    try {
      await deps.openDetached(dataDir === undefined ? { kind, target } : { kind, target, dataDir });
    } catch (e) {
      throw openDetachedFailure(e);
    }
    return;
  }
  const { program, args } = openCommand(deps.platform, target);
  try {
    const result = await deps.run(program, args, { timeoutMs: 15_000 });
    // `xdg-open` and `open` answer 0 on success; `explorer.exe` answers 1 even when it worked.
    if (result.code !== 0 && deps.platform !== "windows") throw new GapError("unavailable", failure);
  } catch (e) {
    if (e instanceof GapError) throw e;
    throw new GapError("unavailable", failure);
  }
}

/** Every system call of the shims. */
export interface GapDeps {
  fs: GapFs;
  /** `process.run`: the program and its argv, never a shell string. */
  run(program: string, args: string[], options: { timeoutMs: number }): Promise<RunResult>;
  /** `process.platform`: `linux`, `macos`, `windows`, ... */
  platform: string;
  /** Linux: the detached launcher (`system.openDetached`). `undefined` on macOS, Windows and in a stand-in: `run` opens it. */
  openDetached?: OpenDetached;
  notifications: {
    requestPermission(): Promise<string>;
    show(note: ShownNote): Promise<boolean>;
  };
  /** The chime of a notification (RS #454 T5): decides `silent`/`sound` and plays it once. */
  sound: NotificationSound;
  login: {
    launchAtLogin(): Promise<boolean>;
    setLaunchAtLogin(enabled: boolean): Promise<void>;
  };
  /** Milliseconds since the epoch, for unique export names. */
  now(): number;
}

/** A `Stats` flag: a method on the real runtime, a plain boolean in a test stand-in (stand-ins cross as JSON). */
function flagOf(value: unknown, owner: unknown): boolean {
  return typeof value === "function" ? Boolean((value as () => unknown).call(owner)) : value === true;
}

/** The real system calls. */
export function realDeps(): GapDeps {
  return {
    fs: {
      async lstat(path) {
        const raw = (await fsPromises.lstat(path)) as unknown as Record<string, unknown>;
        const size = typeof raw.size === "number" ? raw.size : 0;
        return {
          isFile: () => flagOf(raw.isFile, raw),
          isSymbolicLink: () => flagOf(raw.isSymbolicLink, raw),
          size,
        };
      },
      async readFile(path) {
        const raw = (await fsPromises.readFile(path)) as unknown;
        return raw instanceof Uint8Array ? raw : Uint8Array.from(raw as ArrayLike<number>);
      },
      writeFile: (path, data) => fsPromises.writeFile(path, data) as Promise<void>,
      mkdir: (path, options) => fsPromises.mkdir(path, options) as Promise<unknown>,
      exists: (path) => fsPromises.exists(path) as Promise<boolean>,
      readdir: (path) => fsPromises.readdir(path) as unknown as Promise<string[]>,
      unlink: (path) => fsPromises.unlink(path) as Promise<void>,
      rmdir: (path) => {
        const fn = (fsPromises as unknown as { rmdir?: (p: string) => Promise<void> }).rmdir;
        return typeof fn === "function" ? fn.call(fsPromises, path) : Promise.reject(new Error("no rmdir"));
      },
    },
    run: (program, args, options) => process.run(program, args, options) as Promise<RunResult>,
    platform: process.platform,
    openDetached: process.platform === "linux" ? utilOpenDetached() : undefined,
    notifications: {
      requestPermission: () => Notifications.requestPermission(),
      show: (note) => Notifications.show(note),
    },
    sound: sharedNotificationSound(),
    login: {
      launchAtLogin: () => Application.launchAtLogin(),
      setLaunchAtLogin: (enabled) => Application.setLaunchAtLogin(enabled),
    },
    now: () => Date.now(),
  };
}

/** The folder shims write into, inside the app's data folder. */
export function exportsDir(dataDir: string): string {
  return join(dataDir, "exports");
}

/** Where an opened attachment is staged under its own name and extension (`<dataDir>/open-cache/<bucket>/<name>`). */
export function openCacheDir(dataDir: string): string {
  return join(dataDir, "open-cache");
}

/** The attachment spool of the core (`<dataDir>/attachments-spool`). */
export function spoolDir(dataDir: string): string {
  return join(dataDir, "attachments-spool");
}

/**
 * RS #562: resolves a relative DB spool path (`attachments-spool/<file>`) against `<dataDir>/attachments-spool`.
 * Leaves absolute paths and invalid/traversal inputs untouched so `resolveContainedFile` enforces containment.
 */
export function resolveSpoolPath(candidate: string, dataDir: string): string {
  if (typeof candidate !== "string" || candidate.includes("\0")) return candidate;
  const trimmed = candidate.trim();
  const match = /^attachments-spool\/([^/\\]+)$/u.exec(trimmed);
  if (match === null) return candidate;
  const base = match[1] ?? "";
  if (base === "" || base === "." || base === "..") return candidate;
  return join(spoolDir(dataDir), base);
}

/** Mirrors `extension_for_mime` of `native/src/media.rs` for the names it knows. */
export function extensionForMime(mime: string): string {
  switch (mime.trim().toLowerCase()) {
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "application/pdf": return "pdf";
    case "video/mp4": return "mp4";
    case "audio/mpeg": return "mp3";
    case "text/plain": return "txt";
    case "text/csv": return "csv";
    case "application/zip": return "zip";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": return "docx";
    case "application/msword": return "doc";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx";
    case "application/vnd.ms-excel": return "xls";
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation": return "pptx";
    case "application/vnd.ms-powerpoint": return "ppt";
    case "application/vnd.oasis.opendocument.text": return "odt";
    case "application/vnd.oasis.opendocument.spreadsheet": return "ods";
    case "audio/ogg": return "ogg";
    case "audio/wav": case "audio/x-wav": return "wav";
    case "audio/mp4": case "audio/x-m4a": return "m4a";
    case "video/quicktime": return "mov";
    case "video/webm": return "webm";
    case "application/json": return "json";
    case "application/vnd.rar": case "application/x-rar-compressed": return "rar";
    case "application/x-7z-compressed": return "7z";
    default: return "bin";
  }
}

/** Names Windows reserves for devices, with or without an extension (`CON.txt` is CON); `¹²³` count as digits there. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/iu;
/** Characters Windows refuses in a name (`:` also opens an NTFS alternate data stream). */
const WINDOWS_ILLEGAL_CHARS = /[<>:"|?*]/gu;

/** Bidirectional overrides and isolates: U+202A to U+202E and U+2066 to U+2069 (U+202E makes `gnp.exe` look like `exe.png`). */
function isBidiControl(code: number): boolean {
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/**
 * One safe base name from a name a remote sender chose: the last path segment, no control or bidirectional
 * characters, no leading dots; `attachment-<id>.<ext>` when nothing is left. Same rules as `sanitize_suggested_filename`
 * in `media.rs`, plus what Windows needs: `<>:"|?*` become `_`, trailing dots and spaces go, and a device name
 * (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with any extension) gets a `_` in front.
 */
export function sanitizeFileName(fileName: string | null | undefined, attachmentId: number, mime: string): string {
  const fallback = `attachment-${attachmentId}.${extensionForMime(mime)}`;
  if (typeof fileName !== "string") return fallback;
  const segments = fileName.split(/[/\\]/);
  const last = (segments[segments.length - 1] ?? "").trim();
  const noControl = Array.from(last)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && (code < 0x7f || code > 0x9f) && !isBidiControl(code);
    })
    .join("");
  const cleaned = noControl
    .replace(WINDOWS_ILLEGAL_CHARS, "_")
    .trim()
    .replace(/^\.+/u, "")
    .replace(/[. ]+$/u, "");
  if (cleaned === "") return fallback;
  const stem = cleaned.split(".")[0] ?? "";
  return WINDOWS_DEVICE_NAME.test(stem.trim()) ? `_${cleaned}` : cleaned;
}

/** nsh's typings give `path.relative` the type `unknown` (a native value without a signature), so it is checked before it is called. */
function isRelativeFn(value: unknown): value is (from: string, to: string) => string {
  return typeof value === "function";
}

/**
 * Checks that `candidate` is a regular file strictly inside `root` and returns it. Rejects an empty path, a NUL, a
 * relative path, a `..` segment, a path outside `root`, a symlink anywhere between `root` and the file, a directory.
 * (`fs/promises` has no `realpath`, so symlinks are refused instead of resolved.)
 */
export async function resolveContainedFile(candidate: string, root: string, fs: GapFs): Promise<string> {
  if (typeof candidate !== "string" || candidate.trim() === "") {
    throw new GapError("invalid_request", "file path must not be empty");
  }
  if (candidate.includes("\0")) throw new GapError("invalid_request", "file path contains a NUL byte");
  if (!isAbsolute(candidate)) throw new GapError("invalid_request", "file path must be absolute");
  if (candidate.split(/[/\\]/).includes("..")) {
    throw new GapError("invalid_request", "path traversal is not allowed");
  }
  const target = normalize(candidate);
  const base = normalize(root);
  if (!isRelativeFn(relative)) throw new GapError("unavailable", "the runtime has no path.relative");
  const rel = relative(base, target);
  // `path` has no `sep` export in nsh 0.8.x (it is `undefined`), so both separators are named here.
  if (rel === "" || rel === ".." || /^\.\.[/\\]/.test(rel) || isAbsolute(rel)) {
    throw new GapError("invalid_request", "file path is outside RSale's attachment spool directory");
  }
  let current = base;
  const parts = rel.split(/[/\\]/).filter((part) => part !== "");
  for (const part of parts) {
    current = join(current, part);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (e) {
      if (isFsDenied(e)) throw asGapFailure(e);
      throw new GapError("invalid_request", "attachment file does not exist inside the spool directory");
    }
    if (stat.isSymbolicLink()) throw new GapError("invalid_request", "a symlink is not allowed in the spool path");
  }
  const last = await fs.lstat(current).catch((e: unknown) => {
    throw asGapFailure(e);
  });
  if (!last.isFile()) throw new GapError("invalid_request", "attachment path must point to a regular file");
  return current;
}

/** The program and argv that open `path` with the system's default handler. The path is one argv entry. */
export function openCommand(platform: string, path: string): { program: string; args: string[] } {
  if (platform === "macos") return { program: "open", args: [path] };
  // `explorer.exe <file>` opens a file with its default handler without a shell (no `cmd /C start`).
  if (platform === "windows") return { program: "explorer.exe", args: [path] };
  return { program: "xdg-open", args: [path] };
}

/**
 * Extensions the system runs, or lets a script engine run, when it "opens" the file. The core names every spool file
 * `stage-<hex>.dat`, so none is expected; this is the second line if a name with the sender's extension ever lands there.
 */
const RUNNABLE_EXTENSIONS = new Set([
  "exe", "com", "scr", "pif", "msi", "msp", "bat", "cmd", "lnk", "url", "ps1", "psm1", "vbs", "vbe", "js", "jse",
  "wsf", "wsh", "hta", "jar", "cpl", "reg", "sh", "command", "app", "scpt", "desktop", "appimage",
]);

/** Whether the file name ends in a runnable extension (trailing dots and spaces are ignored: Windows drops them). */
export function isRunnableName(path: string): boolean {
  const base = (path.split(/[/\\]/).pop() ?? "").replace(/[. ]+$/u, "").toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot >= 0 && RUNNABLE_EXTENSIONS.has(base.slice(dot + 1));
}

/** What the caller knows about the attachment it opens: the staged copy gets its name and extension. */
export interface OpenAttachmentMeta {
  attachmentId?: number | null;
  fileName?: string | null;
  mimeType?: string | null;
}

/** Most `open-cache/<bucket>` folders kept; the oldest names go first when there are more (best effort). */
const MAX_OPEN_CACHE_BUCKETS = 64;

/** Both byte strings are the same. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** `lstat` that answers `null` for a missing path; any other failure (a refused folder too) goes on as a gap failure. */
async function lstatOrNull(fs: GapFs, path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number } | null> {
  try {
    return await fs.lstat(path);
  } catch (e) {
    if (isFsDenied(e)) throw asGapFailure(e);
    return null;
  }
}

/** Keeps `open-cache` small: drops the oldest buckets past the limit. Best effort, never throws, skipped when the fs has no `readdir`/`unlink`. */
async function sweepOpenCache(root: string, keep: string, fs: GapFs): Promise<void> {
  try {
    if (fs.readdir === undefined || fs.unlink === undefined) return;
    const buckets = await fs.readdir(root);
    if (buckets.length <= MAX_OPEN_CACHE_BUCKETS) return;
    // The names are attachment ids: the smallest are the oldest.
    const ordered = [...buckets].filter((b) => b !== keep).sort((a, b) => (Number(a) || 0) - (Number(b) || 0));
    let excess = buckets.length - MAX_OPEN_CACHE_BUCKETS;
    for (const bucket of ordered) {
      if (excess <= 0) break;
      const folder = join(root, bucket);
      const st = await lstatOrNull(fs, folder);
      if (st === null || st.isSymbolicLink()) continue;
      for (const name of await fs.readdir(folder)) await fs.unlink(join(folder, name));
      if (fs.rmdir !== undefined) await fs.rmdir(folder);
      excess -= 1;
    }
  } catch {
    // A sweep that fails leaves the files for the next one.
  }
}

/**
 * Stages the spool file as `<dataDir>/open-cache/<bucket>/<safeName>` (the name and extension the viewer needs; the
 * spool file is `stage-<hex>.dat`) and returns the staged path. Nothing is written for a runnable name, a non-regular
 * source, or a file over 8 MiB; a symlink at `open-cache`, the bucket or the target is refused; an identical staged
 * file is reused as it is.
 */
async function stageForOpen(source: string, dataDir: string, meta: OpenAttachmentMeta, fs: GapFs): Promise<string> {
  const id = typeof meta.attachmentId === "number" && Number.isFinite(meta.attachmentId) ? Math.floor(meta.attachmentId) : 0;
  const mime = meta.mimeType ?? "";
  let safeName = sanitizeFileName(meta.fileName, id > 0 ? id : 0, mime);
  const mimeExt = extensionForMime(mime);
  if (!safeName.includes(".") && mimeExt !== "bin") safeName = `${safeName}.${mimeExt}`;
  if (isRunnableName(safeName) || isRunnableName(source)) {
    throw new GapError("invalid_request", "this kind of file is not opened from the attachment spool");
  }
  let bytes: Uint8Array;
  try {
    const stat = await fs.lstat(source);
    if (stat.size > MAX_WRITE_BYTES) throw new GapError("invalid_request", "the attachment is larger than 8 MiB");
    bytes = await fs.readFile(source);
  } catch (e) {
    throw asGapFailure(e);
  }
  if (bytes.byteLength > MAX_WRITE_BYTES) throw new GapError("invalid_request", "the attachment is larger than 8 MiB");
  const root = openCacheDir(dataDir);
  const bucket = id > 0 ? String(id) : "local";
  const folder = join(root, bucket);
  const target = join(folder, safeName);
  try {
    for (const dir of [root, folder]) {
      const st = await lstatOrNull(fs, dir);
      if (st !== null && st.isSymbolicLink()) throw new GapError("invalid_request", "a symlink is not allowed in the open-cache path");
    }
    const existing = await lstatOrNull(fs, target);
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isFile()) throw new GapError("invalid_request", "the open-cache target is not a regular file");
      if (existing.size === bytes.byteLength && sameBytes(await fs.readFile(target), bytes)) return target;
    }
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(target, bytes);
  } catch (e) {
    throw asGapFailure(e);
  }
  await sweepOpenCache(root, bucket, fs);
  return target;
}

/**
 * Opens a spool file in the system's viewer; resolves `{ opened, localPath }` like the native function did.
 * With `meta` the file is first staged in `open-cache` under its own name and extension (`.pdf`, not `.dat`) and
 * `localPath` is the staged path; without it the spool file is opened as it is (the older behaviour).
 */
export async function openAttachmentFile(
  localPath: string,
  dataDir: string,
  deps: GapDeps = realDeps(),
  meta?: OpenAttachmentMeta,
): Promise<{ opened: true; localPath: string }> {
  const canonical = await resolveContainedFile(resolveSpoolPath(localPath, dataDir), spoolDir(dataDir), deps.fs);
  if (meta === undefined && isRunnableName(canonical)) {
    throw new GapError("invalid_request", "this kind of file is not opened from the attachment spool");
  }
  const target = meta === undefined ? canonical : await stageForOpen(canonical, dataDir, meta, deps.fs);
  await openWith(deps, "file", target, dataDir, "cannot open attachment with system viewer");
  return { opened: true, localPath: target };
}

/**
 * A name inside `exports/` that does not replace an earlier file: `name.ext`, then `name (2).ext`, ... When `bytes`
 * is given and a regular file of that name already holds exactly those bytes, that path is reused (`reuse: true`)
 * so saving the same attachment again does not pile up `name (2).ext`, `name (3).ext`.
 */
async function freeExportPath(
  folder: string,
  fileName: string,
  fs: GapFs,
  bytes?: Uint8Array,
): Promise<{ path: string; reuse: boolean }> {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : "";
  for (let n = 1; n <= 999; n++) {
    const name = n === 1 ? fileName : `${stem} (${n})${ext}`;
    const path = join(folder, name);
    if (!(await fs.exists(path))) return { path, reuse: false };
    if (bytes !== undefined) {
      // Compare only a regular file of the same size: a symlink or a directory is never read.
      const st = await lstatOrNull(fs, path);
      if (st !== null && !st.isSymbolicLink() && st.isFile() && st.size === bytes.byteLength) {
        if (sameBytes(await fs.readFile(path), bytes)) return { path, reuse: true };
      }
    }
  }
  throw new GapError("conflict", "too many files with the same name in the exports folder");
}

/** `writeFile` takes up to 8 MiB. */
const MAX_WRITE_BYTES = 8 * 1024 * 1024;

/** Any code unit above U+007F: one match means the text takes more than one byte per code unit. */
const NON_ASCII = /[^\x00-\x7f]/;

/**
 * Whether `text` takes more than `max` bytes in UTF-8 (exactly: `max` bytes is still allowed). Built for 8 MiB
 * strings on QuickJS, where a `for...of` over every code point (one string per character) took ~1.4 s alone and
 * over the 2 s test limit under a loaded full suite (#409 N2):
 *  1. every code unit is at least 1 byte, so more than `max` units is over without a scan;
 *  2. at most 3 bytes per unit, so `3 * units <= max` is under without a scan;
 *  3. no code unit above U+007F (one native regex search) means bytes == units, so no per-unit scan either;
 *  4. otherwise `overBytes` counts exactly (surrogate pairs as 4 bytes, a lone surrogate as 3, as U+FFFD).
 */
export function overWriteLimit(text: string, max: number = MAX_WRITE_BYTES): boolean {
  if (text.length > max) return true;
  if (text.length * 3 <= max) return false;
  if (!NON_ASCII.test(text)) return false;
  return overBytes(text, max);
}

async function writeExport(
  dataDir: string,
  fileName: string,
  data: string | Uint8Array,
  fs: GapFs,
): Promise<string> {
  const folder = exportsDir(dataDir);
  try {
    await fs.mkdir(folder, { recursive: true });
    const free = await freeExportPath(folder, fileName, fs, typeof data === "string" ? undefined : data);
    if (!free.reuse) await fs.writeFile(free.path, data);
    return free.path;
  } catch (e) {
    throw asGapFailure(e);
  }
}

/**
 * Saves `content` as a CSV in `<dataDir>/exports` (NSH has no save dialog) and resolves the path. The name is
 * sanitised and always ends in `.csv`.
 */
export async function exportCsv(
  defaultFileName: string,
  content: string,
  dataDir: string,
  deps: GapDeps = realDeps(),
): Promise<string> {
  const safe = sanitizeFileName(defaultFileName, 0, "text/csv");
  const name = /\.csv$/i.test(safe) ? safe : `${safe}.csv`;
  if (overWriteLimit(content)) {
    throw new GapError("invalid_request", "the CSV is larger than 8 MiB");
  }
  return writeExport(dataDir, name, content, deps.fs);
}

/** What `ConversationNetwork.downloadAttachment` tells about a saved attachment. */
export interface DownloadedAttachment {
  localPath?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
}

/**
 * Copies an attachment from the spool into `<dataDir>/exports` and resolves `{ savedPath }`. The source must pass
 * the spool containment check; the target name is the sanitised sender's name. A source over 8 MiB is refused.
 */
export async function saveAttachmentAs(
  attachmentId: number,
  attachment: DownloadedAttachment,
  dataDir: string,
  deps: GapDeps = realDeps(),
): Promise<{ savedPath: string }> {
  if (!attachment.localPath) throw new GapError("not_found", "attachment has no local file to save");
  const source = await resolveContainedFile(resolveSpoolPath(attachment.localPath, dataDir), spoolDir(dataDir), deps.fs);
  let bytes: Uint8Array;
  try {
    const stat = await deps.fs.lstat(source);
    if (stat.size > MAX_WRITE_BYTES) throw new GapError("invalid_request", "the attachment is larger than 8 MiB");
    bytes = await deps.fs.readFile(source);
  } catch (e) {
    throw asGapFailure(e);
  }
  const name = sanitizeFileName(attachment.fileName, attachmentId, attachment.mimeType ?? "");
  const savedPath = await writeExport(dataDir, name, bytes, deps.fs);
  return { savedPath };
}

/** The notification settings that decide what the test shows. */
export interface NotificationPrefs {
  sound_enabled: boolean;
  privacy_mode: boolean;
}

/** Shows the test notification; throws `unavailable` when the system does not take it. Same texts as the core's. */
export async function testNotification(prefs: NotificationPrefs, deps: GapDeps = realDeps()): Promise<void> {
  const permission = await deps.notifications.requestPermission();
  if (permission !== "granted") throw new GapError("unavailable", "desktop notifications are not allowed here");
  const body = prefs.privacy_mode
    ? "Bạn có tin nhắn mới (Chế độ riêng tư)"
    : "Đây là thông báo thử nghiệm từ RSale CRM. Tính năng hoạt động hoàn hảo!";
  const shown = await deps.sound.present(
    (note) => deps.notifications.show(note),
    { id: "rustsale-test", title: "[RSale] Thông báo thử nghiệm", body },
    prefs.sound_enabled,
  );
  if (!shown) throw new GapError("unavailable", "the system did not show the notification");
}

/** Whether RSale opens at login, and whether this system can do it. The shape the Settings screen reads. */
export async function autostartState(deps: GapDeps = realDeps()): Promise<{ enabled: boolean; supported: boolean }> {
  const supported = deps.platform === "linux" || deps.platform === "macos" || deps.platform === "windows";
  if (!supported) return { enabled: false, supported: false };
  try {
    return { enabled: await deps.login.launchAtLogin(), supported: true };
  } catch {
    // The system refused to answer (sandboxed, no session): the switch is shown as unsupported, not as an error.
    return { enabled: false, supported: false };
  }
}

/** Turns opening at login on or off and resolves what the system now has. */
export async function setAutostart(enabled: boolean, deps: GapDeps = realDeps()): Promise<{ enabled: boolean }> {
  await deps.login.setLaunchAtLogin(enabled);
  return { enabled: await deps.login.launchAtLogin() };
}

/** The folder that holds `filePath` (`/a/b/c.rsbak` → `/a/b`, `C:\a\c.rsbak` → `C:\a`); `null` when there is none. */
export function parentFolderOf(filePath: string): string | null {
  const cut = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (cut <= 0) return null;
  return filePath.slice(0, cut);
}

/**
 * Opens the folder of a file the core wrote (a backup, a saved attachment) in the system's file manager. The folder is
 * one argv entry (or one `target` of `system.openDetached` on Linux, with `dataDir` when the caller knows it).
 */
export async function openContainingFolder(
  filePath: string,
  deps: GapDeps = realDeps(),
  dataDir?: string,
): Promise<{ opened: true }> {
  // Same bar as `resolveContainedFile`: the path comes from the core, but it never reaches a process argument unchecked.
  if (typeof filePath !== "string" || filePath.trim() === "") throw new GapError("invalid_request", "file path must not be empty");
  if (filePath.includes("\0")) throw new GapError("invalid_request", "file path contains a NUL byte");
  // A Windows drive or UNC path is absolute on Windows even where the host's `path` is POSIX.
  if (!isAbsolute(filePath) && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(filePath)) throw new GapError("invalid_request", "file path must be absolute");
  if (filePath.split(/[/\\]/).includes("..")) throw new GapError("invalid_request", "path traversal is not allowed");
  const folder = parentFolderOf(filePath);
  if (folder === null) throw new GapError("invalid_request", "no folder to open");
  await openWith(deps, "folder", folder, dataDir, "cannot open folder");
  return { opened: true };
}

/**
 * "Mở thư mục chứa tệp" for an attachment: saves it to `<dataDir>/exports` (an identical earlier copy is reused, no
 * `(2)`), then opens that folder. Resolves where it went.
 */
export async function openAttachmentFolder(
  attachmentId: number,
  attachment: DownloadedAttachment,
  dataDir: string,
  deps: GapDeps = realDeps(),
): Promise<{ opened: true; savedPath: string; folderPath: string }> {
  const res = await saveAttachmentAs(attachmentId, attachment, dataDir, deps);
  await openContainingFolder(res.savedPath, deps, dataDir);
  const folderPath = parentFolderOf(res.savedPath) ?? exportsDir(dataDir);
  return { opened: true, savedPath: res.savedPath, folderPath };
}
