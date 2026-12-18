/**
 * Leading + trailing coalescer for a burst of "reload this" requests (RS #435).
 *
 * The first request of a burst runs at once (the open timeline stays real-time). Requests that arrive while the window is
 * open collapse into ONE trailing run of the latest request, so the last event of a burst is never lost. While events keep
 * coming the cost stays at one run per window; a quiet window closes the coalescer so the next request is "leading" again.
 * `cancel()` drops the pending run and the window (conversation switch / unmount): nothing fires afterwards.
 */
export interface RefreshCoalescer {
  /** Run `run` now (leading) or, inside an open window, replace the pending trailing run with it. */
  request(run: () => void): void;
  /** Forget the pending run and close the window. */
  cancel(): void;
}

/** Default window between two timeline reloads caused by `conversation-invalidated` (the brief asks for ~150-250 ms). */
export const TIMELINE_REFRESH_WINDOW_MS = 200;

export function createRefreshCoalescer(windowMs: number = TIMELINE_REFRESH_WINDOW_MS): RefreshCoalescer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => void) | null = null;

  const open = () => {
    timer = setTimeout(() => {
      timer = null;
      const run = pending;
      pending = null;
      if (run === null) return;
      // The trailing run opens a fresh window, so a continuous stream still costs one run per window.
      open();
      run();
    }, windowMs);
  };

  return {
    request(run) {
      if (timer !== null) {
        pending = run;
        return;
      }
      open();
      run();
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}
