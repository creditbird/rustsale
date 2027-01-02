/**
 * RS-V4 #356 & RS #744 (Wave 3): Background & on-demand runner for the pure-Rul Facebook Comment
 * Automation & Messenger sync poller running in-process via `nsh-rul` (`librsale_fb_poller.{so,dylib,dll}`).
 *
 * - Mounted once in `app/Shell.tsx` via `startFacebookCommentPoller()`, polling every 30 s with a
 *   strict single-flight guard so overlapping ticks or rapid button presses never run concurrent pollers.
 * - Production invokes `fb.pollOnce` in-process over `RulInProcessSidecar("fb_poller")`, receiving
 *   `conversation-invalidated` NDJSON events via `RWR1_OK_WITH_EVENTS = 4` (`RS #432`/`#437`) without
 *   spawning any OS child process.
 * - Emits `facebook-comments-polled` through `emitCoreEvent` when new comments match or errors occur
 *   (or after any manual poll) so `FacebookHubScreen.tsx` refreshes `commentLogs` and `pageHealth`.
 * - RS #740: cached `RulInProcessSidecar("fb_poller")` closes cleanly whenever `userDataDir` changes or
 *   `resetFacebookPollerState()` runs on sign-out / user switch.
 */
import { signal } from "nsh";
import { RulInProcessSidecar, type RulInProcessSidecarOptions } from "../sidecars/rulTransport";
import { currentActiveDataDir } from "./core";
import { Facebook } from "./coreBridge";
import { emitCoreEvent, subscribeCoreEvents } from "./coreEventSource";
import { callEngine, hasEngineCallerOverride } from "./engineOps";
import { isAuthGateBlocked } from "./license";
import { registerUserMemoryResetter } from "./userWorkspace";

export const FB_POLLER_EVENT = "facebook-comments-polled";
export const FB_ACCOUNT_UPDATED_EVENT = "facebook-accounts-updated";
export const FB_POLLER_INTERVAL_MS = 30_000;
export const FB_POLLER_IDLE_INTERVAL_MS = 120_000;
/** RS #424: the first multi-page history sync of a freshly connected Fanpage needs more than 25 s. */
const DEFAULT_RUN_TIMEOUT_MS = 45_000;
const MAX_MESSENGER_UPDATED_IDS = 50;
/** Legacy install dir kept strictly for `deps.run` unit-test compatibility (never spawned in production). */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";
const LEGACY_FB_POLLER_BIN = `${LEGACY_RSALE_OPT_DIR}/rsale-fb-poller`;

const FB_ACCOUNT_WAKE_EVENTS: ReadonlySet<string> = new Set([
  FB_ACCOUNT_UPDATED_EVENT,
  "facebook-account-updated",
  "facebook-account-connected",
  "facebook-page-connected",
]);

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
  messenger_pages_synced: number;
  messenger_conversations_checked: number;
  messenger_messages_ingested: number;
  messenger_updated_conversation_ids: number[];
}

export type FacebookPollResult =
  | { ok: true; stats: FacebookPollStats; skippedIdle?: true }
  | { ok: false; error: string };

