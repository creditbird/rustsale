/**
 * RS-V4 #370 (M4-UI): lifecycle supervisor for the pure-Rul `rustsale-zalo-worker` sidecar.
 *
 * Mirrors `app/engine/supervisor.ts` with zero Rust dependency:
 * - starts `/opt/rustsale-v4/rustsale-zalo-worker --data-dir <dataDir>` as a single persistent child process;
 * - readiness = first `ping` -> `pong` within `startupTimeoutMs`;
 * - health ping after `pingIntervalMs` of stdout silence (any stdout line resets liveness);
 * - exponential backoff restart up to `maxRestarts` (fatal exit codes 75/64/78 transition straight to `dead`);
 * - clean shutdown on stdin EOF, kill after `shutdownGraceMs`, hard-cap at `2 * shutdownGraceMs`.
 */
import { type Timers, realTimers } from "../engine/supervisor";
import { type ChildExit, type ChildLike, defaultSpawn } from "../worker/client";
import { ZaloWorkerError, resolveZaloWorkerCommand, zaloWorkerSpawnMessage } from "./locate";

export { type Timers, realTimers };

export type ZaloWorkerSpawn = (command: string, args: string[]) => ChildLike;

export type ZaloWorkerState = "stopped" | "starting" | "running" | "backoff" | "stopping" | "dead";

export type ZaloWorkerEvent =
  | { type: "start"; pid: number; generation: number }
  | { type: "ready"; pid: number; ms: number }
  | { type: "stall"; pid: number }
  | { type: "ping-write-error"; pid: number; error: string }
  | { type: "exit"; code: number | null; signal: string | null; expected: boolean }
  | { type: "restart"; attempt: number; delayMs: number }
  | { type: "dead"; reason: string }
  | { type: "diag"; pid: number | null; source: "stderr" | "exit" | "stall" | "dead" | "recover"; detail: string }
  | { type: "recover"; attempt: number; delayMs: number }
  | { type: "stopped"; clean: boolean };

export interface ZaloWorkerSupervisorOptions {
  /** The app data dir (`process.dataDir`). Passed as `--data-dir`. Must be absolute and free of control chars. */
  dataDir: string;
  /** Absolute path override (tests, dev builds); default is `/opt/rustsale-v4/rustsale-zalo-worker`. */
  command?: string;
  platform?: string;
  spawn?: ZaloWorkerSpawn;
  /** Longest wait for the first `pong` after spawn. Default 30 s. */
  startupTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /** Restarts in a row without a healthy run before transitioning to `dead`. */
  maxRestarts?: number;
  /** Delay before restart n (1-based); last value repeats. */
  backoffMs?: number[];
  /** Exit codes that transition straight to `dead` without restarting (default `[75, 64, 78]`). */
  fatalExitCodes?: number[];
  /** A process that stays alive this long resets the consecutive failure counter. */
  healthyMs?: number;
  shutdownGraceMs?: number;
  /** Cooldown before an automatic revival from a transient `dead` (n-th revival, 1-based; last value repeats, so it is capped). */
  recoverCooldownMs?: number[];
  /** Set `false` to never revive a `dead` worker by itself (default `true`). Fatal exit codes and `stop()` never revive. */
  autoRecover?: boolean;
  /** Every stdout line that is not the reply to a supervisor ping. */
  onLine?: (line: string) => void;
  onEvent?: (e: ZaloWorkerEvent) => void;
  timers?: Timers;
}

export const ZALO_WORKER_LOCK_EXIT_CODE = 75;
export const ZALO_WORKER_USAGE_EXIT_CODE = 64;
export const ZALO_WORKER_CONFIG_EXIT_CODE = 78;

const DEFAULTS = {
  startupTimeoutMs: 30_000,
  pingIntervalMs: 60_000,
  // RS #424: a busy worker (Zalo backfill, history decode) can take several seconds to answer a ping; 3 s killed it mid-sync.
  pingTimeoutMs: 15_000,
  maxRestarts: 5,
  backoffMs: [200, 1_000, 5_000],
  fatalExitCodes: [ZALO_WORKER_LOCK_EXIT_CODE, ZALO_WORKER_USAGE_EXIT_CODE, ZALO_WORKER_CONFIG_EXIT_CODE],
  healthyMs: 60_000,
  shutdownGraceMs: 2_000,
  recoverCooldownMs: [30_000, 60_000, 120_000, 300_000],
  autoRecover: true,
};

