/**
 * RS-V4 P2 (#175/#177): reading a whole list through a worker op that has `limit` / `offset`, safely under the
 * 1 MB reply cap (`WORKER_PROTOCOL.md` §1).
 *
 * The cap is in bytes and the row limits are in characters, so a page of Vietnamese rows can be larger than it looks
 * (a 4,000-character body is up to ~12 KB; ~16.6 KB with 4-byte characters). `readAllPages` therefore:
 * - asks for pages of `PAGE` rows and joins them until a short page;
 * - halves a page the worker answers with `-102` (or the client's `REPLY_TOO_LARGE`) and reads it again, down to one
 *   row; a single row that still does not fit fails with the worker's own error;
 * - never sends `limit` 0 or `offset` without `limit` (the worker reads those as "all rows");
 * - throws after `MAX_PAGES` pages instead of returning a truncated list.
 */

/** Rows per page. 40 rows of 4,000 four-byte characters are about 660 KB. */
export const PAGE = 40;
/** Pages read at most (10,000 rows). */
export const MAX_PAGES = 250;

type Call = (op: string, args?: Record<string, unknown>) => Promise<unknown>;

/** A worker answer of `-102` (or the client's own `REPLY_TOO_LARGE`): the page did not fit in one reply. */
export function replyTooLarge(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return code === -102 || code === "REPLY_TOO_LARGE";
}

/** `size` rows of `op` from `offset`; a too-large reply halves the page. A short answer means the list ended. */
export async function readPage(call: Call, op: string, base: Record<string, unknown>, offset: number, size: number): Promise<unknown[]> {
  let reply: unknown;
  try {
    reply = await call(op, { ...base, limit: size, offset });
  } catch (e) {
    if (!replyTooLarge(e) || size <= 1) throw e;
    const half = Math.ceil(size / 2);
    const first = await readPage(call, op, base, offset, half);
    if (first.length < half) return first;
    return first.concat(await readPage(call, op, base, offset + half, size - half));
  }
  return Array.isArray(reply) ? reply : [];
}

/** Every row of `op` (filtered by `base`), from `start`. */
export async function readAllPages(call: Call, op: string, base: Record<string, unknown>, start: number = 0): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const got = await readPage(call, op, base, start + page * PAGE, PAGE);
    rows.push(...got);
    if (got.length < PAGE) return rows;
  }
  throw new Error(`${op}: more than ${MAX_PAGES * PAGE} rows; narrow the list with a filter`);
}

/**
 * Up to `cap` rows of `op` (filtered by `base`) from `start`, read in pages of at most `PAGE` rows.
 * Halves any page that hits `-102` / `REPLY_TOO_LARGE` via `readPage` and stops as soon as `cap` rows
 * are collected or the worker returns a short page.
 */
export async function readBoundedPages(
  call: Call,
  op: string,
  base: Record<string, unknown>,
  cap: number,
  start: number = 0,
): Promise<unknown[]> {
  const target = Math.max(1, Math.trunc(cap));
  const rows: unknown[] = [];
  let offset = start;
  for (let page = 0; page < MAX_PAGES && rows.length < target; page += 1) {
    const ask = Math.min(PAGE, target - rows.length);
    const got = await readPage(call, op, base, offset, ask);
    rows.push(...got);
    offset += got.length;
    if (got.length < ask) return rows.length > target ? rows.slice(0, target) : rows;
  }
  if (rows.length >= target) return rows.slice(0, target);
  throw new Error(`${op}: more than ${MAX_PAGES * PAGE} rows; narrow the list with a filter`);
}