export interface PollerRunOutput {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export interface FacebookPollerDeps {
  /** Tests only: legacy child-process runner mock. Production uses in-process `RulInProcessSidecar("fb_poller")`. */
  run?: (program: string, args: string[], options: { timeoutMs: number }) => Promise<PollerRunOutput>;
  /** Tests only: custom options forwarded to in-process `RulInProcessSidecar("fb_poller")`. */
  inProcessOpts?: Partial<RulInProcessSidecarOptions>;
  hasActiveFacebookPages?: () => Promise<boolean>;
  dataDir: () => string | null;
  emit: (name: string, payload: unknown) => void;
  subscribe?: (listener: (name: string, payload: unknown) => void) => () => void;
  command?: string;
  intervalMs?: number;
  idleIntervalMs?: number;
  timeoutMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** Reactive busy indicator shared by `FacebookHubScreen` to disable double-clicks on `fb-poll-comments-now`. */
export const pollingComments = signal(false);

let overrideDeps: Partial<FacebookPollerDeps> | null = null;
let inFlight: Promise<FacebookPollResult> | null = null;
let cachedFbPollerSidecar: RulInProcessSidecar | null = null;
let cachedFbPollerSidecarOpts: Partial<RulInProcessSidecarOptions> | undefined = undefined;
let activePollInvalidations: ConversationInvalidatedData[] | null = null;
const activeWakers = new Set<() => void>();
const activeResetters = new Set<() => void>();

function getFbPollerSidecar(
  dir: string,
  inProcessOpts?: Partial<RulInProcessSidecarOptions>,
): RulInProcessSidecar {
  if (
    cachedFbPollerSidecar !== null &&
    !cachedFbPollerSidecar.isClosed &&
    cachedFbPollerSidecar.dataDir === dir &&
    cachedFbPollerSidecarOpts === inProcessOpts
  ) {
    return cachedFbPollerSidecar;
  }
  if (cachedFbPollerSidecar !== null) {
    const stale = cachedFbPollerSidecar;
    cachedFbPollerSidecar = null;
    cachedFbPollerSidecarOpts = undefined;
    void stale.close().catch(() => undefined);
  }
  const userOnCoreEvent = inProcessOpts?.onCoreEvent;
  const inst = new RulInProcessSidecar({
    ...(inProcessOpts ?? {}),
    kind: "fb_poller",
    dataDir: dir,
    onCoreEvent: (name, payload) => {
      if (name === "conversation-invalidated") {
        const normalized = normalizeInvalidationEventData(payload);
        if (
          normalized !== null &&
          activePollInvalidations !== null &&
          activePollInvalidations.length < MAX_MESSENGER_UPDATED_IDS
        ) {
          activePollInvalidations.push(normalized);
        }
      }
      userOnCoreEvent?.(name, payload);
    },
  });
  cachedFbPollerSidecar = inst;
  cachedFbPollerSidecarOpts = inProcessOpts;
  return inst;
}

/** Closes the cached in-process `fb_poller` `RulInProcessSidecar` (if open) and waits for teardown. */
export async function closeFacebookPollerSidecar(): Promise<void> {
  if (cachedFbPollerSidecar === null) return;
  const stale = cachedFbPollerSidecar;
  cachedFbPollerSidecar = null;
  cachedFbPollerSidecarOpts = undefined;
  await stale.close().catch(() => undefined);
}

function emptyPollStats(): FacebookPollStats {
  return {
    pages_polled: 0,
    posts_scanned: 0,
    comments_seen: 0,
    matched: 0,
    liked: 0,
    public_replied: 0,
    private_replied: 0,
    skipped: 0,
    failed: 0,
    messenger_pages_synced: 0,
    messenger_conversations_checked: 0,
    messenger_messages_ingested: 0,
    messenger_updated_conversation_ids: [],
  };
}

/**
 * Lightweight DB pre-check through `rsale-rul-worker` (`Facebook.accounts()`) so background ticks
 * never fork/exec `rsale-fb-poller` when no active (`tokenStatus === "valid"`) Fanpage exists (#392).
 */
async function defaultHasActiveFacebookPages(): Promise<boolean> {
  try {
    const accounts = await Facebook.accounts();
    if (!Array.isArray(accounts) || accounts.length === 0) return false;
    return accounts.some((raw) => {
      if (raw === null || typeof raw !== "object") return false;
      const r = raw as { tokenStatus?: unknown; token_status?: unknown };
      const st =
        typeof r.tokenStatus === "string"
          ? r.tokenStatus
          : typeof r.token_status === "string"
            ? r.token_status
            : "";
      const lower = st.trim().toLowerCase();
      return lower === "valid";
    });
  } catch {
    return false;
  }
}

export function realFacebookPollerDeps(): FacebookPollerDeps {
  return {
    hasActiveFacebookPages: defaultHasActiveFacebookPages,
    dataDir: () => currentActiveDataDir(),
    emit: emitCoreEvent,
    subscribe: subscribeCoreEvents,
    intervalMs: FB_POLLER_INTERVAL_MS,
    idleIntervalMs: FB_POLLER_IDLE_INTERVAL_MS,
    timeoutMs: DEFAULT_RUN_TIMEOUT_MS,
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
}

/** Resets transient Facebook poller RAM state and closes the in-process sidecar on sign-out / account switch (`RS #740`/`#744`). */
export function resetFacebookPollerState(): void {
  inFlight = null;
  activePollInvalidations = null;
  pollingComments.set(false);
  void closeFacebookPollerSidecar();
}

registerUserMemoryResetter(resetFacebookPollerState);

/** Tests only: override runner / inProcessOpts / timers / dataDir without loading a real binary. */
export function useFacebookPollerDeps(deps: Partial<FacebookPollerDeps> | null): void {
  overrideDeps = deps;
  inFlight = null;
  activePollInvalidations = null;
  pollingComments.set(false);
  void closeFacebookPollerSidecar();
}

/** Wakes any running background Facebook poller immediately (e.g. after connecting a new Fanpage). */
export function wakeFacebookPoller(): void {
  for (const wake of activeWakers) wake();
}

function resolveDeps(deps?: Partial<FacebookPollerDeps>): FacebookPollerDeps {
  const base = realFacebookPollerDeps();
  const hasCustomRun = deps?.run !== undefined || overrideDeps?.run !== undefined;
  const hasCustomInProcess = deps?.inProcessOpts !== undefined || overrideDeps?.inProcessOpts !== undefined;
  const explicitGate = deps?.hasActiveFacebookPages ?? overrideDeps?.hasActiveFacebookPages;
  return {
    ...base,
    ...(overrideDeps ?? {}),
    ...(deps ?? {}),
    // Keep backwards compatibility with tests that mock `run` or `inProcessOpts` without supplying `hasActiveFacebookPages`.
    hasActiveFacebookPages:
      explicitGate !== undefined
        ? explicitGate
        : hasCustomRun || hasCustomInProcess
          ? undefined
          : base.hasActiveFacebookPages,
  };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function positiveIntIds(v: unknown, limit = MAX_MESSENGER_UPDATED_IDS): number[] {
  if (!Array.isArray(v)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of v) {
    if (out.length >= limit) break;
    if (typeof item === "number" && Number.isFinite(item) && Number.isInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Payload of a `conversation-invalidated` event as `ConversationScreen` consumes it. */
export interface ConversationInvalidatedData {
  /** Positive id; `null` only for `reason: "profile"` (a profile enrich that names no single conversation). */
  conversationId: number | null;
  leadId: number | null;
  channel: string;
  reason: string;
  messageId: number | null;
}

function posIntOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function normalizeInvalidationEventData(d: unknown): ConversationInvalidatedData | null {
  if (d === null || typeof d !== "object" || Array.isArray(d)) return null;
  const r = d as Record<string, unknown>;
  const conversationId = posIntOrNull(r.conversationId);
  const reasonText = typeof r.reason === "string" && r.reason.trim() !== "" ? r.reason : "messenger_sync";
  // RS #437: only a profile enrich may name no conversation (`0` / `null` -> `null`); every other reason needs a positive id.
  if (conversationId === null && reasonText !== "profile") return null;
  return {
    conversationId,
    leadId: posIntOrNull(r.leadId),
    channel: typeof r.channel === "string" && r.channel.trim() !== "" ? r.channel : "messenger",
    reason: reasonText,
    messageId: posIntOrNull(r.messageId),
  };
}

function normalizePollerStats(raw: unknown): FacebookPollStats | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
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
    messenger_pages_synced: num(o.messenger_pages_synced),
    messenger_conversations_checked: num(o.messenger_conversations_checked),
    messenger_messages_ingested: num(o.messenger_messages_ingested),
    messenger_updated_conversation_ids: positiveIntIds(o.messenger_updated_conversation_ids),
  };
}

/**
 * RS #432 R3: parses the `{"event":"conversation-invalidated","data":{...}}` NDJSON lines `rsale-fb-poller --once`
 * prints before its `{"ok":...}` summary (a reaction on an OLD Messenger message ingests nothing, so only these lines
 * tell the UI to refresh). Only that one event name is allowed; `data` must be an object with a positive
 * `conversationId` (`reason: "profile"` may carry `0` / `null`, RS #437); at most `MAX_MESSENGER_UPDATED_IDS` events are kept.
 */
export function parseInvalidationEvents(stdout: string): ConversationInvalidatedData[] {
  const out: ConversationInvalidatedData[] = [];
  for (const raw of stdout.split("\n")) {
    if (out.length >= MAX_MESSENGER_UPDATED_IDS) break;
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { event?: unknown; data?: unknown };
      if (parsed === null || typeof parsed !== "object" || parsed.event !== "conversation-invalidated") continue;
      const ev = normalizeInvalidationEventData(parsed.data);
      if (ev !== null) out.push(ev);
    } catch {
      /* ignore non-JSON line */
    }
  }
  return out;
}

/** Parses the single-line `{"ok": {...}}` JSON summary printed by legacy `rsale-fb-poller --once`. */
export function parsePollerOutput(stdout: string): FacebookPollStats | null {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { ok?: unknown };
      if (parsed && typeof parsed === "object" && parsed.ok && typeof parsed.ok === "object") {
        return normalizePollerStats(parsed.ok);
      }
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

/** Formats a user-facing Vietnamese summary after a manual poll. */
export function formatPollSummary(
  stats: Pick<
    FacebookPollStats,
    | "pages_polled"
    | "posts_scanned"
    | "comments_seen"
    | "matched"
    | "liked"
    | "public_replied"
    | "private_replied"
    | "skipped"
    | "failed"
  > &
    Partial<
      Pick<
        FacebookPollStats,
        | "messenger_pages_synced"
        | "messenger_conversations_checked"
        | "messenger_messages_ingested"
        | "messenger_updated_conversation_ids"
      >
    >,
): string {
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
  if (isAuthGateBlocked()) {
    return { ok: true, stats: emptyPollStats(), skippedIdle: true };
  }
  if (inFlight !== null) {
    return inFlight;
  }
  const deps = resolveDeps(opts.deps);
  const customRun = opts.deps?.run ?? overrideDeps?.run;
  const legacyCommand = deps.command ?? LEGACY_FB_POLLER_BIN;
  const useEngineMock =
    customRun === undefined && deps.inProcessOpts === undefined && hasEngineCallerOverride();
  const dir = deps.dataDir();
  if (!dir) {
    const err = "Không xác định được thư mục dữ liệu để quét bình luận Facebook.";
    if (!opts.silent) deps.emit(FB_POLLER_EVENT, { ok: false, error: err, source: "manual" });
    return { ok: false, error: err };
  }

  const checkIdleGate = opts.silent === true && deps.hasActiveFacebookPages !== undefined;
  if (!checkIdleGate) {
    pollingComments.set(true);
  }
  const task = (async (): Promise<FacebookPollResult> => {
    try {
      if (checkIdleGate) {
        const hasPages = await deps.hasActiveFacebookPages!().catch(() => false);
        if (!hasPages) {
          return { ok: true, stats: emptyPollStats(), skippedIdle: true };
        }
        pollingComments.set(true);
      }
      for (const reset of activeResetters) reset();

      const source = opts.silent ? "background" : "manual";
      const runTimeoutMs = deps.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      let stats: FacebookPollStats | null = null;
      let invalidationEvents: ConversationInvalidatedData[] = [];

      if (customRun !== undefined) {
        const out = await customRun(legacyCommand, ["--data-dir", dir, "--once"], {
          timeoutMs: runTimeoutMs,
        });
        if (out.code !== 0) {
          const msg = (out.stderr || "").trim() || `Tiến trình quét bình luận thoát với mã ${String(out.code ?? out.signal ?? "lỗi")}.`;
          deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source });
          return { ok: false, error: msg };
        }
        stats = parsePollerOutput(out.stdout);
        invalidationEvents = parseInvalidationEvents(out.stdout);
      } else if (useEngineMock) {
        const rawStats = await callEngine("fb.pollOnce", { dataDir: dir }, { timeoutMs: runTimeoutMs });
        stats = normalizePollerStats(rawStats);
      } else {
        const collected: ConversationInvalidatedData[] = [];
        activePollInvalidations = collected;
        try {
          const sidecar = getFbPollerSidecar(dir, deps.inProcessOpts);
          const rawStats = await sidecar.call("fb.pollOnce", {}, { timeoutMs: runTimeoutMs });
          stats = normalizePollerStats(rawStats);
          invalidationEvents = collected;
        } finally {
          activePollInvalidations = null;
        }
      }

      if (stats === null) {
        const msg = "Không đọc được kết quả JSON từ bộ quét bình luận Facebook.";
        deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source });
        return { ok: false, error: msg };
      }
      let invalidated = 0;
      const coveredConversations = new Set<number>();
      if (stats.messenger_messages_ingested > 0) {
        const convIds =
          stats.messenger_updated_conversation_ids.length > 0
            ? stats.messenger_updated_conversation_ids
            : [0];
        for (const conversationId of convIds) {
          deps.emit("conversation-invalidated", {
            conversationId,
            leadId: null,
            channel: "messenger",
            reason: "messenger_sync",
            messageId: null,
          });
          coveredConversations.add(conversationId);
          invalidated += 1;
        }
      }
      // RS #432 R3 & RS #744: reaction/profile ticks are announced by `RWR1_OK_WITH_EVENTS = 4` (or legacy NDJSON stdout).
      for (const ev of invalidationEvents) {
        deps.emit("conversation-invalidated", ev);
        if (ev.conversationId !== null) coveredConversations.add(ev.conversationId);
        invalidated += 1;
      }
      // An older poller that reports updated conversations but emits no event line still refreshes them.
      if (stats.messenger_messages_ingested === 0) {
        for (const conversationId of stats.messenger_updated_conversation_ids) {
          if (coveredConversations.has(conversationId)) continue;
          deps.emit("conversation-invalidated", {
            conversationId,
            leadId: null,
            channel: "messenger",
            reason: "messenger_sync",
            messageId: null,
          });
          invalidated += 1;
        }
      }
      if (!opts.silent || stats.matched > 0 || stats.failed > 0 || stats.messenger_messages_ingested > 0 || invalidated > 0) {
        deps.emit(FB_POLLER_EVENT, { ok: true, stats, source });
      }
      return { ok: true, stats };
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const msg = raw.includes("ENOENT")
        ? "Không tìm thấy thư viện quét bình luận Facebook (librsale_fb_poller)."
        : raw.trim() || "Không thể chạy bộ quét bình luận Facebook.";
      if (!opts.silent) {
        deps.emit(FB_POLLER_EVENT, { ok: false, error: msg, source: "manual" });
      }
      return { ok: false, error: msg };
    } finally {
      activePollInvalidations = null;
      inFlight = null;
      pollingComments.set(false);
    }
  })();

