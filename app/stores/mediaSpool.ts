/**
 * RS-V4 #184 (NSH-1): attachments and QR images in TSX, with no base64 on the engine's NDJSON line.
 *
 * Why this exists: the native `ConversationNetwork.pickAndStageAttachments`, `stageClipboardImageFromSystem`,
 * `attachmentMediaDataUrl`, `readStagedImageDataUrl` and `whatsappQrImage` opened a dialog, read the clipboard and
 * built `data:` URLs inside `native/`. When `native/` goes away the shell does the file work and the engine
 * (`rustsale-wa-worker`, request line capped at 512 KiB) only ever sees PATHS:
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
import { isAbsolute, join, normalize } from "path";
import { pathToFileURL } from "url";
import { mapEngineError } from "./engineBridge";
import { callMediaWorker } from "./rulSidecars";
import { DATA_FOLDER_DENIED, GapError, isFsDenied, resolveContainedFile, spoolDir, type GapFs } from "./gapShims";

/** The folder the shell writes picked / pasted files into (singular; the engine's own stager is `attachments-spool`). */
export const INCOMING_DIRNAME = "attachment-spool";
/** The folder the engine writes QR PNGs into. The shell only reads it. */
export const QR_SPOOL_DIRNAME = "qr-spool";

/** `fs/promises.writeFile` takes up to 8 MiB in NSH 0.8 and cannot append. */
export const MAX_STAGE_BYTES = 8 * 1024 * 1024;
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const INCOMING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/u;
const QR_NAME = /^[A-Za-z0-9._-]{1,128}\.png$/u;

const TOO_BIG = "Tệp lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.";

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
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface MediaDeps {
  pickFiles(request: PickFilesRequest): Promise<PickedFileLike[]>;
  /** The clipboard's image as a URL (`data:` or an NSH URL), or `null` when it holds none. */
  readClipboardImage(): Promise<{ url: string } | null>;
  /** The bytes behind a non-`data:` URL. The real one refuses (no `fetch(` in app code); tests inject their own. */
  fetchBytes(url: string): Promise<Uint8Array>;
  fs: MediaFs;
  uuid(): string;
  engine: EngineCaller;
  /** When true (default in `realMediaDeps()`), inline/staged images resolve to validated `file://` URLs with 0 bytes read into QuickJS (`RS-V4 #399`). */
  preferFileUrl?: boolean;
  /** When true (default in `realMediaDeps()`), inline/staged images use `blob:` URLs (when `preferFileUrl` is off) to avoid multi-MB Base64 strings on the JS heap. */
  preferBlobUrl?: boolean;
}

