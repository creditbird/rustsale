/**
 * RS-V4 #167 (P2-3): large payloads through the `rustsale-rul-worker` pool.
 *
 * The worker takes requests of at most 512 KiB and answers with at most 1,000,000 bytes
 * (docs/v4/WORKER_PROTOCOL.md §4 and §7). Anything bigger must not be inlined:
 *
 * - **Lists are paged.** `pages()` walks a cursor op (`leads.page` shape: `{items, total, nextCursor}`) page by
 *   page and halves the page size when one page does not fit the reply (`-102`) or the scratch memory (`-103`).
 *   `collectAll()` gathers every item with a hard cap, the replacement for unpaged list ops such as
 *   `leads.listAll`, whose result grows with the table and fails with `-102` once it passes 1 MB.
 * - **Big inputs go by file path.** `writeSpool()` writes the payload under `spool/` in the app's data dir (the
 *   worker's working directory) and returns the relative path an op takes as an argument; `withSpool()` removes
 *   the file when the call settles. `checkDataPath()` applies the worker's own path rules (§1) before anything is
 *   sent, so a bad path fails in the client with `INVALID_CALL`.
 */
import { mkdir, unlink, writeFile } from "fs/promises";
import { WorkerError } from "./errors";
import type { CallOptions } from "./pool";

/** What `pages()` needs from the pool (a `WorkerPool` fits). */
export interface Caller {
  call<T = unknown>(op: string, args?: Record<string, unknown>, opts?: CallOptions): Promise<T>;
}

/** One page of a cursor op. `nextCursor` is null (or absent) on the last page. */
export interface Page<T> {
  items: T[];
  total?: number;
  nextCursor?: string | null;
}

/** Default page size. A page of 200 leads is far below 1 MB for normal rows; big rows make `pages()` shrink it. */
export const DEFAULT_PAGE_LIMIT = 200;
/** Largest page size `pages()` asks for. */
export const MAX_PAGE_LIMIT = 1000;
/** Default cap on the pages one walk may take (a guard against a cursor that never ends). */
export const DEFAULT_MAX_PAGES = 10_000;
/** Default cap on the items `collectAll()` keeps in memory. */
export const DEFAULT_MAX_ITEMS = 100_000;

export interface PageOptions extends CallOptions {
  /** First page size, 1..`MAX_PAGE_LIMIT`. Default `DEFAULT_PAGE_LIMIT`. */
  limit?: number;
  /** Stop with `PAGE_LIMIT` after this many pages. Default `DEFAULT_MAX_PAGES`. */
  maxPages?: number;
}

/** Whether a call failed only because its result was too big for one reply (`-102`, `-103` or an oversize line). */
export function isTooLarge(err: unknown): boolean {
  return err instanceof WorkerError && (err.code === -102 || err.code === -103 || err.code === "REPLY_TOO_LARGE");
}

function intIn(name: string, v: number | undefined, def: number, min: number, max: number): number {
  const n = v ?? def;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new WorkerError("INVALID_CALL", `${name} must be an integer in ${min}..${max}, got ${String(v)}`, false);
  }
  return n;
}

function checkPage<T>(op: string, page: unknown): Page<T> {
  const p = page as Page<T> | null;
  const next = p?.nextCursor;
  if (p === null || typeof p !== "object" || !Array.isArray(p.items) || !(next == null || typeof next === "string")) {
    throw new WorkerError("BAD_REPLY", `${op} did not return a page ({items, nextCursor})`, true);
  }
  return p;
}

/**
 * Walks a cursor op page by page. `args` are the op's own arguments (`h`, `query`, ...); a `cursor` in them is
 * where the walk starts. Each request carries `limit` and, after the first page, the previous `nextCursor`.
 *
 * When a page is too large for one reply, the same page is asked again with half the limit; the smaller limit is
 * kept for the rest of the walk. A single item over 1 MB cannot be paged and fails with `REPLY_TOO_LARGE`: that
 * data must go by file path. A cursor that does not move fails with `BAD_REPLY`; more than `maxPages` pages
 * fail with `PAGE_LIMIT`. Reads are retried by the pool as usual, so a page can be asked twice.
 */
