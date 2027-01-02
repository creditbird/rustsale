/**
 * RS-V4 #184 (NSH-1): attachments and QR images in TSX, with no base64 on the engine's NDJSON line.
 *
 * Why this exists: the native `ConversationNetwork.pickAndStageAttachments`, `stageClipboardImageFromSystem`,
 * `attachmentMediaDataUrl`, `readStagedImageDataUrl` and `whatsappQrImage` opened a dialog, read the clipboard and
 * built `data:` URLs inside `native/`. When `native/` goes away the shell does the file work and the engine
 * (`rsale-wa-worker`, request line capped at 512 KiB) only ever sees PATHS:
 *
 *   - pick / paste: the bytes are written to `<dataDir>/attachment-spool/<uuid>.<ext>` (singular, flat; the folder the
 *     engine's `media_spool` validates and sweeps for orphans at start), then the engine op
 *     `conversationNetwork.stageAttachmentPaths { conversationId, paths }` copies them into its own staging
 *     (`stager.root()` is `<dataDir>/attachments-spool`, plural, `crates/rustsale-core/src/lib.rs`) and unlinks them
 *     itself (RAII guard); the shell also removes its copy whether the op worked or not;
 *   - show: `downloadAttachment` / `stagedAttachmentInfo` answer a `localPath`; this file checks it is strictly inside
 *     `<dataDir>/attachments-spool` (read-only grant; no symlink, regular file), reads the bytes with `fs/promises` and builds the
 *     `data:<mime>;base64,...` URL here;
 *   - QR: `whatsappQrPngPath { qrRaw }` makes the engine write the PNG under `<dataDir>/qr-spool` and answer
 *     `{ qrPath }`; this file reads it back (read-only grant).
 *
 * Limits: NSH 0.8 `writeFile` takes at most 8 MiB and cannot append, so a picked file or pasted image over 8 MiB is
 * refused with a sentence (the old native path took 50 MiB / 10 MiB). An image shown inline is capped at 15 MiB, as
 * `MAX_MEDIA_DATA_URL_BYTES` in `native/src/media.rs`.
 *
 * Every system call is in `MediaDeps`, so a test can fake them; `realMediaDeps()` is the real set.
 */
import { Clipboard, Picker } from "nsh";
import { randomUUID } from "crypto";
import fsPromises from "fs/promises";
import { Buffer } from "buffer";
import { mapEngineError } from "./engineBridge";
import { callMediaWorker, ensureMediaWorkerReady } from "./rulSidecars";
import { callEngine } from "./engineOps";
import { callTelegramMediaWorker, TELEGRAM_STREAM_CALL_TIMEOUT_MS } from "./telegramOps";
import { callDesktopDaemon, hasDesktopDaemonCallerOverride, isDesktopDaemonManaged } from "./daemon";
import { DATA_FOLDER_DENIED, GapError, isFsDenied, resolveContainedFile, resolveSpoolPath, spoolDir, type GapFs } from "./gapShims";
import {
  isCrossPlatformAbsolutePath,
  joinCrossPlatform,
  sameNormalizedPath,
  splitParentAndBase,
  toFileUrl,
} from "./userWorkspace";

/** The folder the shell writes picked / pasted files into (singular; the engine's own stager is `attachments-spool`). */
export const INCOMING_DIRNAME = "attachment-spool";
/** The folder the engine writes QR PNGs into. The shell only reads it. */
export const QR_SPOOL_DIRNAME = "qr-spool";
/** RS #454: the media worker's thumbnail cache, `<dataDir>/thumbs` (read only for the shell, `app/nsh.json` `fs.read`). */
export const THUMBS_DIRNAME = "thumbs";

/** `fs/promises.writeFile` takes up to 8 MiB in NSH 0.8 and cannot append. */
export const MAX_STAGE_BYTES = 8 * 1024 * 1024;
/** RS #529: client timeout of `conversationNetwork.downloadWhatsappMedia` (the worker gives the CDN 45 s). */
export const WA_MEDIA_CALL_TIMEOUT_MS = 60_000;
/** Same cap as `MAX_MEDIA_DATA_URL_BYTES` in `native/src/media.rs`. */
export const MAX_DATA_URL_BYTES = 15 * 1024 * 1024;
/** Same as `MAX_ATTACHMENTS_PER_BATCH` in the core stager. */
export const MAX_FILES_PER_PICK = 10;
/** A QR PNG is a few KiB; anything bigger is not one. */
export const MAX_QR_BYTES = 1024 * 1024;
/** Hard LRU cap for resolved inline images kept per open conversation (`RS-V4 #391`, 16 in `#399`, 8 in `#414`). */
export const MAX_RESOLVED_MEDIA = 8;
/**
 * Separate, tiny LRU for the lightbox only (`RS-V4 #414` B1): paging through many photos must never evict the images of
 * the chat bubbles that are still on screen. Cleared when the lightbox closes and on thread switch.
 */
export const MAX_GALLERY_RESOLVED_MEDIA = 2;
/**
 * RS #454: LRU cap for the <=320px thumbnail `file://` URLs of one open conversation (bubbles, collage, drawer grid,
 * lightbox filmstrip). A URL is ~100 B and the decoded bitmap is bounded by NSH's own ImageCache, so 48 is generous.
 */
export const MAX_RESOLVED_THUMBS = 48;
/** The edge the worker is asked for when the caller names none (the wire contract's default). */
export const THUMB_MAX_EDGE = 320;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const INCOMING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/u;
const QR_NAME = /^[A-Za-z0-9._-]{1,128}\.png$/u;
/** RS #454 wire contract: `<sha256 hex>_<edge>.jpg|png`. Anything else the worker names is refused. */
export const THUMB_NAME = /^[0-9a-f]{64}_[0-9]{2,3}\.(jpg|png)$/u;

const TOO_BIG = "Tệp lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.";

/** A refusal whose Vietnamese sentence the person reads as is (`failure()` in `core.ts` keeps it). */
function userError(message: string): GapError {
  return new GapError("invalid_request", message, true);
}

/** `1.5 MiB`-style size for the "tệp lớn hơn 8 MiB" sentence. */
function sizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** What `Picker.pickFiles` answers for one file (the part used here). */
export interface PickedFileLike {
  file: { bytes(): Promise<Uint8Array> } | null;
  name: string;
  size: number;
  status: string;
}

export interface PickFilesRequest {
  multiple: boolean;
  maxSize: number;
}

export interface MediaFsStat {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  /** Set by `realMediaDeps()` when `fs/promises` is replaced by a JSON-serialized in-memory test stub (`gapFakes.ts`). */
  inMemoryFake?: boolean;
}

/** The part of `fs/promises` this module uses (a superset of what `resolveContainedFile` needs). */
export interface MediaFs extends GapFs {
  lstat(path: string): Promise<MediaFsStat>;
  unlink(path: string): Promise<void>;
}