/** The real system calls. The engine client is made on the first call, so a screen that never stages starts nothing. */
export function realMediaDeps(): MediaDeps {
  return {
    pickFiles: (request) => Picker.pickFiles(request) as unknown as Promise<PickedFileLike[]>,
    readClipboardImage: async () => {
      const image = await Clipboard.readImage();
      return image === null ? null : { url: image.url };
    },
    // No `fetch(` in app code (the engine does every request; `check-capabilities` bans it). A clipboard image that is
    // not a `data:` URL is refused with a sentence until there is a way to read its bytes without a network call.
    fetchBytes: async () => {
      throw new GapError("invalid_request", "Ảnh trong bộ nhớ tạm không đọc được.");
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
    preferFileUrl: true,
    preferBlobUrl: true,
  };
}

/** `<dataDir>/attachment-spool` (singular). */
export function incomingDir(dataDir: string): string {
  return join(dataDir, INCOMING_DIRNAME);
}

/** `<dataDir>/qr-spool`. */
export function qrSpoolDir(dataDir: string): string {
  return join(dataDir, QR_SPOOL_DIRNAME);
}

/** Whether `path` is exactly one incoming copy: absolute, directly in `incoming`, named `<uuid>.<ext>`. */
export function isIncomingPath(path: string, dataDir: string): boolean {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return false;
  const folder = incomingDir(dataDir);
  const norm = normalize(path);
  const slash = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return slash > 0 && norm.slice(0, slash) === folder && INCOMING_NAME.test(norm.slice(slash + 1));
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
  const path = join(folder, `${id}.${ext}`);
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
  if (picked.length > MAX_FILES_PER_PICK) throw new GapError("invalid_request", `Chỉ gửi tối đa ${MAX_FILES_PER_PICK} tệp mỗi lần.`);
  const written: string[] = [];
  const names: string[] = [];
  try {
    for (const item of picked) {
      if (item.status !== "read" || item.file === null || item.size > MAX_STAGE_BYTES) throw new GapError("invalid_request", TOO_BIG);
      // The size the dialog reports is not trusted: the bytes decide.
      const bytes = await item.file.bytes();
      if (bytes.length > MAX_STAGE_BYTES) throw new GapError("invalid_request", TOO_BIG);
      if (bytes.length === 0) throw new GapError("invalid_request", "Tệp trống.");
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

/**
 * Reads the system clipboard's image, stages it and resolves the staged attachment the engine answers, or `null`
 * when the clipboard holds no image. The image is written as `<uuid>.png`: the clipboard hands a PNG on every
 * desktop; a JPEG/WebP/GIF/BMP is refused with a sentence, never relabelled.
 */
export async function stageClipboardImageFromSystem(conversationId: number, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  const conversation = conversationIdOf(conversationId);
  const image = await deps.readClipboardImage();
  if (image === null) return null;
  let bytes: Uint8Array;
  let mime = "image/png";
  const parsed = parseImageDataUrl(image.url);
  if (parsed !== null) {
    bytes = parsed.bytes;
    mime = parsed.mime;
  } else if (image.url.startsWith("data:")) {
    throw new GapError("invalid_request", "Ảnh trong bộ nhớ tạm không đọc được.");
  } else {
    bytes = await deps.fetchBytes(image.url);
  }
  if (bytes.length > MAX_STAGE_BYTES) throw new GapError("invalid_request", "Ảnh lớn hơn 8 MiB. Hãy dán ảnh nhỏ hơn.");
  if (bytes.length === 0) throw new GapError("invalid_request", "Ảnh trống.");
  if (mime !== "image/png") throw new GapError("invalid_request", "Chỉ dán được ảnh PNG từ bộ nhớ tạm.");
  const path = await writeIncoming(dataDir, bytes, "png", deps);
  const staged = await stageAndClean(conversation, [path], dataDir, deps);
  return Array.isArray(staged) ? (staged[0] ?? null) : staged;
}

/** Removes a staged attachment (the engine deletes its copy and record). */
export async function discardStagedAttachment(stagedAttachmentId: string, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  if (typeof stagedAttachmentId !== "string" || stagedAttachmentId.trim() === "") throw new GapError("invalid_request", "staged attachment id must not be empty");
  return deps.engine.call("conversationNetwork.discardStagedAttachment", { stagedAttachmentId });
}

/** Downloads an attachment into the spool and resolves its record (with `localPath`). */
export async function downloadAttachment(attachmentId: number, deps: MediaDeps = realMediaDeps()): Promise<unknown> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) throw new GapError("invalid_request", "attachment id must be a positive integer");
  return deps.engine.call("conversationNetwork.downloadAttachment", { attachmentId });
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
};

const VALID_BITMAP_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/u;

/**
 * Lightweight MIME inference for validated local spool files served via `file://` (without reading bytes into JS).
 * Rejects explicit non-image extensions (`.txt`, `.pdf`, `.exe`, `.sh`, `.html`, `.svg`, ...) and non-image MIME types;
 * accepts known raster image extensions and opaque spool names (`.dat` or extensionless, defaulting to `image/jpeg`).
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
    return { dataUrl: pathToFileURL(path).href, mimeType: mime, localPath: path, sizeBytes: stat.size };
  }

  let bytes: Uint8Array;
  try {
    bytes = await deps.fs.readFile(path);
  } catch (e) {
    throw failure(e);
  }
  if (bytes.length > limit) throw new GapError("invalid_request", "Ảnh quá lớn để hiển thị.");
  const mime = sniffImageMime(bytes);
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
 * without calling `downloadAttachment` (avoids spawning `rustsale-media-worker`).
 */
export async function attachmentMediaDataUrl(
  attachmentId: number,
  dataDir: string,
  deps: MediaDeps = realMediaDeps(),
  knownLocalPath?: string | null,
  knownMimeType?: string | null,
): Promise<ImageDataUrl> {
  if (typeof attachmentId !== "number" || !Number.isSafeInteger(attachmentId) || attachmentId <= 0) {
    throw new GapError("invalid_request", "attachment id must be a positive integer");
  }
  const root = spoolDir(dataDir);
  if (typeof knownLocalPath === "string" && knownLocalPath.trim() !== "") {
    try {
      return await readImageUnder(knownLocalPath.trim(), root, MAX_DATA_URL_BYTES, deps, true, knownMimeType);
    } catch (e) {
      if (e instanceof GapError && e.code === DATA_FOLDER_DENIED) throw e;
    }
  }
  const record = (await downloadAttachment(attachmentId, deps)) as { localPath?: unknown; mimeType?: unknown } | null;
  const localPath = record?.localPath;
  if (typeof localPath !== "string" || localPath === "") throw new GapError("not_found", "attachment has no local media payload available");
  const effectiveMime =
    typeof record?.mimeType === "string" && record.mimeType.trim() !== ""
      ? record.mimeType
      : knownMimeType;
  return readImageUnder(localPath, root, MAX_DATA_URL_BYTES, deps, true, effectiveMime);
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
  return readImageUnder(localPath, spoolDir(dataDir), MAX_DATA_URL_BYTES, deps, true, knownMimeType);
}

/**
 * A QR PNG the engine wrote under `<dataDir>/qr-spool`, as `data:image/png;base64,...`. The path must be directly in
 * that folder with a plain `*.png` name; the bytes must start with the PNG signature.
 */
export async function qrPngDataUrl(qrPath: string, dataDir: string, deps: MediaDeps = realMediaDeps()): Promise<string> {
  if (typeof qrPath !== "string" || qrPath === "") throw new GapError("invalid_request", "QR path must not be empty");
  const norm = normalize(qrPath);
  const slash = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  if (slash <= 0 || norm.slice(0, slash) !== qrSpoolDir(dataDir) || !QR_NAME.test(norm.slice(slash + 1))) {
    throw new GapError("invalid_request", "QR file is outside the QR folder");
  }
  const image = await readImageUnder(norm, qrSpoolDir(dataDir), MAX_QR_BYTES, deps);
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
