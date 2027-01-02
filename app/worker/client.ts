/**
 * RS-V4 #166 (P2-1): one `rsale-rul-worker` child process, NDJSON over stdio (docs/v4/WORKER_PROTOCOL.md).
 *
 * The pool (`pool.ts`) owns several of these. This file handles one child:
 * - ids and the pending map (replies are matched by id, never by order);
 * - backpressure: lines wait in order in a queue while NSH's 1 MiB pending-stdin quota is full;
 * - per-call timeout and cancel (a queued call is removed unsent, a sent call is abandoned);
 * - stall detection: no reply for `timeoutMs` while calls are in flight → kill and restart;
 * - restarts with a short backoff, at most `maxRestarts` in a row without a good reply, then dead.
 *
 * Calls that were queued but not yet written survive a restart and go to the new process.
 */
import process from "process";
import { MAX_REPLY_BYTES, MAX_REQUEST_BYTES, WorkerError, overBytes, utf8Length } from "./errors";

/** What the pool needs of a child process. `process.spawn(…, { lines: true, stdin: "pipe" })` fits. */
export interface ChildLike {
  readonly pid: number;
  /** Throws `{ code: "ERR_NSH_QUOTA_EXCEEDED" }` while 1 MiB is waiting on stdin. */
  write(data: string): void;
  end(): void;
  kill(): void;
  on(event: string, handler: (payload: never) => void): unknown;
}

export interface ChildExit {
  code: number | null;
  signal: string | null;
  error?: string;
}

export interface SpawnOptions {
  /** Optional working directory inside an `fs.write` root (e.g. `<baseDataDir>/users/<user_id>`). */
  cwd?: string;
}

export type SpawnFn = (command: string, args: string[], opts?: SpawnOptions) => ChildLike;

export const defaultSpawn: SpawnFn = (command, args, opts) =>
  process.spawn(command, args, {
    lines: true,
    stdin: "pipe",
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  }) as unknown as ChildLike;

/** Something to cancel a call with. `AbortSignal` fits; NSH may not ship `AbortController`. */
export interface AbortLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", fn: () => void): void;
  removeEventListener?(type: "abort", fn: () => void): void;
}

export type WorkerEvent =
  | { type: "start"; worker: string; pid: number; generation: number }
  | { type: "exit"; worker: string; code: number | null; signal: string | null; rejected: number }
  | { type: "dead"; worker: string; reason: string }
  | { type: "stray"; worker: string; line: string }
  | { type: "stall"; worker: string; pid: number }
  | { type: "writeError"; worker: string; pid: number; error: string };

export interface WorkerProcessOptions {
  command: string;
  args: string[];
  /** Optional working directory forwarded to `process.spawn` (`RS #740` per-user workspace). */
  cwd?: string;
  timeoutMs: number;
  maxRestarts: number;
  maxQueued: number;
  /** UTF-8 bytes of the lines waiting for stdin, across calls. */
  maxQueuedBytes: number;
  spawn: SpawnFn;
  onEvent?: (e: WorkerEvent) => void;
}

export interface SendOptions {
  timeoutMs?: number;
  signal?: AbortLike;
  /** Only write the line to this generation of the process; after a restart it fails unsent (WORKER_EXITED). */
  generation?: number;
}

interface Entry {
  id: number;
  op: string;
  line: string;
  bytes: number;
  generation: number | undefined;
  /** 0 = no timeout. */
  timeoutMs: number;
  sent: boolean;
  done: boolean;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: ReturnType<typeof setTimeout> | null;
  unlisten: (() => void) | null;
}

const RETRY_MIN_MS = 2;
const RETRY_MAX_MS = 50;
const CLOSE_GRACE_MS = 2000;
/** Good replies (not ping) one process must give before its restart count is forgiven. */
const GOOD_REPLIES_TO_RESET = 5;
/** Or: a process that stayed up this long and gave one good reply is healthy. */
const HEALTHY_MS = 30_000;

function now(): number {
  return Date.now();
}