/** Minimum gap between two revival attempts started by `nudge()` (screen opens), so a flapping screen cannot spawn in a loop. */
export const ZALO_WORKER_NUDGE_MIN_GAP_MS = 5_000;
const MAX_DIAG_PER_PROCESS = 8;
const MAX_DIAG_LEN = 160;
/** RS #432: how many `zw diag` lines one worker process may add, and how many diagnostics the ring keeps overall. */
const MAX_ZW_DIAG_PER_PROCESS = 20;
export const ZALO_WORKER_DIAG_RING = 20;
/** RS #432: `zw diag <1..4 digits> <-?1..6 digits>` plus up to two more numeric params; nothing else on the line. */
const ZW_DIAG_RE = /^\s*zw diag (\d{1,4}) (-?\d{1,6})(?: (-?\d{1,6}))?(?: (-?\d{1,6}))?\s*$/;

/**
 * RS #424: turns one stderr line into a diagnostic that is safe to log. Nothing but allow-listed *shapes* survives:
 * negative error codes (`-307`), `code=<n>`, `ERR_*` / `E<CAPS>` names and `phase=<word>`. Cookies, tokens, secrets and
 * message text never match those shapes, so they are dropped, not masked. Returns `null` when nothing is left.
 */
export function sanitizeWorkerDiagnostic(line: string): string | null {
  if (typeof line !== "string" || line === "") return null;
  // RS #432: the worker's own `zw diag <code> <value>` counters are purely numeric. The whole line must match, so a stray
  // word, cookie or message text after the numbers makes it fall through to the generic allow-list (which drops it).
  const zw = ZW_DIAG_RE.exec(line);
  if (zw !== null) return `zw diag ${zw.slice(1).filter((x) => x !== undefined).join(" ")}`;
  const parts: string[] = [];
  const re = /\b(ERR_[A-Z0-9_]{2,40}|ENOENT|EACCES|EPERM|EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOMEM|EMFILE|ENOSPC|EADDRINUSE|EHOSTUNREACH|ENETUNREACH)\b|(?:^|[\s(\[,;:])(-\d{2,4})(?=$|[\s)\],;:.])|\bcode[=: ]+(-?\d{1,5})\b|\bphase[=: ]+([a-z][a-z0-9_]{1,24})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m[1] !== undefined) parts.push(m[1]);
    else if (m[2] !== undefined) parts.push(`code=${m[2]}`);
    else if (m[3] !== undefined) parts.push(`code=${m[3]}`);
    else if (m[4] !== undefined) parts.push(`phase=${m[4]}`);
    if (parts.length >= 6) break;
  }
  if (parts.length === 0) return null;
  return [...new Set(parts)].join(" ").slice(0, MAX_DIAG_LEN);
}

const DEFAULT_PLATFORM = "linux";
const MAX_OUTSTANDING_PINGS = 64;

export class ZaloWorkerSupervisor {
  private readonly o: {
    dataDir: string;
    startupTimeoutMs: number;
    pingIntervalMs: number;
    pingTimeoutMs: number;
    maxRestarts: number;
    backoffMs: number[];
    fatalExitCodes: number[];
    healthyMs: number;
    shutdownGraceMs: number;
    recoverCooldownMs: number[];
    autoRecover: boolean;
  };
  private readonly spawnFn: ZaloWorkerSpawn;
  private readonly timers: Timers;
  private readonly command: string;
  private readonly opts: ZaloWorkerSupervisorOptions;
  private child: ChildLike | null = null;
  private st: ZaloWorkerState = "stopped";
  private gen = 0;
  private failures = 0;
  private restartTotal = 0;
  private startedAt = 0;
  private firstPongSeen = false;
  private pingSeq = 0;
  private pendingPing: string | null = null;
  private outstandingPings = new Set<string>();
  private pingTimer: unknown = null;
  private timeoutTimer: unknown = null;
  private restartTimer: unknown = null;
  private stopTimer: unknown = null;
  private hardStopTimer: unknown = null;
  private stopping = false;
  private restartAfterStop = false;
  private stopPromise: Promise<void> | null = null;
  private stopResolve: (() => void) | null = null;
  private deadReason: string | null = null;
  private deadFatal = false;
  /** `stop()` was called explicitly: no automatic revival until the next `start()`. */
  private userStopped = false;
  private recoverTimer: unknown = null;
  private recoverAttempt = 0;
  private lastLaunchAt = Number.NEGATIVE_INFINITY;
  private diagCount = 0;
  private zwDiagCount = 0;
  private diagRing: string[] = [];
  private lastDiag: string | null = null;

