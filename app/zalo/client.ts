/**
 * RS-V4 #370 (M4-UI): independent pure-TSX NDJSON client for the pure-Rul `rustsale-zalo-worker` sidecar.
 *
 * Uses the exact `docs/v4/WORKER_PROTOCOL.md` framing + unsolicited event push lines:
 * - request  `{"id": 7, "op": "zalo.reconnect", "args": {...}}`
 * - reply    `{"id": 7, "ok": ...}` or `{"id": 7, "err": {"code": -301, "message": "..."}}` or `{"id": 7, "err": "text"}`
 * - event    `{"event": "zalo-qr-code", "data": {...}}`, no id.
 *
 * Every unsolicited `{"event":...}` line is forwarded straight into `emitCoreEvent` (same bus as `EngineClient`),
 * so Settings QR login, Inbox, ConversationScreen, desktop notifications, and Outreach screens receive realtime
 * updates with zero listener regressions. Canonical alias mapping also bridges worker event aliases
 * (`zalo-qr-generated` -> `zalo-qr-code`, `zalo-qr-confirmed` -> `zalo-qr-success`,
 * `conversation-delta` -> `conversation-message-delta`, `conversations-changed` -> `conversation-invalidated`)
 * so both new and legacy screen listeners work seamlessly.
 */
import { emitCoreEvent } from "../stores/coreEvents";
import { MAX_REPLY_BYTES, MAX_REQUEST_BYTES, WorkerError, overBytes, utf8Length } from "../worker/errors";
import {
  type Timers,
  type ZaloWorkerEvent,
  type ZaloWorkerState,
  ZaloWorkerSupervisor,
  type ZaloWorkerSupervisorOptions,
  realTimers,
} from "./supervisor";

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Maps optional alias event names emitted by `rustsale-zalo-worker` to the legacy canonical
 * core event names subscribed by SettingsScreen, ConversationScreen, and shellDesktop.
 */
const CANONICAL_EVENT_ALIASES: Readonly<Record<string, string>> = {
  "zalo-qr-generated": "zalo-qr-code",
  "zalo-qr-confirmed": "zalo-qr-success",
  "conversation-delta": "conversation-message-delta",
  "conversations-changed": "conversation-invalidated",
};

/** Normalizes camelCase QR/scanned aliases onto snake_case fields expected by legacy UI listeners without clobbering existing fields. */
function normalizeEventPayload(eventName: string, raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  if (eventName === "zalo-qr-code" || eventName === "zalo-qr-generated") {
    const out: Record<string, unknown> = { ...r };
    if (out.qr_path === undefined && typeof r.qrPath === "string") out.qr_path = r.qrPath;
    if (out.image_base64 === undefined && typeof r.imageBase64 === "string") out.image_base64 = r.imageBase64;
    if (out.qr_raw === undefined && typeof r.qrRaw === "string") out.qr_raw = r.qrRaw;
    return out;
  }
  if (eventName === "zalo-qr-scanned") {
    const out: Record<string, unknown> = { ...r };
    if (out.display_name === undefined && typeof r.displayName === "string") out.display_name = r.displayName;
    return out;
  }
  return raw;
}

export interface ZaloWorkerClientOptions extends Omit<ZaloWorkerSupervisorOptions, "onLine" | "onEvent"> {
  /** Where unsolicited event lines go. Default: `emitCoreEvent`. */
  onCoreEvent?: (name: string, payload: unknown) => void;
  /** Lifecycle events of the supervisor, after the client has handled them. */
  onEvent?: (e: ZaloWorkerEvent) => void;
  /** Longest wait for a reply; 0 = none. Default 30 s. */
  timeoutMs?: number;
}

export interface ZaloWorkerCallOptions {
  timeoutMs?: number;
}

interface Pending {
  op: string;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: unknown;
}

export class ZaloWorkerClient {
  private readonly sup: ZaloWorkerSupervisor;
  private readonly timers: Timers;
  private readonly timeoutMs: number;
  private readonly onCoreEvent: (name: string, payload: unknown) => void;
  private readonly onEvent: ((e: ZaloWorkerEvent) => void) | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(opts: ZaloWorkerClientOptions) {
    this.timers = opts.timers ?? realTimers;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onCoreEvent = opts.onCoreEvent ?? emitCoreEvent;
    this.onEvent = opts.onEvent;
    this.sup = new ZaloWorkerSupervisor({
      ...opts,
      timers: this.timers,
      onLine: (line) => this.onLine(line),
      onEvent: (e) => this.onSupervisorEvent(e),
    });
  }

  get state(): ZaloWorkerState {
    return this.sup.state;
  }
  get pid(): number | null {
    return this.sup.pid;
  }
  get restarts(): number {
    return this.sup.restarts;
  }
  /** Last non-sensitive supervisor diagnostic (codes / phase only), or `null`. */
  get diagnostic(): string | null {
    return this.sup.diagnostic;
  }
  /** RS #432: the last 20 safe diagnostics (oldest first), including the worker's `zw diag` counters. */
  get diagnostics(): string[] {
    return this.sup.diagnostics;
  }
  /** `true` when `dead` is final (fatal exit code, missing binary or an explicit `stop()`): nothing will revive it. */
  get deadIsPermanent(): boolean {
    return this.sup.deadIsPermanent;
  }
  /** Calls currently waiting for a reply. */
  get inFlight(): number {
    return this.pending.size;
  }

  start(): void {
    this.sup.start();
  }

  /** RS #424: cheap health check for screens: revives a transiently `dead` worker or pings a quiet one. See `ZaloWorkerSupervisor.nudge`. */
  nudge(): boolean {
    return this.sup.nudge();
  }

  /** Stops the worker; calls still in flight fail with `WORKER_EXITED` / `WORKER_CLOSED`. */
  async stop(): Promise<void> {
    await this.sup.stop();
    this.failAll("WORKER_CLOSED", "the zalo worker was stopped");
  }

  /** Runs one NDJSON op on `rustsale-zalo-worker`. Rejects with `WorkerError`. */
  call(op: string, args?: Record<string, unknown>, o: ZaloWorkerCallOptions = {}): Promise<unknown> {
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
      return Promise.reject(
        new WorkerError(
          "REQUEST_TOO_LARGE",
          `${op}: ${utf8Length(line) + 1} bytes is over ${MAX_REQUEST_BYTES}; send a file path instead`,
          false,
        ),
      );
    }
    const state = this.sup.state;
    if (state !== "running") {
      const dead = state === "dead";
      return Promise.reject(new WorkerError(dead ? "WORKER_DEAD" : "WORKER_EXITED", `zalo worker is ${state}`, false));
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

  /** Every unsolicited `{"event":...}` line lands here; `RulSidecarClient` overrides it to track idle/busy state. */
  protected emitEvent(name: string, data: unknown): void {
    const payload = normalizeEventPayload(name, data);
    try {
      this.onCoreEvent(name, payload);
    } catch {
      /* a listener's failure is not the worker's */
    }
    const alias = CANONICAL_EVENT_ALIASES[name];
    if (alias !== undefined) {
      try {
        this.onCoreEvent(alias, payload);
      } catch {
        /* a listener's failure is not the worker's */
      }
    }
  }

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
      this.emitEvent(v.event, v.data ?? null);
      return;
    }
    if (typeof v.id !== "number") return;
    const entry = this.pending.get(v.id);
    if (entry === undefined) return;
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

  private onSupervisorEvent(e: ZaloWorkerEvent): void {
    if (e.type === "exit") this.failAll("WORKER_EXITED", `zalo worker exited (code ${String(e.code)}, signal ${String(e.signal)})`);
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
