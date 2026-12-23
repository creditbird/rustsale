/**
 * RS #536: pure-TSX NDJSON client and lifecycle supervisor for `rsale-daemon --desktop`.
 *
 * Wire contract with `rsale-daemon --desktop`:
 * - spawn    `/opt/rsale/rsale-daemon --desktop --data-dir <dataDir>` (+ `--port <port>` when `opts.port` is set)
 * - ping     `{"id":"sup-1","op":"ping"}\n` -> `{"id":"sup-1","ok":"pong"}\n`
 * - request  `{"id": <number>, "target": "wa" | "zalo" | "tg" | "daemon", "op": "<op>", "args": {...}}\n`
 * - reply    `{"id": <number>, "ok": ...}\n` or `{"id": <number>, "err": ...}\n`
 * - event    `{"event": "<name>", "data": ...}\n` (no id):
 *            channel events -> `emitCoreEvent` (with canonical Zalo aliases + payload normalization);
 *            `daemon-channel-state` -> `onChannelState` callback + `emitCoreEvent`.
 */
import { type Timers, realTimers } from "../engine/supervisor";
import { emitCoreEvent } from "../stores/coreEvents";
import { type ChildExit, type ChildLike, defaultSpawn } from "../worker/client";
import { MAX_REPLY_BYTES, MAX_REQUEST_BYTES, WorkerError, overBytes, utf8Length } from "../worker/errors";
import {
  type ZaloWorkerEvent,
  type ZaloWorkerState,
  ZALO_WORKER_DIAG_RING,
  ZALO_WORKER_NUDGE_MIN_GAP_MS,
  sanitizeWorkerDiagnostic,
} from "../zalo/supervisor";
import { DaemonError, daemonSpawnMessage, resolveDaemonCommand } from "./locate";

export { type Timers, realTimers };

export type DaemonTarget = "wa" | "zalo" | "tg" | "email" | "daemon";
export type DaemonChannelName = "wa" | "zalo" | "tg" | "email";
export type DaemonChannelStatus = "running" | "stopped" | "dead";

export interface DaemonChannelStatePayload {
  wa?: DaemonChannelStatus;
  zalo?: DaemonChannelStatus;
  tg?: DaemonChannelStatus;
  email?: DaemonChannelStatus;
  httpPort?: number;
  httpListening?: boolean;
}

/** RS #570: realtime account lifecycle push emitted by `rsale-daemon` (`daemon_pool.wl`). */
export interface AccountStatusChangedPayload {
  channelAccountId: number;
  channel: string;
  status: string;
  workerRunning: boolean;
  workerPid: number;
  pausedAt: string | null;
}

export interface DaemonInfoResult {
  mode: "primary" | "proxy";
  httpPort: number;
  httpListening: boolean;
  pid: number;
  channels: {
    worker?: string;
    wa?: DaemonChannelStatus;
    zalo?: DaemonChannelStatus;
    tg?: DaemonChannelStatus;
    email?: DaemonChannelStatus;
  };
}

export type DesktopDaemonSpawn = (command: string, args: string[]) => ChildLike;
export type DesktopDaemonState = ZaloWorkerState;
export type DesktopDaemonEvent = ZaloWorkerEvent;

export const DAEMON_USAGE_EXIT_CODE = 64;
export const DAEMON_LOCK_EXIT_CODE = 75;
export const DAEMON_CONFIG_EXIT_CODE = 78;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PLATFORM = "linux";
const MAX_OUTSTANDING_PINGS = 64;
const MAX_DIAG_PER_PROCESS = 8;
const MAX_ZW_DIAG_PER_PROCESS = 20;
const MAX_DIAG_LEN = 160;

const DEFAULTS = {
  startupTimeoutMs: 30_000,
  pingIntervalMs: 60_000,
  pingTimeoutMs: 15_000,
  maxRestarts: 5,
  backoffMs: [200, 1_000, 5_000],
  fatalExitCodes: [DAEMON_USAGE_EXIT_CODE, DAEMON_CONFIG_EXIT_CODE, DAEMON_LOCK_EXIT_CODE],
  healthyMs: 60_000,
  shutdownGraceMs: 2_000,
  recoverCooldownMs: [30_000, 60_000, 120_000, 300_000],
  autoRecover: true,
};

/**
 * Maps optional alias event names emitted by channel workers through `rsale-daemon` to the canonical
 * core event names subscribed by SettingsScreen, ConversationScreen, and shellDesktop.
 */