  constructor(opts: ZaloWorkerSupervisorOptions) {
    if (/[\x00-\x1f\x7f]/u.test(opts.dataDir)) {
      throw new ZaloWorkerError("SPAWN_FAILED", "dataDir must not contain control characters", false);
    }
    if (!opts.dataDir.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(opts.dataDir)) {
      throw new ZaloWorkerError("SPAWN_FAILED", `dataDir must be absolute, got "${opts.dataDir}"`, false);
    }
    this.opts = opts;
    this.o = {
      dataDir: opts.dataDir,
      startupTimeoutMs: opts.startupTimeoutMs ?? DEFAULTS.startupTimeoutMs,
      pingIntervalMs: opts.pingIntervalMs ?? DEFAULTS.pingIntervalMs,
      pingTimeoutMs: opts.pingTimeoutMs ?? DEFAULTS.pingTimeoutMs,
      maxRestarts: opts.maxRestarts ?? DEFAULTS.maxRestarts,
      backoffMs: opts.backoffMs && opts.backoffMs.length > 0 ? opts.backoffMs : DEFAULTS.backoffMs,
      fatalExitCodes: opts.fatalExitCodes ?? DEFAULTS.fatalExitCodes,
      healthyMs: opts.healthyMs ?? DEFAULTS.healthyMs,
      shutdownGraceMs: opts.shutdownGraceMs ?? DEFAULTS.shutdownGraceMs,
      recoverCooldownMs:
        opts.recoverCooldownMs && opts.recoverCooldownMs.length > 0 ? opts.recoverCooldownMs : DEFAULTS.recoverCooldownMs,
      autoRecover: opts.autoRecover ?? DEFAULTS.autoRecover,
    };
    this.spawnFn = opts.spawn ?? ((c, a) => defaultSpawn(c, a));
    this.timers = opts.timers ?? realTimers;
    const platform = opts.platform ?? DEFAULT_PLATFORM;
    this.command = resolveZaloWorkerCommand(opts.command, platform);
  }

  get state(): ZaloWorkerState {
    return this.st;
  }
  get pid(): number | null {
    return this.child ? this.child.pid : null;
  }
  get generation(): number {
    return this.gen;
  }
  get restarts(): number {
    return this.restartTotal;
  }
  /** Last non-sensitive diagnostic (error codes / phase only), or `null`. */
  get diagnostic(): string | null {
    return this.lastDiag;
  }
  /** RS #432: the last {@link ZALO_WORKER_DIAG_RING} safe diagnostics, oldest first (a copy). */
  get diagnostics(): string[] {
    return this.diagRing.slice();
  }
  /** `true` when `dead` is permanent (fatal exit code, missing binary, explicit `stop()`), i.e. nothing will revive it. */
  get deadIsPermanent(): boolean {
    return this.st === "dead" && (this.deadFatal || this.userStopped || !this.o.autoRecover);
  }

  start(): void {
    if (this.st === "starting" || this.st === "running" || this.st === "backoff") return;
    if (this.st === "stopping") {
      this.restartAfterStop = true;
      return;
    }
    this.stopping = false;
    this.restartAfterStop = false;
    this.failures = 0;
    this.deadReason = null;
    this.deadFatal = false;
    this.userStopped = false;
    this.clearRecover();
    this.launch();
  }

