/**
 * RS #742: In-process `nsh-rul` (`RLFX` v1) transport for `WorkerPool`.
 *
 * Speaks the fixed `RWF1` / `RWR1` binary framing contract against `librsale_worker.{so,dylib,dll}`:
 *   - `rsale_worker_abi_version()` via `callI64` must return `1`.
 *   - `rsale_worker_call(req, out)` via `callBytesAsync` runs off the UI thread on NSH's blocking pool.
 *
 * Memory & concurrency safety invariants:
 *   1. Each `RulWorkerLane` (`writer`, `reader1`, ...) is a strictly serialized actor queue: at any
 *      instant at most ONE native blocking thread touches a lane's `sqlite3*` handles (0 race, 0 UAF).
 *   2. Different lanes hold distinct `sqlite3*` connections (`rw` vs `ro`) and execute concurrently
 *      via `callBytesAsync` in SQLite WAL mode.
 *   3. When a caller times out or aborts an in-flight call, the caller rejects immediately
 *      (`TIMEOUT` / `CANCELLED`, `maybeRan: true`), while the lane actor still waits for the native
 *      call to return before dispatching the next call or `db.close` on that lane.
 *   4. `close()` rejects queued unsent calls immediately (`WORKER_CLOSED`, `maybeRan: false`), waits
 *      for any in-flight native call on each lane to exit, sends `db.close` for every still-open
 *      `sqlite3*` on each lane (zeroing handles), and only calls `RulModule.close()` after every lane
 *      has closed all its database handles.
 */
import { RulModule } from "nsh-rul";
import process from "process";
import type { SendOptions, WorkerEvent } from "./client";
import { MAX_REPLY_BYTES, MAX_REQUEST_BYTES, WorkerError } from "./errors";
import { isAbsolutePath, libLoadFailureMessage } from "./locate";

/** Expected return value from `rsale_worker_abi_version()`. */
export const RUL_WORKER_ABI_VERSION = 1;
export const RUL_ABI_VERSION_SYMBOL = "rsale_worker_abi_version";
export const RUL_CALL_SYMBOL = "rsale_worker_call";

/** Little-endian `"RWF1"` magic (`0x31465752`). */
export const RWF1_MAGIC = 0x31465752;
export const RWF1_HEADER_BYTES = 32;
export const RWF1_FLAG_HAS_BASE_DIR = 0x1;

/** Little-endian `"RWR1"` magic (`0x31525752`). */
export const RWR1_MAGIC = 0x31525752;
export const RWR1_HEADER_BYTES = 24;
export const RWR1_OK_COMPLETE = 0;
export const RWR1_BUFFER_TOO_SMALL = 1;
export const RWR1_FRAME_ERROR = 2;

/** Adaptive `outCapacity` tiers for `callBytesAsync`. */
export const OUT_CAPACITY_SMALL = 16_384;
export const OUT_CAPACITY_MEDIUM = 65_536;
export const OUT_CAPACITY_LARGE = 262_144;
export const OUT_CAPACITY_MAX = RWR1_HEADER_BYTES + MAX_REPLY_BYTES;

const SMALL_OPS: ReadonlySet<string> = new Set([
  "ping",
  "db.open",
  "db.close",
  "conversations.inboxCounts",
]);

const LARGE_READ_OPS: ReadonlySet<string> = new Set([
  "conversations.inboxPage",
  "conversations.inboxTop",
  "conversations.timeline",
  "conversationActions.identityTimeline",
  "conversationActions.contactTimeline",
  "leads.page",
  "leads.listAll",
]);

const LOAD_ERROR_CODES: ReadonlySet<string> = new Set([
  "RUL_LOAD_FAILED",
  "RUL_SYMBOL_NOT_FOUND",
  "RUL_INVALID_SYMBOL",
]);

const PRECALL_ABI_ERROR_CODES: ReadonlySet<string> = new Set([
  "RUL_ABI_ERR_NULL_DESC",
  "RUL_ABI_ERR_BAD_PTR",
  "RUL_ABI_ERR_BOUNDS",
  "RUL_ABI_ERR_OVERLAP",
  "RUL_OUT_CAPACITY_EXCEEDED",
  "RUL_UNSUPPORTED_ARITY",
]);