/** One call to the engine: `op` is `module.command`, `args` its named arguments. */
export interface EngineCaller {
  call(op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<unknown>;
}

export interface MediaDeps {
  pickFiles(request: PickFilesRequest): Promise<PickedFileLike[]>;
  /** The clipboard's image as a URL (`data:` or an NSH URL), or `null` when it holds none. */
  readClipboardImage(): Promise<{ url: string } | null>;
  /** The bytes behind a non-`data:` URL. Left out in the app (app code never calls the network fetch API): the engine reads the clipboard itself. */
  fetchBytes?(url: string): Promise<Uint8Array>;
  fs: MediaFs;
  uuid(): string;
  engine: EngineCaller;
  /**
   * RS #529: the WhatsApp worker (it holds the WhatsApp database and the CDN client), as opposed to `engine`, which is
   * the media worker. Optional: a test that does not set it sends the WhatsApp media op through `engine`. It answers
   * the worker's own error text (`wa_media:<code>: <message>`) unmapped.
   */
  waEngine?: EngineCaller;
  /**
   * RS #499 (M4): the pure-Rul Telegram worker (`rsale-tg-worker`), which downloads MTProto media directly into
   * `<dataDir>/attachments-spool/tg_att_<id>.<ext>` (0 media bytes via JS). Optional: tests that omit it fall back to `engine`.
   */
  tgEngine?: EngineCaller;
  /** When true (default in `realMediaDeps()`), inline/staged images resolve to validated `file://` URLs with 0 bytes read into QuickJS (`RS-V4 #399`). */
  preferFileUrl?: boolean;
  /** When true (default in `realMediaDeps()`), inline/staged images use `blob:` URLs (when `preferFileUrl` is off) to avoid multi-MB Base64 strings on the JS heap. */
  preferBlobUrl?: boolean;
  /**
   * RS #451: best-effort wake-up of the media worker (start-up `sweep_spools()` done, idle timer cancelled) awaited
   * BEFORE any file is written to the incoming folder. Optional: a test that does not set it is unchanged.
   */
  ensureWorkerReady?: () => Promise<void>;
}

/** Awaits `deps.ensureWorkerReady` when set. A failure is ignored: the later engine call reports a real worker problem. */
async function warmMediaWorker(deps: MediaDeps): Promise<void> {
  if (deps.ensureWorkerReady === undefined) return;
  try {
    await deps.ensureWorkerReady();
  } catch {
    // best effort
  }
}

/** The real system calls. The engine client is made on the first call, so a screen that never stages starts nothing. */
export function realMediaDeps(): MediaDeps {
  return {
    pickFiles: (request) => Picker.pickFiles(request) as unknown as Promise<PickedFileLike[]>,
    readClipboardImage: async () => {
      const image = await Clipboard.readImage();
      return image === null ? null : { url: image.url };
    },
    fs: {
      async lstat(path) {
        const raw = (await fsPromises.lstat(path)) as unknown as Record<string, unknown>;
        const isNativeStats = typeof raw.isFile === "function";
        const flag = (v: unknown): boolean => (typeof v === "function" ? Boolean((v as () => unknown).call(raw)) : v === true);
        return {
          isFile: () => flag(raw.isFile),
          isSymbolicLink: () => flag(raw.isSymbolicLink),
          size: typeof raw.size === "number" ? raw.size : 0,
          inMemoryFake: !isNativeStats,
        };
      },
      async readFile(path) {
        const raw = (await fsPromises.readFile(path)) as unknown;
        return raw instanceof Uint8Array ? raw : Uint8Array.from(raw as ArrayLike<number>);
      },
      writeFile: (path, data) => fsPromises.writeFile(path, data) as Promise<void>,
      mkdir: (path, options) => fsPromises.mkdir(path, options) as Promise<unknown>,
      exists: (path) => fsPromises.exists(path) as Promise<boolean>,
      unlink: (path) => fsPromises.unlink(path) as Promise<void>,
    },
    uuid: () => randomUUID(),
    // `callEngine` starts the sidecar on first use and waits (bounded) for it to run. An engine failure is mapped to the
    // string codes the screens know (`-312` -> `not_found`, `-304` -> `file_too_large`, `-305` -> `unsupported_media`,
    // `-311` -> `invalid_request`), so an expired attachment is dropped from the composer instead of staying stuck there.
    engine: {
      call: async (op, args) => {
        try {
          return await callMediaWorker(op, args);
        } catch (e) {
          throw mapEngineError(e);
        }
      },
    },
    // RS #529: downloading + decrypting WhatsApp media takes a CDN round trip (up to ~45 s in the worker).
    waEngine: { call: (op, args) => callEngine(op, args ?? {}, { timeoutMs: WA_MEDIA_CALL_TIMEOUT_MS }) },
    // RS #499 (M4) / #553: Telegram MTProto media ops run inside `rsale-tg-worker` (downloads into attachments-spool or opens loopback stream).
    tgEngine: { call: (op, args, opts) => callTelegramMediaWorker(op, args, opts) },
    preferFileUrl: true,
    preferBlobUrl: true,
    ensureWorkerReady: () => ensureMediaWorkerReady(),
  };
}

/** `<dataDir>/attachment-spool` (singular). */
export function incomingDir(dataDir: string): string {
  return joinCrossPlatform(dataDir, INCOMING_DIRNAME);
}

/** `<dataDir>/qr-spool`. */
export function qrSpoolDir(dataDir: string): string {
  return joinCrossPlatform(dataDir, QR_SPOOL_DIRNAME);
}

/** `<dataDir>/thumbs` (RS #454). */
export function thumbsDir(dataDir: string): string {
  return joinCrossPlatform(dataDir, THUMBS_DIRNAME);
}

/** Whether `path` is exactly one incoming copy: absolute, directly in `incoming`, named `<uuid>.<ext>`. */
export function isIncomingPath(path: string, dataDir: string): boolean {
  if (typeof path !== "string" || !isCrossPlatformAbsolutePath(path)) return false;
  if (path.split(/[/\\]/u).includes("..")) return false;
  const parts = splitParentAndBase(path);
  return parts !== null && sameNormalizedPath(parts.parent, incomingDir(dataDir)) && INCOMING_NAME.test(parts.base);
}

/**
 * The extension to write: the last dot of the picked name, lower case, only letters and digits, at most 8. Nothing
 * else of the picked name reaches the path. A name with no usable extension is written as `.bin`.
 */
export function incomingExtensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "bin";
  const ext = name.slice(dot + 1).trim().toLowerCase();
  return /^[a-z0-9]{1,8}$/u.test(ext) ? ext : "bin";
}

function failure(e: unknown): unknown {
  return isFsDenied(e) ? new GapError(DATA_FOLDER_DENIED, "the data folder is outside the area the app may read or write") : e;
}

/** The id of a conversation as the engine takes it: a positive safe integer. */
function conversationIdOf(id: unknown): number {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new GapError("invalid_request", "conversation id must be a positive integer");
  return id;
}

/** Writes `bytes` as `<incoming>/<uuid>.<ext>` and resolves the path. */
async function writeIncoming(dataDir: string, bytes: Uint8Array, ext: string, deps: MediaDeps): Promise<string> {
  const id = deps.uuid();
  if (!UUID.test(id)) throw new GapError("internal", "could not name the incoming file");
  const folder = incomingDir(dataDir);
  const path = joinCrossPlatform(folder, `${id}.${ext}`);
  try {
    await deps.fs.mkdir(folder, { recursive: true });
    await deps.fs.writeFile(path, bytes);
  } catch (e) {
    throw failure(e);
  }
  return path;
}

/** Removes one incoming copy. Best effort; refuses any path that is not exactly one. Never throws. */
export async function discardIncoming(path: string, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<boolean> {
  if (!isIncomingPath(path, dataDir)) return false;
  try {
    await deps.fs.unlink(path);
    return true;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "ENOENT";
  }
}

/**
 * Hands the incoming paths to the engine and always removes the incoming copies afterwards. `fileNames[i]` is the name
 * the person picked for `paths[i]` (the copy itself is `<uuid>.<ext>`): the engine keeps it as the attachment name
 * after its own checks. Left out when there are none, so the call is the one older engines know.
 */
async function stageAndClean(conversationId: number, paths: string[], dataDir: string, deps: MediaDeps, fileNames: readonly string[] = []): Promise<unknown> {
  try {
    const args = fileNames.length === paths.length && fileNames.length > 0 ? { conversationId, paths, fileNames: [...fileNames] } : { conversationId, paths };
    return await deps.engine.call("conversationNetwork.stageAttachmentPaths", args);
  } finally {
    for (const p of paths) await discardIncoming(p, dataDir, deps);
  }
}

/**
 * Shows the system file dialog (several files), stages what is picked and resolves the staged attachments the
 * engine answers (`[]` when the person cancels). A file over 8 MiB, or an empty one, is refused before anything is
 * kept: the copies already written are removed and a `GapError("invalid_request", <sentence>)` is thrown.
 */
export async function pickAndStageAttachments(conversationId: number, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  const picked = await deps.pickFiles({ multiple: true, maxSize: MAX_STAGE_BYTES });
  if (picked.length === 0) return [];
  if (picked.length > MAX_FILES_PER_PICK) throw userError(`Chỉ gửi tối đa ${MAX_FILES_PER_PICK} tệp mỗi lần.`);
  const written: string[] = [];
  const names: string[] = [];
  await warmMediaWorker(deps);
  try {
    for (const item of picked) {
      if (item.status !== "read" || item.file === null || item.size > MAX_STAGE_BYTES) throw userError(TOO_BIG);
      // The size the dialog reports is not trusted: the bytes decide.
      const bytes = await item.file.bytes();
      if (bytes.length > MAX_STAGE_BYTES) throw userError(TOO_BIG);
      if (bytes.length === 0) throw userError("Tệp trống.");
      written.push(await writeIncoming(dataDir, bytes, incomingExtensionOf(item.name), deps));
      names.push(item.name);
    }
  } catch (e) {
    for (const p of written) await discardIncoming(p, dataDir, deps);
    throw e;
  }
  return stageAndClean(conversation, written, dataDir, deps, names);
}

/** Splits `data:<mime>;base64,<payload>` into its mime and bytes, or `null` when `url` is not one. */
export function parseImageDataUrl(url: string): { mime: string; bytes: Uint8Array } | null {
  const m = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/u.exec(url);
  if (m === null) return null;
  return { mime: (m[1] ?? "").toLowerCase(), bytes: new Uint8Array(Buffer.from((m[2] ?? "").replace(/\s+/gu, ""), "base64")) };
}

const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Extensions for the usual non-image MIME types, used only when the name carries none. */
const FILE_MIME_EXT: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/plain": "txt",
  "text/csv": "csv",
  "video/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
};

