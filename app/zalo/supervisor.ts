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
  pingIntervalMs: 10_000,
  pingTimeoutMs: 3_000,
  maxRestarts: 5,
  backoffMs: [200, 1_000, 5_000],
  fatalExitCodes: [ZALO_WORKER_LOCK_EXIT_CODE, ZALO_WORKER_USAGE_EXIT_CODE, ZALO_WORKER_CONFIG_EXIT_CODE],
  healthyMs: 60_000,
  shutdownGraceMs: 2_000,
};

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
    this.launch();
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
      this.launch();
    }
  }

  private failure(reason: string, fatal: boolean): void {
    this.failures++;
    if (fatal || this.failures > this.o.maxRestarts) {
      this.st = "dead";
      this.deadReason = fatal ? reason : `${reason}; gave up after ${this.o.maxRestarts} restarts`;
      this.emit({ type: "dead", reason: this.deadReason });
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