const TRAP_AND_POSTCALL_ERROR_CODES: ReadonlySet<string> = new Set([
  "RUL_TRAP_CONTRACT_FAILED",
  "RUL_TRAP_BOUNDS_OOB",
  "RUL_TRAP_INT_DIV_ERR",
  "RUL_TRAP_CAST_ERR",
  "RUL_TRAP_REGION_OOM",
  "RUL_TRAP_STACK_OVERFLOW",
  "RUL_TRAP_INDIRECT_CALL_OOB",
  "RUL_ABI_INVALID_RESULT",
  "RUL_OUTPUT_LEN_INVALID",
  "RUL_UNKNOWN_STATUS",
  "RUL_TASK_FAILED",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Minimal interface matching `RulModule` from `"nsh-rul"` (and fake modules in unit tests). */
export interface RulModuleLike {
  readonly isOpen: boolean;
  close(): void;
  callBytes(symbol: string, input: Uint8Array, outCapacity: number): Uint8Array;
  callBytesAsync(symbol: string, input: Uint8Array, outCapacity: number): Promise<Uint8Array>;
  callI64(symbol: string, args?: number[] | null): number;
  callF64(symbol: string, args?: number[] | null): number;
}

export type OpenRulModuleFn = (path: string) => RulModuleLike;

export const defaultOpenRulModule: OpenRulModuleFn = (path) =>
  RulModule.open(path) as unknown as RulModuleLike;

export interface Rwf1Request {
  flags?: number;
  dbHandleH: number | bigint;
  dbPtr: bigint;
  baseDir?: string;
  json: string | Uint8Array;
}

export interface Rwr1Response {
  respFlags: number;
  outDbPtr: bigint;
  fullJsonLen: number;
  reserved: number;
  payload: Uint8Array;
}

/** Encodes a `RWF1` little-endian request frame with 64-bit BigInt `db_ptr` preservation. */
export function encodeRwf1(req: Rwf1Request): Uint8Array {
  const baseDirBytes =
    req.baseDir !== undefined && req.baseDir !== "" ? encoder.encode(req.baseDir) : new Uint8Array(0);
  const jsonBytes = typeof req.json === "string" ? encoder.encode(req.json) : req.json;
  const flags = ((req.flags ?? 0) | (baseDirBytes.byteLength > 0 ? RWF1_FLAG_HAS_BASE_DIR : 0)) >>> 0;
  const out = new Uint8Array(RWF1_HEADER_BYTES + baseDirBytes.byteLength + jsonBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, RWF1_MAGIC, true);
  view.setUint32(4, flags, true);
  view.setBigInt64(8, typeof req.dbHandleH === "bigint" ? req.dbHandleH : BigInt(req.dbHandleH), true);
  view.setBigInt64(16, req.dbPtr, true);
  view.setUint32(24, baseDirBytes.byteLength >>> 0, true);
  view.setUint32(28, jsonBytes.byteLength >>> 0, true);
  if (baseDirBytes.byteLength > 0) out.set(baseDirBytes, RWF1_HEADER_BYTES);
  if (jsonBytes.byteLength > 0) out.set(jsonBytes, RWF1_HEADER_BYTES + baseDirBytes.byteLength);
  return out;
}

/** Decodes and fail-closes a `RWR1` little-endian response frame (`reserved != 0` is rejected). */
export function decodeRwr1(buf: Uint8Array): Rwr1Response {
  if (buf.byteLength < RWR1_HEADER_BYTES) {
    throw new WorkerError(
      "BAD_REPLY",
      `RWR1 response truncated (${buf.byteLength} < ${RWR1_HEADER_BYTES} bytes)`,
      true,
    );
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== RWR1_MAGIC) {
    throw new WorkerError("BAD_REPLY", `invalid RWR1 magic 0x${magic.toString(16)}`, true);
  }
  const respFlags = view.getUint32(4, true);
  const outDbPtr = view.getBigInt64(8, true);
  const fullJsonLen = view.getUint32(16, true);
  const reserved = view.getUint32(20, true);
  if (reserved !== 0) {
    throw new WorkerError(
      "BAD_REPLY",
      `RWR1 non-zero reserved word 0x${reserved.toString(16)} (fail-closed)`,
      true,
    );
  }
  if (
    respFlags !== RWR1_OK_COMPLETE &&
    respFlags !== RWR1_BUFFER_TOO_SMALL &&
    respFlags !== RWR1_FRAME_ERROR
  ) {
    throw new WorkerError("BAD_REPLY", `unknown RWR1 resp_flags ${respFlags}`, true);
  }
  return {
    respFlags,
    outDbPtr,
    fullJsonLen,
    reserved,
    payload: buf.subarray(RWR1_HEADER_BYTES),
  };
}

/**
 * Selects the initial `outCapacity` for `rsale_worker_call`:
 *   - Lifecycle / small ops (`ping`, `db.open`, `db.close`, `conversations.inboxCounts`, `settings.*`): 16 KiB
 *   - Large read ops (`conversations.inboxPage`, `conversations.timeline`, `leads.page`, `leads.listAll`): 256 KiB
 *   - Other reads & keyed writes (`KEYED_OPS`): 64 KiB
 *   - Unkeyed writes: `24 + MAX_REPLY_BYTES` upfront so a committed write never hits `BUFFER_TOO_SMALL`
 */
export function initialOutCapacity(op: string, isRead: boolean, isKeyedWrite: boolean): number {
  if (op === "ping" || op === "db.open" || op === "db.close") return OUT_CAPACITY_SMALL;
  if (!isRead && !isKeyedWrite) return OUT_CAPACITY_MAX;
  if (SMALL_OPS.has(op) || op.startsWith("settings.")) return OUT_CAPACITY_SMALL;
  if (isRead && LARGE_READ_OPS.has(op)) return OUT_CAPACITY_LARGE;
  return OUT_CAPACITY_MEDIUM;
}

/** Maps any `nsh-rul` native error (`RUL_*`, traps 70..=76, ABI -1..-4) to a structured `WorkerError`. */
export function mapRulError(
  err: unknown,
  maybeRan: boolean,
  phase: "load" | "call" = "call",
  libPath?: string,
): WorkerError {
  if (err instanceof WorkerError) return err;
  const rec = err as { code?: unknown; status?: unknown; reserved?: unknown; message?: unknown } | null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const status = typeof rec?.status === "number" ? rec.status : undefined;
  const reserved = typeof rec?.reserved === "number" ? rec.reserved : undefined;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const metaParts: string[] = [];
  if (code !== "") metaParts.push(`code=${code}`);
  if (status !== undefined) metaParts.push(`status=${status}`);
  if (reserved !== undefined) metaParts.push(`reserved=0x${reserved.toString(16)}`);
  const meta = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
  const detail =
    phase === "load" && libPath !== undefined
      ? `${libLoadFailureMessage(libPath, rawMsg)}${meta}`
      : `${rawMsg}${meta}`;

  if (LOAD_ERROR_CODES.has(code)) {
    return new WorkerError("SPAWN_FAILED", detail, false);
  }
  if (code === "RUL_MODULE_CLOSED") {
    return new WorkerError("WORKER_CLOSED", detail, false);
  }
  if (PRECALL_ABI_ERROR_CODES.has(code)) {
    return new WorkerError("BAD_REPLY", detail, false);
  }
  if (TRAP_AND_POSTCALL_ERROR_CODES.has(code)) {
    return new WorkerError("BAD_REPLY", detail, maybeRan);
  }
  if (phase === "load") {
    return new WorkerError("SPAWN_FAILED", detail, false);
  }
  return new WorkerError("BAD_REPLY", detail, maybeRan);
}

/** Shared interface implemented by both `WorkerProcess` and `RulWorkerLane`. */
export interface WorkerLaneLike {
  readonly name: string;
  readonly pid: number | null;
  readonly generation: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly restartCount: number;
  readonly dead: boolean;
  readonly isClosed: boolean;
  call<T = unknown>(op: string, args?: Record<string, unknown>, opts?: SendOptions): Promise<T>;
  kill(): void;
  close(): Promise<void>;
}

export interface SharedRulRuntimeOptions {
  libPath: string;
  cwd?: string;
  rulModule?: RulModuleLike;
  openRulModule?: OpenRulModuleFn;
  readDataDir?: () => string | undefined;
}

function readProcessDataDir(): string | undefined {
  const dir = (process as { dataDir?: string | null }).dataDir;
  return typeof dir === "string" && dir !== "" ? dir : undefined;
}

/**
 * Owns the single shared `RulModule` handle across all lanes in an in-process `WorkerPool`,
 * verifies `rsale_worker_abi_version() === 1`, resolves `baseDir` without `chdir()`, and closes
 * the module strictly after every lane has closed its SQLite handles.
 */
export class SharedRulRuntime {
  readonly libPath: string;
  private readonly explicitCwd: string | undefined;
  private readonly preopenedMod: RulModuleLike | undefined;
  private readonly openRulModule: OpenRulModuleFn;
  private readonly readDataDir: () => string | undefined;
  private mod: RulModuleLike | null = null;
  private openErr: WorkerError | null = null;
  private closed = false;

  constructor(opts: SharedRulRuntimeOptions) {
    if (opts.cwd !== undefined && !isAbsolutePath(opts.cwd)) {
      throw new WorkerError(
        "INVALID_CALL",
        `worker baseDir "${opts.cwd}" is empty or not an absolute path`,
        false,
      );
    }
    this.libPath = opts.libPath;
    this.explicitCwd = opts.cwd;
    this.preopenedMod = opts.rulModule;
    this.openRulModule = opts.openRulModule ?? defaultOpenRulModule;
    this.readDataDir = opts.readDataDir ?? readProcessDataDir;
  }

  get isOpen(): boolean {
    return !this.closed && this.mod !== null && this.mod.isOpen;
  }

  get hasFatalError(): boolean {
    return this.openErr !== null;
  }

  /** Resolves `baseDir` (`opts.cwd ?? process.dataDir`) and fails closed if missing or non-absolute. */
  resolveBaseDir(): string {
    const dir = this.explicitCwd ?? this.readDataDir();
    if (typeof dir !== "string" || !isAbsolutePath(dir)) {
      throw new WorkerError(
        "INVALID_CALL",
        `worker baseDir is missing or not an absolute path (${String(dir)}); pass PoolOptions.cwd or set process.dataDir`,
        false,
      );
    }
    return dir;
  }

  /** Opens and ABI-verifies the shared `RulModule` once; caches fatal open/ABI errors. */
  ensureModule(): RulModuleLike {
    if (this.closed) throw new WorkerError("WORKER_CLOSED", "worker runtime closed", false);
    if (this.mod !== null) {
      if (!this.mod.isOpen) throw new WorkerError("WORKER_CLOSED", "Rul module is closed", false);
      return this.mod;
    }
    if (this.openErr !== null) throw this.openErr;

    let opened: RulModuleLike;
    try {
      opened = this.preopenedMod ?? this.openRulModule(this.libPath);
    } catch (err) {
      this.openErr = mapRulError(err, false, "load", this.libPath);
      throw this.openErr;
    }

    try {
      const abiVersion = opened.callI64(RUL_ABI_VERSION_SYMBOL);
      if (abiVersion !== RUL_WORKER_ABI_VERSION) {
        try {
          opened.close();
        } catch {
          // ignore close error on ABI mismatch
        }
        this.openErr = new WorkerError(
          "SPAWN_FAILED",
          `unsupported ${RUL_ABI_VERSION_SYMBOL} for ${this.libPath}: expected ${RUL_WORKER_ABI_VERSION}, got ${String(abiVersion)}`,
          false,
        );
        throw this.openErr;
      }
    } catch (err) {
      try {
        if (opened.isOpen) opened.close();
      } catch {
        // ignore close error after ABI probe failure
      }
      this.openErr = mapRulError(err, false, "load", this.libPath);
      throw this.openErr;
    }

    this.mod = opened;
    return opened;
  }

  /** Closes the underlying `RulModule`. Must only be called after every lane has completed `db.close`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const mod = this.mod ?? this.preopenedMod ?? null;
    this.mod = null;
    if (mod !== null && mod.isOpen) {
      try {
        mod.close();
      } catch {
        // best-effort teardown
      }
    }
  }
}

export interface RulLaneOptions {
  timeoutMs: number;
  maxQueued: number;
  maxQueuedBytes: number;
  isReadOp: (op: string) => boolean;
  isKeyedWriteOp: (op: string) => boolean;
  onEvent?: (e: WorkerEvent) => void;
}

interface LaneTask {
  id: number;
  op: string;
  jsonBytes: Uint8Array;
  dbHandleH: number;
  baseDir: string | undefined;
  isRead: boolean;
  isKeyedWrite: boolean;
  sent: boolean;
  done: boolean;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: ReturnType<typeof setTimeout> | null;
  unlisten: (() => void) | null;
}

/**
 * One serialized actor lane (`writer` or `readerN`) over the shared `RulModule`.
 * Guarantees at most one in-flight `callBytesAsync` touches this lane's `sqlite3*` handles at any time.
 */
export class RulWorkerLane implements WorkerLaneLike {
  readonly name: string;
  private readonly runtime: SharedRulRuntime;
  private readonly o: RulLaneOptions;
  /** Maps this lane's worker handle (`h`) to its opaque 64-bit `sqlite3*` pointer (`BigInt`). */
  private readonly ptrByWorkerH = new Map<number, bigint>();
  private readonly queue: LaneTask[] = [];
  private queueBytes = 0;
  private activeTask: LaneTask | null = null;
  private activeNativeDone: Promise<void> = Promise.resolve();
  private nextId = 1;
  private started = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(name: string, runtime: SharedRulRuntime, opts: RulLaneOptions) {
    this.name = name;
    this.runtime = runtime;
    this.o = opts;
  }

  get pid(): number | null {
    return !this.closed && this.runtime.isOpen ? 0 : null;
  }

  get generation(): number {
    return 1;
  }

  get inFlight(): number {
    return (this.activeTask !== null && !this.activeTask.done ? 1 : 0) + this.queue.length;
  }

  get queued(): number {
    return this.queue.length;
  }

  get restartCount(): number {
    return 0;
  }

  get dead(): boolean {
    return this.runtime.hasFatalError;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  call<T = unknown>(op: string, args?: Record<string, unknown>, opts: SendOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) return reject(new WorkerError("WORKER_CLOSED", "worker client closed", false));
      const timeoutMs = opts.timeoutMs ?? this.o.timeoutMs;
      if (!(timeoutMs >= 0)) {
        return reject(new WorkerError("INVALID_CALL", `timeoutMs must be >= 0, got ${String(timeoutMs)}`, false));
      }
      if (opts.signal?.aborted) return reject(new WorkerError("CANCELLED", "call cancelled", false));

      let baseDir: string | undefined;
      if (op === "db.open") {
        try {
          baseDir = this.runtime.resolveBaseDir();
        } catch (err) {
          return reject(err instanceof WorkerError ? err : mapRulError(err, false, "call"));
        }
      }

      const id = this.nextId++;
      let jsonText: string;
      try {
        jsonText = JSON.stringify(args === undefined ? { id, op } : { id, op, args });
      } catch (err) {
        return reject(new WorkerError("INVALID_CALL", `args cannot be sent as JSON: ${String(err)}`, false));
      }
      const jsonBytes = encoder.encode(jsonText);
      if (jsonBytes.byteLength + 1 > MAX_REQUEST_BYTES) {
        return reject(
          new WorkerError(
            "REQUEST_TOO_LARGE",
            `request is ${jsonBytes.byteLength + 1} bytes, max ${MAX_REQUEST_BYTES}`,
            false,
          ),
        );
      }

      const dbHandleH = typeof args?.h === "number" ? args.h : 0;
      if (op === "db.close" && dbHandleH > 0) {
        // Cancel any unsent queued operations referencing this handle before enqueueing db.close.
        for (let i = this.queue.length - 1; i >= 0; i--) {
          const queued = this.queue[i];
          if (queued.op !== "db.close" && queued.dbHandleH === dbHandleH) {
            this.dequeue(i);
            this.finish(queued, new WorkerError("INVALID_CALL", `db handle ${dbHandleH} was closed`, false));
          }
        }
      } else {
        if (this.queue.length >= this.o.maxQueued) {
          return reject(new WorkerError("STDIN_FULL", `${this.queue.length} calls already wait in lane queue`, false));
        }
        if (this.queue.length > 0 && this.queueBytes + jsonBytes.byteLength > this.o.maxQueuedBytes) {
          return reject(
            new WorkerError("STDIN_FULL", `${this.queueBytes} bytes already wait in lane queue`, false),
          );
        }
      }

      const isRead = this.o.isReadOp(op);
      const isKeyedWrite = !isRead && this.o.isKeyedWriteOp(op);
      const task: LaneTask = {
        id,
        op,
        jsonBytes,
        dbHandleH,
        baseDir,
        isRead,
        isKeyedWrite,
        sent: false,
        done: false,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: null,
        unlisten: null,
      };

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        task.timer = setTimeout(() => {
          task.timer = null;
          this.giveUp(task, new WorkerError("TIMEOUT", `no reply in ${timeoutMs} ms`, task.sent));
        }, timeoutMs);
      }
      const signal = opts.signal;
      if (signal) {
        const onAbort = () => this.giveUp(task, new WorkerError("CANCELLED", "call cancelled", task.sent));
        signal.addEventListener("abort", onAbort);
        task.unlisten = () => signal.removeEventListener?.("abort", onAbort);
      }

      this.queue.push(task);
      this.queueBytes += jsonBytes.byteLength;
      this.pump();
    });
  }

  /** No child process to kill in in-process mode; kept for `WorkerLaneLike` compatibility. */
  kill(): void {
    // intentional no-op in in-process mode
  }

  /**
   * Cancels queued unsent calls immediately, waits for any in-flight native call on this lane
   * to exit, and closes every open `sqlite3*` handle on this lane sequentially before resolving.
   */
  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    const queued = this.dequeueAll();
    for (const task of queued) {
      this.finish(task, new WorkerError("WORKER_CLOSED", "worker client closed", false));
    }
    let rejectedInFlight = 0;
    if (this.activeTask !== null && !this.activeTask.done) {
      rejectedInFlight = 1;
      this.finish(this.activeTask, new WorkerError("WORKER_CLOSED", "worker client closed", true));
    }

    this.closePromise = (async () => {
      // Strictly wait for the active blocking thread call (if any) to return before touching sqlite3*.
      await this.activeNativeDone;
      // Close every open SQLite handle owned by this lane sequentially.
      const remaining = [...this.ptrByWorkerH.entries()];
      this.ptrByWorkerH.clear();
      for (const [workerH, dbPtr] of remaining) {
        if (dbPtr === 0n || !this.runtime.isOpen) continue;
        try {
          await this.sendRawClose(workerH, dbPtr);
        } catch {
          // ignore close errors so all remaining handles still close
        }
      }
      if (this.started) {
        this.o.onEvent?.({
          type: "exit",
          worker: this.name,
          code: 0,
          signal: null,
          rejected: rejectedInFlight,
        });
      }
    })();

    return this.closePromise;
  }

  private pump(): void {
    if (this.activeTask !== null || this.closed || this.queue.length === 0) return;
    const task = this.dequeue(0);
    if (task === undefined) return;
    if (task.done) {
      this.pump();
      return;
    }
    this.activeTask = task;
    task.sent = true;

    let markDone!: () => void;
    this.activeNativeDone = new Promise<void>((r) => {
      markDone = r;
    });

    void this.runTask(task).finally(() => {
      this.activeTask = null;
      markDone();
      this.pump();
    });
  }

  private async runTask(task: LaneTask): Promise<void> {
    let mod: RulModuleLike;
    try {
      mod = this.runtime.ensureModule();
    } catch (err) {
      const mapped = mapRulError(err, false, "load", this.runtime.libPath);
      this.finish(task, mapped);
      return;
    }
    if (!this.started) {
      this.started = true;
      this.o.onEvent?.({ type: "start", worker: this.name, pid: 0, generation: 1 });
    }

    let dbHandleH = 0;
    let dbPtr = 0n;
    if (task.op === "db.open") {
      dbHandleH = 0;
      dbPtr = 0n;
    } else if (task.op === "db.close") {
      dbHandleH = task.dbHandleH;
      const existing = this.ptrByWorkerH.get(dbHandleH);
      if (existing === undefined || existing === 0n) {
        this.ptrByWorkerH.delete(dbHandleH);
        this.finish(task, null, { closed: true });
        return;
      }
      dbPtr = existing;
    } else if (task.dbHandleH > 0) {
      dbHandleH = task.dbHandleH;
      const existing = this.ptrByWorkerH.get(dbHandleH);
      if (existing === undefined || existing === 0n) {
        this.finish(task, new WorkerError("INVALID_CALL", `unknown or closed db handle ${dbHandleH}`, false));
        return;
      }
      dbPtr = existing;
    }

    const reqBytes = encodeRwf1({
      dbHandleH,
      dbPtr,
      baseDir: task.baseDir,
      json: task.jsonBytes,
    });
    const outCap = initialOutCapacity(task.op, task.isRead, task.isKeyedWrite);
    const canRetryTooSmall = task.isRead || task.isKeyedWrite;

    try {
      let raw: Uint8Array;
      try {
        raw = await mod.callBytesAsync(RUL_CALL_SYMBOL, reqBytes, outCap);
      } catch (err) {
        throw mapRulError(err, true, "call", this.runtime.libPath);
      }

      let resp = decodeRwr1(raw);

      if (resp.respFlags === RWR1_BUFFER_TOO_SMALL) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
          throw new WorkerError("BAD_REPLY", "db.open returned BUFFER_TOO_SMALL with non-zero db_ptr", true);
        }
        if (task.done || this.closed) {
          return;
        }
        if (resp.fullJsonLen > MAX_REPLY_BYTES) {
          throw new WorkerError("REPLY_TOO_LARGE", `reply is ${resp.fullJsonLen} bytes, max ${MAX_REPLY_BYTES}`, true);
        }
        if (resp.fullJsonLen === 0) {
          throw new WorkerError("BAD_REPLY", "RWR1 BUFFER_TOO_SMALL reported full_json_len=0", true);
        }
        if (!canRetryTooSmall) {
          throw new WorkerError("BAD_REPLY", "RWR1 BUFFER_TOO_SMALL on non-retryable write", true);
        }
        const retryCap = RWR1_HEADER_BYTES + resp.fullJsonLen;
        if (retryCap <= outCap) {
          throw new WorkerError("BAD_REPLY", `RWR1 BUFFER_TOO_SMALL requested ${retryCap} <= ${outCap}`, true);
        }
        try {
          raw = await mod.callBytesAsync(RUL_CALL_SYMBOL, reqBytes, retryCap);
        } catch (err) {
          throw mapRulError(err, true, "call", this.runtime.libPath);
        }
        resp = decodeRwr1(raw);
        if (resp.respFlags === RWR1_BUFFER_TOO_SMALL) {
          if (resp.fullJsonLen > MAX_REPLY_BYTES) {
            throw new WorkerError("REPLY_TOO_LARGE", `reply is ${resp.fullJsonLen} bytes, max ${MAX_REPLY_BYTES}`, true);
          }
          throw new WorkerError("BAD_REPLY", "RWR1 returned BUFFER_TOO_SMALL after exact-capacity retry", true);
        }
      }

      if (resp.respFlags === RWR1_FRAME_ERROR) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
        const detail = resp.payload.byteLength > 0 ? `: ${decoder.decode(resp.payload).trim()}` : "";
        throw new WorkerError("BAD_REPLY", `RWR1 frame error${detail}`, true);
      }

      // respFlags === RWR1_OK_COMPLETE
      if (resp.fullJsonLen > MAX_REPLY_BYTES || resp.payload.byteLength > MAX_REPLY_BYTES + 1) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
        throw new WorkerError("REPLY_TOO_LARGE", `reply is over ${MAX_REPLY_BYTES} bytes`, true);
      }
      if (resp.payload.byteLength < resp.fullJsonLen) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
        throw new WorkerError(
          "BAD_REPLY",
          `RWR1 payload truncated (${resp.payload.byteLength} < ${resp.fullJsonLen})`,
          true,
        );
      }

      const rawText = decoder.decode(resp.payload).replace(/[\r\n]+$/u, "");
      let msg: { id?: unknown; ok?: unknown; err?: unknown };
      try {
        msg = JSON.parse(rawText) as typeof msg;
      } catch (err) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
        throw new WorkerError("BAD_REPLY", `RWR1 JSON parse failed: ${String(err)}`, true);
      }

      if (typeof msg?.id === "number" && msg.id !== task.id) {
        if (task.op === "db.open" && resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
        throw new WorkerError("BAD_REPLY", `RWR1 reply id mismatch: expected ${task.id}, got ${msg.id}`, true);
      }

      if (task.op === "db.open") {
        if (msg.err === undefined && "ok" in msg) {
          const okRec = msg.ok as { h?: unknown } | null;
          if (
            typeof okRec?.h !== "number" ||
            !Number.isSafeInteger(okRec.h) ||
            okRec.h <= 0 ||
            resp.outDbPtr === 0n
          ) {
            if (resp.outDbPtr !== 0n) {
              const rawH = typeof okRec?.h === "number" && Number.isSafeInteger(okRec.h) ? okRec.h : 0;
              await this.safeCloseLeakedPtr(mod, rawH, resp.outDbPtr);
            }
            throw new WorkerError("BAD_REPLY", "db.open returned invalid handle or null db_ptr", true);
          }
          if (task.done || this.closed) {
            // Caller already timed out / cancelled or lane is closing: immediately close sqlite3* before releasing lane.
            await this.safeCloseLeakedPtr(mod, okRec.h, resp.outDbPtr);
            return;
          }
          let assignedH = okRec.h;
          if (this.ptrByWorkerH.has(assignedH)) {
            // Guard against 20-bit nonce collision when multiple DBs (e.g. rsale.db + catalog.db) are open on one lane:
            // rsale_worker_rlfx.rul hydrates Region 10 from any handle with nonce >= 1 and gen >= 1.
            const baseNonce = Math.max(1, Number((BigInt(assignedH) >> 33n) & 0xfffffn));
            let gen = 2;
            do {
              assignedH = Number((BigInt(baseNonce) << 33n) | (BigInt(gen) << 4n));
              gen += 1;
            } while (this.ptrByWorkerH.has(assignedH));
          }
          this.ptrByWorkerH.set(assignedH, resp.outDbPtr);
          if (assignedH !== okRec.h) {
            this.finish(task, null, { ...okRec, h: assignedH });
            return;
          }
        } else if (resp.outDbPtr !== 0n) {
          await this.safeCloseLeakedPtr(mod, 0, resp.outDbPtr);
        }
      } else if (task.op !== "db.close" && dbHandleH > 0 && resp.outDbPtr !== 0n && this.ptrByWorkerH.has(dbHandleH)) {
        this.ptrByWorkerH.set(dbHandleH, resp.outDbPtr);
      }

      if (msg.err === undefined && !("ok" in msg)) {
        throw new WorkerError("BAD_REPLY", "reply has neither ok nor err", true);
      }
      if (msg.err === undefined) {
        this.finish(task, null, msg.ok);
        return;
      }
      if (typeof msg.err === "string") {
        throw new WorkerError("APP_ERROR", msg.err, true);
      }
      const errObj = msg.err as { code?: unknown; message?: unknown };
      const errCode = typeof errObj.code === "number" ? errObj.code : -100;
      const errMsg = typeof errObj.message === "string" ? errObj.message : "worker error";
      throw new WorkerError(errCode, errMsg, true);
    } catch (err) {
      this.finish(task, err instanceof WorkerError ? err : mapRulError(err, true, "call", this.runtime.libPath));
    } finally {
      if (task.op === "db.close" && dbHandleH > 0) {
        // Always clear pointer after db.close (even if native returned an error) so it is never reused.
        this.ptrByWorkerH.delete(dbHandleH);
      }
    }
  }

  private async sendRawClose(workerH: number, dbPtr: bigint): Promise<void> {
    const mod = this.runtime.ensureModule();
    const id = this.nextId++;
    const reqBytes = encodeRwf1({
      dbHandleH: workerH,
      dbPtr,
      json: JSON.stringify({ id, op: "db.close", args: { h: workerH } }),
    });
    await mod.callBytesAsync(RUL_CALL_SYMBOL, reqBytes, OUT_CAPACITY_SMALL);
  }

  private async safeCloseLeakedPtr(mod: RulModuleLike, workerH: number, dbPtr: bigint): Promise<void> {
    if (dbPtr === 0n || !mod.isOpen) return;
    try {
      const id = this.nextId++;
      // rsale_worker_rlfx.rul requires db_handle_h > 0 with non-zero nonce (bits 33..52) to hydrate Region 10.
      // When workerH <= 0 (e.g. malformed db.open reply carrying a non-zero sqlite3*), synthesize a valid
      // slot-0 / gen-1 / nonce-1 handle (0x200000010 = 8589934608) so op_db_close still closes dbPtr cleanly.
      const effectiveH = workerH > 0 ? workerH : 8589934608;
      const reqBytes = encodeRwf1({
        dbHandleH: effectiveH,
        dbPtr,
        json: JSON.stringify({ id, op: "db.close", args: { h: effectiveH } }),
      });
      await mod.callBytesAsync(RUL_CALL_SYMBOL, reqBytes, OUT_CAPACITY_SMALL);
    } catch {
      // best-effort cleanup to prevent sqlite3* leak
    }
  }

  private giveUp(task: LaneTask, err: WorkerError): void {
    if (task.done) return;
    if (!task.sent) {
      const idx = this.queue.indexOf(task);
      if (idx >= 0) this.dequeue(idx);
    }
    this.finish(task, err);
  }

  private finish(task: LaneTask, err: WorkerError | null, value?: unknown): void {
    if (task.done) return;
    task.done = true;
    if (task.timer !== null) clearTimeout(task.timer);
    task.timer = null;
    task.unlisten?.();
    task.unlisten = null;
    if (err === null) task.resolve(value);
    else task.reject(err);
  }

  private dequeue(i: number): LaneTask | undefined {
    const [task] = this.queue.splice(i, 1);
    if (task !== undefined) this.queueBytes -= task.jsonBytes.byteLength;
    return task;
  }

  private dequeueAll(): LaneTask[] {
    this.queueBytes = 0;
    return this.queue.splice(0);
  }
}