const UNSUPPORTED_CLIPBOARD_IMAGE = "Chỉ dán được ảnh PNG, JPEG, WebP hoặc GIF.";
const NOT_LOCAL_FILE = "Chỉ dán hoặc thả được tệp có trên máy này.";
const NOT_REGULAR_FILE = "Chỉ gửi được tệp thường (không phải thư mục hoặc liên kết).";

/** One file the person pasted or dropped, read into memory. */
interface IncomingItem {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/** The part of a `File` this module reads. */
export interface PastedFileLike {
  name?: string;
  type?: string;
  size?: number;
  bytes(): Promise<Uint8Array>;
}

/** A file the shell would not read because it is over the paste/drop limit. */
export interface UnreadFileLike {
  name: string;
  type?: string;
  size: number;
}

/** The part of NSH's `PasteEvent` used here (`files`, `uris`, `tooLarge`). */
export interface PasteEventLike {
  files?: readonly PastedFileLike[];
  uris?: readonly string[];
  tooLarge?: readonly UnreadFileLike[];
}

/** The part of NSH's `onFileDrop` event used here. On the web `files` holds the contents; elsewhere `uris` is filled. */
export interface DropEventLike {
  uris?: readonly string[];
  files?: readonly { file: PastedFileLike | null; name: string; type?: string; size: number; status: string }[];
}

function tooLargeError(name: string, size: number): GapError {
  const label = name.trim() === "" ? "Tệp" : `Tệp "${name}"`;
  return userError(`${label} (${sizeLabel(size)}) lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.`);
}

/** The extension to write: from the bytes for an image, else from the name, else from the MIME type, else `bin`. */
function extensionFor(bytes: Uint8Array, name: string, type: string): string {
  const sniffed = sniffImageMime(bytes);
  const imageExt = sniffed === null ? undefined : IMAGE_MIME_EXT[sniffed];
  if (imageExt !== undefined) return imageExt;
  const byName = incomingExtensionOf(name);
  if (byName !== "bin") return byName;
  const clean = (type.split(";")[0] ?? "").trim().toLowerCase();
  return IMAGE_MIME_EXT[clean] ?? FILE_MIME_EXT[clean] ?? "bin";
}

/** A name safe to show and to hand the engine: no folders, no control characters, at most 120 characters. */
function displayNameOf(name: string, ext: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = (name.split(/[\\/]/u).pop() ?? "").replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 120);
  return flat === "" ? `tep-dan.${ext}` : flat;
}

/**
 * `file:///a/b%20c.png` -> `/a/b c.png`, `file:///C:/Users/a%20b/c.png` -> `C:/Users/a b/c.png`.
 * Refuses anything that is not a plain local file URL (non-localhost host, traversal, NUL, non-absolute).
 */
