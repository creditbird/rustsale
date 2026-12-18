import { batch, signal } from "nsh";
import type { Page } from "./core";

/**
 * A cursor-paged list that never blocks the UI thread (every fetch is a native promise) and drops
 * the answer of a query that a newer one replaced. `reload` starts over using Stale-While-Revalidate
 * (once `ready()` is true, existing `items()` stay on screen until the new page arrives and replaces
 * them atomically); `more` appends the next page.
 */
export function pager<T, C = string>(
  fetchPage: (cursor: C | null) => Promise<Page<T, C>>,
  onError: (e: unknown, retry: () => void) => void,
) {
  const items = signal<T[]>([]);
  const total = signal(0);
  const ready = signal(false);
  const loading = signal(false);
  const revalidating = signal(false);
  let generation = 0;
  let next: C | null = null;
  let busy = false;
  let queuedRefresh: { keyOf: (row: T) => string; minRows: number } | null = null;

  const reload = async (): Promise<void> => {
    generation += 1;
    const mine = generation;
    busy = true;
    batch(() => {
      loading.set(true);
      if (ready()) revalidating.set(true);
    });
    try {
      const page = await fetchPage(null);
      if (mine !== generation) return;
      next = page.nextCursor;
      batch(() => {
        items.set(page.items);
        total.set(page.total);
        ready.set(true);
      });
    } catch (e) {
      if (mine === generation) onError(e, () => { void reload(); });
    } finally {
      if (mine === generation) {
        busy = false;
        batch(() => {
          loading.set(false);
          revalidating.set(false);
        });
      }
    }
  };

  const more = async (): Promise<void> => {
    if (busy || next === null) return;
    const mine = generation;
    const cursor = next;
    busy = true;
    try {
      const page = await fetchPage(cursor);
      if (mine !== generation) return;
      next = page.nextCursor;
      batch(() => {
        items.set(items().concat(page.items));
        total.set(page.total);
      });
    } catch (e) {
      if (mine === generation) onError(e, () => { void more(); });
    } finally {
      if (mine === generation) busy = false;
    }
  };

  /**
   * Background sync that never shrinks the list: re-fetches the already loaded rows (first page, then follow the
   * cursor until `max(minRows, items().length)` rows are covered) and swaps them in atomically, so a user on page 2+
   * keeps their scroll position and the order follows the server (RS #442).
   */
  const refreshLoaded = async (keyOf: (row: T) => string, minRows = 50): Promise<void> => {
    if (busy) {
      queuedRefresh = { keyOf, minRows };
      return;
    }
    generation += 1;
    const mine = generation;
    busy = true;
    const want = Math.max(minRows, items().length);
    try {
      let page = await fetchPage(null);
      let merged = page.items;
      let cursor = page.nextCursor;
      let guard = 0;
      while (cursor !== null && merged.length < want && guard < 20) {
        if (mine !== generation) return;
        guard += 1;
        page = await fetchPage(cursor);
        merged = merged.concat(page.items);
        cursor = page.nextCursor;
      }
      if (mine !== generation) return;
      const seen = new Set<string>();
      const unique = merged.filter((row) => {
        const k = keyOf(row);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      next = cursor;
      batch(() => {
        items.set(unique);
        total.set(page.total);
        ready.set(true);
      });
    } catch (e) {
      if (mine === generation) onError(e, () => { void refreshLoaded(keyOf, minRows); });
    } finally {
      if (mine === generation) busy = false;
      const queued = queuedRefresh;
      if (queued && mine === generation) {
        queuedRefresh = null;
        void refreshLoaded(queued.keyOf, queued.minRows);
      }
    }
  };

  /** Changes the rows already loaded in place (for example a badge), without asking the core. */
  const patch = (change: (rows: T[]) => T[]): void => { items.set(change(items())); };

  return { items, total, ready, loading, revalidating, reload, refreshLoaded, more, patch };
}
