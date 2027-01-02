/**
 * RS-V4 #355 & RS #744 (Wave 3): Background & on-demand runner for the pure-Rul Unified Multi-Step
 * Campaign Scheduler running in-process via `nsh-rul` (`librsale_campaigns.{so,dylib,dll}`).
 *
 * - Mounted once in `app/Shell.tsx` via `startUnifiedCampaignScheduler()`, ticking every 10 s with a
 *   strict single-flight guard so overlapping ticks or rapid button clicks never run two loops at once.
 * - First tick passes `recover_stale_seconds: 60` so any `RUNNING` execution orphaned by a crash is
 *   recovered cleanly back to `PENDING` (up to 3 times) or `CANCELLED` if its step was retired.
 * - Claims due `PENDING` executions via in-process `campaigns.claim`, dispatches each claimed item to
 *   the real channel op (`callZaloWorker` / `callUtilWorker` / `callMediaWorker` / `callEngine`), then
 *   commits the result atomically via in-process `campaigns.complete` (`SENT` / `RETRY` / `FAILED`).
 * - Emits `unified-campaign-updated` through `emitCoreEvent` whenever state advances so
 *   `CampaignCenterScreen.tsx` refreshes both the campaign list and any open analytics modal.
 * - RS #740: cached `RulInProcessSidecar("campaigns")` closes cleanly whenever `userDataDir` changes or
 *   `resetUnifiedCampaignSchedulerState()` runs on sign-out / user switch.
 */
import { signal } from "nsh";
import { RulInProcessSidecar, type RulInProcessSidecarOptions } from "../sidecars/rulTransport";
import { currentActiveDataDir } from "./core";
import { Campaigns } from "./coreBridge";
import { emitCoreEvent, subscribeCoreEvents } from "./coreEventSource";
import { callEngine, hasEngineCallerOverride, type EngineCall } from "./engineOps";
import { isAuthGateBlocked } from "./license";
import { callMediaWorker, callUtilWorker, hasRulSidecarOverride } from "./rulSidecars";
import { registerUserMemoryResetter } from "./userWorkspace";
import { callZaloWorker, hasZaloWorkerCallerOverride, type ZaloWorkerCall } from "./zaloOps";
import { hasZaloWorkerFactoryOverride } from "./zaloWorker";

export const UNIFIED_CAMPAIGN_UPDATED_EVENT = "unified-campaign-updated";
export const CAMPAIGN_SCHEDULER_INTERVAL_MS = 10_000;
export const CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS = 120_000;
export const CAMPAIGN_RECOVER_STALE_SECONDS = 60;
const DEFAULT_CLAIM_LIMIT = 20;
const DEFAULT_RUN_TIMEOUT_MS = 15_000;
const DEFAULT_ENGINE_TIMEOUT_MS = 30_000;
/** Legacy install dir kept strictly for `deps.run` unit-test compatibility (never spawned in production). */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";
const LEGACY_CAMPAIGN_BIN = `${LEGACY_RSALE_OPT_DIR}/rsale-campaign-scheduler`;

export interface ClaimedCampaignItem {
  execution_id: number;
  campaign_id: number;
  step_id: number;
  step_order: number;
  lead_id: number;
  channel: string;
  dispatch_op: string;
  dispatch_args: Record<string, unknown>;
  rendered_text: string;
  account_id: number;
}

export interface CampaignClaimResponse {
  claimed: ClaimedCampaignItem[];
  skipped: number;
  cancelled: number;
  failed: number;
  recovered: number;
}

export interface CampaignCompleteResponse {
  id: number;
  status: string;
  next_step_scheduled: boolean;
  next_execution_id: number | null;
}

export interface CampaignTickStats {
  claimed: number;
  sent: number;
  retried: number;
  skipped: number;
  cancelled: number;
  failed: number;
  recovered: number;
  next_scheduled: number;
}

export type CampaignTickResult =
  | { ok: true; stats: CampaignTickStats; skippedIdle?: true }
  | { ok: false; error: string };

