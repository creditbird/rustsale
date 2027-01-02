/**
 * RS #743 (Wave 2) & RS #744 (Wave 3): In-process `nsh-rul` (`RLFX` v1) transport for
 * `media`, `util`, `license`, `campaigns`, and `fb_poller`.
 *
 * Speaks the shared `RWF1` / `RWR1` binary framing contract against:
 *   - `media`:     `rsale_media_abi_version()` (`=== 1`), `rsale_media_call(req, out)` via `callBytesAsync`.
 *   - `util`:      `rsale_util_abi_version()` (`=== 1`), `rsale_util_call(req, out)` via `callBytesAsync`,
 *                  and optional non-blocking `rsale_util_try_reap(pid)` via `callI64` for `system.openDetached`.
 *   - `license`:   `rsale_license_abi_version()` (`=== 1`), `rsale_license_call(req, out)` via `callBytesAsync`,
 *                  with 2-step non-blocking Google OAuth (`license.oauthBegin` + NSH `openUrl` + low-priority
 *                  `license.oauthAwait` loop preemptible by `license.cancelGoogleSignIn` / `license.signOut` /
 *                  `license.oauthBegin` / normal ops, and best-effort `license.shutdown` on `close()`).
 *   - `campaigns`: `rsale_campaigns_abi_version()` (`=== 1`), `rsale_campaigns_call(req, out)` via `callBytesAsync`.
 *   - `fb_poller`: `rsale_fb_poller_abi_version()` (`=== 1`), `rsale_fb_poller_call(req, out)` via `callBytesAsync`.
 *
 * Safety & correctness invariants:
 *   1. Strict actor-queue serialization: at most ONE native `callBytesAsync` / `callI64` runs at a time
 *      for a sidecar instance — zero data races across open, `media.sweepSpools`, ops, OAuth await, PID reap,
 *      and `close()`.
 *   2. Adaptive `outCapacity` + safe 1x retry: pure read-only ops start at 64 KiB (256 KiB for `inspectFile` /
 *      `backup.inspect`) and retry at most once on `RWR1_BUFFER_TOO_SMALL`; ALL mutating / side-effect ops
 *      allocate `24 + 4_194_304` upfront and NEVER retry so a committed op can never execute twice.
 *   3. NDJSON event forwarding (`RWR1_OK_WITH_EVENTS = 4`): emits every `{"event": name, "data": data}` line
 *      in exact order through `emitCoreEvent` (covering `lead-import-progress`, `email-outreach-*`,
 *      `license-changed`, `license-google-auth`, `conversation-invalidated`), then resolves/rejects the final
 *      `{"id": ..., "ok"|"err": ...}` line with `ZaloWorkerClient` error shape parity.
 *   4. RS #451 (`media.sweepSpools`): `ensureReady()` and cold mutating/media calls run `"media.sweepSpools"`
 *      exactly ONCE per active `dataDir` before any staging/media op; `close()` runs best-effort
 *      `"media.cleanupWaQr"` (media) or `"license.shutdown"` (license), resets `sweptDataDir = null`, and closes
 *      `RulModule` only after any in-flight native call has returned (RS #740 user-switch safety).
 *   5. No `process.spawn` cold start, 0 `fork()` in OAuth browser launch (`nsh.openUrl`), and no 45 s idle-reap.
 */
import process from "process";
import * as nsh from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { MAX_REQUEST_BYTES, WorkerError } from "../worker/errors";
import { isAbsolutePath } from "../worker/locate";
import {
  OUT_CAPACITY_LARGE,
  OUT_CAPACITY_MEDIUM,
  RWF1_FLAG_HAS_BASE_DIR,
  RWF1_HEADER_BYTES,
  RWF1_MAGIC,
  RWR1_BUFFER_TOO_SMALL,
  RWR1_FRAME_ERROR,
  RWR1_HEADER_BYTES,
  RWR1_MAGIC,
  RWR1_OK_COMPLETE,
  type OpenRulModuleFn,
  type RulModuleLike,
  defaultOpenRulModule,
  encodeRwf1,
  mapRulError,
} from "../worker/rulTransport";
import { type Timers, type ZaloWorkerState, realTimers } from "../zalo/supervisor";
import { type InProcessSidecarKind, resolveSidecarLibPath } from "./locate";

export {
  RWF1_FLAG_HAS_BASE_DIR,
  RWF1_HEADER_BYTES,
  RWF1_MAGIC,
  RWR1_BUFFER_TOO_SMALL,
  RWR1_FRAME_ERROR,
  RWR1_HEADER_BYTES,
  RWR1_MAGIC,
  RWR1_OK_COMPLETE,
  defaultOpenRulModule,
  encodeRwf1,
  mapRulError,
  type OpenRulModuleFn,
  type RulModuleLike,
};

/** RWR1 response flag indicating an NDJSON payload with zero or more `{"event":...}` lines plus final reply. */
export const RWR1_OK_WITH_EVENTS = 4;

/** Expected ABI version returned by `rsale_{media,util,license,campaigns,fb_poller}_abi_version()`. */
export const SIDECAR_ABI_VERSION = 1;

export const MEDIA_ABI_VERSION_SYMBOL = "rsale_media_abi_version";
export const MEDIA_CALL_SYMBOL = "rsale_media_call";
export const UTIL_ABI_VERSION_SYMBOL = "rsale_util_abi_version";
export const UTIL_CALL_SYMBOL = "rsale_util_call";
export const UTIL_TRY_REAP_SYMBOL = "rsale_util_try_reap";
export const LICENSE_ABI_VERSION_SYMBOL = "rsale_license_abi_version";
export const LICENSE_CALL_SYMBOL = "rsale_license_call";
export const CAMPAIGNS_ABI_VERSION_SYMBOL = "rsale_campaigns_abi_version";
export const CAMPAIGNS_CALL_SYMBOL = "rsale_campaigns_call";
export const FB_POLLER_ABI_VERSION_SYMBOL = "rsale_fb_poller_abi_version";
export const FB_POLLER_CALL_SYMBOL = "rsale_fb_poller_call";