export class WorkerProcess {
  readonly name: string;
  private readonly o: WorkerProcessOptions;
  private child: ChildLike | null = null;
  private gen = 0;
  private nextId = 1;
  /** Sent calls waiting for a reply, by id. */
  private readonly inflight = new Map<number, Entry>();
  /** Calls not written yet, in order. */
  private readonly queue: Entry[] = [];
  private queueBytes = 0;
  /** Ids given up on (timeout, cancel) whose late reply is dropped quietly. Cleared per process. */
  private readonly abandoned = new Set<number>();
  /** Restarts in a row without a good reply. */
  private failures = 0;
  /** Good (non-ping) replies from the current process, and when it started. Both restart with each process. */
  private goodReplies = 0;
  private startedAt = 0;
  private restarts = 0;
  private progressAt = 0;
  private retryDelay = RETRY_MIN_MS;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private deadReason: string | null = null;
  private deadCode: "WORKER_DEAD" | "SPAWN_FAILED" = "WORKER_DEAD";
  private closeWaiters: (() => void)[] = [];
  private closeKillTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(name: string, opts: WorkerProcessOptions) {
    this.name = name;
    this.o = opts;
    this.spawnChild();
  }

  get pid(): number | null {
    return this.child ? this.child.pid : null;
  }
  /** Bumped on every (re)start. Per-process state (db handles) is valid for one generation. */
  get generation(): number {
    return this.gen;
  }
  get inFlight(): number {
    return this.inflight.size + this.queue.length;
  }
  get queued(): number {
    return this.queue.length;
  }
  get restartCount(): number {
    return this.restarts;
  }
  get dead(): boolean {
    return this.deadReason !== null;
  }
  get isClosed(): boolean {
    return this.closed;
  }