export function localPathOfUri(uri: unknown): string {
  if (typeof uri !== "string" || uri.includes("\0") || !/^file:\/\//iu.test(uri)) throw userError(NOT_LOCAL_FILE);
  let rest = uri.slice(7);
  const cut = rest.search(/[?#]/u);
  if (cut >= 0) rest = rest.slice(0, cut);
  if (!rest.startsWith("/")) {
    const slash = rest.indexOf("/");
    if (slash < 0 || rest.slice(0, slash).toLowerCase() !== "localhost") throw userError(NOT_LOCAL_FILE);
    rest = rest.slice(slash);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    throw userError(NOT_LOCAL_FILE);
  }
  if (decoded.includes("\0") || decoded.split(/[\\/]/u).includes("..")) throw userError(NOT_LOCAL_FILE);
  if (/^\/[A-Za-z]:\//u.test(decoded)) decoded = decoded.slice(1);
  if (!isCrossPlatformAbsolutePath(decoded)) throw userError(NOT_LOCAL_FILE);
  return decoded;
}

/** Reads one local file named by a `file://` URL: a regular file (no link, no folder), 1 byte to 8 MiB. */
async function readLocalUri(uri: unknown, deps: MediaDeps): Promise<IncomingItem> {
  const path = localPathOfUri(uri);
  const name = path.split(/[\\/]/u).pop() ?? "";
  try {
    const stat = await deps.fs.lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw userError(NOT_REGULAR_FILE);
    if (stat.size <= 0) throw userError("Tệp trống.");
    if (stat.size > MAX_STAGE_BYTES) throw tooLargeError(name, stat.size);
    const bytes = await deps.fs.readFile(path);
    return { name, type: "", bytes };
  } catch (e) {
    throw failure(e);
  }
}

async function readPastedFile(file: PastedFileLike): Promise<IncomingItem> {
  const size = typeof file.size === "number" ? file.size : 0;
  const name = typeof file.name === "string" ? file.name : "";
  if (size > MAX_STAGE_BYTES) throw tooLargeError(name, size);
  // The size the shell reports is not trusted: the bytes decide.
  const bytes = await file.bytes();
  return { name, type: typeof file.type === "string" ? file.type : "", bytes };
}

/** Writes every item into the incoming folder and stages them with the engine. All or nothing. */
async function stageItems(conversationId: number, items: IncomingItem[], dataDir: string, deps: MediaDeps): Promise<unknown> {
  if (items.length === 0) return [];
  if (items.length > MAX_FILES_PER_PICK) throw userError(`Chỉ gửi tối đa ${MAX_FILES_PER_PICK} tệp mỗi lần.`);
  const written: string[] = [];
  const names: string[] = [];
  await warmMediaWorker(deps);
  try {
    for (const item of items) {
      if (item.bytes.length === 0) throw userError("Tệp trống.");
      if (item.bytes.length > MAX_STAGE_BYTES) throw tooLargeError(item.name, item.bytes.length);
      const ext = extensionFor(item.bytes, item.name, item.type);
      written.push(await writeIncoming(dataDir, item.bytes, ext, deps));
      names.push(displayNameOf(item.name, ext));
    }
  } catch (e) {
    for (const p of written) await discardIncoming(p, dataDir, deps);
    throw e;
  }
  return stageAndClean(conversationId, written, dataDir, deps, names);
}

/**
 * Stages what Ctrl+V pasted into the composer (`PasteEvent`): files (image or any file), local `file://` URLs, and
 * refuses a file the shell skipped for size (`tooLarge`) with a sentence naming it. Resolves the staged attachments
 * the engine answers (`[]` when the event carried nothing to stage).
 */
export async function stagePastedFiles(conversationId: number, event: PasteEventLike, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  const tooLarge = event?.tooLarge ?? [];
  const first = tooLarge[0];
  if (first !== undefined) throw tooLargeError(first.name, first.size);
  const files = event?.files ?? [];
  const uris = event?.uris ?? [];
  if (files.length + uris.length > MAX_FILES_PER_PICK) throw userError(`Chỉ gửi tối đa ${MAX_FILES_PER_PICK} tệp mỗi lần.`);
  const items: IncomingItem[] = [];
  for (const file of files) items.push(await readPastedFile(file));
  for (const uri of uris) items.push(await readLocalUri(uri, deps));
  return stageItems(conversation, items, dataDir, deps);
}

/** Stages what was dropped on the composer (`onFileDrop`): contents on the web, `file://` URLs elsewhere. */
export async function stageDroppedFiles(conversationId: number, event: DropEventLike, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  const dropped = event?.files ?? [];
  const uris = event?.uris ?? [];
  if (dropped.length + (dropped.length === 0 ? uris.length : 0) > MAX_FILES_PER_PICK) throw userError(`Chỉ gửi tối đa ${MAX_FILES_PER_PICK} tệp mỗi lần.`);
  const items: IncomingItem[] = [];
  for (const d of dropped) {
    if (d.status === "tooLarge") throw tooLargeError(d.name, d.size);
    if (d.status !== "read" || d.file === null) throw userError(NOT_LOCAL_FILE);
    items.push(await readPastedFile({ name: d.file.name ?? d.name, type: d.file.type ?? d.type ?? "", size: d.file.size ?? d.size, bytes: () => d.file!.bytes() }));
  }
  if (dropped.length === 0) for (const uri of uris) items.push(await readLocalUri(uri, deps));
  return stageItems(conversation, items, dataDir, deps);
}

/** The first staged record of an engine answer (an array), or the answer itself, or `null`. */
function firstStaged(staged: unknown): unknown {
  return Array.isArray(staged) ? (staged[0] ?? null) : (staged ?? null);
}

/**
 * Reads the system clipboard's image, stages it and resolves the staged attachment the engine answers, or `null`
 * when the clipboard holds no image. A `data:` image (PNG, JPEG, WebP or GIF, told apart by its bytes) is written as
 * `<uuid>.<ext>`. When the shell hands no `data:` URL (an `nsh-blob://` URL on Linux, or nothing), the media worker
 * reads the clipboard itself (`conversationNetwork.stageClipboardImage`): the app never calls the network fetch API.
 */
export async function stageClipboardImageFromSystem(conversationId: number, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  const image = await deps.readClipboardImage();
  let bytes: Uint8Array | null = null;
  let declared = "";
  if (image !== null) {
    const parsed = parseImageDataUrl(image.url);
    if (parsed !== null) {
      bytes = parsed.bytes;
      declared = parsed.mime;
    } else if (image.url.startsWith("data:")) {
      throw userError("Ảnh trong bộ nhớ tạm không đọc được.");
    } else if (deps.fetchBytes !== undefined) {
      bytes = await deps.fetchBytes(image.url);
    }
  }
  if (bytes === null) {
    try {
      return firstStaged(await deps.engine.call("conversationNetwork.stageClipboardImage", { conversationId: conversation }));
    } catch (e) {
      // Nothing on the clipboard is not a failure: the screen says so.
      if (image === null && (e as { code?: unknown } | null)?.code === "not_found") return null;
      throw e;
    }
  }
  if (bytes.length > MAX_STAGE_BYTES) throw userError("Ảnh lớn hơn 8 MiB. Hãy dán ảnh nhỏ hơn.");
  if (bytes.length === 0) throw userError("Ảnh trống.");
  const mime = sniffImageMime(bytes) ?? declared;
  const ext = IMAGE_MIME_EXT[mime];
  if (ext === undefined) throw userError(UNSUPPORTED_CLIPBOARD_IMAGE);
  await warmMediaWorker(deps);
  const path = await writeIncoming(dataDir, bytes, ext, deps);
  return firstStaged(await stageAndClean(conversation, [path], dataDir, deps));
}

/** Removes a staged attachment (the engine deletes its copy and record). */
export async function discardStagedAttachment(stagedAttachmentId: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  if (typeof stagedAttachmentId !== "string" || stagedAttachmentId.trim() === "") throw new GapError("invalid_request", "staged attachment id must not be empty");
  return deps.engine.call("conversationNetwork.discardStagedAttachment", { stagedAttachmentId });
}

/** Downloads an attachment into the spool and resolves its record (with `localPath`). */
export async function downloadAttachment(
  attachmentId: number,
  deps: MediaDeps = realMediaDeps(),
  channel?: string | null,
): Promise<unknown> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) throw new GapError("invalid_request", "attachment id must be a positive integer");
  if (isWhatsappMediaChannel(channel)) {
    return downloadWhatsappMedia(attachmentId, deps);
  }
  if (isTelegramMediaChannel(channel)) {
    return downloadTelegramMedia(attachmentId, deps);
  }
  if (isEmailMediaChannel(channel) && (isDesktopDaemonManaged() || hasDesktopDaemonCallerOverride())) {
    return callDesktopDaemon("email", "conversationNetwork.downloadAttachment", { attachmentId });
  }
  return deps.engine.call("conversationNetwork.downloadAttachment", { attachmentId });
}

/**
 * RS #525: stages the file of an existing attachment (a message already in the inbox) for `conversationId`, so it can be
 * forwarded. The media worker downloads it first when it is only a link, hardlinks it into its own staging spool and
 * keeps the original; no bytes pass through this process. Resolves the staged attachment (`stagedAttachmentId`...).
 */
export async function stageFromAttachment(conversationId: number, attachmentId: number, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) throw new GapError("invalid_request", "attachment id must be a positive integer");
  return firstStaged(await deps.engine.call("conversationNetwork.stageFromAttachment", { conversationId: conversation, attachmentId }));
}

/** RS #499 (M4): true when `channel` identifies Telegram (`"telegram"` or `"tg"`). */
export function isTelegramMediaChannel(channel: string | null | undefined): boolean {
  const ch = (channel ?? "").trim().toLowerCase();
  return ch === "telegram" || ch === "tg";
}

/** RS #571: true when `channel` identifies Email (`"email"` or `"mail"`). */
export function isEmailMediaChannel(channel: string | null | undefined): boolean {
  const ch = (channel ?? "").trim().toLowerCase();
  return ch === "email" || ch === "mail";
}

/** RS #554: true when `channel` identifies WhatsApp (`"whatsapp"` or `"wa"`). */
export function isWhatsappMediaChannel(channel: string | null | undefined): boolean {
  const ch = (channel ?? "").trim().toLowerCase();
  return ch === "whatsapp" || ch === "wa";
}

/** RS #553: max Telegram video size (500 MiB) allowed for full local download when saving/opening externally from stream mode. */
export const TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES = 500 * 1024 * 1024;

const TELEGRAM_STREAM_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/tg-stream\/[0-9a-f]{64}\/\d+\.[a-z0-9]{1,8}$/u;

/**
 * RS #553: strictly validates a loopback HTTP Range stream URL emitted by `rsale-tg-worker` (`telegram.streamMedia`).
 * Accepts ONLY `http://127.0.0.1:<port>/tg-stream/<64-lower-hex>/<digits>.<1..8-lower-alnum>` with `1 <= port <= 65535`
 * (no leading zero, no `..`, `@`, `%`, `?`, `#`, or `\\`). Any deviation returns `null`.
 */
export function validateTelegramStreamUrl(url: string): string | null {
  if (typeof url !== "string" || url === "") return null;
  if (
    url.includes("..") ||
    url.includes("@") ||
    url.includes("%") ||
    url.includes("?") ||
    url.includes("#") ||
    url.includes("\\")
  ) {
    return null;
  }
  const m = TELEGRAM_STREAM_URL_RE.exec(url);
  if (m === null) return null;
  const portStr = m[1] ?? "";
  if (portStr === "" || portStr.startsWith("0")) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return url;
}

const UNSUPPORTED_STREAM_OP_RE = /(?:unknown\s+op|unsupported(?:\s+op)?|unhandled\s+(?:engine\s+)?op|not\s+implemented|op\s+not\s+supported)/iu;

/** True when an older `rsale-tg-worker` (or test rig) does not yet implement `telegram.streamMedia`. */
function isUnsupportedTelegramStreamOpError(e: unknown): boolean {
  if (e === null || typeof e !== "object") return false;
  const err = e as { code?: unknown; message?: unknown; userMessage?: unknown };
  if (err.userMessage === true) return false;
  if (err.code === -104 || err.code === "unsupported_op") return true;
  if (typeof err.message === "string" && UNSUPPORTED_STREAM_OP_RE.test(err.message)) return true;
  return false;
}

/** RS #499 (M4): reply from `rsale-tg-worker` `telegram.downloadMedia` (written into `<dataDir>/attachments-spool`). */
export interface TelegramMediaRecord {
  attachmentId: number;
  localPath: string;
  mimeType: string | null;
  fileName: string | null;
  sizeBytes: number;
}

/**
 * RS #499 (M4) / #543: downloads a Telegram attachment via `rsale-tg-worker` (`telegram.downloadMedia`) directly into
 * `<dataDir>/attachments-spool/tg_att_<id>.<ext>` (or `tg_thumb_<id>.<jpg|webp>` when `variant === "thumb"`).
 * 0 media bytes enter QuickJS; only the path comes back and is validated with `resolveContainedFile` inside
 * `<dataDir>/attachments-spool`.
 */
export async function downloadTelegramMedia(
  attachmentId: number,
  deps: MediaDeps = realMediaDeps(),
  variant?: "full" | "thumb",
): Promise<TelegramMediaRecord> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  const args: Record<string, unknown> = variant === "thumb" ? { attachmentId, variant: "thumb" } : { attachmentId };
  const raw = await (deps.tgEngine ?? deps.engine).call("telegram.downloadMedia", args);
  const r = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof r.localPath !== "string" || r.localPath === "") {
    throw new GapError("not_found", "Tệp Telegram chưa có bản tải về.", true);
  }
  return {
    attachmentId: typeof r.attachmentId === "number" ? r.attachmentId : attachmentId,
    localPath: r.localPath,
    mimeType: typeof r.mimeType === "string" && r.mimeType.trim() !== "" ? r.mimeType : null,
    fileName: typeof r.fileName === "string" && r.fileName.trim() !== "" ? r.fileName : null,
    sizeBytes: typeof r.sizeBytes === "number" ? r.sizeBytes : 0,
  };
}

/** RS #529: the op's answer: the decrypted file inside the spool. */
export interface WhatsappMediaRecord {
  localPath: string;
  mimeType: string | null;
  sizeBytes: number;
}

const WA_MEDIA_ERR = /^wa_media:([a-z_]+):\s*([\s\S]*)$/u;

/** Vietnamese fallback per worker code, used when the worker's own message is empty. */
const WA_MEDIA_FALLBACK: Readonly<Record<string, string>> = {
  no_key: "Tệp này thiếu khoá giải mã (media_key) nên RSale không giải mã được. Hãy mở trên điện thoại.",
  expired: "Liên kết tải của tệp đã hết hạn. Hãy mở video trên điện thoại hoặc nhờ người gửi gửi lại.",
};