export async function* pages<T = unknown>(
  pool: Caller,
  op: string,
  args: Record<string, unknown> = {},
  opts: PageOptions = {},
): AsyncGenerator<Page<T>, void, undefined> {
  let limit = intIn("limit", opts.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
  const maxPages = intIn("maxPages", opts.maxPages, DEFAULT_MAX_PAGES, 1, Number.MAX_SAFE_INTEGER);
  const { limit: _l, maxPages: _m, ...callOpts } = opts;
  const { cursor: start, limit: _a, ...rest } = args;
  if (!(start == null || typeof start === "string")) {
    throw new WorkerError("INVALID_CALL", "cursor must be a string", false);
  }
  let cursor: string | null = start ?? null;
  for (let n = 0; n < maxPages; ) {
    let raw: unknown;
    try {
      raw = await pool.call(op, cursor === null ? { ...rest, limit } : { ...rest, limit, cursor }, callOpts);
    } catch (err) {
      if (!isTooLarge(err)) throw err;
      if (limit === 1) {
        throw new WorkerError(
          "REPLY_TOO_LARGE",
          `one item of ${op} does not fit a 1000000-byte reply; pass it by file path`,
          err instanceof WorkerError ? err.maybeRan : true,
        );
      }
      limit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    const page = checkPage<T>(op, raw);
    n++;
    yield page;
    const next = page.nextCursor ?? null;
    if (next === null) return;
    if (next === cursor) throw new WorkerError("BAD_REPLY", `${op} returned the same cursor twice`, true);
    cursor = next;
  }
  throw new WorkerError("PAGE_LIMIT", `${op} has more than ${maxPages} pages`, true);
}

export interface CollectOptions extends PageOptions {
  /** Fail with `PAGE_LIMIT` once more items than this arrive. Default `DEFAULT_MAX_ITEMS`. */
  maxItems?: number;
}

/** Every item of a cursor op, in order (`pages()` with a cap on what is held in memory). */
export async function collectAll<T = unknown>(
  pool: Caller,
  op: string,
  args: Record<string, unknown> = {},
  opts: CollectOptions = {},
): Promise<T[]> {
  const maxItems = intIn("maxItems", opts.maxItems, DEFAULT_MAX_ITEMS, 0, Number.MAX_SAFE_INTEGER);
  const { maxItems: _x, ...pageOpts } = opts;
  const out: T[] = [];
  for await (const page of pages<T>(pool, op, args, pageOpts)) {
    if (out.length + page.items.length > maxItems) {
      throw new WorkerError("PAGE_LIMIT", `${op} has more than ${maxItems} items`, true);
    }
    for (const item of page.items) out.push(item);
  }
  return out;
}

/** Folder under the data dir where spool files go. */
export const SPOOL_DIR = "spool";
/** Largest spool file (`fs/promises` `writeFile` limit). */
export const MAX_SPOOL_BYTES = 8 * 1024 * 1024;

/**
 * Why `path` would be refused by the worker as a data-dir path, or null when it is fine. Same rules as `db.open`
 * (WORKER_PROTOCOL.md §1): relative, no leading `/` or `\`, no drive letter or other `x:` prefix, no `file:` prefix,
 * no `..` segment (`/` and `\` both separate segments), no NUL byte, not empty.
 */
export function checkDataPath(path: string): string | null {
  if (typeof path !== "string" || path === "") return "path is empty";
  if (path.includes("\0")) return "path has a NUL byte";
  if (path.startsWith("/") || path.startsWith("\\")) return "path must be relative to the data dir";
  if (/^file:/i.test(path)) return "path must not be a file: URL";
  const segments = path.split(/[\\/]/);
  if (segments[0].includes(":")) return "path must not start with a drive letter or other x: prefix";
  if (segments.some((s) => s === "..")) return "path must not have a '..' segment";
  return null;
}

/** File operations `writeSpool()` uses; tests pass a fake. Paths are relative to the data dir. */
export interface SpoolFs {
  mkdir(path: string, opts: { recursive: true }): Promise<unknown>;
  writeFile(path: string, data: string | Uint8Array): Promise<unknown>;
  unlink(path: string): Promise<unknown>;
}

const nativeFs: SpoolFs = { mkdir, writeFile, unlink };

export interface SpoolFile {
  /** Relative to the data dir, ready to pass to an op (`spool/<name>`). */
  path: string;
  bytes: number;
  /** Deletes the file; a file that is already gone is fine. Never throws for ENOENT. */
  remove(): Promise<void>;
}

export interface SpoolOptions {
  /** Name prefix, `[a-z0-9-]` only. Default `"req"`. */
  prefix?: string;
  fs?: SpoolFs;
}

let seq = 0;

/**
 * Writes `data` to a new file under `spool/` and returns its data-dir-relative path. Strings are written as
 * UTF-8. Over `MAX_SPOOL_BYTES` fails with `REQUEST_TOO_LARGE` before anything is written. The app needs
 * `capabilities.fs.write: ["${dataDir}"]`.
 */
export async function writeSpool(data: string | Uint8Array, opts: SpoolOptions = {}): Promise<SpoolFile> {
  const fs = opts.fs ?? nativeFs;
  const prefix = opts.prefix ?? "req";
  if (!/^[a-z0-9-]{1,32}$/.test(prefix)) {
    throw new WorkerError("INVALID_CALL", `spool prefix must match [a-z0-9-]{1,32}, got ${JSON.stringify(prefix)}`, false);
  }
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  if (bytes.length > MAX_SPOOL_BYTES) {
    throw new WorkerError("REQUEST_TOO_LARGE", `spool file is ${bytes.length} bytes, max ${MAX_SPOOL_BYTES}`, false);
  }
  const name = `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const path = `${SPOOL_DIR}/${name}`;
  await fs.mkdir(SPOOL_DIR, { recursive: true });
  await fs.writeFile(path, bytes);
  return {
    path,
    bytes: bytes.length,
    remove: async () => {
      try {
        await fs.unlink(path);
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== "ENOENT") throw err;
      }
    },
  };
}

/** Writes `data` to a spool file, runs `use(path)`, and removes the file however `use` ends. */
export async function withSpool<R>(
  data: string | Uint8Array,
  use: (path: string) => Promise<R>,
  opts: SpoolOptions = {},
): Promise<R> {
  const file = await writeSpool(data, opts);
  try {
    return await use(file.path);
  } finally {
    await file.remove().catch(() => undefined);
  }
}