  inFlight = task;
  return task;
}

/**
 * Starts the background Facebook comment & Messenger sync poller (mounted once in `app/Shell.tsx`).
 * Polls every 30 s while at least one active Fanpage exists, backs off to 120 s (with zero fork/exec)
 * when idle, and wakes immediately on Facebook account updates or `wakeFacebookPoller()`.
 * Returns a cleanup callback that cancels the timer and event subscription cleanly.
 */
export function startFacebookCommentPoller(deps?: Partial<FacebookPollerDeps>): () => void {
  const resolved = resolveDeps(deps);
  const intervalMs = resolved.intervalMs ?? FB_POLLER_INTERVAL_MS;
  const idleIntervalMs = resolved.idleIntervalMs ?? FB_POLLER_IDLE_INTERVAL_MS;
  const setInt = resolved.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = resolved.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const subscribe = resolved.subscribe ?? subscribeCoreEvents;

  let stopped = false;
  let tickRunning = false;
  let wakePending = false;
  let currentDelay = intervalMs;
  let handle: unknown = null;

  const reschedule = (nextDelay: number): void => {
    if (stopped || currentDelay === nextDelay) return;
    clearInt(handle);
    currentDelay = nextDelay;
    handle = setInt(onTick, currentDelay);
  };

  const onTick = (): void => {
    if (stopped || inFlight !== null || isAuthGateBlocked()) return;
    tickRunning = true;
    void pollFacebookCommentsOnce({ silent: true, deps }).then((res) => {
      tickRunning = false;
      if (stopped) return;
      if (wakePending) {
        wakePending = false;
        reschedule(intervalMs);
        onTick();
        return;
      }
      if (res.ok && res.skippedIdle) {
        reschedule(idleIntervalMs);
      } else {
        reschedule(intervalMs);
      }
    });
  };

  const wake = (): void => {
    if (stopped) return;
    reschedule(intervalMs);
    if (inFlight !== null) {
      const pending = inFlight;
      const alreadyPending = wakePending;
      wakePending = true;
      if (!tickRunning && !alreadyPending) {
        void pending.then(() => {
          if (stopped || !wakePending) return;
          wakePending = false;
          reschedule(intervalMs);
          onTick();
        });
      }
      return;
    }
    onTick();
  };

  const resetToActive = (): void => {
    if (stopped) return;
    reschedule(intervalMs);
  };

  handle = setInt(onTick, currentDelay);
  activeWakers.add(wake);
  activeResetters.add(resetToActive);
  const unsubscribe = subscribe((name) => {
    if (FB_ACCOUNT_WAKE_EVENTS.has(name)) {
      wake();
    }
  });

  return () => {
    stopped = true;
    wakePending = false;
    activeWakers.delete(wake);
    activeResetters.delete(resetToActive);
    unsubscribe();
    clearInt(handle);
  };
}