/**
 * RS #529: turns the WhatsApp worker's failure (`wa_media:<code>: <Vietnamese message>`) into a `GapError` whose `code` is
 * the worker's code and whose message is safe to show. Anything else (worker down, timeout) becomes `wa_media_failed`.
 */
export function whatsappMediaError(e: unknown): GapError {
  if (e instanceof GapError) return e;
  const raw = (e as { message?: unknown } | null)?.message;
  const text = typeof raw === "string" ? raw : "";
  const m = WA_MEDIA_ERR.exec(text);
  if (m !== null) {
    const code = m[1] ?? "failed";
    const msg = (m[2] ?? "").trim();
    return new GapError(code, msg !== "" ? msg : (WA_MEDIA_FALLBACK[code] ?? "Không tải được video WhatsApp."), true);
  }
  return new GapError("wa_media_failed", "Không tải được video WhatsApp. Hãy thử lại sau.", true);
}

/**
 * RS #529: downloads and decrypts an incoming WhatsApp media message (`conversationNetwork.downloadWhatsappMedia`).
 * The WhatsApp worker reads `media_key` / `directPath` from its own database (the app never sees the key), downloads the
 * encrypted blob from the WhatsApp CDN, checks sha256 + MAC, decrypts and writes the plain file (0600) into
 * `<dataDir>/attachments-spool`. 0 media bytes enter QuickJS; only the path comes back.
 */
export async function downloadWhatsappMedia(attachmentId: number, deps: MediaDeps = realMediaDeps()): Promise<WhatsappMediaRecord> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) throw new GapError("invalid_request", "attachment id must be a positive integer");
  let raw: unknown;
  try {
    raw = await (deps.waEngine ?? deps.engine).call("conversationNetwork.downloadWhatsappMedia", { attachmentId });
  } catch (e) {
    throw whatsappMediaError(e);
  }
  const r = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof r.localPath !== "string" || r.localPath === "") throw new GapError("not_found", "Video chưa có bản tải về để phát.", true);
  return {
    localPath: r.localPath,
    mimeType: typeof r.mimeType === "string" && r.mimeType.trim() !== "" ? r.mimeType : null,
    sizeBytes: typeof r.sizeBytes === "number" ? r.sizeBytes : 0,
  };
}

/** What an image read answers: the `{ dataUrl, mimeType }` the composer thumbnail takes. */
export interface ImageDataUrl {
  dataUrl: string;
  mimeType: string;
  localPath: string;
  sizeBytes: number;
}

const IMAGE_MAGIC: { mime: string; test(b: Uint8Array): boolean }[] = [
  { mime: "image/png", test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/jpeg", test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", test: (b) => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 },
  { mime: "image/webp", test: (b) => b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 },
];

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  avif: "image/avif",
  webm: "video/webm",
};

const VALID_BITMAP_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/u;

/** EBML header signature (`1A 45 DF A3`) used by WebM video stickers (RS #543). */
function sniffWebmMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
}

/**
 * Lightweight MIME inference for validated local spool files served via `file://` (without reading bytes into JS).
 * Rejects explicit non-image extensions (`.txt`, `.pdf`, `.exe`, `.sh`, `.html`, `.svg`, ...) and non-image MIME types;
 * accepts known raster image extensions, Telegram `.webm` (`video/webm`) video stickers (RS #543), and opaque spool
 * names (`.dat` or extensionless, defaulting to `image/jpeg`).
 */
export function inferSpoolImageMime(localPath: string, knownMimeType?: string | null): string | null {
  const slash = Math.max(localPath.lastIndexOf("/"), localPath.lastIndexOf("\\"));
  const base = localPath.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).trim().toLowerCase() : "";

  const extMime = ext !== "" ? IMAGE_EXT_MIME[ext] : undefined;
  const isOpaqueSpoolExt = ext === "" || ext === "dat";
  if (extMime === undefined && !isOpaqueSpoolExt) {
    return null;
  }

  if (typeof knownMimeType === "string") {
    const clean = (knownMimeType.split(";")[0] ?? "").trim().toLowerCase();
    if (clean !== "" && clean !== "application/octet-stream") {
      if (clean === "video/webm") {
        return ext === "webm" || isOpaqueSpoolExt ? "video/webm" : null;
      }
      if (clean === "image/svg+xml" || clean.includes("svg") || !VALID_BITMAP_IMAGE_MIME.test(clean)) {
        return null;
      }
      return clean === "image/jpg" ? "image/jpeg" : clean;
    }
  }

  return extMime ?? "image/jpeg";
}

/** The image type the bytes say they are (not the name, not the engine's word), or `null`. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  return IMAGE_MAGIC.find((m) => m.test(bytes))?.mime ?? null;
}

/** Revokes a `blob:` URL created via `URL.createObjectURL`. Safe no-op for non-`blob:` URLs or unsupported runtimes. */
export function revokeMediaUrl(url: string | null | undefined): void {
  if (typeof url !== "string" || !url.startsWith("blob:")) return;
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Best-effort cleanup; revoking an already-revoked URL is non-fatal.
  }
}

/**
 * Converts a `data:image/...;base64,...` URI into an NSH native `blob:` URL when `Blob` and `URL.createObjectURL`
 * are available, keeping image bytes out of multi-MB QuickJS heap strings. Returns `null` when unavailable or invalid.
 */
