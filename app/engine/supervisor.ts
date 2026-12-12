/**
 * RS-V4 #182 (P2-8), option A (decided 12/12/2026): the app starts `rustsale-engine` as ONE child process and talks
 * NDJSON over stdio (docs/v4/WORKER_PROTOCOL.md framing). This file is only the **lifecycle**:
 *
 * - start, and readiness = first `ping` -> `pong`;
 * - health ping every `pingIntervalMs`; no `pong` within `pingTimeoutMs` -> the process is killed and restarted;
 * - restart with backoff, at most `maxRestarts` in a row without a healthy run, then `dead` (a missing or
 *   unrunnable file is dead at once: retrying cannot help);
 * - clean stop: close stdin (the engine exits 0 on EOF), then kill after `shutdownGraceMs`.
 *
 * NOT here (Toro's transport): op dispatch, event lines, back-pressure. The boundary is `send(line)` to write one
 * line and `onLine(line)` for every line that is not the supervisor's own ping reply. Supervisor ids are the
 * strings `sup-<n>`; the transport must not use ids that start with `sup-`.
 *
 * NSH's `process.spawn` has no `env` option and runs the child in the app's data dir, so the data dir is passed as
 * `--data-dir <path>` (and is the cwd). The engine also reads `RUSTSALE_DATA_DIR` for the future `--serve` unit.
 */
import { type ChildExit, type ChildLike, defaultSpawn } from "../worker/client";
import { EngineError, engineSpawnMessage, resolveEngineCommand } from "./locate";

export type EngineSpawn = (command: string, args: string[]) => ChildLike;

export type EngineState = "stopped" | "starting" | "running" | "backoff" | "dead";

export type EngineEvent =
  | { type: "start"; pid: number; generation: number }
  | { type: "ready"; pid: number; ms: number }
  | { type: "stall"; pid: number }
  | { type: "exit"; code: number | null; signal: string | null; expected: boolean }
  | { type: "restart"; attempt: number; delayMs: number }
  | { type: "dead"; reason: string }
  | { type: "stopped"; clean: boolean };

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

export const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface EngineSupervisorOptions {
  /** The app data dir (`process.dataDir`). Passed as `--data-dir`. Must be absolute. */
  dataDir: string;
  /** Absolute path of an engine (tests, dev builds); default is the packaged one. */
  command?: string;
  platform?: string;
  spawn?: EngineSpawn;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /** Restarts in a row without a healthy run before the engine is `dead`. */
  maxRestarts?: number;
  /** Delay before restart n (1-based); the last value repeats. */
  backoffMs?: number[];
  /** A process that answered pings this long is healthy: the restart count is forgiven. */
  healthyMs?: number;
  shutdownGraceMs?: number;
  /** Every stdout line that is not the reply to a supervisor ping. */
  onLine?: (line: string) => void;
  onEvent?: (e: EngineEvent) => void;
  timers?: Timers;
}

const DEFAULTS = {
  pingIntervalMs: 10_000,
  pingTimeoutMs: 3_000,
  maxRestarts: 5,
  backoffMs: [200, 1_000, 5_000],
  healthyMs: 60_000,
  shutdownGraceMs: 2_000,
};

const DEFAULT_PLATFORM = "linux";

export class EngineSupervisor {
  private readonly o: {
    dataDir: string;
    pingIntervalMs: number;
    pingTimeoutMs: number;
    maxRestarts: number;
    backoffMs: number[];
    healthyMs: number;
    shutdownGraceMs: number;
  };
  private readonly spawnFn: EngineSpawn;
  private readonly timers: Timers;
  private readonly command: string;
  private readonly opts: EngineSupervisorOptions;
  private child: ChildLike | null = null;
  private st: EngineState = "stopped";
  private gen = 0;
  private failures = 0;
  private restartTotal = 0;
  private startedAt = 0;
  private firstPongSeen = false;
  private pingSeq = 0;
  private pendingPing: string | null = null;
  private pingTimer: unknown = null;
  private timeoutTimer: unknown = null;
  private restartTimer: unknown = null;
  private stopTimer: unknown = null;
  private stopping = false;
  private stopWaiters: (() => void)[] = [];
  private deadReason: string | null = null;

  constructor(opts: EngineSupervisorOptions) {
    if (!opts.dataDir.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(opts.dataDir)) {
      throw new EngineError("SPAWN_FAILED", `dataDir must be absolute, got "${opts.dataDir}"`, false);
    }
    this.opts = opts;
    this.o = {
      dataDir: opts.dataDir,
      pingIntervalMs: opts.pingIntervalMs ?? DEFAULTS.pingIntervalMs,
      pingTimeoutMs: opts.pingTimeoutMs ?? DEFAULTS.pingTimeoutMs,
      maxRestarts: opts.maxRestarts ?? DEFAULTS.maxRestarts,
      backoffMs: opts.backoffMs && opts.backoffMs.length > 0 ? opts.backoffMs : DEFAULTS.backoffMs,
      healthyMs: opts.healthyMs ?? DEFAULTS.healthyMs,
      shutdownGraceMs: opts.shutdownGraceMs ?? DEFAULTS.shutdownGraceMs,
    };
    this.spawnFn = opts.spawn ?? ((c, a) => defaultSpawn(c, a));
    this.timers = opts.timers ?? realTimers;
    const platform = opts.platform ?? DEFAULT_PLATFORM;
    this.command = resolveEngineCommand(opts.command, platform);
  }

