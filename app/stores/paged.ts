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

  /** Changes the rows already loaded in place (for example a badge), without asking the core. */
  const patch = (change: (rows: T[]) => T[]): void => { items.set(change(items())); };

  return { items, total, ready, loading, revalidating, reload, more, patch };
}