export function dataUrlToBlobUrl(dataUrl: string): string | null {
  if (typeof Blob !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  const parsed = parseImageDataUrl(dataUrl);
  if (parsed === null) return null;
  try {
    return URL.createObjectURL(new Blob([parsed.bytes], { type: parsed.mime }));
  } catch {
    return null;
  }
}

export interface ResolvedMediaLruState<T extends { dataUrl: string }> {
  entries: Record<number, T>;
  /** Attachment IDs ordered from least-recently-used (index 0) to most-recently-used (last). */
  order: number[];
}

export function createResolvedMediaLru<T extends { dataUrl: string }>(): ResolvedMediaLruState<T> {
  return { entries: {}, order: [] };
}

/** Marks `id` as most-recently-used if already cached; returns the same state object if absent or already MRU. */
export function touchResolvedMedia<T extends { dataUrl: string }>(
  state: ResolvedMediaLruState<T>,
  id: number,
): ResolvedMediaLruState<T> {
  if (!(id in state.entries)) return state;
  if (state.order[state.order.length - 1] === id) return state;
  const nextOrder = state.order.filter((k) => k !== id);
  nextOrder.push(id);
  return { entries: state.entries, order: nextOrder };
}

/**
 * Inserts or updates `id` as most-recently-used and evicts least-recently-used entries beyond `maxEntries`.
 * Returns `{ state, evicted }` so callers can revoke any evicted/replaced `blob:` URLs immediately.
 */
export function putResolvedMedia<T extends { dataUrl: string }>(
  state: ResolvedMediaLruState<T>,
  id: number,
  payload: T,
  maxEntries = MAX_RESOLVED_MEDIA,
): { state: ResolvedMediaLruState<T>; evicted: Array<{ id: number; payload: T }> } {
  const cap = Math.max(1, Math.floor(maxEntries));
  const nextEntries: Record<number, T> = { ...state.entries };
  const evicted: Array<{ id: number; payload: T }> = [];
  const prev = nextEntries[id];
  if (prev && prev.dataUrl !== payload.dataUrl) {
    evicted.push({ id, payload: prev });
  }
  nextEntries[id] = payload;
  const nextOrder = state.order.filter((k) => k !== id);
  nextOrder.push(id);
  while (nextOrder.length > cap) {
    const oldestId = nextOrder.shift();
    if (oldestId === undefined) break;
    const oldPayload = nextEntries[oldestId];
    delete nextEntries[oldestId];
    if (oldPayload) {
      evicted.push({ id: oldestId, payload: oldPayload });
    }
  }
  return { state: { entries: nextEntries, order: nextOrder }, evicted };
}

/** Empties the LRU cache and returns every evicted entry so callers can revoke `blob:` URLs. */
export function clearResolvedMedia<T extends { dataUrl: string }>(
  state: ResolvedMediaLruState<T>,
): { state: ResolvedMediaLruState<T>; evicted: Array<{ id: number; payload: T }> } {
  const evicted: Array<{ id: number; payload: T }> = [];
  for (const id of state.order) {
    const payload = state.entries[id];
    if (payload) evicted.push({ id, payload });
  }
  return { state: createResolvedMediaLru<T>(), evicted };
}

export interface MediaLoadControllerOptions<T extends { dataUrl: string }> {
  fetchMedia: (attachmentId: number, localPath?: string | null, mimeType?: string | null) => Promise<T | null>;
  onResolvedChange: (entries: Record<number, T>) => void;
  onFailedChange: (failedIds: Set<number>) => void;
  maxEntries?: number;
  toBlobUrl?: (dataUrl: string) => string | null;
  revokeUrl?: (url: string | null | undefined) => void;
}

export interface MediaLoadController<T extends { dataUrl: string }> {
  ensure: (attachmentId: number, localPath?: string | null, mimeType?: string | null) => void;
  retry: (attachmentId: number, localPath?: string | null, mimeType?: string | null) => void;
  touch: (attachmentId: number) => void;
  clear: () => void;
  get: (attachmentId: number) => T | undefined;
  entries: () => Record<number, T>;
  size: () => number;
  epoch: () => number;
  inFlightSize: () => number;
}

/**
 * Stateful LRU-bounded media loader with epoch-fenced async cancellation (`RS-V4 #391`).
 * Used by `ConversationScreen` so thread switches (`choose`) and unmount (`cleanup`) immediately clear
 * `resolvedMedia`, `mediaFailedIds`, and `inFlight`, revoke all owned `blob:` URLs, and discard & revoke
 * any late-resolving promises from an older `mediaEpoch`.
 */
export function createMediaLoadController<T extends { dataUrl: string }>(
  opts: MediaLoadControllerOptions<T>,
): MediaLoadController<T> {
  const maxEntries = opts.maxEntries ?? MAX_RESOLVED_MEDIA;
  const convertToBlob = opts.toBlobUrl ?? dataUrlToBlobUrl;
  const revoke = opts.revokeUrl ?? revokeMediaUrl;

  let lru = createResolvedMediaLru<T>();
  let failed = new Set<number>();
  let currentEpoch = 0;
  const inFlight = new Set<number>();

  const markFailed = (id: number) => {
    if (failed.has(id)) return;
    failed = new Set(failed);
    failed.add(id);
    opts.onFailedChange(failed);
  };

  const clearFailed = (id: number) => {
    if (!failed.has(id)) return;
    failed = new Set(failed);
    failed.delete(id);
    opts.onFailedChange(failed);
  };

  const touch = (attachmentId: number) => {
    if (attachmentId <= 0) return;
    const touched = touchResolvedMedia(lru, attachmentId);
    if (touched !== lru) lru = touched;
  };

  const ensure = (attachmentId: number, localPath?: string | null, mimeType?: string | null) => {
    if (attachmentId <= 0) return;
    if (lru.entries[attachmentId]) {
      touch(attachmentId);
      return;
    }
    if (inFlight.has(attachmentId)) return;
    const mine = currentEpoch;
    inFlight.add(attachmentId);
    void opts
      .fetchMedia(attachmentId, localPath, mimeType)
      .then((res) => {
        if (mine !== currentEpoch) {
          revoke(res?.dataUrl);
          return;
        }
        if (res && typeof res.dataUrl === "string" && res.dataUrl !== "") {
          const blobUrl = res.dataUrl.startsWith("data:image/") ? convertToBlob(res.dataUrl) : null;
          const payload: T = blobUrl ? { ...res, dataUrl: blobUrl } : res;
          const { state, evicted } = putResolvedMedia(lru, attachmentId, payload, maxEntries);
          lru = state;
          opts.onResolvedChange(state.entries);
          for (const ev of evicted) {
            revoke(ev.payload.dataUrl);
          }
          clearFailed(attachmentId);
        } else {
          markFailed(attachmentId);
        }
      })
      .catch(() => {
        if (mine !== currentEpoch) return;
        markFailed(attachmentId);
      })
      .finally(() => {
        if (mine === currentEpoch) {
          inFlight.delete(attachmentId);
        }
      });
  };

  const retry = (attachmentId: number, localPath?: string | null, mimeType?: string | null) => {
    clearFailed(attachmentId);
    ensure(attachmentId, localPath, mimeType);
  };

  const clear = () => {
    currentEpoch += 1;
    inFlight.clear();
    const { state, evicted } = clearResolvedMedia(lru);
    lru = state;
    opts.onResolvedChange(state.entries);
    if (failed.size > 0) {
      failed = new Set();
      opts.onFailedChange(failed);
    } else {
      opts.onFailedChange(new Set());
    }
    for (const ev of evicted) {
      revoke(ev.payload.dataUrl);
    }
  };

  return {
    ensure,
    retry,
    touch,
    clear,
    get: (id) => lru.entries[id],
    entries: () => lru.entries,
    size: () => lru.order.length,
    epoch: () => currentEpoch,
    inFlightSize: () => inFlight.size,
  };
}

/**
 * Reads one file under `root` (contained, no symlink, regular, within `limit`) and builds a `file://`, `blob:`, or `data:` URL.
 * When `allowBlob` (non-QR spool path) and `deps.preferFileUrl === true`, returns `pathToFileURL(path).href` directly
 * without calling `deps.fs.readFile(path)` so QuickJS allocates 0 image bytes (`RS-V4 #399`).
 *
 * Security invariant (`RS-V4 #399 B2`): NSH 0.8 `fs/promises` does not expose `open`/partial-read, so the `file://`
 * fast-path validates path containment, symlink absence, regular-file status, size cap, and raster MIME/extension
 * allowlist with 0 bytes read in JS. The returned `file://` `dataUrl` MUST ONLY be passed to NSH `<Image src>`
 * (which decodes/downsamples natively off-thread and emits `onError` on any non-image payload), never to
 * `openExternalUrl` or `<Link>`.
 */
async function readImageUnder(
  localPath: string,
  root: string,
  limit: number,
  deps: MediaDeps,
  allowBlob = false,
  knownMimeType?: string | null,
): Promise<ImageDataUrl> {
  const path = await resolveContainedFile(localPath, root, deps.fs);
  let stat: MediaFsStat;
  try {
    stat = await deps.fs.lstat(path);
  } catch (e) {
    throw failure(e);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new GapError("invalid_request", "attachment path must point to a regular file");
  }
  if (stat.size > limit) throw new GapError("invalid_request", "Ảnh quá lớn để hiển thị.");

  if (allowBlob && deps.preferFileUrl === true && stat.inMemoryFake !== true) {
    if (stat.size <= 0) throw new GapError("invalid_request", "Tệp trống.");
    const mime = inferSpoolImageMime(path, knownMimeType);
    if (mime === null) throw new GapError("invalid_request", "Tệp không phải ảnh được hỗ trợ.");
    return { dataUrl: toFileUrl(path), mimeType: mime, localPath: path, sizeBytes: stat.size };
  }

  let bytes: Uint8Array;
  try {
    bytes = await deps.fs.readFile(path);
  } catch (e) {
    throw failure(e);
  }
  if (bytes.length > limit) throw new GapError("invalid_request", "Ảnh quá lớn để hiển thị.");
  const mime = sniffImageMime(bytes) ?? (allowBlob && sniffWebmMagic(bytes) ? "video/webm" : null);
  if (mime === null) throw new GapError("invalid_request", "Tệp không phải ảnh được hỗ trợ.");
  if (
    allowBlob &&
    deps.preferBlobUrl === true &&
    typeof Blob === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    return { dataUrl: blobUrl, mimeType: mime, localPath: path, sizeBytes: bytes.length };
  }
  return { dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`, mimeType: mime, localPath: path, sizeBytes: bytes.length };
}

/**
 * `attachmentMediaDataUrl`: resolves attachment `id` as a `file://`, `blob:`, or `data:` URL.
 * When `knownLocalPath` already points to a valid regular file inside `attachments-spool`, resolves it directly
 * without calling `downloadAttachment` (avoids spawning `rsale-media-worker`).
 */
export async function attachmentMediaDataUrl(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  knownLocalPath?: string | null,
  knownMimeType?: string | null,
  channel?: string | null,
): Promise<ImageDataUrl> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  const root = spoolDir(dataDir);
  if (typeof knownLocalPath === "string" && knownLocalPath.trim() !== "") {
    try {
      return await readImageUnder(resolveSpoolPath(knownLocalPath.trim(), dataDir), root, MAX_DATA_URL_BYTES, deps, true, knownMimeType);
    } catch (e) {
      if (e instanceof GapError && e.code === DATA_FOLDER_DENIED) throw e;
    }
  }
  const record = (isWhatsappMediaChannel(channel)
    ? await downloadWhatsappMedia(attachmentId, deps)
    : isTelegramMediaChannel(channel)
      ? await downloadTelegramMedia(attachmentId, deps)
      : await downloadAttachment(attachmentId, deps)) as { localPath?: unknown; mimeType?: unknown } | null;
  const localPath = record?.localPath;
  if (typeof localPath !== "string" || localPath === "") throw new GapError("not_found", "attachment has no local media payload available");
  const effectiveMime =
    typeof record?.mimeType === "string" && record.mimeType.trim() !== ""
      ? record.mimeType
      : knownMimeType;
  return readImageUnder(resolveSpoolPath(localPath, dataDir), root, MAX_DATA_URL_BYTES, deps, true, effectiveMime);
}

/** RS #526: what `attachmentVideoFile` answers: a validated `file://` URL of the video in the spool. */
export interface VideoFile {
  /** `file://<dataDir>/attachments-spool/<name>`: only ever handed to `<Video src>` (0 video bytes enter QuickJS). */
  fileUrl: string;
  localPath: string;
  mimeType: string | null;
  sizeBytes: number;
}

/**
 * RS #526: resolves attachment `attachmentId` to a playable `file://` URL (RS #529: `whatsapp` routes an incoming E2E
 * WhatsApp video through `downloadWhatsappMedia`). A known `localPath` already inside
 * `attachments-spool` is used as is; otherwise the media worker downloads it (`conversationNetwork.downloadAttachment`:
 * HTTP(S) only, SSRF-blocked, 0600 file in the spool) and the answer's `localPath` is validated the same way (no
 * traversal, no symlink, a regular non-empty file). The video bytes never pass through JS: only `lstat` runs here.
 * Throws a `GapError` whose message is Vietnamese and safe to show.
 */
export async function attachmentVideoFile(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  knownLocalPath?: string | null,
  /** RS #529: true for an incoming WhatsApp video (end-to-end encrypted): the WhatsApp worker downloads AND decrypts it. */
  whatsapp = false,
  /** RS #499 (M4): true for a Telegram video: `rsale-tg-worker` downloads it directly into `attachments-spool`. */
  telegram = false,
): Promise<VideoFile> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  const root = spoolDir(dataDir);
  const inspect = async (candidate: string, mimeType: string | null): Promise<VideoFile> => {
    const path = await resolveContainedFile(resolveSpoolPath(candidate, dataDir), root, deps.fs);
    let stat: MediaFsStat;
    try {
      stat = await deps.fs.lstat(path);
    } catch (e) {
      throw failure(e);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new GapError("invalid_request", "attachment path must point to a regular file");
    if (stat.size <= 0) throw new GapError("invalid_request", "Tệp video trống.");
    return { fileUrl: toFileUrl(path), localPath: path, mimeType, sizeBytes: stat.size };
  };
  if (typeof knownLocalPath === "string" && knownLocalPath.trim() !== "") {
    try {
      return await inspect(knownLocalPath.trim(), null);
    } catch (e) {
      if (e instanceof GapError && e.code === DATA_FOLDER_DENIED) throw e;
      // A path outside the spool (or gone): fall through to the worker.
    }
  }
  const record = (whatsapp
    ? await downloadWhatsappMedia(attachmentId, deps)
    : telegram
      ? await downloadTelegramMedia(attachmentId, deps)
      : await downloadAttachment(attachmentId, deps)) as { localPath?: unknown; mimeType?: unknown } | null;
  const localPath = record?.localPath;
  if (typeof localPath !== "string" || localPath === "") {
    throw new GapError("not_found", "Video chưa có bản tải về để phát.");
  }
  const mime = typeof record?.mimeType === "string" && record.mimeType.trim() !== "" ? record.mimeType : null;
  return inspect(localPath, mime);
}

/** RS #553: resolved Telegram video source — either a validated spool `file://` copy or a loopback HTTP Range stream. */
export interface TelegramVideoSource {
  /** Validated `file://<dataDir>/attachments-spool/...` or `http://127.0.0.1:<port>/tg-stream/<64hex>/<id>.<ext>`. */
  fileUrl: string;
  /** Validated spool path when `isStream === false`, or `null` in streaming mode. */
  localPath: string | null;
  isStream: boolean;
  mimeType: string | null;
  fileName: string | null;
  sizeBytes: number;
}

/**
 * RS #553: resolves a Telegram video (up to 2 GiB) for `VideoViewerModal`:
 *  1. If `knownLocalPath` is already a valid regular file inside `attachments-spool`, returns `file://...` with 0 RPC.
 *  2. Calls `telegram.streamMedia({ attachmentId })` (30 s timeout):
 *     - `mode: "file"` -> validates containment via `resolveContainedFile` + `lstat` -> returns `file://...` (`isStream: false`).
 *     - `mode: "stream"` -> strictly validates `streamUrl` via `validateTelegramStreamUrl` (hard-rejects any malformed/off-origin URL!) -> returns `{ fileUrl: streamUrl, localPath: null, isStream: true }`.
 *  3. If an older worker reports unsupported op (`-104` / `unsupported` / `unknown op`) or returns `null`/`undefined`,
 *     automatically falls back to `downloadTelegramMedia` for 100% backward compatibility.
 *  4. Preserves Vietnamese `CoreError` (`userMessage: true`) errors intact for display in `VideoViewerModal`.
 */
export async function streamTelegramVideo(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  knownLocalPath?: string | null,
): Promise<TelegramVideoSource> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  const root = spoolDir(dataDir);
  const inspect = async (
    candidate: string,
    mimeType: string | null,
    fileName: string | null,
  ): Promise<TelegramVideoSource> => {
    const path = await resolveContainedFile(resolveSpoolPath(candidate, dataDir), root, deps.fs);
    let stat: MediaFsStat;
    try {
      stat = await deps.fs.lstat(path);
    } catch (e) {
      throw failure(e);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new GapError("invalid_request", "attachment path must point to a regular file");
    }
    if (stat.size <= 0) throw new GapError("invalid_request", "Tệp video trống.", true);
    return {
      fileUrl: toFileUrl(path),
      localPath: path,
      isStream: false,
      mimeType,
      fileName,
      sizeBytes: stat.size,
    };
  };

  if (typeof knownLocalPath === "string" && knownLocalPath.trim() !== "") {
    try {
      return await inspect(knownLocalPath.trim(), null, null);
    } catch (e) {
      if (e instanceof GapError && e.code === DATA_FOLDER_DENIED) throw e;
    }
  }

  let raw: unknown;
  let fallback = false;
  try {
    raw = await (deps.tgEngine ?? deps.engine).call(
      "telegram.streamMedia",
      { attachmentId },
      { timeoutMs: TELEGRAM_STREAM_CALL_TIMEOUT_MS },
    );
  } catch (e) {
    if (isUnsupportedTelegramStreamOpError(e)) {
      fallback = true;
    } else {
      throw e;
    }
  }

  if (!fallback && (raw === null || raw === undefined)) {
    fallback = true;
  }

  if (fallback) {
    const rec = await downloadTelegramMedia(attachmentId, deps);
    return inspect(rec.localPath, rec.mimeType, rec.fileName);
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new GapError("invalid_request", "Phản hồi phát trực tuyến video Telegram không hợp lệ.", true);
  }
  const r = raw as Record<string, unknown>;
  const mimeType = typeof r.mimeType === "string" && r.mimeType.trim() !== "" ? r.mimeType : null;
  const fileName = typeof r.fileName === "string" && r.fileName.trim() !== "" ? r.fileName : null;
  const sizeBytes = typeof r.sizeBytes === "number" && Number.isFinite(r.sizeBytes) && r.sizeBytes > 0 ? r.sizeBytes : 0;

  if (r.mode === "file") {
    if (typeof r.localPath !== "string" || r.localPath === "") {
      throw new GapError("not_found", "Video chưa có bản tải về để phát.", true);
    }
    return inspect(r.localPath, mimeType, fileName);
  }
  if (r.mode === "stream") {
    const streamUrl = typeof r.streamUrl === "string" ? validateTelegramStreamUrl(r.streamUrl) : null;
    if (streamUrl === null) {
      throw new GapError("invalid_request", "Liên kết phát trực tuyến video Telegram không hợp lệ.", true);
    }
    return {
      fileUrl: streamUrl,
      localPath: null,
      isStream: true,
      mimeType,
      fileName,
      sizeBytes,
    };
  }
  throw new GapError("invalid_request", "Phản hồi phát trực tuyến video Telegram không hợp lệ.", true);
}

/** RS #454: what `attachmentThumbnail` answers: the validated `file://` URL of a <=320px thumbnail and its size. */
export interface ThumbnailImage {
  /** `file://<dataDir>/thumbs/<sha256>_<edge>.jpg|png`. Named `dataUrl` so the LRU controller can hold it. */
  dataUrl: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  cached: boolean;
}

export interface ThumbnailOptions {
  /** A `file://`/path the worker can read when the attachment row has no spool copy yet. */
  localPath?: string | null;
  /** The remote original, when the worker has to download it first. */
  url?: string | null;
  /** Longest edge, 16..320 (default 320). */
  maxEdge?: number;
  /** RS #543: channel hint (`"telegram"` routes thumbnail fetches to `telegram.downloadMedia({ variant: "thumb" })`). */
  channel?: string | null;
}

/**
 * RS #543: asks `rsale-tg-worker` (`telegram.downloadMedia({ attachmentId, variant: "thumb" })`) for the lightweight
 * MTProto thumbnail (`tg_thumb_<id>.<jpg|webp>`) written directly into `<dataDir>/attachments-spool` and returns it as
 * a validated `file://` URL (0 image bytes enter QuickJS on desktop). Any worker failure, unsupported old worker, or
 * thumb-less media returns `null` so bubbles fall back cleanly.
 */
export async function telegramAttachmentThumbnail(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
): Promise<ThumbnailImage | null> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  let record: TelegramMediaRecord;
  try {
    record = await downloadTelegramMedia(attachmentId, deps, "thumb");
  } catch {
    return null;
  }
  let img: ImageDataUrl | null = null;
  try {
    img = await readImageUnder(record.localPath, thumbsDir(dataDir), MAX_DATA_URL_BYTES, deps, true, record.mimeType);
  } catch {
    try {
      img = await readImageUnder(resolveSpoolPath(record.localPath, dataDir), spoolDir(dataDir), MAX_DATA_URL_BYTES, deps, true, record.mimeType);
    } catch {
      return null;
    }
  }
  if (!img.mimeType.startsWith("image/")) return null;
  return {
    dataUrl: img.dataUrl,
    mimeType: img.mimeType,
    width: 0,
    height: 0,
    bytes: img.sizeBytes,
    cached: true,
  };
}

