/**
 * RS-V4 #356: Background & on-demand runner for the pure-Rul Facebook Comment Automation poller
 * (`/opt/rustsale-v4/rustsale-fb-poller`).
 *
 * - Mounted once in `app/Shell.tsx` via `startFacebookCommentPoller()`, polling every 30 s with a
 *   strict single-flight guard so overlapping ticks or rapid button presses never spawn concurrent pollers.
 * - Runs `/opt/rustsale-v4/rustsale-fb-poller --data-dir <dataDir> --once` via `process.run`; NSH passes
 *   the 7 desktop-session environment variables in `app/nsh.json` (`capabilities.process.env`) so the
 *   OS keyring works without TSX ever reading `process.env`.
 * - Emits `facebook-comments-polled` through `emitCoreEvent` when new comments match or errors occur
 *   (or after any manual poll) so `FacebookHubScreen.tsx` refreshes `commentLogs` and `pageHealth`.
 */
import process from "process";
import { signal } from "nsh";
import { emitCoreEvent } from "./coreEventSource";

export const FB_POLLER_EVENT = "facebook-comments-polled";
export const FB_POLLER_INTERVAL_MS = 30_000;
const DEFAULT_RUN_TIMEOUT_MS = 25_000;

export interface FacebookPollStats {
  pages_polled: number;
  posts_scanned: number;
  comments_seen: number;
  matched: number;
  liked: number;
  public_replied: number;
  private_replied: number;
  skipped: number;
  failed: number;
}

export type FacebookPollResult =
  | { ok: true; stats: FacebookPollStats }
  | { ok: false; error: string };