  /** Sends one request; resolves with `ok`, rejects with a WorkerError. */
  call<T = unknown>(op: string, args?: Record<string, unknown>, opts: SendOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) return reject(new WorkerError("WORKER_CLOSED", "worker client closed", false));
      if (this.deadReason !== null) return reject(new WorkerError(this.deadCode, this.deadReason, false));
      const timeoutMs = opts.timeoutMs ?? this.o.timeoutMs;
      if (!(timeoutMs >= 0)) {
        return reject(new WorkerError("INVALID_CALL", `timeoutMs must be >= 0, got ${String(timeoutMs)}`, false));
      }
      const id = this.nextId++;
      let line: string;
      try {
        line = JSON.stringify(args === undefined ? { id, op } : { id, op, args }) + "\n";
      } catch (err) {
        return reject(new WorkerError("INVALID_CALL", `args cannot be sent as JSON: ${String(err)}`, false));
      }
      const bytes = utf8Length(line);
      if (bytes > MAX_REQUEST_BYTES) {
        return reject(
          new WorkerError("REQUEST_TOO_LARGE", `request is ${bytes} bytes, max ${MAX_REQUEST_BYTES}`, false),
        );
      }
      if (this.queue.length >= this.o.maxQueued) {
        return reject(new WorkerError("STDIN_FULL", `${this.queue.length} calls already wait for stdin`, false));
      }
      if (this.queue.length > 0 && this.queueBytes + bytes > this.o.maxQueuedBytes) {
        return reject(new WorkerError("STDIN_FULL", `${this.queueBytes} bytes already wait for stdin`, false));
      }
      if (opts.signal?.aborted) return reject(new WorkerError("CANCELLED", "call cancelled", false));
      const e: Entry = {
        id,
        op,
        line,
        bytes,
        generation: opts.generation,
        timeoutMs: 0,
        sent: false,
        done: false,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: null,
        unlisten: null,
      };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        e.timeoutMs = timeoutMs;
        e.timer = setTimeout(() => this.onTimeout(e, timeoutMs), timeoutMs);
      }
      const signal = opts.signal;
      if (signal) {
        const onAbort = () => this.giveUp(e, new WorkerError("CANCELLED", "call cancelled", e.sent));
        signal.addEventListener("abort", onAbort);
        e.unlisten = () => signal.removeEventListener?.("abort", onAbort);
      }
      this.queue.push(e);
      this.queueBytes += bytes;
      this.flush();
    });
  }

  /** Kills the child (tests, stall). The exit handler rejects in-flight calls and restarts it. */
  kill(): void {
    this.child?.kill();
  }

  /** Closes stdin; resolves once the child is gone. Every call still waiting gets WORKER_CLOSED. */
  close(): Promise<void> {
    this.closed = true;
    this.clearTimers();
    for (const e of this.dequeueAll()) this.finish(e, new WorkerError("WORKER_CLOSED", "worker client closed", false));
    const child = this.child;
    if (child === null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.closeWaiters.push(resolve);
      try {
        child.end();
      } catch {
        child.kill();
      }
      this.closeKillTimer = setTimeout(() => {
        this.closeKillTimer = null;
        if (this.child === child) child.kill();
      }, CLOSE_GRACE_MS);
    });
  }

  private spawnChild(): void {
    if (this.closed || this.deadReason !== null) return;
    let child: ChildLike;
    try {
      child =
        this.o.cwd !== undefined
          ? this.o.spawn(this.o.command, this.o.args, { cwd: this.o.cwd })
          : this.o.spawn(this.o.command, this.o.args);
    } catch (err) {
      this.child = null;
      this.afterExit(`spawn failed: ${String(err)}`, true);
      return;
    }
    const generation = ++this.gen;
    this.child = child;
    this.abandoned.clear();
    this.retryDelay = RETRY_MIN_MS;
    this.goodReplies = 0;
    this.startedAt = now();
    child.on("stdout", ((line: string) => this.onLine(child, line)) as (p: never) => void);
    child.on("exit", ((info: ChildExit) => this.onExit(child, info)) as (p: never) => void);
    this.o.onEvent?.({ type: "start", worker: this.name, pid: child.pid, generation });
    this.flush();
  }

  private flush(): void {
    if (this.flushTimer !== null) return;
    const child = this.child;
    if (child === null) return; // a restart is scheduled; the queue waits for it
    while (this.queue.length > 0) {
      const e = this.queue[0];
      if (e.generation !== undefined && e.generation !== this.gen) {
        this.dequeue(0);
        this.finish(e, new WorkerError("WORKER_EXITED", "worker restarted before the call was sent", false));
        continue;
      }
      try {
        child.write(e.line);
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "ERR_NSH_QUOTA_EXCEEDED") {
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.flush();
          }, this.retryDelay);
          this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
          return;
        }
        // Any other write error (EPIPE, EIO, …): this child cannot take input. Kill it so the exit handler
        // restarts it; the line was not written, so it stays queued for the new process (or fails unsent with
        // WORKER_EXITED when bound to this generation).
        this.o.onEvent?.({ type: "writeError", worker: this.name, pid: child.pid, error: String(err) });
        try {
          child.kill();
        } catch {
          // already gone: its exit event is on the way
        }
        return;
      }
      this.retryDelay = RETRY_MIN_MS;
      this.dequeue(0);
      if (this.inflight.size === 0) this.progressAt = now();
      e.sent = true;
      this.inflight.set(e.id, e);
    }
  }

  private onLine(child: ChildLike, line: string): void {
    if (child !== this.child) return;
    if (overBytes(line, MAX_REPLY_BYTES)) {
      // Do not parse it: only its id is needed, and the worker writes the id first.
      const m = /^\{"id":(\d{1,15})[,}]/.exec(line.slice(0, 32));
      const big = m === null ? undefined : this.inflight.get(Number(m[1]));
      if (big === undefined) {
        if (m !== null && this.abandoned.delete(Number(m[1]))) this.progressAt = now();
        else this.stray(line);
        return;
      }
      this.inflight.delete(big.id);
      this.goodReply(big);
      this.finish(big, new WorkerError("REPLY_TOO_LARGE", `reply is over ${MAX_REPLY_BYTES} bytes`, true));
      return;
    }
    let msg: { id?: unknown; ok?: unknown; err?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      this.stray(line);
      return;
    }
    const id = typeof msg?.id === "number" ? msg.id : null;
    const e = id === null ? undefined : this.inflight.get(id);
    if (e === undefined) {
      if (id !== null && this.abandoned.delete(id)) {
        this.progressAt = now(); // a late reply still shows the worker is moving
        return;
      }
      this.stray(line);
      return;
    }
    this.inflight.delete(e.id);
    this.goodReply(e);
    if (msg.err === undefined && !("ok" in msg)) {
      this.finish(e, new WorkerError("BAD_REPLY", "reply has neither ok nor err", true));
    } else if (msg.err === undefined) {
      this.finish(e, null, msg.ok);
    } else if (typeof msg.err === "string") {
      this.finish(e, new WorkerError("APP_ERROR", msg.err, true));
    } else {
      const err = msg.err as { code?: unknown; message?: unknown };
      const code = typeof err.code === "number" ? err.code : -100;
      this.finish(e, new WorkerError(code, typeof err.message === "string" ? err.message : "worker error", true));
    }
  }

  /**
   * A reply came back for `e`: the worker is moving, and (unless it was a ping, which proves only that the process
   * started) it counts toward forgiving earlier restarts. A worker that answers once and then crashes, over and
   * over, never earns that, so it ends up dead instead of restarting forever.
   */
  private goodReply(e: Entry): void {
    this.progressAt = now();
    if (e.op === "ping") return;
    this.goodReplies++;
    if (this.goodReplies >= GOOD_REPLIES_TO_RESET || now() - this.startedAt >= HEALTHY_MS) this.failures = 0;
  }

  private onExit(child: ChildLike, info: ChildExit): void {
    if (child !== this.child) return;
    this.child = null;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const sent = [...this.inflight.values()];
    this.inflight.clear();
    this.abandoned.clear();
    const msg = `worker exited (code ${info.code}, signal ${info.signal})`;
    for (const e of sent) {
      this.finish(e, new WorkerError(this.closed ? "WORKER_CLOSED" : "WORKER_EXITED", msg, true));
    }
    this.o.onEvent?.({ type: "exit", worker: this.name, code: info.code, signal: info.signal, rejected: sent.length });
    if (this.closed) {
      if (this.closeKillTimer !== null) clearTimeout(this.closeKillTimer);
      this.closeKillTimer = null;
      for (const w of this.closeWaiters.splice(0)) w();
      return;
    }
    this.afterExit(msg, false);
  }

  /** Restarts after a short backoff, or marks the worker dead once `maxRestarts` is used up. */
  private afterExit(reason: string, spawnFailed: boolean): void {
    if (this.failures >= this.o.maxRestarts) {
      this.deadReason = `${this.name}: ${reason}; gave up after ${this.failures} restarts`;
      this.deadCode = spawnFailed ? "SPAWN_FAILED" : "WORKER_DEAD";
      for (const e of this.dequeueAll()) this.finish(e, new WorkerError(this.deadCode, this.deadReason, false));
      this.o.onEvent?.({ type: "dead", worker: this.name, reason: this.deadReason });
      return;
    }
    const delay = Math.min(25 * 2 ** this.failures, 1000);
    this.failures++;
    this.restarts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnChild();
    }, delay);
  }

  private onTimeout(e: Entry, timeoutMs: number): void {
    e.timer = null;
    if (e.done) return;
    const wasSent = e.sent;
    this.giveUp(e, new WorkerError("TIMEOUT", `no reply in ${timeoutMs} ms`, wasSent));
    // The worker answers in order. If nothing came back for longer than any call still in flight is willing to
    // wait, it is stuck, and every call behind this one is stuck too. Kill it; the exit handler restarts it.
    // A call with a long timeout (or none) keeps the worker alive for itself.
    const child = this.child;
    if (!wasSent || child === null) return;
    let limit = timeoutMs;
    for (const other of this.inflight.values()) {
      limit = other.timeoutMs === 0 ? Infinity : Math.max(limit, other.timeoutMs);
      if (limit === Infinity) return;
    }
    if (now() - this.progressAt >= limit) {
      this.o.onEvent?.({ type: "stall", worker: this.name, pid: child.pid });
      child.kill();
      // Treat it as gone now, so the calls behind get WORKER_EXITED rather than racing their own timers;
      // its exit event comes later and is ignored (it is no longer `this.child`).
      this.onExit(child, { code: null, signal: "SIGKILL" });
    }
  }

  /** Timeout or cancel: an unsent call leaves the queue; a sent one is abandoned (its late reply is dropped). */
  private giveUp(e: Entry, err: WorkerError): void {
    if (e.done) return;
    if (e.sent) {
      this.inflight.delete(e.id);
      this.abandoned.add(e.id);
    } else {
      const i = this.queue.indexOf(e);
      if (i >= 0) this.dequeue(i);
    }
    this.finish(e, err);
  }

  private finish(e: Entry, err: WorkerError | null, value?: unknown): void {
    if (e.done) return;
    e.done = true;
    if (e.timer !== null) clearTimeout(e.timer);
    e.timer = null;
    e.unlisten?.();
    e.unlisten = null;
    if (err === null) e.resolve(value);
    else e.reject(err);
  }

  private dequeue(i: number): void {
    const [e] = this.queue.splice(i, 1);
    if (e !== undefined) this.queueBytes -= e.bytes;
  }

  private dequeueAll(): Entry[] {
    this.queueBytes = 0;
    return this.queue.splice(0);
  }

  private stray(line: string): void {
    this.o.onEvent?.({ type: "stray", worker: this.name, line: line.length > 200 ? `${line.slice(0, 200)}…` : line });
  }

  private clearTimers(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.flushTimer = null;
    this.restartTimer = null;
  }
}