export interface SchedulerRunOutput {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export interface UnifiedCampaignSchedulerDeps {
  /** Tests only: legacy child-process runner mock. Production uses in-process `RulInProcessSidecar("campaigns")`. */
  run?: (program: string, args: string[], options: { timeoutMs: number }) => Promise<SchedulerRunOutput>;
  /** Tests only: custom options forwarded to in-process `RulInProcessSidecar("campaigns")`. */
  inProcessOpts?: Partial<RulInProcessSidecarOptions>;
  callEngine: EngineCall;
  callZaloWorker?: ZaloWorkerCall;
  hasActiveCampaigns?: () => Promise<boolean>;
  dataDir: () => string | null;
  emit: (name: string, payload: unknown) => void;
  subscribe?: (listener: (name: string, payload: unknown) => void) => () => void;
  command?: string;
  intervalMs?: number;
  idleIntervalMs?: number;
  claimLimit?: number;
  recoverStaleSeconds?: number;
  runTimeoutMs?: number;
  engineTimeoutMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** Reactive busy indicator for UI/tests observing whether a campaign tick is currently running. */
export const runningCampaignTick = signal(false);

let overrideDeps: Partial<UnifiedCampaignSchedulerDeps> | null = null;
let inFlight: Promise<CampaignTickResult> | null = null;
let bootRecoveryPending = true;
let selfEmitting = false;
let cachedCampaignSidecar: RulInProcessSidecar | null = null;
let cachedCampaignSidecarOpts: Partial<RulInProcessSidecarOptions> | undefined = undefined;
const activeWakers = new Set<() => void>();
const activeResetters = new Set<() => void>();

function getCampaignSidecar(
  dir: string,
  inProcessOpts?: Partial<RulInProcessSidecarOptions>,
): RulInProcessSidecar {
  if (
    cachedCampaignSidecar !== null &&
    !cachedCampaignSidecar.isClosed &&
    cachedCampaignSidecar.dataDir === dir &&
    cachedCampaignSidecarOpts === inProcessOpts
  ) {
    return cachedCampaignSidecar;
  }
  if (cachedCampaignSidecar !== null) {
    const stale = cachedCampaignSidecar;
    cachedCampaignSidecar = null;
    cachedCampaignSidecarOpts = undefined;
    void stale.close().catch(() => undefined);
  }
  const inst = new RulInProcessSidecar({
    ...(inProcessOpts ?? {}),
    kind: "campaigns",
    dataDir: dir,
  });
  cachedCampaignSidecar = inst;
  cachedCampaignSidecarOpts = inProcessOpts;
  return inst;
}

/** Closes the cached in-process `campaigns` `RulInProcessSidecar` (if open) and waits for teardown. */
export async function closeUnifiedCampaignSidecar(): Promise<void> {
  if (cachedCampaignSidecar === null) return;
  const stale = cachedCampaignSidecar;
  cachedCampaignSidecar = null;
  cachedCampaignSidecarOpts = undefined;
  await stale.close().catch(() => undefined);
}

function emptyCampaignStats(): CampaignTickStats {
  return {
    claimed: 0,
    sent: 0,
    retried: 0,
    skipped: 0,
    cancelled: 0,
    failed: 0,
    recovered: 0,
    next_scheduled: 0,
  };
}

/**
 * Lightweight DB pre-check through `rsale-rul-worker` (`Campaigns.unifiedCampaigns()`) so background
 * ticks never fork/exec `rsale-campaign-scheduler` when the database has no active campaigns (#392).
 * Allows one boot-recovery pass if at least one campaign row exists; skips completely when 0 campaigns exist.
 */
async function defaultHasActiveCampaigns(): Promise<boolean> {
  try {
    const rows = await Campaigns.unifiedCampaigns();
    if (!Array.isArray(rows) || rows.length === 0) return false;
    if (bootRecoveryPending) return true;
    return rows.some((raw) => {
      if (raw === null || typeof raw !== "object") return false;
      const st = (raw as { status?: unknown }).status;
      if (typeof st !== "string") return false;
      const lower = st.trim().toLowerCase();
      return lower === "active" || lower === "running";
    });
  } catch {
    return false;
  }
}

export function realUnifiedCampaignSchedulerDeps(): UnifiedCampaignSchedulerDeps {
  return {
    callEngine: (op, args, opts) => callEngine(op, args, opts),
    hasActiveCampaigns: defaultHasActiveCampaigns,
    dataDir: () => currentActiveDataDir(),
    emit: emitCoreEvent,
    subscribe: subscribeCoreEvents,
    intervalMs: CAMPAIGN_SCHEDULER_INTERVAL_MS,
    idleIntervalMs: CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS,
    claimLimit: DEFAULT_CLAIM_LIMIT,
    recoverStaleSeconds: CAMPAIGN_RECOVER_STALE_SECONDS,
    runTimeoutMs: DEFAULT_RUN_TIMEOUT_MS,
    engineTimeoutMs: DEFAULT_ENGINE_TIMEOUT_MS,
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
}

/** Resets transient campaign scheduler RAM state and closes the in-process sidecar on sign-out / account switch (`RS #740`/`#744`). */
export function resetUnifiedCampaignSchedulerState(): void {
  inFlight = null;
  bootRecoveryPending = true;
  runningCampaignTick.set(false);
  void closeUnifiedCampaignSidecar();
}

registerUserMemoryResetter(resetUnifiedCampaignSchedulerState);

/** Tests only: replace runner / inProcessOpts / engine caller / timers without loading real binaries. */
export function useUnifiedCampaignSchedulerDeps(deps: Partial<UnifiedCampaignSchedulerDeps> | null): void {
  overrideDeps = deps;
  inFlight = null;
  bootRecoveryPending = true;
  runningCampaignTick.set(false);
  void closeUnifiedCampaignSidecar();
}

/** Wakes any running background unified campaign scheduler immediately (e.g. after creating/starting a campaign). */
export function wakeUnifiedCampaignScheduler(): void {
  for (const wake of activeWakers) wake();
}

function resolveDeps(deps?: Partial<UnifiedCampaignSchedulerDeps>): UnifiedCampaignSchedulerDeps {
  const base = realUnifiedCampaignSchedulerDeps();
  const hasCustomRun = deps?.run !== undefined || overrideDeps?.run !== undefined;
  const hasCustomInProcess = deps?.inProcessOpts !== undefined || overrideDeps?.inProcessOpts !== undefined;
  const explicitGate = deps?.hasActiveCampaigns ?? overrideDeps?.hasActiveCampaigns;
  return {
    ...base,
    ...(overrideDeps ?? {}),
    ...(deps ?? {}),
    // Keep backwards compatibility with tests that mock `run` or `inProcessOpts` without supplying `hasActiveCampaigns`.
    hasActiveCampaigns:
      explicitGate !== undefined
        ? explicitGate
        : hasCustomRun || hasCustomInProcess
          ? undefined
          : base.hasActiveCampaigns,
  };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function normalizeClaimResponse(raw: unknown): CampaignClaimResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const rawClaimed = Array.isArray(o.claimed) ? o.claimed : [];
  const claimed: ClaimedCampaignItem[] = [];
  for (const item of rawClaimed) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.execution_id !== "number" || typeof r.dispatch_op !== "string") continue;
    claimed.push({
      execution_id: r.execution_id,
      campaign_id: num(r.campaign_id),
      step_id: num(r.step_id),
      step_order: num(r.step_order),
      lead_id: num(r.lead_id),
      channel: typeof r.channel === "string" ? r.channel : "",
      dispatch_op: r.dispatch_op,
      dispatch_args:
        r.dispatch_args && typeof r.dispatch_args === "object"
          ? (r.dispatch_args as Record<string, unknown>)
          : {},
      rendered_text: typeof r.rendered_text === "string" ? r.rendered_text : "",
      account_id: num(r.account_id),
    });
  }
  return {
    claimed,
    skipped: num(o.skipped),
    cancelled: num(o.cancelled),
    failed: num(o.failed),
    recovered: num(o.recovered),
  };
}

function normalizeCompleteResponse(raw: unknown): CampaignCompleteResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "number" || typeof o.status !== "string") return null;
  return {
    id: o.id,
    status: o.status,
    next_step_scheduled: o.next_step_scheduled === true,
    next_execution_id: typeof o.next_execution_id === "number" ? o.next_execution_id : null,
  };
}