/**
 * RS #454 / #543: asks the media worker (`conversationNetwork.attachmentThumbnail`) for a <=320px thumbnail of
 * attachment `attachmentId` and returns it as a validated `file://` URL. For Telegram attachments (`opts.channel`),
 * asks `rsale-tg-worker` for `variant: "thumb"` first (covers videos, `.webm`/`.tgs` stickers, and photos without a
 * local copy), falling back to `conversationNetwork.attachmentThumbnail` only when a local raster file is present.
 * Any worker, stub or contract failure answers `null`, so the screens fall back cleanly.
 */
export async function attachmentThumbnail(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  opts: ThumbnailOptions = {},
): Promise<ThumbnailImage | null> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  if (isWhatsappMediaChannel(opts.channel)) {
    // RS #554: un-decrypted WhatsApp media (`*.whatsapp.net`) is E2E ciphertext and must never be sent to rsale-media-worker.
    const lp = typeof opts.localPath === "string" ? opts.localPath.trim() : "";
    if (lp === "") return null;
  }
  if (isTelegramMediaChannel(opts.channel)) {
    const tgThumb = await telegramAttachmentThumbnail(attachmentId, dataDir, deps);
    if (tgThumb !== null) return tgThumb;
    const lp = typeof opts.localPath === "string" ? opts.localPath.trim() : "";
    if (lp === "") return null;
    const inferred = inferSpoolImageMime(lp);
    if (inferred === null || !inferred.startsWith("image/")) return null;
  }
  const edge =
    typeof opts.maxEdge === "number" && Number.isFinite(opts.maxEdge)
      ? Math.min(THUMB_MAX_EDGE, Math.max(16, Math.floor(opts.maxEdge)))
      : THUMB_MAX_EDGE;
  const args: Record<string, unknown> = { attachmentId, maxEdge: edge };
  if (typeof opts.localPath === "string" && opts.localPath.trim() !== "") args.localPath = resolveSpoolPath(opts.localPath.trim(), dataDir);
  if (typeof opts.url === "string" && opts.url.trim() !== "") args.url = opts.url.trim();
  let raw: unknown;
  try {
    raw = await deps.engine.call("conversationNetwork.attachmentThumbnail", args);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const thumbPath = r.thumbPath;
  if (typeof thumbPath !== "string" || thumbPath === "" || !isCrossPlatformAbsolutePath(thumbPath)) return null;
  if (thumbPath.split(/[/\\]/u).includes("..")) return null;
  const root = thumbsDir(dataDir);
  const parts = splitParentAndBase(thumbPath);
  if (parts === null || !sameNormalizedPath(parts.parent, root) || !THUMB_NAME.test(parts.base)) return null;
  let safe: string;
  try {
    safe = await resolveContainedFile(thumbPath, root, deps.fs);
  } catch {
    return null;
  }
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    dataUrl: toFileUrl(safe),
    mimeType: typeof r.mimeType === "string" && r.mimeType !== "" ? r.mimeType : safe.endsWith(".png") ? "image/png" : "image/jpeg",
    width: num(r.width),
    height: num(r.height),
    bytes: num(r.bytes),
    cached: r.cached === true,
  };
}