export const CANONICAL_EVENT_ALIASES: Readonly<Record<string, string>> = {
  "zalo-qr-generated": "zalo-qr-code",
  "zalo-qr-confirmed": "zalo-qr-success",
  "conversation-delta": "conversation-message-delta",
  "conversations-changed": "conversation-invalidated",
};

/** Normalizes camelCase QR/scanned aliases onto snake_case fields expected by legacy UI listeners without clobbering existing fields. */
export function normalizeEventPayload(eventName: string, raw: unknown): unknown {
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
  if (eventName === "account-status-changed") {
    const out: Record<string, unknown> = { ...r };
    if (out.channelAccountId === undefined && typeof r.channel_account_id === "number") {
      out.channelAccountId = r.channel_account_id;
    }
    if (out.workerRunning === undefined && typeof r.worker_running === "boolean") {
      out.workerRunning = r.worker_running;
    }
    if (out.workerPid === undefined && typeof r.worker_pid === "number") {
      out.workerPid = r.worker_pid;
    }
    if (out.pausedAt === undefined && (typeof r.paused_at === "string" || r.paused_at === null)) {
      out.pausedAt = r.paused_at;
    }
    return out;
  }
  return raw;
}

function parseChannelStatus(v: unknown): DaemonChannelStatus | undefined {
  return v === "running" || v === "stopped" || v === "dead" ? v : undefined;
}

function parseChannelStatePayload(raw: unknown): DaemonChannelStatePayload | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: DaemonChannelStatePayload = {};
  const wa = parseChannelStatus(r.wa);
  const zalo = parseChannelStatus(r.zalo);
  const tg = parseChannelStatus(r.tg);
  const email = parseChannelStatus(r.email);
  if (wa !== undefined) out.wa = wa;
  if (zalo !== undefined) out.zalo = zalo;
  if (tg !== undefined) out.tg = tg;
  if (email !== undefined) out.email = email;
  if (typeof r.httpPort === "number" && Number.isFinite(r.httpPort)) out.httpPort = r.httpPort;
  if (typeof r.httpListening === "boolean") out.httpListening = r.httpListening;
  return out;
}

export interface DesktopDaemonClientOptions {
  /** The app data dir (`process.dataDir`). Passed as `--data-dir`. Must be absolute and free of control chars. */
  dataDir: string;
  /** Optional HTTP port override (tests/dev): appends `["--port", String(port)]`. */
  port?: number;
  /** Absolute path override (tests, dev builds); default is `/opt/rsale/rsale-daemon`. */
  command?: string;
  platform?: string;
  /** Optional env map (tests/harnesses); non-test app code never reads `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  spawn?: DesktopDaemonSpawn;
  /** Longest wait for the first `pong` after spawn. Default 30 s. */
  startupTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /** Restarts in a row without a healthy run before transitioning to `dead`. */
  maxRestarts?: number;
  /** Delay before restart n (1-based); last value repeats. */
  backoffMs?: number[];
  /** Exit codes that transition straight to `dead` without restarting (default `[64, 78, 75]`). */
  fatalExitCodes?: number[];
  /** A process that stays alive this long resets the consecutive failure counter. */
  healthyMs?: number;
  shutdownGraceMs?: number;
  /** Cooldown before an automatic revival from a transient `dead` (n-th revival, 1-based; last value repeats). */
  recoverCooldownMs?: number[];
  /** Set `false` to never revive a `dead` daemon automatically (default `true`). */
  autoRecover?: boolean;
  /** Longest wait for a reply; 0 = none. Default 30 s. */
  timeoutMs?: number;
  timers?: Timers;
  /** Where unsolicited event lines go. Default: `emitCoreEvent`. */
  onCoreEvent?: (name: string, payload: unknown) => void;
  /** Invoked whenever `{"event":"daemon-channel-state","data":...}` arrives on stdout. */
  onChannelState?: (state: DaemonChannelStatePayload) => void;
  /** Lifecycle events of the supervisor, after the client has handled them. */
  onEvent?: (e: DesktopDaemonEvent) => void;
}

export interface DesktopDaemonCallOptions {
  timeoutMs?: number;
}

interface Pending {
  target: DaemonTarget;
  op: string;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: unknown;
  /** Monotonic timestamp (`timers.now() + timeoutMs`) when this RPC times out, or `Infinity` when `timeoutMs === 0`. */
  deadlineAt: number;
}