/** Parses the single-line `{"ok": {...}}` JSON returned by legacy `rsale-campaign-scheduler --claim`. */
export function parseClaimOutput(stdout: string): CampaignClaimResponse | null {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { ok?: unknown };
      if (parsed && typeof parsed === "object" && parsed.ok && typeof parsed.ok === "object") {
        return normalizeClaimResponse(parsed.ok);
      }
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

/** Parses the single-line `{"ok": {...}}` JSON returned by legacy `rsale-campaign-scheduler --complete`. */
export function parseCompleteOutput(stdout: string): CampaignCompleteResponse | null {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { ok?: unknown };
      if (parsed && typeof parsed === "object" && parsed.ok && typeof parsed.ok === "object") {
        const res = normalizeCompleteResponse(parsed.ok);
        if (res !== null) return res;
      }
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

/**
 * Classifies an engine dispatch failure as `RETRY` (transient transport/rate-limit/timeout)
 * or `FAILED` (permanent account disconnected, invalid target, auth, or `delivery_unknown`).
 */
export function classifyDispatchFailure(err: unknown): { outcome: "RETRY" | "FAILED"; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.trim().slice(0, 500) || "Channel delivery failed";
  const lower = message.toLowerCase();
  const code = (err as { code?: unknown } | null)?.code;

  // Never blindly retry ambiguous delivery_unknown or permanent configuration/recipient failures.
  if (
    lower.includes("delivery_unknown") ||
    lower.includes("account_disconnected") ||
    lower.includes("not_found") ||
    lower.includes("invalid") ||
    lower.includes("auth") ||
    code === -301 ||
    code === -311 ||
    code === -312
  ) {
    return { outcome: "FAILED", message };
  }

  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("temporar") ||
    lower.includes("503") ||
    lower.includes("429") ||
    lower.includes("econnreset") ||
    lower.includes("worker_exited") ||
    lower.includes("worker_dead") ||
    code === "WORKER_EXITED" ||
    code === "WORKER_DEAD" ||
    code === -304 ||
    code === -305
  ) {
    return { outcome: "RETRY", message };
  }

  return { outcome: "FAILED", message };
}

/**
 * Runs one claim -> engine dispatch -> complete cycle with a strict single-flight guard.
 * On the first successful tick after boot, passes `--recover-stale-seconds 60`.
 */
export async function tickUnifiedCampaignsOnce(
  opts: { silent?: boolean; recoverStaleSeconds?: number; deps?: Partial<UnifiedCampaignSchedulerDeps> } = {},
): Promise<CampaignTickResult> {
  if (isAuthGateBlocked()) {
    return { ok: true, stats: emptyCampaignStats(), skippedIdle: true };
  }
  if (inFlight !== null) {
    return inFlight;
  }
  const deps = resolveDeps(opts.deps);
  const customRun = opts.deps?.run ?? overrideDeps?.run;
  const legacyCommand = deps.command ?? LEGACY_CAMPAIGN_BIN;
  const useEngineMock =
    customRun === undefined && deps.inProcessOpts === undefined && hasEngineCallerOverride();
  const emitUpdated = (payload: unknown): void => {
    selfEmitting = true;
    try {
      deps.emit(UNIFIED_CAMPAIGN_UPDATED_EVENT, payload);
    } finally {
      selfEmitting = false;
    }
  };

  const dir = deps.dataDir();
  if (!dir) {
    const err = "Không xác định được thư mục dữ liệu để chạy lịch chiến dịch.";
    if (!opts.silent) emitUpdated({ ok: false, error: err, source: "manual" });
    return { ok: false, error: err };
  }

  const checkIdleGate = opts.silent === true && deps.hasActiveCampaigns !== undefined;
  if (!checkIdleGate) {
    runningCampaignTick.set(true);
  }
  const task = (async (): Promise<CampaignTickResult> => {
    try {
      if (checkIdleGate) {
        const hasActive = await deps.hasActiveCampaigns!().catch(() => false);
        if (!hasActive) {
          return { ok: true, stats: emptyCampaignStats(), skippedIdle: true };
        }
        runningCampaignTick.set(true);
      }
      for (const reset of activeResetters) reset();

      const limit = deps.claimLimit ?? DEFAULT_CLAIM_LIMIT;
      const recoverSecs =
        opts.recoverStaleSeconds ?? (bootRecoveryPending ? (deps.recoverStaleSeconds ?? CAMPAIGN_RECOVER_STALE_SECONDS) : 0);
      const runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      const source = opts.silent ? "background" : "manual";

      let claimedRes: CampaignClaimResponse | null = null;
      let sidecar: RulInProcessSidecar | null = null;

      if (customRun !== undefined) {
        const claimArgs = ["--data-dir", dir, "--claim", "--limit", String(limit)];
        if (recoverSecs > 0) {
          claimArgs.push("--recover-stale-seconds", String(recoverSecs));
        }
        const claimOut = await customRun(legacyCommand, claimArgs, { timeoutMs: runTimeoutMs });
        if (claimOut.code !== 0) {
          const msg =
            (claimOut.stderr || "").trim() ||
            `Tiến trình lịch chiến dịch thoát với mã ${String(claimOut.code ?? claimOut.signal ?? "lỗi")}.`;
          if (!opts.silent) emitUpdated({ ok: false, error: msg, source });
          return { ok: false, error: msg };
        }
        claimedRes = parseClaimOutput(claimOut.stdout);
      } else if (useEngineMock) {
        const rawClaim = await callEngine(
          "campaigns.claim",
          { limit, recover_stale_seconds: recoverSecs },
          { timeoutMs: runTimeoutMs },
        );
        claimedRes = normalizeClaimResponse(rawClaim);
      } else {
        sidecar = getCampaignSidecar(dir, deps.inProcessOpts);
        const rawClaim = await sidecar.call(
          "campaigns.claim",
          { limit, recover_stale_seconds: recoverSecs },
          { timeoutMs: runTimeoutMs },
        );
        claimedRes = normalizeClaimResponse(rawClaim);
      }

      if (claimedRes === null) {
        const msg = "Không đọc được kết quả JSON từ bộ lịch chiến dịch.";
        if (!opts.silent) emitUpdated({ ok: false, error: msg, source });
        return { ok: false, error: msg };
      }
      bootRecoveryPending = false;

      const stats: CampaignTickStats = {
        claimed: claimedRes.claimed.length,
        sent: 0,
        retried: 0,
        skipped: claimedRes.skipped,
        cancelled: claimedRes.cancelled,
        failed: claimedRes.failed,
        recovered: claimedRes.recovered,
        next_scheduled: 0,
      };

      for (const item of claimedRes.claimed) {
        let outcome: "SENT" | "FAILED" | "RETRY" = "SENT";
        let errMsg = "";
        try {
          const ch = item.channel.trim().toLowerCase();
          const isZalo = ch === "zalo";
          const isEmailOp = item.dispatch_op === "campaigns.sendEmailOutreach";
          const isMediaOp =
            item.dispatch_op === "conversationActions.sendMessage" ||
            item.dispatch_op === "conversationActions.sendBatch" ||
            item.dispatch_op === "conversationNetwork.startDirect" ||
            item.dispatch_op === "conversationNetwork.forwardMessage";
          const hasCustomEngineDep = overrideDeps?.callEngine !== undefined || opts.deps?.callEngine !== undefined;
          const useZalo =
            isZalo &&
            (deps.callZaloWorker !== undefined ||
              (!hasCustomEngineDep &&
                (hasZaloWorkerCallerOverride() || hasZaloWorkerFactoryOverride() || !hasEngineCallerOverride())));
          const useUtil =
            !useZalo &&
            isEmailOp &&
            !hasCustomEngineDep &&
            (hasRulSidecarOverride("util") || !hasEngineCallerOverride());
          const useMedia =
            !useZalo &&
            !useUtil &&
            isMediaOp &&
            !hasCustomEngineDep &&
            (hasRulSidecarOverride("media") || !hasEngineCallerOverride());
          const dispatchFn = useZalo
            ? (deps.callZaloWorker ?? callZaloWorker)
            : useUtil
              ? callUtilWorker
              : useMedia
                ? callMediaWorker
                : deps.callEngine;
          await dispatchFn(item.dispatch_op, item.dispatch_args, {
            timeoutMs: deps.engineTimeoutMs ?? DEFAULT_ENGINE_TIMEOUT_MS,
          });
        } catch (err) {
          const classified = classifyDispatchFailure(err);
          outcome = classified.outcome;
          errMsg = classified.message;
        }

        let compRes: CampaignCompleteResponse | null = null;
        if (customRun !== undefined) {
          const compArgs = [
            "--data-dir",
            dir,
            "--complete",
            "--execution-id",
            String(item.execution_id),
            "--outcome",
            outcome,
          ];
          if (errMsg !== "") {
            compArgs.push("--error-message", errMsg);
          }
          if (item.account_id > 0) {
            compArgs.push("--account-id", String(item.account_id));
          }

          const compOut = await customRun(legacyCommand, compArgs, { timeoutMs: runTimeoutMs });
          compRes = compOut.code === 0 ? parseCompleteOutput(compOut.stdout) : null;
        } else {
          const compPayload: Record<string, unknown> = {
            execution_id: item.execution_id,
            outcome,
          };
          if (errMsg !== "") compPayload.error_message = errMsg;
          if (item.account_id > 0) compPayload.account_id = item.account_id;
          try {
            const rawComp = useEngineMock
              ? await callEngine("campaigns.complete", compPayload, { timeoutMs: runTimeoutMs })
              : await sidecar!.call("campaigns.complete", compPayload, { timeoutMs: runTimeoutMs });
            compRes = normalizeCompleteResponse(rawComp);
          } catch {
            compRes = null;
          }
        }

        const finalStatus = compRes?.status ?? (outcome === "SENT" ? "SENT" : outcome === "RETRY" ? "PENDING" : "FAILED");
        if (finalStatus === "SENT") stats.sent += 1;
        else if (finalStatus === "PENDING") stats.retried += 1;
        else if (finalStatus === "CANCELLED") stats.cancelled += 1;
        else stats.failed += 1;
        if (compRes?.next_step_scheduled) stats.next_scheduled += 1;
      }

      const changed =
        stats.claimed > 0 ||
        stats.skipped > 0 ||
        stats.cancelled > 0 ||
        stats.failed > 0 ||
        stats.recovered > 0;
      if (!opts.silent || changed) {
        emitUpdated({ ok: true, stats, source });
      }
      return { ok: true, stats };
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const msg = raw.includes("ENOENT")
        ? "Không tìm thấy thư viện lịch chiến dịch (librsale_campaigns)."
        : `Không thể chạy bộ lịch chiến dịch: ${raw}`;
      if (!opts.silent) {
        emitUpdated({ ok: false, error: msg, source: "manual" });
      }
      return { ok: false, error: msg };
    } finally {
      inFlight = null;
      runningCampaignTick.set(false);
    }
  })();

  inFlight = task;
  return task;
}

/**
 * Starts the background unified campaign scheduler (mounted once in `app/Shell.tsx`).
 * Ticks every 10 s while active campaigns exist, automatically backs off to 120 s (with zero fork/exec)
 * when idle, and wakes immediately on `unified-campaign-updated` or `wakeUnifiedCampaignScheduler()`.
 * Returns a cleanup callback that cancels the timer and event subscription cleanly.
 */
export function startUnifiedCampaignScheduler(deps?: Partial<UnifiedCampaignSchedulerDeps>): () => void {
  const resolved = resolveDeps(deps);
  const intervalMs = resolved.intervalMs ?? CAMPAIGN_SCHEDULER_INTERVAL_MS;
  const idleIntervalMs = resolved.idleIntervalMs ?? CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS;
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
    void tickUnifiedCampaignsOnce({ silent: true, deps }).then((res) => {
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
    if (name === UNIFIED_CAMPAIGN_UPDATED_EVENT && !selfEmitting) {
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