  get state(): EngineState {
    return this.st;
  }
  get pid(): number | null {
    return this.child ? this.child.pid : null;
  }
  /** Bumped on every (re)start. */
  get generation(): number {
    return this.gen;
  }
  get restarts(): number {
    return this.restartTotal;
  }

  /** Starts the engine. Idempotent while it runs. A dead or stopped supervisor can be started again. */
  start(): void {
    if (this.st === "starting" || this.st === "running" || this.st === "backoff") return;
    this.stopping = false;
    this.failures = 0;
    this.deadReason = null;
    this.launch();
  }

  /** Writes one NDJSON line (without the newline) to the engine. Throws `EngineError` when it is not running. */
  send(line: string): void {
    if (this.st !== "running" || this.child === null) {
      throw new EngineError(this.st === "dead" ? "ENGINE_DEAD" : "ENGINE_NOT_RUNNING", this.deadReason ?? `engine is ${this.st}`, false);
    }
    this.child.write(line + "\n");
  }

  /** Closes stdin, waits `shutdownGraceMs` for exit 0, then kills. Resolves once the process is gone. */
  stop(): Promise<void> {
    if (this.st === "stopped" || this.st === "dead") {
      this.clearAll();
      return Promise.resolve();
    }
    this.stopping = true;
    this.clearAll();
    const child = this.child;
    if (child === null) {
      this.st = "stopped";
      this.emit({ type: "stopped", clean: true });
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve);
      try {
        child.end();
      } catch {
        /* already closed */
      }
      this.stopTimer = this.timers.set(() => {
        this.stopTimer = null;
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }, this.o.shutdownGraceMs);
    });
  }

  // ---- internals ----

  private emit(e: EngineEvent): void {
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
    let child: ChildLike;
    try {
      child = this.spawnFn(this.command, ["--data-dir", this.o.dataDir]);
    } catch (err) {
      const m = engineSpawnMessage(this.command, err);
      this.failure(m.message, !m.retry);
      return;
    }
    this.child = child;
    this.gen++;
    this.startedAt = this.timers.now();
    this.emit({ type: "start", pid: child.pid, generation: this.gen });
    child.on("stdout", ((line: string) => this.onLine(child, line)) as (p: never) => void);
    child.on("exit", ((info: ChildExit) => this.onExit(child, info)) as (p: never) => void);
    this.sendPing();
  }

  private sendPing(): void {
    const child = this.child;
    if (child === null || this.stopping) return;
    const id = `sup-${++this.pingSeq}`;
    this.pendingPing = id;
    try {
      child.write(JSON.stringify({ id, op: "ping" }) + "\n");
    } catch {
      /* a full or closed stdin shows up as a missing pong */
    }
    this.timeoutTimer = this.timers.set(() => {
      this.timeoutTimer = null;
      if (this.pendingPing !== id || this.child !== child) return;
      this.emit({ type: "stall", pid: child.pid });
      try {
        child.kill();
      } catch {
        /* the exit handler still runs */
      }
    }, this.o.pingTimeoutMs);
  }

  private onLine(child: ChildLike, line: string): void {
    if (child !== this.child) return;
    if (this.pendingPing !== null && line.includes(`"${this.pendingPing}"`)) {
      let ok = false;
      try {
        const v = JSON.parse(line) as { id?: unknown; ok?: unknown };
        ok = v.id === this.pendingPing && v.ok === "pong";
      } catch {
        ok = false;
      }
      if (ok) {
        this.onPong(child);
        return;
      }
    }
    try {
      this.opts.onLine?.(line);
    } catch {
      /* the transport's error is not ours */
    }
  }

  private onPong(child: ChildLike): void {
    this.pendingPing = null;
    if (this.timeoutTimer !== null) {
      this.timers.clear(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const t = this.timers.now();
    if (!this.firstPongSeen) {
      this.firstPongSeen = true;
      this.st = "running";
      this.emit({ type: "ready", pid: child.pid, ms: t - this.startedAt });
    }
    if (t - this.startedAt >= this.o.healthyMs) this.failures = 0;
    if (this.stopping) return;
    this.pingTimer = this.timers.set(() => {
      this.pingTimer = null;
      this.sendPing();
    }, this.o.pingIntervalMs);
  }

  private onExit(child: ChildLike, info: ChildExit): void {
    if (child !== this.child) return;
    this.child = null;
    this.clearAll();
    const expected = this.stopping;
    this.emit({ type: "exit", code: info.code, signal: info.signal, expected });
    if (expected) {
      this.st = "stopped";
      const clean = info.code === 0;
      this.emit({ type: "stopped", clean });
      const waiters = this.stopWaiters;
      this.stopWaiters = [];
      for (const w of waiters) w();
      return;
    }
    this.failure(`engine exited (code ${String(info.code)}, signal ${String(info.signal)})`, false);
  }

  /** One failed run or failed start: back off and restart, or give up. */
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
    for (const k of ["pingTimer", "timeoutTimer", "restartTimer", "stopTimer"] as const) {
      const h = this[k];
      if (h !== null) {
        this.timers.clear(h);
        this[k] = null;
      }
    }
  }
}
