/**
 * RS-V4 #183 (P2-8b): the TSX side of the engine sidecar. `EngineSupervisor` (#182) keeps the process alive; this
 * file is the transport on top of it, in the framing of docs/v4/WORKER_PROTOCOL.md plus the unsolicited event lines
 * of docs/v4/engine-sidecar-packaging.md:
 *
 * - request  `{"id": 7, "op": "zalo.reconnect", "args": {...}}`
 * - reply    `{"id": 7, "ok": ...}` or `{"id": 7, "err": {"code": -104, "message": "..."}}` or `{"id": 7, "err": "text"}`
 * - event    `{"event": "zalo-qr-code", "data": {...}}`, no id.
 *
 * An event line becomes `emitCoreEvent(name, data)`, so every screen hears it through `subscribeCoreEvents` (#184)
 * in the same way as a native core event. Replies are matched by id, never by order. A call that is in flight when
 * the engine exits fails with `WORKER_EXITED` (`maybeRan: true`): the op may have run. Engine ops are small, so there is
 * no queue: while NSH's stdin quota is full a call fails at once with `STDIN_FULL` (`maybeRan: false`).
 * Ids are numbers; the supervisor keeps the strings that start with `sup-` for its own pings.
 */
import { emitCoreEvent } from "../stores/coreEvents";
import { MAX_REPLY_BYTES, MAX_REQUEST_BYTES, WorkerError, overBytes, utf8Length } from "../worker/errors";
import {
  type EngineEvent,
  type EngineState,
  EngineSupervisor,
  type EngineSupervisorOptions,
  type Timers,
  realTimers,
} from "./supervisor";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface EngineClientOptions extends Omit<EngineSupervisorOptions, "onLine" | "onEvent"> {
  /** Where event lines go. Default: `emitCoreEvent`. */
  onCoreEvent?: (name: string, payload: unknown) => void;
  /** Lifecycle events of the supervisor, after the client has handled them. */
  onEvent?: (e: EngineEvent) => void;
  /** Longest wait for a reply; 0 = none. Default 30 s. */
  timeoutMs?: number;
}

export interface EngineCallOptions {
  timeoutMs?: number;
}

interface Pending {
  op: string;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: unknown;
}

export class EngineClient {
  private readonly sup: EngineSupervisor;
  private readonly timers: Timers;
  private readonly timeoutMs: number;
  private readonly onCoreEvent: (name: string, payload: unknown) => void;
  private readonly onEvent: ((e: EngineEvent) => void) | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(opts: EngineClientOptions) {
    this.timers = opts.timers ?? realTimers;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onCoreEvent = opts.onCoreEvent ?? emitCoreEvent;
    this.onEvent = opts.onEvent;
    this.sup = new EngineSupervisor({
      ...opts,
      timers: this.timers,
      onLine: (line) => this.onLine(line),
      onEvent: (e) => this.onSupervisorEvent(e),
    });
  }

  get state(): EngineState {
    return this.sup.state;
  }
  get pid(): number | null {
    return this.sup.pid;
  }
  get restarts(): number {
    return this.sup.restarts;
  }
  /** Calls waiting for a reply. */
  get inFlight(): number {
    return this.pending.size;
  }

  start(): void {
    this.sup.start();
  }

  /** Stops the engine; calls still in flight fail with `WORKER_EXITED` (the supervisor reports the exit first). */
  async stop(): Promise<void> {
    await this.sup.stop();
    this.failAll("WORKER_CLOSED", "the engine was stopped");
  }

  /** Runs one op. Rejects with `WorkerError`; `maybeRan` tells whether the engine may have run it. */
  call(op: string, args?: Record<string, unknown>, o: EngineCallOptions = {}): Promise<unknown> {
    const timeoutMs = o.timeoutMs ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(new WorkerError("INVALID_CALL", `timeoutMs must be 0 or more, got ${String(timeoutMs)}`, false));
    }
    const id = this.nextId++;
    let line: string;
    try {
      line = JSON.stringify(args === undefined ? { id, op } : { id, op, args });
    } catch (e) {
      return Promise.reject(new WorkerError("INVALID_CALL", `args of ${op} cannot be encoded: ${String(e)}`, false));
    }
    if (overBytes(line, MAX_REQUEST_BYTES - 1)) {
      return Promise.reject(new WorkerError("REQUEST_TOO_LARGE", `${op}: ${utf8Length(line) + 1} bytes is over ${MAX_REQUEST_BYTES}; send a file path instead`, false));
    }
    const state = this.sup.state;
    if (state !== "running") {
      const dead = state === "dead";
      return Promise.reject(new WorkerError(dead ? "WORKER_DEAD" : "WORKER_EXITED", `engine is ${state}`, false));
    }
    return new Promise<unknown>((resolve, reject) => {
      const entry: Pending = { op, resolve, reject, timer: null };
      this.pending.set(id, entry);
      try {
        this.sup.send(line);
      } catch (e) {
        this.pending.delete(id);
        const quota = (e as { code?: unknown } | null)?.code === "ERR_NSH_QUOTA_EXCEEDED";
        reject(new WorkerError(quota ? "STDIN_FULL" : "WORKER_EXITED", `${op}: ${e instanceof Error ? e.message : String(e)}`, false));
        return;
      }
      if (timeoutMs > 0) {
        entry.timer = this.timers.set(() => {
          if (this.pending.delete(id)) reject(new WorkerError("TIMEOUT", `${op}: no reply in ${timeoutMs} ms`, true));
        }, timeoutMs);
      }
    });
  }

  // ---- internals ----

  private onLine(line: string): void {
    if (overBytes(line, MAX_REPLY_BYTES)) return;
    let v: { id?: unknown; ok?: unknown; err?: unknown; event?: unknown; data?: unknown };
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
      v = parsed as typeof v;
    } catch {
      return;
    }
    if (typeof v.event === "string" && v.event !== "") {
      try {
        this.onCoreEvent(v.event, v.data ?? null);
      } catch {
        /* a listener's failure is not the engine's */
      }
      return;
    }
    if (typeof v.id !== "number") return;
    const entry = this.pending.get(v.id);
    if (entry === undefined) return; // late reply of a call that timed out
    this.pending.delete(v.id);
    if (entry.timer !== null) this.timers.clear(entry.timer);
    if ("ok" in v) {
      entry.resolve(v.ok);
    } else if ("err" in v) {
      const e = v.err;
      if (typeof e === "string") entry.reject(new WorkerError("APP_ERROR", e, true));
      else if (e !== null && typeof e === "object" && typeof (e as { code?: unknown }).code === "number") {
        entry.reject(new WorkerError((e as { code: number }).code, String((e as { message?: unknown }).message ?? ""), true));
      } else entry.reject(new WorkerError("BAD_REPLY", `${entry.op}: unreadable err`, true));
    } else {
      entry.reject(new WorkerError("BAD_REPLY", `${entry.op}: reply without ok or err`, true));
    }
  }

  private onSupervisorEvent(e: EngineEvent): void {
    if (e.type === "exit") this.failAll("WORKER_EXITED", `engine exited (code ${String(e.code)}, signal ${String(e.signal)})`);
    else if (e.type === "dead") this.failAll("WORKER_DEAD", e.reason);
    try {
      this.onEvent?.(e);
    } catch {
      /* a listener must not break the client */
    }
  }

  private failAll(code: "WORKER_EXITED" | "WORKER_DEAD" | "WORKER_CLOSED", message: string): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      if (p.timer !== null) this.timers.clear(p.timer);
      p.reject(new WorkerError(code, `${p.op}: ${message}`, true));
    }
  }
}
