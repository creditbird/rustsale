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

/** A failure with the native code the screens already know (`invalid_request`, `not_found`, `unavailable`, `internal`). */
export class GapError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GapError";
    this.code = code;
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
}

/** What `process.run` answers. */
export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** Every system call of the shims. */
export interface GapDeps {
  fs: GapFs;
  /** `process.run`: the program and its argv, never a shell string. */
  run(program: string, args: string[], options: { timeoutMs: number }): Promise<RunResult>;
  /** `process.platform`: `linux`, `macos`, `windows`, ... */
  platform: string;
  notifications: {
    requestPermission(): Promise<string>;
    show(note: { id: string; title: string; body: string; silent: boolean }): Promise<boolean>;
  };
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
    },
    run: (program, args, options) => process.run(program, args, options) as Promise<RunResult>,
    platform: process.platform,
    notifications: {
      requestPermission: () => Notifications.requestPermission(),
      show: (note) => Notifications.show(note),
    },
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

/** The attachment spool of the core (`<dataDir>/attachments-spool`). */
export function spoolDir(dataDir: string): string {
  return join(dataDir, "attachments-spool");
}

/** Mirrors `extension_for_mime` of `native/src/media.rs` for the names it knows. */
function extensionForMime(mime: string): string {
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

/** Opens a spool file in the system's viewer; resolves `{ opened, localPath }` like the native function did. */
export async function openAttachmentFile(
  localPath: string,
  dataDir: string,
  deps: GapDeps = realDeps(),
): Promise<{ opened: true; localPath: string }> {
  const canonical = await resolveContainedFile(localPath, spoolDir(dataDir), deps.fs);
  if (isRunnableName(canonical)) {
    throw new GapError("invalid_request", "this kind of file is not opened from the attachment spool");
  }
  const { program, args } = openCommand(deps.platform, canonical);
  try {
    const result = await deps.run(program, args, { timeoutMs: 15_000 });
    // `xdg-open` and `open` answer 0 on success; `explorer.exe` answers 1 even when it worked.
    if (result.code !== 0 && deps.platform !== "windows") {
      throw new GapError("unavailable", "cannot open attachment with system viewer");
    }
  } catch (e) {
    if (e instanceof GapError) throw e;
    throw new GapError("unavailable", "cannot open attachment with system viewer");
  }
  return { opened: true, localPath: canonical };
}

/** A name inside `exports/` that does not replace an earlier file: `name.ext`, then `name (2).ext`, ... */
async function freeExportPath(folder: string, fileName: string, fs: GapFs): Promise<string> {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : "";
  for (let n = 1; n <= 999; n++) {
    const name = n === 1 ? fileName : `${stem} (${n})${ext}`;
    const path = join(folder, name);
    if (!(await fs.exists(path))) return path;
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
    const path = await freeExportPath(folder, fileName, fs);
    await fs.writeFile(path, data);
    return path;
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
  const source = await resolveContainedFile(attachment.localPath, spoolDir(dataDir), deps.fs);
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
  const shown = await deps.notifications.show({
    id: "rustsale-test",
    title: "[RSale] Thông báo thử nghiệm",
    body,
    silent: !prefs.sound_enabled,
  });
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

/** Opens the folder of a file the core wrote (a backup) in the system's file manager. The folder is one argv entry. */
export async function openContainingFolder(filePath: string, deps: GapDeps = realDeps()): Promise<{ opened: true }> {
  // Same bar as `resolveContainedFile`: the path comes from the core, but it never reaches a process argument unchecked.
  if (typeof filePath !== "string" || filePath.trim() === "") throw new GapError("invalid_request", "file path must not be empty");
  if (filePath.includes("\0")) throw new GapError("invalid_request", "file path contains a NUL byte");
  // A Windows drive or UNC path is absolute on Windows even where the host's `path` is POSIX.
  if (!isAbsolute(filePath) && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(filePath)) throw new GapError("invalid_request", "file path must be absolute");
  if (filePath.split(/[/\\]/).includes("..")) throw new GapError("invalid_request", "path traversal is not allowed");
  const folder = parentFolderOf(filePath);
  if (folder === null) throw new GapError("invalid_request", "no folder to open");
  const { program, args } = openCommand(deps.platform, folder);
  try {
    const result = await deps.run(program, args, { timeoutMs: 15_000 });
    if (result.code !== 0 && deps.platform !== "windows") throw new GapError("unavailable", "cannot open folder");
  } catch (e) {
    if (e instanceof GapError) throw e;
    throw new GapError("unavailable", "cannot open folder");
  }
  return { opened: true };
}