export class DesktopDaemonClient {
  private readonly o: {
    dataDir: string;
    port: number | undefined;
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
  private readonly spawnFn: DesktopDaemonSpawn;
  private readonly timers: Timers;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly onCoreEvent: (name: string, payload: unknown) => void;
  private readonly onChannelState: ((state: DaemonChannelStatePayload) => void) | undefined;
  private readonly onEvent: ((e: DesktopDaemonEvent) => void) | undefined;

  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  private child: ChildLike | null = null;
  private st: DesktopDaemonState = "stopped";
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
  private userStopped = false;
  private recoverTimer: unknown = null;
  private recoverAttempt = 0;
  private lastLaunchAt = Number.NEGATIVE_INFINITY;
  private diagCount = 0;
  private zwDiagCount = 0;
  private diagRing: string[] = [];
  private lastDiag: string | null = null;

  constructor(opts: DesktopDaemonClientOptions) {
    if (/[\x00-\x1f\x7f]/u.test(opts.dataDir)) {
      throw new DaemonError("SPAWN_FAILED", "dataDir must not contain control characters", false);
    }
    if (!opts.dataDir.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(opts.dataDir)) {
      throw new DaemonError("SPAWN_FAILED", `dataDir must be absolute, got "${opts.dataDir}"`, false);
    }
    if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535)) {
      throw new DaemonError("SPAWN_FAILED", `port must be an integer 0..65535, got ${String(opts.port)}`, false);
    }
    this.o = {
      dataDir: opts.dataDir,
      port: opts.port,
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
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onCoreEvent = opts.onCoreEvent ?? emitCoreEvent;
    this.onChannelState = opts.onChannelState;
    this.onEvent = opts.onEvent;
    const platform = opts.platform ?? DEFAULT_PLATFORM;
    this.command = resolveDaemonCommand(opts.command, platform, opts.env);
  }