/** RS #454: `attachmentThumbnail` reduced to the `file://` URL (or `null`). */
export async function attachmentThumbnailUrl(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  opts: ThumbnailOptions = {},
): Promise<string | null> {
  return (await attachmentThumbnail(attachmentId, dataDir, deps, opts))?.dataUrl ?? null;
}

/**
 * RS #454: the thumbnail LRU of one screen: `MAX_RESOLVED_THUMBS` entries, epoch-fenced (a conversation switch calls
 * `clear()` and a late answer from the old conversation is dropped), a `null`/failed answer is reported through
 * `onFailedChange` so the bubble falls back to the old path instead of waiting forever.
 */
export function createThumbnailController(opts: {
  fetchThumb: (attachmentId: number, localPath?: string | null) => Promise<ThumbnailImage | null>;
  onResolvedChange: (entries: Record<number, ThumbnailImage>) => void;
  onFailedChange: (failedIds: Set<number>) => void;
  maxEntries?: number;
}): MediaLoadController<ThumbnailImage> {
  return createMediaLoadController<ThumbnailImage>({
    fetchMedia: (id, localPath) => opts.fetchThumb(id, localPath),
    onResolvedChange: opts.onResolvedChange,
    onFailedChange: opts.onFailedChange,
    maxEntries: opts.maxEntries ?? MAX_RESOLVED_THUMBS,
  });
}

/**
 * `readStagedImageDataUrl`: `idOrPath` is a `stage-...` id (the engine's `stagedAttachmentInfo` answers its
 * `localPath`) or a path inside the spool. Anything outside `<dataDir>/attachments-spool` is refused.
 */
export async function readStagedImageDataUrl(idOrPath: string, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<ImageDataUrl> {
  if (typeof idOrPath !== "string" || idOrPath.trim() === "") throw new GapError("invalid_request", "staged image id or path must not be empty");
  let localPath = idOrPath.trim();
  let knownMimeType: string | null | undefined;
  if (/^stage-[0-9a-f]{32}$/u.test(localPath)) {
    const info = (await deps.engine.call("conversationNetwork.stagedAttachmentInfo", { stagedAttachmentId: localPath })) as { localPath?: unknown; mimeType?: unknown } | null;
    if (typeof info?.localPath !== "string" || info.localPath === "") throw new GapError("not_found", "staged attachment not found");
    localPath = info.localPath;
    if (typeof info.mimeType === "string" && info.mimeType.trim() !== "") knownMimeType = info.mimeType;
  }
  return readImageUnder(resolveSpoolPath(localPath, dataDir), spoolDir(dataDir), MAX_DATA_URL_BYTES, deps, true, knownMimeType);
}

/**
 * A QR PNG the engine wrote under `<dataDir>/qr-spool`, as `data:image/png;base64,...`. The path must be directly in
 * that folder with a plain `*.png` name; the bytes must start with the PNG signature.
 */
export async function qrPngDataUrl(qrPath: string, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<string> {
  if (typeof qrPath !== "string" || qrPath === "") throw new GapError("invalid_request", "QR path must not be empty");
  if (!isCrossPlatformAbsolutePath(qrPath) || qrPath.split(/[/\\]/u).includes("..")) {
    throw new GapError("invalid_request", "QR file is outside the QR folder");
  }
  const parts = splitParentAndBase(qrPath);
  if (parts === null || !sameNormalizedPath(parts.parent, qrSpoolDir(dataDir)) || !QR_NAME.test(parts.base)) {
    throw new GapError("invalid_request", "QR file is outside the QR folder");
  }
  const image = await readImageUnder(qrPath, qrSpoolDir(dataDir), MAX_QR_BYTES, deps);
  if (image.mimeType !== "image/png") throw new GapError("invalid_request", "QR file is not a PNG");
  return image.dataUrl;
}

/** WhatsApp: the engine draws `qrRaw` into a PNG under `qr-spool` and answers `{ qrPath }`; this reads it. */
export async function whatsappQrImage(qrRaw: string, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<string> {
  if (typeof qrRaw !== "string" || qrRaw.trim() === "") throw new GapError("invalid_request", "QR content must not be empty");
  const answer = (await deps.engine.call("conversationNetwork.whatsappQrPngPath", { qrRaw })) as { qrPath?: unknown } | null;
  if (typeof answer?.qrPath !== "string") throw new GapError("internal", "the engine answered no QR path");
  return qrPngDataUrl(answer.qrPath, dataDir, deps);
}