/** Max payload bytes accepted in a single sidecar RWR1 reply (4 MiB — accommodates NDJSON event streams). */
export const SIDECAR_MAX_REPLY_BYTES = 4_194_304;
/** Initial `outCapacity` for standard pure read-only sidecar ops (64 KiB). */
export const SIDECAR_OUT_CAPACITY_READ = OUT_CAPACITY_MEDIUM;
/** Initial `outCapacity` for larger pure read-only sidecar ops (`importLeads.inspectFile`, `backup.inspect`: 256 KiB). */
export const SIDECAR_OUT_CAPACITY_LARGE_READ = OUT_CAPACITY_LARGE;
/** Upfront `outCapacity` for every mutating / side-effect sidecar op (`24 + 4 MiB`, zero retry). */
export const SIDECAR_OUT_CAPACITY_MUTATING = RWR1_HEADER_BYTES + SIDECAR_MAX_REPLY_BYTES;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_QUEUED = 1024;
const DEFAULT_MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const DEFAULT_REAP_INTERVAL_MS = 1_000;
const DEFAULT_OAUTH_AWAIT_WAIT_MS = 100;

/**
 * Strict allow-list of pure read-only sidecar ops that are safe to retry once on `RWR1_BUFFER_TOO_SMALL`.
 * Every op NOT in this set (including all mutating/side-effect ops and any future op) receives
 * `SIDECAR_OUT_CAPACITY_MUTATING` upfront and NEVER retries.
 */
const PURE_READ_OPS: ReadonlySet<string> = new Set([
  "ping",
  "worker.info",
  "media.info",
  "engine.info",
  "util.info",
  "util.hardwareId",
  "license.status",
  "license.info",
  "campaigns.info",
  "fb.info",
  "stagedAttachmentInfo",
  "conversationNetwork.stagedAttachmentInfo",
  "attachmentThumbnail",
  "conversationNetwork.attachmentThumbnail",
  "whatsappQrPngPath",
  "conversationNetwork.whatsappQrPngPath",
  "importLeads.inspectFile",
  "backup.inspect",
  "templates.testSmtpConnection",
]);

/** High-priority license ops that preempt and invalidate any active `license.oauthAwait` background loop. */
const LICENSE_OAUTH_PREEMPT_OPS: ReadonlySet<string> = new Set([
  "license.cancelGoogleSignIn",
  "license.signOut",
  "license.oauthBegin",
]);

export type OpenUrlFn = (url: string) => Promise<unknown>;

/**
 * Cross-platform browser launcher using NSH's built-in `openUrl` (0 `fork()`).
 * Uses namespace access so non-NSH Bun unit harnesses that mock `"nsh"` without `openUrl` still load cleanly.
 */
const defaultOpenUrl: OpenUrlFn = (url: string) =>
  typeof nsh.openUrl === "function" ? nsh.openUrl(url) : Promise.resolve({ opened: false });

/**
 * Fail-closed sanitizer for Google OAuth authorize URLs (matches `sanitizeGoogleAuthUrl` in `licenseEngine.ts`).
 * Accepts only `https://...`, `http://127.0.0.1...`, or `http://localhost...` with no whitespace/control chars.
 */
export function sanitizeOAuthAuthorizeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  if (/^https:\/\/[^/?#]+/u.test(trimmed)) return trimmed;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|\?|#|$)/u.test(trimmed)) return trimmed;
  return null;
}

const LARGE_READ_OPS: ReadonlySet<string> = new Set([
  "importLeads.inspectFile",
  "backup.inspect",
]);

/** Media ops that do not require an upfront `media.sweepSpools` when the sidecar is still cold. */
const MEDIA_SKIP_SWEEP_OPS: ReadonlySet<string> = new Set([
  "ping",
  "media.info",
  "engine.info",
  "worker.info",
  "media.sweepSpools",
  "media.cleanupWaQr",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface SidecarRwr1Response {
  respFlags: number;
  /** Signed 64-bit auxiliary field (`out_db_ptr` / `out_aux`); carries spawned PID for `util` `system.openDetached`. */
  outDbPtr: bigint;
  /** Semantic alias of `outDbPtr` (`out_aux`) for sidecars. */
  outAux: bigint;
  fullJsonLen: number;
  reserved: number;
  payload: Uint8Array;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

export interface InProcessSidecarCallOptions {
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

export interface RulInProcessSidecarOptions {
  kind: InProcessSidecarKind;
  dataDir: string;
  libPath?: string;
  platform?: string;
  env?: Readonly<Record<string, string | undefined>>;
  rulModule?: RulModuleLike;
  openRulModule?: OpenRulModuleFn;
  /** Cross-platform browser URL opener for `license` 2-step OAuth (defaults to NSH `openUrl`). */
  openUrlFn?: OpenUrlFn;
  /** Kernel `poll()` slice in ms per `license.oauthAwait` step (default 100 ms). */
  oauthAwaitWaitMs?: number;
  onCoreEvent?: (name: string, payload: unknown) => void;
  onStateChange?: (state: ZaloWorkerState, problem?: string | null) => void;
  timeoutMs?: number;
  maxQueued?: number;
  maxQueuedBytes?: number;
  reapIntervalMs?: number;
  timers?: Timers;
}

interface SidecarSymbols {
  readonly abiVersion: string;
  readonly call: string;
  readonly tryReap: string | null;
}

const SYMBOLS_BY_KIND: Readonly<Record<InProcessSidecarKind, SidecarSymbols>> = {
  media: {
    abiVersion: MEDIA_ABI_VERSION_SYMBOL,
    call: MEDIA_CALL_SYMBOL,
    tryReap: null,
  },
  util: {
    abiVersion: UTIL_ABI_VERSION_SYMBOL,
    call: UTIL_CALL_SYMBOL,
    tryReap: UTIL_TRY_REAP_SYMBOL,
  },
  license: {
    abiVersion: LICENSE_ABI_VERSION_SYMBOL,
    call: LICENSE_CALL_SYMBOL,
    tryReap: null,
  },
  campaigns: {
    abiVersion: CAMPAIGNS_ABI_VERSION_SYMBOL,
    call: CAMPAIGNS_CALL_SYMBOL,
    tryReap: null,
  },
  fb_poller: {
    abiVersion: FB_POLLER_ABI_VERSION_SYMBOL,
    call: FB_POLLER_CALL_SYMBOL,
    tryReap: null,
  },
};

/** True iff `op` is a known pure read-only sidecar op safe to retry once on `RWR1_BUFFER_TOO_SMALL`. */
export function isRetryableSidecarReadOp(op: string): boolean {
  return PURE_READ_OPS.has(op);
}

/**
 * Selects the initial `outCapacity` for `rsale_{media,util}_call`:
 *   - Pure read ops: 64 KiB (256 KiB for `importLeads.inspectFile` and `backup.inspect`), retryable once.
 *   - All mutating / side-effect ops: `24 + 4_194_304` (4 MiB + 24 B) upfront, never retried.
 */
export function initialSidecarOutCapacity(op: string): number {
  if (!PURE_READ_OPS.has(op)) return SIDECAR_OUT_CAPACITY_MUTATING;
  if (LARGE_READ_OPS.has(op)) return SIDECAR_OUT_CAPACITY_LARGE_READ;
  return SIDECAR_OUT_CAPACITY_READ;
}

/**
 * Decodes and fail-closes a `RWR1` little-endian sidecar response frame.
 * Accepts `respFlags ∈ {0, 1, 2, 4}` (`OK_COMPLETE`, `BUFFER_TOO_SMALL`, `FRAME_ERROR`, `OK_WITH_EVENTS`)
 * and rejects truncated headers/payloads, invalid magic, non-zero `reserved`, and unknown flags.
 */
export function decodeSidecarRwr1(buf: Uint8Array): SidecarRwr1Response {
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
    respFlags !== RWR1_FRAME_ERROR &&
    respFlags !== RWR1_OK_WITH_EVENTS
  ) {
    throw new WorkerError("BAD_REPLY", `unknown RWR1 resp_flags ${respFlags}`, true);
  }
  const payload = buf.subarray(RWR1_HEADER_BYTES);
  if (
    (respFlags === RWR1_OK_COMPLETE || respFlags === RWR1_OK_WITH_EVENTS) &&
    payload.byteLength < fullJsonLen
  ) {
    throw new WorkerError(
      "BAD_REPLY",
      `RWR1 payload truncated (${payload.byteLength} < ${fullJsonLen})`,
      true,
    );
  }
  return {
    respFlags,
    outDbPtr,
    outAux: outDbPtr,
    fullJsonLen,
    reserved,
    payload,
  };
}

function defaultHostPlatform(): string {
  const p = (process as { platform?: unknown }).platform;
  return typeof p === "string" && p !== "" ? p : "linux";
}

type TaskPriority = "high" | "normal" | "low";

interface ActorTask {
  readonly taskKind: "ready" | "call";
  readonly priority: TaskPriority;
  readonly oauthGen?: number;
  readonly id: number;
  readonly op: string;
  readonly jsonBytes: Uint8Array;
  sent: boolean;
  done: boolean;
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
  timer: unknown;
  unlisten: (() => void) | null;
}

/**
 * Serialized in-process `nsh-rul` sidecar client for `"media"`, `"util"`, `"license"`, `"campaigns"`, or `"fb_poller"`.
 * Replaces child-process `process.spawn` and 45 s idle-reap with a resident `RulModule`
 * executing `RWF1`/`RWR1` calls off the UI thread via `callBytesAsync`.
 */
export class RulInProcessSidecar {
  readonly kind: InProcessSidecarKind;
  readonly dataDir: string;
  readonly libPath: string;

  private readonly symbols: SidecarSymbols;
  private readonly env: Readonly<Record<string, string | undefined>> | undefined;
  private readonly preopenedMod: RulModuleLike | undefined;
  private readonly openRulModule: OpenRulModuleFn;
  private readonly openUrlFn: OpenUrlFn;
  private readonly oauthAwaitWaitMs: number;
  private readonly onCoreEvent: (name: string, payload: unknown) => void;
  private readonly onStateChange: ((state: ZaloWorkerState, problem?: string | null) => void) | undefined;
  private readonly timeoutMs: number;
  private readonly maxQueued: number;
  private readonly maxQueuedBytes: number;
  private readonly reapIntervalMs: number;
  private readonly timers: Timers;

  private mod: RulModuleLike | null = null;
  private openErr: WorkerError | null = null;
  private _state: ZaloWorkerState = "stopped";
  private _problem: string | null = null;
  private sweptDataDir: string | null = null;

  private readonly queue: ActorTask[] = [];
  private queueBytes = 0;
  private activeTask: ActorTask | null = null;
  private nativeInFlight = false;
  private activeNativeDone: Promise<void> = Promise.resolve();
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private readonly detachedPids = new Set<number>();
  private reapTimer: unknown = null;

  /** Generation counter invalidating any older `license.oauthAwait` background polling loop. */
  private oauthGen = 0;
  private oauthLoopActive = false;

  constructor(opts: RulInProcessSidecarOptions) {
    if (!isAbsolutePath(opts.dataDir)) {
      throw new WorkerError(
        "INVALID_CALL",
        `${opts.kind} dataDir "${opts.dataDir}" is empty or not an absolute path`,
        false,
      );
    }
    this.kind = opts.kind;
    this.dataDir = opts.dataDir;
    this.symbols = SYMBOLS_BY_KIND[opts.kind];
    this.env = opts.env;
    this.preopenedMod = opts.rulModule;
    this.openRulModule = opts.openRulModule ?? defaultOpenRulModule;
    this.openUrlFn = opts.openUrlFn ?? defaultOpenUrl;
    const waitMs = opts.oauthAwaitWaitMs ?? DEFAULT_OAUTH_AWAIT_WAIT_MS;
    this.oauthAwaitWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.trunc(waitMs) : DEFAULT_OAUTH_AWAIT_WAIT_MS;
    this.onCoreEvent = opts.onCoreEvent ?? emitCoreEvent;
    this.onStateChange = opts.onStateChange;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxQueued = opts.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.maxQueuedBytes = opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    this.reapIntervalMs = opts.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    this.timers = opts.timers ?? realTimers;

    const platform = opts.platform ?? defaultHostPlatform();
    this.libPath =
      opts.rulModule !== undefined && opts.libPath === undefined
        ? resolveSidecarLibPath(opts.kind, undefined, "linux", opts.env)
        : resolveSidecarLibPath(opts.kind, opts.libPath, platform, opts.env);
  }

  get state(): ZaloWorkerState {
    return this._state;
  }

  get problem(): string | null {
    return this._problem;
  }

  get isOpen(): boolean {
    return !this.closed && this.mod !== null && this.mod.isOpen;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get inFlight(): number {
    return (this.activeTask !== null && !this.activeTask.done ? 1 : 0) + this.queue.length;
  }

  get queued(): number {
    return this.queue.length;
  }

  /** True once `"media.sweepSpools"` has completed for the current `dataDir` (RS #451). */
  get hasSweptSpools(): boolean {
    return this.sweptDataDir === this.dataDir;
  }

  /** Number of detached child PIDs currently awaiting non-blocking reap (`util` only). */
  get pendingDetachedPids(): number {
    return this.detachedPids.size;
  }

  /** True when the compact non-blocking PID reap timer is currently armed. */
  get hasReapTimer(): boolean {
    return this.reapTimer !== null;
  }

  /** True while a background `license.oauthAwait` loop is active for `kind === "license"`. */
  get hasPendingOAuth(): boolean {
    return this.oauthLoopActive;
  }

  /**
   * Opens & ABI-verifies the sidecar library. For `"media"`, guarantees `"media.sweepSpools"`
   * runs exactly ONCE for `dataDir` (serialized on the actor queue ahead of all media ops, RS #451).
   */
  ensureReady(opts: InProcessSidecarCallOptions = {}): Promise<void> {
    return this.enqueue({
      taskKind: "ready",
      priority: "normal",
      id: 0,
      op: this.kind === "media" ? "media.sweepSpools" : "ready",
      jsonBytes: new Uint8Array(0),
      opts,
    }) as Promise<void>;
  }

  /** Runs one RWF1/RWR1 op serialized on this sidecar's actor queue off the UI thread. */
  call<T = unknown>(
    op: string,
    args?: Record<string, unknown>,
    opts: InProcessSidecarCallOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new WorkerError("WORKER_CLOSED", `${this.kind} sidecar closed`, false));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new WorkerError("CANCELLED", "call cancelled", false));
    }

    // RS #744: 2-step non-blocking Google OAuth flow with 0 `fork()` (`oauthBegin` -> NSH `openUrl` -> bg `oauthAwait`).
    if (this.kind === "license" && op === "license.signInWithGoogle") {
      return this.runLicenseSignInWithGoogle(args, opts) as Promise<T>;
    }

    const isPreempt = this.kind === "license" && LICENSE_OAUTH_PREEMPT_OPS.has(op);
    if (isPreempt) {
      this.invalidateOAuthAwaitLoop();
    }

    return this.enqueueCallOp(op, args, opts, isPreempt ? "high" : "normal") as Promise<T>;
  }

  /**
   * Rejects queued unsent tasks (`WORKER_CLOSED`), waits strictly for any in-flight native
   * `callBytesAsync` to exit, runs best-effort cleanup (`media.cleanupWaQr` for `"media"`,
   * `license.shutdown` for `"license"`, final non-blocking PID reap for `"util"`),
   * resets `sweptDataDir = null`, and closes `RulModule`.
   */
  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.oauthGen += 1;
    this.oauthLoopActive = false;
    this.cancelReapTimer();
    this.setState("stopping");

    const queued = this.dequeueAll();
    for (const task of queued) {
      this.finish(task, new WorkerError("WORKER_CLOSED", `${this.kind} sidecar closed`, false));
    }
    if (this.activeTask !== null && !this.activeTask.done) {
      this.finish(this.activeTask, new WorkerError("WORKER_CLOSED", `${this.kind} sidecar closed`, true));
    }

    this.closePromise = (async () => {
      await this.activeNativeDone;
      const mod = this.mod ?? this.preopenedMod ?? null;
      if (this.mod !== null && this.mod.isOpen) {
        if (this.kind === "media") {
          await this.bestEffortCleanupWaQr(this.mod);
        } else if (this.kind === "license") {
          await this.bestEffortLicenseShutdown(this.mod);
        } else if (this.kind === "util" && this.detachedPids.size > 0) {
          this.reapDetachedPids(this.mod);
        }
      }
      this.sweptDataDir = null;
      this.detachedPids.clear();
      this.cancelReapTimer();
      this.mod = null;
      if (mod !== null && mod.isOpen) {
        try {
          mod.close();
        } catch {
          // best-effort teardown
        }
      }
      this.setState("stopped", null);
    })();

    return this.closePromise;
  }

  // ---- internals ----

  private enqueueCallOp(
    op: string,
    args: Record<string, unknown> | undefined,
    opts: InProcessSidecarCallOptions,
    priority: TaskPriority,
    oauthGen?: number,
  ): Promise<unknown> {
    const id = this.nextId++;
    let jsonText: string;
    try {
      jsonText = JSON.stringify(args === undefined ? { id, op } : { id, op, args });
    } catch (err) {
      return Promise.reject(
        new WorkerError("INVALID_CALL", `args of ${op} cannot be encoded: ${String(err)}`, false),
      );
    }
    const jsonBytes = encoder.encode(jsonText);
    if (jsonBytes.byteLength + 1 > MAX_REQUEST_BYTES) {
      return Promise.reject(
        new WorkerError(
          "REQUEST_TOO_LARGE",
          `${op}: ${jsonBytes.byteLength + 1} bytes is over ${MAX_REQUEST_BYTES}`,
          false,
        ),
      );
    }
    return this.enqueue({
      taskKind: "call",
      priority,
      oauthGen,
      id,
      op,
      jsonBytes,
      opts,
    });
  }

  private invalidateOAuthAwaitLoop(): void {
    this.oauthGen += 1;
    this.oauthLoopActive = false;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const t = this.queue[i];
      if (t !== undefined && t.oauthGen !== undefined) {
        this.dequeue(i);
        this.finish(t, new WorkerError("CANCELLED", "oauth await superseded", false));
      }
    }
  }

  private async runLicenseSignInWithGoogle(
    args: Record<string, unknown> | undefined,
    opts: InProcessSidecarCallOptions,
  ): Promise<Record<string, unknown>> {
    this.invalidateOAuthAwaitLoop();
    const myGen = this.oauthGen;
    const raw = await this.enqueueCallOp("license.oauthBegin", args ?? {}, opts, "high");
    const rec =
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const pending = rec.pending === true;
    const safeUrl = sanitizeOAuthAuthorizeUrl(rec.auth_url);

    if (!this.closed && this.oauthGen === myGen) {
      if (safeUrl !== null && this.env?.RSALE_OAUTH_NO_BROWSER !== "1") {
        try {
          void Promise.resolve(this.openUrlFn(safeUrl)).catch(() => undefined);
        } catch {
          // browser launch is best-effort; UI still shows copyable fallback URL
        }
      }
      if (pending) {
        const sessionId = rec.session_id;
        void this.runOAuthAwaitLoop(myGen, sessionId);
      }
    }

    const reply: Record<string, unknown> = {
      pending,
      auth_url: safeUrl,
    };
    if (typeof rec.redirect_to === "string") reply.redirect_to = rec.redirect_to;
    if (typeof rec.expires_in_ms === "number" && Number.isFinite(rec.expires_in_ms)) {
      reply.expires_in_ms = rec.expires_in_ms;
    }
    return reply;
  }

  private async runOAuthAwaitLoop(gen: number, sessionId: unknown): Promise<void> {
    this.oauthLoopActive = true;
    try {
      while (!this.closed && this.oauthGen === gen) {
        const awaitArgs: Record<string, unknown> = { wait_ms: this.oauthAwaitWaitMs };
        if (sessionId !== undefined && sessionId !== null) {
          awaitArgs.session_id = sessionId;
        }
        let res: unknown;
        try {
          res = await this.enqueueCallOp(
            "license.oauthAwait",
            awaitArgs,
            { timeoutMs: 0 },
            "low",
            gen,
          );
        } catch {
          break;
        }
        if (this.closed || this.oauthGen !== gen) break;
        if (res !== null && typeof res === "object" && !Array.isArray(res)) {
          const rec = res as Record<string, unknown>;
          if (rec.done === true || rec.pending === false) {
            break;
          }
        }
        await Promise.resolve();
      }
    } finally {
      if (this.oauthGen === gen) {
        this.oauthLoopActive = false;
      }
    }
  }

  private setState(next: ZaloWorkerState, problem?: string | null): void {
    this._state = next;
    if (problem !== undefined) this._problem = problem;
    else if (next === "running") this._problem = null;
    try {
      this.onStateChange?.(next, problem);
    } catch {
      // listener errors must not break transport state machine
    }
  }

  private enqueue(spec: {
    taskKind: "ready" | "call";
    priority: TaskPriority;
    oauthGen?: number;
    id: number;
    op: string;
    jsonBytes: Uint8Array;
    opts: InProcessSidecarCallOptions;
  }): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed) {
        return reject(new WorkerError("WORKER_CLOSED", `${this.kind} sidecar closed`, false));
      }
      const timeoutMs = spec.opts.timeoutMs ?? this.timeoutMs;
      if (!Number.isFinite(timeoutMs) && timeoutMs !== Infinity) {
        return reject(
          new WorkerError("INVALID_CALL", `timeoutMs must be >= 0, got ${String(timeoutMs)}`, false),
        );
      }
      if (!(timeoutMs >= 0)) {
        return reject(
          new WorkerError("INVALID_CALL", `timeoutMs must be >= 0, got ${String(timeoutMs)}`, false),
        );
      }
      if (spec.opts.signal?.aborted) {
        return reject(new WorkerError("CANCELLED", "call cancelled", false));
      }
      if (this.queue.length >= this.maxQueued) {
        return reject(
          new WorkerError("STDIN_FULL", `${this.queue.length} calls already wait in ${this.kind} queue`, false),
        );
      }
      if (this.queue.length > 0 && this.queueBytes + spec.jsonBytes.byteLength > this.maxQueuedBytes) {
        return reject(
          new WorkerError("STDIN_FULL", `${this.queueBytes} bytes already wait in ${this.kind} queue`, false),
        );
      }

      const task: ActorTask = {
        taskKind: spec.taskKind,
        priority: spec.priority,
        oauthGen: spec.oauthGen,
        id: spec.id,
        op: spec.op,
        jsonBytes: spec.jsonBytes,
        sent: false,
        done: false,
        resolve,
        reject,
        timer: null,
        unlisten: null,
      };

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        task.timer = this.timers.set(() => {
          task.timer = null;
          this.giveUp(task, new WorkerError("TIMEOUT", `${task.op}: no reply in ${timeoutMs} ms`, task.sent));
        }, timeoutMs);
      }
      const signal = spec.opts.signal;
      if (signal) {
        const onAbort = () => this.giveUp(task, new WorkerError("CANCELLED", "call cancelled", task.sent));
        signal.addEventListener("abort", onAbort);
        task.unlisten = () => signal.removeEventListener?.("abort", onAbort);
      }

      this.insertTask(task);
      this.pump();
    });
  }

  private insertTask(task: ActorTask): void {
    if (task.priority === "high") {
      let idx = 0;
      while (idx < this.queue.length && this.queue[idx]!.priority === "high") idx += 1;
      this.queue.splice(idx, 0, task);
    } else if (task.priority === "normal") {
      let idx = this.queue.length;
      while (idx > 0 && this.queue[idx - 1]!.priority === "low") idx -= 1;
      this.queue.splice(idx, 0, task);
    } else {
      this.queue.push(task);
    }
    this.queueBytes += task.jsonBytes.byteLength;
  }

  private pump(): void {
    if (this.activeTask !== null || this.closed || this.queue.length === 0) return;
    const task = this.dequeue(0);
    if (task === undefined) return;
    if (task.done) {
      this.pump();
      return;
    }
    if (task.oauthGen !== undefined && task.oauthGen !== this.oauthGen) {
      this.finish(task, new WorkerError("CANCELLED", "oauth await superseded", false));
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
      this.nativeInFlight = false;
      if (
        !this.closed &&
        this.kind === "util" &&
        this.mod !== null &&
        this.mod.isOpen &&
        this.detachedPids.size > 0 &&
        this.reapTimer === null
      ) {
        this.reapDetachedPids(this.mod);
        if (this.detachedPids.size > 0) this.scheduleReapTimer();
      }
      markDone();
      this.pump();
    });
  }

  private ensureModule(): RulModuleLike {
    if (this.closed) throw new WorkerError("WORKER_CLOSED", `${this.kind} sidecar closed`, false);
    if (this.mod !== null) {
      if (!this.mod.isOpen) throw new WorkerError("WORKER_CLOSED", `${this.kind} Rul module is closed`, false);
      return this.mod;
    }
    if (this.openErr !== null) throw this.openErr;

    this.setState("starting");
    let opened: RulModuleLike;
    try {
      opened = this.preopenedMod ?? this.openRulModule(this.libPath);
    } catch (err) {
      this.openErr = mapRulError(err, false, "load", this.libPath);
      this.setState("dead", this.openErr.message);
      throw this.openErr;
    }

    try {
      const abiVersion = opened.callI64(this.symbols.abiVersion);
      if (abiVersion !== SIDECAR_ABI_VERSION) {
        try {
          if (opened.isOpen) opened.close();
        } catch {
          // ignore close error on ABI mismatch
        }
        this.openErr = new WorkerError(
          "SPAWN_FAILED",
          `unsupported ${this.symbols.abiVersion} for ${this.libPath}: expected ${SIDECAR_ABI_VERSION}, got ${String(abiVersion)}`,
          false,
        );
        this.setState("dead", this.openErr.message);
        throw this.openErr;
      }
    } catch (err) {
      try {
        if (opened.isOpen) opened.close();
      } catch {
        // ignore close error after ABI probe failure
      }
      this.openErr = mapRulError(err, false, "load", this.libPath);
      this.setState("dead", this.openErr.message);
      throw this.openErr;
    }

    this.mod = opened;
    this.setState("running", null);
    return opened;
  }

  private async runTask(task: ActorTask): Promise<void> {
    let mod: RulModuleLike;
    try {
      mod = this.ensureModule();
    } catch (err) {
      this.finish(task, err instanceof WorkerError ? err : mapRulError(err, false, "load", this.libPath));
      return;
    }

    this.nativeInFlight = true;
    try {
      if (this.kind === "util" && this.detachedPids.size > 0) {
        this.reapDetachedPids(mod);
      }

      if (task.taskKind === "ready") {
        if (this.kind === "media" && this.sweptDataDir !== this.dataDir) {
          await this.runMediaSweepSpools(mod, task);
        }
        this.nativeInFlight = false;
        this.finish(task, null, undefined);
        return;
      }

      // Cold direct call on media: guarantee RS #451 sweep runs exactly once before the first real media op.
      if (
        this.kind === "media" &&
        this.sweptDataDir !== this.dataDir &&
        !MEDIA_SKIP_SWEEP_OPS.has(task.op)
      ) {
        await this.runMediaSweepSpools(mod, task);
        if (task.done || this.closed) return;
      }

      const value = await this.invokeNativeOp(mod, task.op, task.id, task.jsonBytes, task);
      if (this.kind === "media" && task.op === "media.sweepSpools") {
        this.sweptDataDir = this.dataDir;
      }
      this.nativeInFlight = false;
      this.finish(task, null, value);
    } catch (err) {
      this.nativeInFlight = false;
      this.finish(
        task,
        err instanceof WorkerError ? err : mapRulError(err, true, "call", this.libPath),
      );
    } finally {
      this.nativeInFlight = false;
    }
  }

  private async runMediaSweepSpools(mod: RulModuleLike, task: ActorTask): Promise<void> {
    const id = this.nextId++;
    const jsonBytes = encoder.encode(JSON.stringify({ id, op: "media.sweepSpools" }));
    await this.invokeNativeOp(mod, "media.sweepSpools", id, jsonBytes, task);
    this.sweptDataDir = this.dataDir;
  }

  private async invokeNativeOp(
    mod: RulModuleLike,
    op: string,
    expectedId: number,
    jsonBytes: Uint8Array,
    task: ActorTask,
  ): Promise<unknown> {
    const reqBytes = encodeRwf1({
      dbHandleH: 0,
      dbPtr: 0n,
      baseDir: this.dataDir,
      json: jsonBytes,
    });
    const outCap = initialSidecarOutCapacity(op);
    const canRetryTooSmall = isRetryableSidecarReadOp(op);

    let raw: Uint8Array;
    try {
      raw = await mod.callBytesAsync(this.symbols.call, reqBytes, outCap);
    } catch (err) {
      throw mapRulError(err, true, "call", this.libPath);
    }

    let resp = decodeSidecarRwr1(raw);
    this.observeAux(resp.outDbPtr);

    if (resp.respFlags === RWR1_BUFFER_TOO_SMALL) {
      if (task.done || this.closed) return undefined;
      if (resp.fullJsonLen > SIDECAR_MAX_REPLY_BYTES) {
        throw new WorkerError(
          "REPLY_TOO_LARGE",
          `reply is ${resp.fullJsonLen} bytes, max ${SIDECAR_MAX_REPLY_BYTES}`,
          true,
        );
      }
      if (resp.fullJsonLen === 0) {
        throw new WorkerError("BAD_REPLY", "RWR1 BUFFER_TOO_SMALL reported full_json_len=0", true);
      }
      if (!canRetryTooSmall) {
        throw new WorkerError("BAD_REPLY", `RWR1 BUFFER_TOO_SMALL on non-retryable op ${op}`, true);
      }
      const retryCap = RWR1_HEADER_BYTES + resp.fullJsonLen;
      if (retryCap <= outCap) {
        throw new WorkerError("BAD_REPLY", `RWR1 BUFFER_TOO_SMALL requested ${retryCap} <= ${outCap}`, true);
      }
      try {
        raw = await mod.callBytesAsync(this.symbols.call, reqBytes, retryCap);
      } catch (err) {
        throw mapRulError(err, true, "call", this.libPath);
      }
      resp = decodeSidecarRwr1(raw);
      this.observeAux(resp.outDbPtr);
      if (resp.respFlags === RWR1_BUFFER_TOO_SMALL) {
        if (resp.fullJsonLen > SIDECAR_MAX_REPLY_BYTES) {
          throw new WorkerError(
            "REPLY_TOO_LARGE",
            `reply is ${resp.fullJsonLen} bytes, max ${SIDECAR_MAX_REPLY_BYTES}`,
            true,
          );
        }
        throw new WorkerError("BAD_REPLY", "RWR1 returned BUFFER_TOO_SMALL after exact-capacity retry", true);
      }
    }

    if (resp.respFlags === RWR1_FRAME_ERROR) {
      const detail = resp.payload.byteLength > 0 ? `: ${decoder.decode(resp.payload).trim()}` : "";
      throw new WorkerError("BAD_REPLY", `RWR1 frame error${detail}`, true);
    }

    if (resp.fullJsonLen > SIDECAR_MAX_REPLY_BYTES || resp.payload.byteLength > SIDECAR_MAX_REPLY_BYTES + 1) {
      throw new WorkerError("REPLY_TOO_LARGE", `reply is over ${SIDECAR_MAX_REPLY_BYTES} bytes`, true);
    }

    const payloadText = decoder.decode(resp.payload.subarray(0, resp.fullJsonLen));

    if (resp.respFlags === RWR1_OK_WITH_EVENTS) {
      return this.parseNdjsonReply(op, expectedId, payloadText);
    }
    return this.parseSingleReply(op, expectedId, payloadText);
  }

  private parseSingleReply(op: string, expectedId: number, payloadText: string): unknown {
    const trimmed = payloadText.replace(/[\r\n]+$/u, "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new WorkerError("BAD_REPLY", `RWR1 JSON parse failed: ${String(err)}`, true);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new WorkerError("BAD_REPLY", `${op}: RWR1 reply is not a JSON object`, true);
    }
    return this.unwrapReplyRecord(op, expectedId, parsed as Record<string, unknown>);
  }

  private parseNdjsonReply(op: string, expectedId: number, payloadText: string): unknown {
    const lines = payloadText.split(/\r?\n/u);
    let replyRec: Record<string, unknown> | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new WorkerError("BAD_REPLY", `RWR1 NDJSON line parse failed: ${String(err)}`, true);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new WorkerError("BAD_REPLY", `${op}: RWR1 NDJSON line is not a JSON object`, true);
      }
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.event === "string" && rec.event !== "") {
        this.emitEvent(rec.event, rec.data ?? null);
        continue;
      }
      if (replyRec !== null) {
        throw new WorkerError("BAD_REPLY", `${op}: RWR1 OK_WITH_EVENTS contained multiple reply objects`, true);
      }
      replyRec = rec;
    }
    if (replyRec === null) {
      throw new WorkerError("BAD_REPLY", `${op}: RWR1 OK_WITH_EVENTS missing final reply line`, true);
    }
    return this.unwrapReplyRecord(op, expectedId, replyRec);
  }

  /**
   * Extracts `ok` or throws `WorkerError` matching `ZaloWorkerClient` (`app/zalo/client.ts`) error shape 100%:
   *   - `{"err": {"code": -121, "message": "..."}}` -> `WorkerError(-121, "...", true)` (`gapShims.ts` `-120..-125`)
   *   - `{"err": {"code": -312, "message": "..."}}` -> `WorkerError(-312, "...", true)` (`mediaSpool.ts` `-300..-327`)
   *   - `{"err": "domain msg"}` -> `WorkerError("APP_ERROR", "domain msg", true)`
   */
  private unwrapReplyRecord(op: string, expectedId: number, rec: Record<string, unknown>): unknown {
    if (typeof rec.id === "number" && rec.id !== expectedId) {
      throw new WorkerError("BAD_REPLY", `RWR1 reply id mismatch: expected ${expectedId}, got ${rec.id}`, true);
    }
    if ("err" in rec && rec.err !== undefined) {
      const e = rec.err;
      if (typeof e === "string") {
        throw new WorkerError("APP_ERROR", e, true);
      }
      if (e !== null && typeof e === "object" && typeof (e as { code?: unknown }).code === "number") {
        throw new WorkerError(
          (e as { code: number }).code,
          String((e as { message?: unknown }).message ?? ""),
          true,
        );
      }
      throw new WorkerError("BAD_REPLY", `${op}: unreadable err`, true);
    }
    if ("ok" in rec) {
      return rec.ok;
    }
    throw new WorkerError("BAD_REPLY", `${op}: reply without ok or err`, true);
  }

  private emitEvent(name: string, data: unknown): void {
    try {
      this.onCoreEvent(name, data);
    } catch {
      // a UI listener's failure must not fail the sidecar call
    }
  }

  private observeAux(outAux: bigint): void {
    if (this.kind !== "util" || outAux <= 0n || outAux > 0x7fffffffn) return;
    const pid = Number(outAux);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return;
    this.detachedPids.add(pid);
    if (!this.closed) this.scheduleReapTimer();
  }

  private scheduleReapTimer(): void {
    if (this.reapTimer !== null || this.closed || this.detachedPids.size === 0) return;
    if (!(this.reapIntervalMs > 0) || !Number.isFinite(this.reapIntervalMs)) return;
    this.reapTimer = this.timers.set(() => {
      this.reapTimer = null;
      if (this.closed || this.detachedPids.size === 0) return;
      if (this.nativeInFlight) {
        // Avoid overlapping native calls: `pump`'s `finally` will reap and re-arm if needed.
        return;
      }
      if (this.mod !== null && this.mod.isOpen) {
        this.reapDetachedPids(this.mod);
        if (this.detachedPids.size > 0 && !this.closed) {
          this.scheduleReapTimer();
        }
      }
    }, this.reapIntervalMs);
  }

  private cancelReapTimer(): void {
    if (this.reapTimer !== null) {
      this.timers.clear(this.reapTimer);
      this.reapTimer = null;
    }
  }

  private reapDetachedPids(mod: RulModuleLike): void {
    const sym = this.symbols.tryReap;
    if (sym === null || this.detachedPids.size === 0 || !mod.isOpen) return;
    for (const pid of [...this.detachedPids]) {
      try {
        const rc = mod.callI64(sym, [pid]);
        if (rc !== 0) {
          this.detachedPids.delete(pid);
        }
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "RUL_SYMBOL_NOT_FOUND" || code === "RUL_MODULE_CLOSED") {
          this.detachedPids.clear();
          break;
        }
      }
    }
    if (this.detachedPids.size === 0) {
      this.cancelReapTimer();
    }
  }

  private async bestEffortCleanupWaQr(mod: RulModuleLike): Promise<void> {
    if (!mod.isOpen) return;
    try {
      const id = this.nextId++;
      const reqBytes = encodeRwf1({
        dbHandleH: 0,
        dbPtr: 0n,
        baseDir: this.dataDir,
        json: JSON.stringify({ id, op: "media.cleanupWaQr" }),
      });
      await mod.callBytesAsync(this.symbols.call, reqBytes, SIDECAR_OUT_CAPACITY_MUTATING);
    } catch {
      // best-effort teardown cleanup
    }
  }

  private async bestEffortLicenseShutdown(mod: RulModuleLike): Promise<void> {
    if (!mod.isOpen) return;
    try {
      const id = this.nextId++;
      const reqBytes = encodeRwf1({
        dbHandleH: 0,
        dbPtr: 0n,
        baseDir: this.dataDir,
        json: JSON.stringify({ id, op: "license.shutdown" }),
      });
      await mod.callBytesAsync(this.symbols.call, reqBytes, SIDECAR_OUT_CAPACITY_MUTATING);
    } catch {
      // best-effort teardown cleanup (releases any loopback OAuth listener FD)
    }
  }

  private giveUp(task: ActorTask, err: WorkerError): void {
    if (task.done) return;
    if (!task.sent) {
      const idx = this.queue.indexOf(task);
      if (idx >= 0) this.dequeue(idx);
    }
    this.finish(task, err);
  }

  private finish(task: ActorTask, err: WorkerError | null, value?: unknown): void {
    if (task.done) return;
    task.done = true;
    if (task.timer !== null) {
      this.timers.clear(task.timer);
      task.timer = null;
    }
    task.unlisten?.();
    task.unlisten = null;
    if (err === null) task.resolve(value);
    else task.reject(err);
  }

  private dequeue(i: number): ActorTask | undefined {
    const [task] = this.queue.splice(i, 1);
    if (task !== undefined) this.queueBytes -= task.jsonBytes.byteLength;
    return task;
  }

  private dequeueAll(): ActorTask[] {
    this.queueBytes = 0;
    return this.queue.splice(0);
  }
}