  get state(): DesktopDaemonState {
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
  get diagnostic(): string | null {
    return this.lastDiag;
  }
  get diagnostics(): string[] {
    return this.diagRing.slice();
  }
  get deadIsPermanent(): boolean {
    return this.st === "dead" && (this.deadFatal || this.userStopped || !this.o.autoRecover);
  }
  get inFlight(): number {
    return this.pending.size;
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

  nudge(): boolean {
    if (this.st === "running") {
      if (this.hasActiveLongRpc()) {
        this.scheduleDeferredPing();
        return false;
      }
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

  async stop(): Promise<void> {
    this.userStopped = true;
    this.clearRecover();
    if (this.st === "stopped" || this.st === "dead") {
      this.restartAfterStop = false;
      this.clearAll();
      this.failAll("WORKER_CLOSED", "the desktop daemon was stopped");
      return;
    }
    if (this.st === "stopping") {
      this.restartAfterStop = false;
      await (this.stopPromise ?? Promise.resolve());
      this.failAll("WORKER_CLOSED", "the desktop daemon was stopped");
      return;
    }
    this.stopping = true;
    this.restartAfterStop = false;
    this.st = "stopping";
    this.clearAll();
    const child = this.child;
    if (child === null) {
      this.finishStop(true);
      this.failAll("WORKER_CLOSED", "the desktop daemon was stopped");
      return;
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
    await p;
    this.failAll("WORKER_CLOSED", "the desktop daemon was stopped");
  }

  /** Sends one targeted NDJSON RPC request `{"id", "target", "op", "args"}` to `rsale-daemon --desktop`. */
  callTarget(
    target: DaemonTarget,
    op: string,
    args?: Record<string, unknown>,
    o: DesktopDaemonCallOptions = {},
  ): Promise<unknown> {
    const timeoutMs = o.timeoutMs ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(
        new WorkerError("INVALID_CALL", `timeoutMs must be 0 or more, got ${String(timeoutMs)}`, false),
      );
    }
    const id = this.nextId++;
    let line: string;
    try {
      line = JSON.stringify({ id, target, op, args: args ?? {} });
    } catch (e) {
      return Promise.reject(
        new WorkerError("INVALID_CALL", `args of ${target}:${op} cannot be encoded: ${String(e)}`, false),
      );
    }
    if (overBytes(line, MAX_REQUEST_BYTES - 1)) {
      return Promise.reject(
        new WorkerError(
          "REQUEST_TOO_LARGE",
          `${target}:${op}: ${utf8Length(line) + 1} bytes is over ${MAX_REQUEST_BYTES}; send a file path instead`,
          false,
        ),
      );
    }
    if (this.st !== "running" || this.child === null || this.stopping) {
      const dead = this.st === "dead";
      return Promise.reject(
        new WorkerError(dead ? "WORKER_DEAD" : "WORKER_EXITED", this.deadReason ?? `desktop daemon is ${this.st}`, false),
      );
    }
    const child = this.child;
    return new Promise<unknown>((resolve, reject) => {
      const deadlineAt = timeoutMs > 0 ? this.timers.now() + timeoutMs : Number.POSITIVE_INFINITY;
      const entry: Pending = { target, op, resolve, reject, timer: null, deadlineAt };
      this.pending.set(id, entry);
      try {
        child.write(line + "\n");
      } catch (e) {
        this.pending.delete(id);
        const quota = (e as { code?: unknown } | null)?.code === "ERR_NSH_QUOTA_EXCEEDED";
        reject(
          new WorkerError(
            quota ? "STDIN_FULL" : "WORKER_EXITED",
            `${target}:${op}: ${e instanceof Error ? e.message : String(e)}`,
            false,
          ),
        );
        return;
      }
      if (timeoutMs > 0) {
        entry.timer = this.timers.set(() => {
          if (this.pending.delete(id)) {
            reject(new WorkerError("TIMEOUT", `${target}:${op}: no reply in ${timeoutMs} ms`, true));
          }
        }, timeoutMs);
      }
    });
  }

  // ---- internals ----

  private spawnArgs(): string[] {
    const args = ["--desktop", "--data-dir", this.o.dataDir];
    if (this.o.port !== undefined) {
      args.push("--port", String(this.o.port));
    }
    return args;
  }

  private emitEvent(name: string, data: unknown): void {
    if (name === "daemon-channel-state") {
      const parsed = parseChannelStatePayload(data);
      if (parsed !== null) {
        try {
          this.onChannelState?.(parsed);
        } catch {
          /* listener failure must not break daemon transport */
        }
      }
    }
    const payload = normalizeEventPayload(name, data);
    try {
      this.onCoreEvent(name, payload);
    } catch {
      /* a listener's failure is not the daemon's */
    }
    const alias = CANONICAL_EVENT_ALIASES[name];
    if (alias !== undefined) {
      try {
        this.onCoreEvent(alias, payload);
      } catch {
        /* a listener's failure is not the daemon's */
      }
    }
  }

  private emitSupervisor(e: DesktopDaemonEvent): void {
    if (e.type === "exit") {
      this.failAll("WORKER_EXITED", `desktop daemon exited (code ${String(e.code)}, signal ${String(e.signal)})`);
    } else if (e.type === "dead") {
      this.failAll("WORKER_DEAD", e.reason);
    }
    try {
      this.onEvent?.(e);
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
      child = this.spawnFn(this.command, this.spawnArgs());
    } catch (err) {
      const m = daemonSpawnMessage(this.command, err);
      this.failure(m.message, !m.retry);
      return;
    }
    this.child = child;
    this.gen++;
    this.startedAt = this.timers.now();
    this.emitSupervisor({ type: "start", pid: child.pid, generation: this.gen });
    child.on("stdout", ((line: string) => this.onStdoutLine(child, line)) as (p: never) => void);
    child.on("exit", ((info: ChildExit) => this.onExit(child, info)) as (p: never) => void);
    child.on("stderr", ((line: string) => this.onStderr(child, line)) as (p: never) => void);
    this.sendPing(this.o.startupTimeoutMs);
  }

  /** Longest remaining deadline (ms) across all in-flight RPCs, or `0` when none are pending. */
  private longestPendingRpcRemainingMs(now: number): number {
    let maxRemaining = 0;
    for (const entry of this.pending.values()) {
      const remaining = entry.deadlineAt - now;
      if (remaining > maxRemaining) maxRemaining = remaining;
    }
    return maxRemaining;
  }

  /**
   * RS #553: true when the daemon is already running and has at least one in-flight RPC whose valid
   * deadline still has more than `pingTimeoutMs` remaining (e.g. a 180 s Telegram media download).
   * Deferring the watchdog ping prevents falsely killing `rsale-daemon` while a long worker op runs.
   */
  private hasActiveLongRpc(): boolean {
    if (!this.firstPongSeen || this.pending.size === 0) return false;
    return this.longestPendingRpcRemainingMs(this.timers.now()) > this.o.pingTimeoutMs;
  }

  private scheduleDeferredPing(): void {
    if (this.pingTimer !== null) {
      this.timers.clear(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.stopping || this.st === "stopping" || this.child === null) return;
    const remaining = this.longestPendingRpcRemainingMs(this.timers.now());
    const deferBy =
      !Number.isFinite(remaining) || remaining <= this.o.pingTimeoutMs
        ? this.o.pingIntervalMs
        : Math.min(this.o.pingIntervalMs, Math.max(1, remaining - this.o.pingTimeoutMs));
    this.pingTimer = this.timers.set(() => {
      this.pingTimer = null;
      if (this.hasActiveLongRpc()) {
        this.scheduleDeferredPing();
        return;
      }
      this.sendPing(this.o.pingTimeoutMs);
    }, deferBy);
  }

  private scheduleNextPing(): void {
    if (this.pingTimer !== null) {
      this.timers.clear(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.stopping || this.st === "stopping" || this.child === null) return;
    this.pingTimer = this.timers.set(() => {
      this.pingTimer = null;
      if (this.hasActiveLongRpc()) {
        this.scheduleDeferredPing();
        return;
      }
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
      this.emitSupervisor({ type: "ping-write-error", pid: child.pid, error: String(err) });
    }
    if (this.child !== child || this.pendingPing !== id || this.stopping) return;
    this.timeoutTimer = this.timers.set(() => {
      this.timeoutTimer = null;
      if (this.pendingPing !== id || this.child !== child || this.stopping) return;
      if (this.hasActiveLongRpc()) {
        this.pendingPing = null;
        this.scheduleDeferredPing();
        return;
      }
      this.emitSupervisor({ type: "stall", pid: child.pid });
      this.diag(child.pid, "stall", `no pong in ${timeoutMs} ms, killing pid ${child.pid}`);
      try {
        child.kill();
      } catch {
        /* exit handler still runs */
      }
    }, timeoutMs);
  }

  private onStdoutLine(child: ChildLike, line: string): void {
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
    this.handleProtocolLine(line);
  }

  private handleProtocolLine(line: string): void {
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
      } else {
        entry.reject(new WorkerError("BAD_REPLY", `${entry.target}:${entry.op}: unreadable err`, true));
      }
    } else {
      entry.reject(new WorkerError("BAD_REPLY", `${entry.target}:${entry.op}: reply without ok or err`, true));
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
      this.emitSupervisor({ type: "ready", pid: child.pid, ms: t - this.startedAt });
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
    this.emitSupervisor({ type: "exit", code: info.code, signal: info.signal, expected });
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
      ? `desktop daemon exited with fatal code ${String(info.code)} (e.g. configuration or data dir lock error)`
      : `desktop daemon exited (code ${String(info.code)}, signal ${String(info.signal)})`;
    this.failure(reason, fatal);
  }

  private finishStop(clean: boolean): void {
    const wantRestart = this.restartAfterStop;
    this.restartAfterStop = false;
    this.stopping = false;
    this.st = "stopped";
    this.emitSupervisor({ type: "stopped", clean });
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
      this.emitSupervisor({ type: "dead", reason: this.deadReason });
      this.diag(null, "dead", fatal ? "dead (fatal, no automatic recovery)" : `dead after ${this.o.maxRestarts} restarts`);
      this.scheduleRecover();
      return;
    }
    const delay = this.o.backoffMs[Math.min(this.failures, this.o.backoffMs.length) - 1] ?? 1_000;
    this.st = "backoff";
    this.restartTotal++;
    this.emitSupervisor({ type: "restart", attempt: this.failures, delayMs: delay });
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
    if (this.diagRing.length > ZALO_WORKER_DIAG_RING) {
      this.diagRing.splice(0, this.diagRing.length - ZALO_WORKER_DIAG_RING);
    }
    this.emitSupervisor({ type: "diag", pid, source, detail });
  }

  private scheduleRecover(): void {
    if (!this.o.autoRecover || this.deadFatal || this.userStopped || this.stopping) return;
    this.clearRecover();
    const delay =
      this.o.recoverCooldownMs[Math.min(this.recoverAttempt, this.o.recoverCooldownMs.length - 1)] ?? 300_000;
    this.recoverAttempt++;
    this.emitSupervisor({ type: "recover", attempt: this.recoverAttempt, delayMs: delay });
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

  private failAll(code: "WORKER_EXITED" | "WORKER_DEAD" | "WORKER_CLOSED", message: string): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      if (p.timer !== null) this.timers.clear(p.timer);
      p.reject(new WorkerError(code, `${p.target}:${p.op}: ${message}`, true));
    }
  }
}