  /**
   * RS #424: a cheap "is it alive?" check for screens that depend on the worker (Hội thoại, Cài đặt).
   * - `dead` by a transient failure (not fatal 75/64/78, not an explicit `stop()`): revives now (at most once per
   *   `ZALO_WORKER_NUDGE_MIN_GAP_MS`) and returns `true`;
   * - `running` with no ping in flight: sends one ping, so a silently stuck child is detected in `pingTimeoutMs`;
   * - anything else: no-op. Returns `false` when nothing was done.
   */
  nudge(): boolean {
    if (this.st === "running") {
      if (this.pendingPing === null && this.child !== null && !this.stopping) {
        this.sendPing(this.o.pingTimeoutMs);
        return true;
      }
      return false;
    }
    if (this.st !== "dead" || this.deadIsPermanent) return false;
    if (this.timers.now() - this.lastLaunchAt < ZALO_WORKER_NUDGE_MIN_GAP_MS) return false;
    this.revive("screen");
    return true;
  }

  send(line: string): void {
    if (this.st !== "running" || this.child === null || this.stopping) {
      const code =
        this.st === "dead"
          ? "ZALO_WORKER_DEAD"
          : this.st === "stopping" || this.st === "stopped"
            ? "ZALO_WORKER_STOPPED"
            : "ZALO_WORKER_NOT_RUNNING";
      throw new ZaloWorkerError(code, this.deadReason ?? `zalo worker is ${this.st}`, false);
    }
    this.child.write(line + "\n");
  }

  stop(): Promise<void> {
    this.userStopped = true;
    this.clearRecover();
    if (this.st === "stopped" || this.st === "dead") {
      this.restartAfterStop = false;
      this.clearAll();
      return Promise.resolve();
    }
    if (this.st === "stopping") {
      this.restartAfterStop = false;
      return this.stopPromise ?? Promise.resolve();
    }
    this.stopping = true;
    this.restartAfterStop = false;
    this.st = "stopping";
    this.clearAll();
    const child = this.child;
    if (child === null) {
      this.finishStop(true);
      return Promise.resolve();
    }
    const p = new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
    this.stopPromise = p;
    try {
      child.end();
    } catch {
      /* already closed */
    }
    if (this.child === child) {
      this.stopTimer = this.timers.set(() => {
        this.stopTimer = null;
        if (this.child !== child) return;
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }, this.o.shutdownGraceMs);
      this.hardStopTimer = this.timers.set(() => {
        this.hardStopTimer = null;
        if (this.child !== child) return;
        this.child = null;
        this.outstandingPings.clear();
        this.pendingPing = null;
        this.clearAll();
        this.finishStop(false);
      }, this.o.shutdownGraceMs * 2);
    }
    return p;
  }

  // ---- internals ----

  private emit(e: ZaloWorkerEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch {
      /* a listener must not break supervision */
    }
  }

  private launch(): void {
    this.st = "starting";
    this.lastLaunchAt = this.timers.now();
    this.diagCount = 0;
    this.zwDiagCount = 0;
    this.firstPongSeen = false;
    this.pendingPing = null;
    this.outstandingPings.clear();
    let child: ChildLike;
    try {
      child = this.spawnFn(this.command, ["--data-dir", this.o.dataDir]);
    } catch (err) {
      const m = zaloWorkerSpawnMessage(this.command, err);
      this.failure(m.message, !m.retry);
      return;
    }
    this.child = child;
    this.gen++;
    this.startedAt = this.timers.now();
    this.emit({ type: "start", pid: child.pid, generation: this.gen });
    child.on("stdout", ((line: string) => this.onLine(child, line)) as (p: never) => void);
    child.on("exit", ((info: ChildExit) => this.onExit(child, info)) as (p: never) => void);
    child.on("stderr", ((line: string) => this.onStderr(child, line)) as (p: never) => void);
    this.sendPing(this.o.startupTimeoutMs);
  }

