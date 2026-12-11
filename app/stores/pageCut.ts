/**
 * RS-V4 P2 W1-pages (#171): the pure part of `crmPages.ts` (no native import, so it tests without a core).
 */
import { MAX_PAGE } from "./crmWorker";

export interface IdPage<T> {
  items: T[];
  nextCursor: number | null;
}

/** Rows per page the screens ask for (the most a worker page allows). */
export const PAGE = MAX_PAGE;

/** A page of rows in id order after `after`, cut from a whole list (the legacy fallback). */
export function cutPage<T extends { id: number }>(rows: readonly T[], after: number | null, limit: number): IdPage<T> {
  const sorted = rows.filter((r) => after === null || r.id > after).sort((a, b) => a.id - b.id);
  const items = sorted.slice(0, limit);
  return { items, nextCursor: sorted.length > limit ? items[items.length - 1].id : null };
}

/** Follows the cursor up to `maxPages` pages (for a short list such as categories) and says whether more was left. */
export async function readPages<T>(
  fetch: (after: number | null) => Promise<IdPage<T>>,
  maxPages: number,
): Promise<{ items: T[]; more: boolean }> {
  const items: T[] = [];
  let after: number | null = null;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await fetch(after);
    items.push(...page.items);
    if (page.nextCursor === null) return { items, more: false };
    after = page.nextCursor;
  }
  return { items, more: true };
}