export interface PollerRunOutput {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export interface FacebookPollerDeps {
  run: (program: string, args: string[], options: { timeoutMs: number }) => Promise<PollerRunOutput>;
  dataDir: () => string | null;
  emit: (name: string, payload: unknown) => void;
  command?: string;
  intervalMs?: number;
  timeoutMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** Reactive busy indicator shared by `FacebookHubScreen` to disable double-clicks on `fb-poll-comments-now`. */
export const pollingComments = signal(false);

let overrideDeps: Partial<FacebookPollerDeps> | null = null;
let inFlight: Promise<FacebookPollResult> | null = null;

export function realFacebookPollerDeps(): FacebookPollerDeps {
  return {
    run: (program, args, options) => process.run(program, args, options) as Promise<PollerRunOutput>,
    dataDir: () => process.dataDir ?? null,
    emit: emitCoreEvent,
    intervalMs: FB_POLLER_INTERVAL_MS,
    timeoutMs: DEFAULT_RUN_TIMEOUT_MS,
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
}

/** Tests only: override process runner / timers / dataDir without spawning a real binary. */
export function useFacebookPollerDeps(deps: Partial<FacebookPollerDeps> | null): void {
  overrideDeps = deps;
  inFlight = null;
  pollingComments.set(false);
}

function resolveDeps(deps?: Partial<FacebookPollerDeps>): FacebookPollerDeps {
  return { ...realFacebookPollerDeps(), ...(overrideDeps ?? {}), ...(deps ?? {}) };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Parses the single-line `{"ok": {...}}` JSON summary printed by `rustsale-fb-poller --once`. */
export function parsePollerOutput(stdout: string): FacebookPollStats | null {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { ok?: unknown };
      if (parsed && typeof parsed === "object" && parsed.ok && typeof parsed.ok === "object") {
        const o = parsed.ok as Record<string, unknown>;
        return {
          pages_polled: num(o.pages_polled),
          posts_scanned: num(o.posts_scanned),
          comments_seen: num(o.comments_seen),
          matched: num(o.matched),
          liked: num(o.liked),
          public_replied: num(o.public_replied),
          private_replied: num(o.private_replied),
          skipped: num(o.skipped),
          failed: num(o.failed),
        };
      }
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

/** Formats a user-facing Vietnamese summary after a manual poll. */
export function formatPollSummary(stats: FacebookPollStats): string {
  if (stats.matched === 0 && stats.failed === 0) {
    return "Đã quét xong, chưa có bình luận mới khớp quy tắc.";
  }
  const parts: string[] = [`khớp ${stats.matched}`];
  if (stats.liked > 0) parts.push(`thích ${stats.liked}`);
  if (stats.public_replied > 0) parts.push(`trả lời công khai ${stats.public_replied}`);
  if (stats.private_replied > 0) parts.push(`nhắn riêng ${stats.private_replied}`);
  if (stats.skipped > 0) parts.push(`bỏ qua ${stats.skipped}`);
  if (stats.failed > 0) parts.push(`lỗi ${stats.failed}`);
  return `Đã quét bình luận: ${parts.join(", ")}.`;
}

/**
 * Runs one poll cycle (`--once`) with a single-flight guard.
 * When `silent` is true (background timer), skips starting if another poll is already running and
 * only emits `facebook-comments-polled` when `matched > 0 || failed > 0`.
 */
export async function pollFacebookCommentsOnce(
  opts: { silent?: boolean; deps?: Partial<FacebookPollerDeps> } = {},
): Promise<FacebookPollResult> {
  if (inFlight !== null) {
    return inFlight;
  }
  const deps = resolveDeps(opts.deps);
  const command = deps.command ?? "/opt/rustsale-v4/rustsale-fb-poller";
  const dir = deps.dataDir();
  if (!dir) {
    const err = "Không xác định được thư mục dữ liệu để quét bình luận Facebook.";
    if (!opts.silent) deps.emit(FB_POLLER_EVENT, { ok: false, error: err, source: "manual" });
    return { ok: false, error: err };
  }

  pollingComments.set(true);
  const task = (async (): Promise<FacebookPollResult> => {
    try {
      const out = await deps.run(command, ["--data-dir", dir, "--once"], {
        timeoutMs: deps.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      });
      const source = opts.silent ? "background" : "manual";
      if (out.code !== 0) {
        const msg = (out.stderr || "").trim() || `Tiến trình quét bình luận thoát với mã ${String(out.code ?? out.signal ?? "lỗi")}.`;
        deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source });
        return { ok: false, error: msg };
      }
      const stats = parsePollerOutput(out.stdout);
      if (stats === null) {
        const msg = "Không đọc được kết quả JSON từ tiến trình quét bình luận Facebook.";
        deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source });
        return { ok: false, error: msg };
      }
      if (!opts.silent || stats.matched > 0 || stats.failed > 0) {
        deps.emit(FB_POLLER_EVENT, { ok: true, stats, source });
      }
      return { ok: true, stats };
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const msg = raw.includes("ENOENT")
        ? "Không tìm thấy tiến trình quét bình luận Facebook (/opt/rustsale-v4/rustsale-fb-poller)."
        : `Không thể chạy tiến trình quét bình luận Facebook: ${raw}`;
      if (!opts.silent) {
        deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source: "manual" });
      }
      return { ok: false, error: msg };
    } finally {
      inFlight = null;
      pollingComments.set(false);
    }
  })();

  inFlight = task;
  return task;
}

/**
 * Starts the 30 s background comment poller (mounted once in `app/Shell.tsx`).
 * Returns a cleanup callback that cancels the timer cleanly.
 */
export function startFacebookCommentPoller(deps?: Partial<FacebookPollerDeps>): () => void {
  const resolved = resolveDeps(deps);
  const intervalMs = resolved.intervalMs ?? FB_POLLER_INTERVAL_MS;
  const setInt = resolved.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = resolved.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));

  let stopped = false;
  const handle = setInt(() => {
    if (stopped || inFlight !== null) return;
    void pollFacebookCommentsOnce({ silent: true, deps });
  }, intervalMs);

  return () => {
    stopped = true;
    clearInt(handle);
  };
}