  private scheduleNextPing(): void {
    if (this.pingTimer !== null) {
      this.timers.clear(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.stopping || this.st === "stopping" || this.child === null) return;
    this.pingTimer = this.timers.set(() => {
      this.pingTimer = null;
      this.sendPing(this.o.pingTimeoutMs);
    }, this.o.pingIntervalMs);
  }

  private sendPing(timeoutMs: number): void {
    const child = this.child;
    if (child === null || this.stopping || this.st === "stopping") return;
    const id = `sup-${++this.pingSeq}`;
    if (this.outstandingPings.size >= MAX_OUTSTANDING_PINGS) {
      const oldest = this.outstandingPings.values().next().value;
      if (oldest !== undefined) this.outstandingPings.delete(oldest);
    }
    this.outstandingPings.add(id);
    this.pendingPing = id;
    if (this.timeoutTimer !== null) {
      this.timers.clear(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    try {
      child.write(JSON.stringify({ id, op: "ping" }) + "\n");
    } catch (err) {
      this.emit({ type: "ping-write-error", pid: child.pid, error: String(err) });
    }
    if (this.child !== child || this.pendingPing !== id || this.stopping) return;
    this.timeoutTimer = this.timers.set(() => {
      this.timeoutTimer = null;
      if (this.pendingPing !== id || this.child !== child || this.stopping) return;
      this.emit({ type: "stall", pid: child.pid });
      this.diag(child.pid, "stall", `no pong in ${timeoutMs} ms, killing pid ${child.pid}`);
      try {
        child.kill();
      } catch {
        /* exit handler still runs */
      }
    }, timeoutMs);
  }

  private onLine(child: ChildLike, line: string): void {
    if (child !== this.child) return;
    if (this.outstandingPings.size > 0 && line.includes('"sup-')) {
      let pongId: string | null = null;
      try {
        const v = JSON.parse(line) as { id?: unknown; ok?: unknown };
        if (typeof v.id === "string" && this.outstandingPings.has(v.id) && v.ok === "pong") {
          pongId = v.id;
        }
      } catch {
        pongId = null;
      }
      if (pongId !== null) {
        this.outstandingPings.delete(pongId);
        this.onPong(child, pongId);
        return;
      }
    }
    if (this.firstPongSeen && !this.stopping && this.st !== "stopping") {
      if (this.timeoutTimer !== null) {
        this.timers.clear(this.timeoutTimer);
        this.timeoutTimer = null;
      }
      this.pendingPing = null;
      if (this.timers.now() - this.startedAt >= this.o.healthyMs) this.failures = 0;
      this.scheduleNextPing();
    }
    try {
      this.opts.onLine?.(line);
    } catch {
      /* transport errors do not break supervision */
    }
  }

  private onPong(child: ChildLike, id: string): void {
    if (this.stopping || this.st === "stopping" || this.child !== child) return;
    if (this.pendingPing === id) {
      this.pendingPing = null;
      if (this.timeoutTimer !== null) {
        this.timers.clear(this.timeoutTimer);
        this.timeoutTimer = null;
      }
    }
    const t = this.timers.now();
    if (!this.firstPongSeen) {
      this.firstPongSeen = true;
      this.st = "running";
      this.recoverAttempt = 0;
      this.emit({ type: "ready", pid: child.pid, ms: t - this.startedAt });
    }
    if (t - this.startedAt >= this.o.healthyMs) this.failures = 0;
    this.scheduleNextPing();
  }

  private onExit(child: ChildLike, info: ChildExit): void {
    if (child !== this.child) return;
    this.child = null;
    this.pendingPing = null;
    this.outstandingPings.clear();
    this.clearAll();
    const expected = this.stopping;
    this.emit({ type: "exit", code: info.code, signal: info.signal, expected });
    if (!expected) {
      const sig = typeof info.signal === "string" && /^SIG[A-Z0-9]{2,10}$/.test(info.signal) ? info.signal : "none";
      this.diag(child.pid, "exit", `exit code=${String(info.code)} signal=${sig}`);
    }
    if (expected) {
      this.finishStop(info.code === 0);
      return;
    }
    const fatal = info.code !== null && this.o.fatalExitCodes.includes(info.code);
    const reason = fatal
      ? `zalo worker exited with fatal code ${String(info.code)} (e.g. data dir lock held by another instance)`
      : `zalo worker exited (code ${String(info.code)}, signal ${String(info.signal)})`;
    this.failure(reason, fatal);
  }

  private finishStop(clean: boolean): void {
    const wantRestart = this.restartAfterStop;
    this.restartAfterStop = false;
    this.stopping = false;
    this.st = "stopped";
    this.emit({ type: "stopped", clean });
    const resolve = this.stopResolve;
    this.stopResolve = null;
    this.stopPromise = null;
    resolve?.();
    if (wantRestart && this.st === "stopped") {
      this.failures = 0;
      this.deadReason = null;
      this.deadFatal = false;
      this.userStopped = false;
      this.launch();
    }
  }

  private failure(reason: string, fatal: boolean): void {
    this.failures++;
    if (fatal || this.failures > this.o.maxRestarts) {
      this.st = "dead";
      this.deadFatal = fatal;
      this.deadReason = fatal ? reason : `${reason}; gave up after ${this.o.maxRestarts} restarts`;
      this.emit({ type: "dead", reason: this.deadReason });
      this.diag(null, "dead", fatal ? "dead (fatal, no automatic recovery)" : `dead after ${this.o.maxRestarts} restarts`);
      this.scheduleRecover();
      return;
    }
    const delay = this.o.backoffMs[Math.min(this.failures, this.o.backoffMs.length) - 1] ?? 1_000;
    this.st = "backoff";
    this.restartTotal++;
    this.emit({ type: "restart", attempt: this.failures, delayMs: delay });
    this.restartTimer = this.timers.set(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      this.launch();
    }, delay);
  }

  private onStderr(child: ChildLike, line: string): void {
    if (child !== this.child) return;
    const safe = sanitizeWorkerDiagnostic(line);
    if (safe === null) return;
    if (safe.startsWith("zw diag ")) {
      if (this.zwDiagCount >= MAX_ZW_DIAG_PER_PROCESS) return;
      this.zwDiagCount++;
    } else {
      if (this.diagCount >= MAX_DIAG_PER_PROCESS) return;
      this.diagCount++;
    }
    this.diag(child.pid, "stderr", safe);
  }

  private diag(pid: number | null, source: "stderr" | "exit" | "stall" | "dead" | "recover", detail: string): void {
    this.lastDiag = `${source}: ${detail}`.slice(0, MAX_DIAG_LEN + 24);
    this.diagRing.push(this.lastDiag);
    if (this.diagRing.length > ZALO_WORKER_DIAG_RING) this.diagRing.splice(0, this.diagRing.length - ZALO_WORKER_DIAG_RING);
    this.emit({ type: "diag", pid, source, detail });
  }

  /** Arms the cooldown revival after a transient `dead`. Fatal exits and an explicit `stop()` never get one. */
  private scheduleRecover(): void {
    if (!this.o.autoRecover || this.deadFatal || this.userStopped || this.stopping) return;
    this.clearRecover();
    const delay = this.o.recoverCooldownMs[Math.min(this.recoverAttempt, this.o.recoverCooldownMs.length - 1)] ?? 300_000;
    this.recoverAttempt++;
    this.emit({ type: "recover", attempt: this.recoverAttempt, delayMs: delay });
    this.recoverTimer = this.timers.set(() => {
      this.recoverTimer = null;
      if (this.st !== "dead" || this.deadFatal || this.userStopped) return;
      this.revive("cooldown");
    }, delay);
  }

  private revive(why: "cooldown" | "screen"): void {
    this.clearRecover();
    this.diag(null, "recover", `restarting after ${why}`);
    this.stopping = false;
    this.restartAfterStop = false;
    this.failures = 0;
    this.deadReason = null;
    this.launch();
  }

  private clearRecover(): void {
    if (this.recoverTimer !== null) {
      this.timers.clear(this.recoverTimer);
      this.recoverTimer = null;
    }
  }

  private clearAll(): void {
    for (const k of ["pingTimer", "timeoutTimer", "restartTimer", "stopTimer", "hardStopTimer"] as const) {
      const h = this[k];
      if (h !== null) {
        this.timers.clear(h);
        this[k] = null;
      }
    }
  }
}
