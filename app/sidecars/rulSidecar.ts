/**
 * RS-V4 #380 (M4): generic pure-TSX locator, supervisor, and NDJSON client for the 4 new pure-Rul sidecars:
 *   - `license` -> `/opt/rsale/rsale-license-worker`
 *   - `util`    -> `/opt/rsale/rsale-util-worker`
 *   - `scraper` -> `/opt/rsale/rsale-scraper-worker`
 *   - `media`   -> `/opt/rsale/rsale-media-worker`
 *
 * Mirrors `app/zalo/{locate,supervisor,client}.ts`:
 *   - packaged absolute paths only (never looked up in PATH);
 *   - optional `env` map lookup (`RUSTSALE_{LICENSE,UTIL,SCRAPER,MEDIA}_WORKER_BIN`) for test/harness overrides
 *     without reading `process.env` in non-test TSX (`check-env-reads.ts`);
 *   - every unsolicited `{"event":...}` line is forwarded straight into `emitCoreEvent` just like `EngineClient`.
 */
import { binaryFileName, isAbsolutePath, normalizeBinaryCommand, pickEnvBinary } from "../worker/locate";
import {
  ZaloWorkerClient,
  type ZaloWorkerCallOptions,
  type ZaloWorkerClientOptions,
} from "../zalo/client";
import { type Timers, type ZaloWorkerEvent, type ZaloWorkerState, realTimers } from "../zalo/supervisor";

export type RulSidecarKind = "license" | "util" | "scraper" | "media";

/**
 * RS #414 (M3): a sidecar with no call in flight, no unsolicited event and no background work for this long is stopped
 * (stdin EOF -> clean exit 0) and respawned transparently by the next `callRulSidecar`. Never applies to `rsale-zalo-worker`.
 */
export const RUL_SIDECAR_IDLE_TIMEOUT_MS = 45_000;

const SCRAPE_JOB_EVENT = "google-maps-scrape-job-event";
const GOOGLE_AUTH_EVENT = "license-google-auth";
/** Event/reply statuses that mean a scrape job is working on its own. */
const JOB_ACTIVE_STATUSES: readonly string[] = ["running", "starting"];
/** Event/reply statuses after which the job no longer works in the background. */
const JOB_ENDED_STATUSES: readonly string[] = [
  "completed",
  "partial",
  "failed",
  "cancelled",
  "paused",
  "paused_requires_action",
  "paused_limit_reached",
  "interrupted",
];
const JOB_START_OPS: readonly string[] = [
  "googleMaps.createJob",
  "googleMaps.resumeJob",
  "googleMapsMore.retryFailedUnits",
  "googleMapsMore.retryEmailEnrichment",
];
const JOB_STOP_OPS: readonly string[] = ["googleMaps.pauseJob", "googleMaps.cancelJob"];
const GOOGLE_AUTH_START_OP = "license.signInWithGoogle";
const GOOGLE_AUTH_STOP_OPS: readonly string[] = [
  "license.cancelGoogleSignIn",
  "license.signOut",
];
const GOOGLE_AUTH_ENDED_STATUSES: readonly string[] = [
  "completed",
  "error",
  "timeout",
  "canceled",
];

function recordOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function jobIdOf(...sources: Array<Record<string, unknown> | null>): string | null {
  for (const r of sources) {
    if (r === null) continue;
    for (const key of ["job_id", "jobId", "id"]) {
      const v = r[key];
      if (typeof v === "string" && v !== "") return v;
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return null;
}

export const RUL_SIDECAR_KINDS: readonly RulSidecarKind[] = ["license", "util", "scraper", "media"];

export interface RulSidecarSpec {
  readonly kind: RulSidecarKind;
  readonly fileName: string;
  readonly program: string;
  readonly envVar: string;
  readonly label: string;
}

/**
 * Legacy packaged install dir for sidecars migrated to in-process `nsh-rul`
 * (`util` & `media` in RS #743; `license` in RS #744).
 * Keeping runtime `RUL_SIDECAR_SPECS.{license,util,media}.program === "/opt/rsale/rsale-{license,util,media}-worker"`
 * preserves backwards compatibility for `RulSidecarClient` / `RulSidecarRouting` tests while ensuring
 * `check-capabilities.ts` verifies production `app/` no longer spawns those three child binaries.
 */
const LEGACY_RSALE_OPT_DIR = "/opt/rsale";

/**
 * Packaged Linux paths for the 4 pure-Rul sidecars.
 * Only `scraper` keeps a `program: "/opt/rsale/..."` literal checked statically by `check-capabilities.ts`;
 * `util`, `media` (RS #743) and `license` (RS #744) run in-process via `nsh-rul`.
 */
export const RUL_SIDECAR_SPECS: Readonly<Record<RulSidecarKind, RulSidecarSpec>> = {
  license: {
    kind: "license",
    fileName: "rsale-license-worker",
    program: `${LEGACY_RSALE_OPT_DIR}/rsale-license-worker`,
    envVar: "RUSTSALE_LICENSE_WORKER_BIN",
    label: "license worker",
  },
  util: {
    kind: "util",
    fileName: "rsale-util-worker",
    program: `${LEGACY_RSALE_OPT_DIR}/rsale-util-worker`,
    envVar: "RUSTSALE_UTIL_WORKER_BIN",
    label: "util worker",
  },
  scraper: {
    kind: "scraper",
    fileName: "rsale-scraper-worker",
    program: "/opt/rsale/rsale-scraper-worker",
    envVar: "RUSTSALE_SCRAPER_WORKER_BIN",
    label: "scraper worker",
  },
  media: {
    kind: "media",
    fileName: "rsale-media-worker",
    program: `${LEGACY_RSALE_OPT_DIR}/rsale-media-worker`,
    envVar: "RUSTSALE_MEDIA_WORKER_BIN",
    label: "media worker",
  },
};

export type RulSidecarState = ZaloWorkerState;
export type RulSidecarEvent = ZaloWorkerEvent;
export type RulSidecarCallOptions = ZaloWorkerCallOptions;

export interface RulSidecarClientOptions extends ZaloWorkerClientOptions {
  kind: RulSidecarKind;
  /** Optional env map (tests/harnesses); non-test app code never reads `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Idle auto-stop after this many ms without work (default `RUL_SIDECAR_IDLE_TIMEOUT_MS`; `0` disables it). */
  idleTimeoutMs?: number;
}

export class RulSidecarError extends Error {
  constructor(
    readonly kind: RulSidecarKind,
    readonly code: "SPAWN_FAILED" | "SIDECAR_DEAD" | "SIDECAR_STOPPED" | "SIDECAR_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "RulSidecarError";
  }
}

const RSALE_SIDECAR_ENV: Readonly<Record<RulSidecarKind, string>> = {
  license: "RSALE_LICENSE_WORKER_BIN",
  util: "RSALE_UTIL_WORKER_BIN",
  scraper: "RSALE_SCRAPER_WORKER_BIN",
  media: "RSALE_MEDIA_WORKER_BIN",
};

/**
 * Resolves the absolute binary path for one of the 4 pure-Rul sidecars.
 * Priority: explicit `command` -> `env?.[RSALE_*_WORKER_BIN]` -> `env?.[spec.envVar]` -> packaged Linux path.
 * Normalizes `.exe` automatically on Windows (`RS #740`).
 */
export function resolveRulSidecarCommand(
  kind: RulSidecarKind,
  command?: string,
  platform = "linux",
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const spec = RUL_SIDECAR_SPECS[kind];
  const chosen = command ?? pickEnvBinary(env, RSALE_SIDECAR_ENV[kind], spec.envVar);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new RulSidecarError(
        kind,
        "SPAWN_FAILED",
        `the ${spec.label} command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return normalizeBinaryCommand(chosen, spec.fileName, platform);
  }
  if (platform !== "linux") {
    throw new RulSidecarError(
      kind,
      "SPAWN_FAILED",
      `no packaged ${binaryFileName(spec.fileName, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return spec.program;
}

/**
 * Persistent NDJSON sidecar client for one of the 4 pure-Rul workers (`license`, `util`, `scraper`, `media`).
 * Reuses `ZaloWorkerClient`'s tested supervisor + NDJSON framing + `emitCoreEvent` push forwarding, and adds the RS #414
 * idle auto-stop: a worker that is idle (no call in flight, no recent event, no running scrape job / Google OAuth wait)
 * for `idleTimeoutMs` is stopped to hand its RAM and threads back; the next call respawns it.
 */
export class RulSidecarClient extends ZaloWorkerClient {
  readonly kind: RulSidecarKind;
  readonly resolvedCommand: string;
  private readonly idleMs: number;
  private readonly idleClock: Timers;
  private idleTimer: unknown = null;
  /** `scraper`: ids of scrape jobs the worker is running in the background. */
  private readonly activeJobs = new Set<string>();
  /** `license`: a loopback Google OAuth PKCE callback listener is waiting in the worker. */
  private oauthPending = false;

  constructor(opts: RulSidecarClientOptions) {
    const platform = opts.platform ?? "linux";
    const resolvedCommand = resolveRulSidecarCommand(opts.kind, opts.command, platform, opts.env);
    // `this` is not reachable before `super()`: the lifecycle hook goes through this holder.
    const holder: { self: RulSidecarClient | null } = { self: null };
    super({
      ...opts,
      command: resolvedCommand,
      onEvent: (e) => {
        holder.self?.onLifecycle(e);
        opts.onEvent?.(e);
      },
    });
    holder.self = this;
    this.kind = opts.kind;
    this.resolvedCommand = resolvedCommand;
    const idle = opts.idleTimeoutMs ?? RUL_SIDECAR_IDLE_TIMEOUT_MS;
    this.idleMs = Number.isFinite(idle) && idle > 0 ? idle : 0;
    this.idleClock = opts.timers ?? realTimers;
  }

  /** True while the worker does background work that no pending call represents (scrape job running, Google OAuth wait). */
  isBusy(): boolean {
    if (this.kind === "scraper") return this.activeJobs.size > 0;
    if (this.kind === "license") return this.oauthPending;
    return false;
  }

  /** Cancels the pending idle auto-stop (a caller is about to use this worker). */
  cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.idleClock.clear(this.idleTimer);
      this.idleTimer = null;
    }
  }

  override call(op: string, args?: Record<string, unknown>, o: RulSidecarCallOptions = {}): Promise<unknown> {
    this.cancelIdleTimer();
    return super.call(op, args, o).then(
      (v) => {
        this.observeReply(op, args, v);
        this.scheduleIdle();
        return v;
      },
      (e: unknown) => {
        this.scheduleIdle();
        throw e;
      },
    );
  }

  override async stop(): Promise<void> {
    this.cancelIdleTimer();
    this.activeJobs.clear();
    this.oauthPending = false;
    await super.stop();
  }

  protected override emitEvent(name: string, data: unknown): void {
    super.emitEvent(name, data);
    this.observeEvent(name, data);
    // Any unsolicited event proves the worker is still active: restart the idle window.
    this.scheduleIdle();
  }

  private onLifecycle(e: RulSidecarEvent): void {
    if (e.type === "ready") this.scheduleIdle();
    else if (e.type === "exit" || e.type === "dead" || e.type === "stopped" || e.type === "restart") {
      this.cancelIdleTimer();
      this.activeJobs.clear();
      this.oauthPending = false;
    }
  }

  private scheduleIdle(): void {
    this.cancelIdleTimer();
    if (this.idleMs <= 0 || this.state !== "running" || this.inFlight > 0 || this.isBusy()) return;
    this.idleTimer = this.idleClock.set(() => {
      this.idleTimer = null;
      // Re-check at fire time: a call or a job may have started since the timer was armed.
      if (this.state === "running" && this.inFlight === 0 && !this.isBusy()) {
        void this.stop().catch(() => undefined);
      }
    }, this.idleMs);
  }

  private observeEvent(name: string, data: unknown): void {
    const r = recordOf(data);
    if (this.kind === "scraper" && name === SCRAPE_JOB_EVENT) {
      const status = typeof r?.status === "string" ? r.status : null;
      const id = jobIdOf(r);
      if (status === null || id === null) return;
      if (JOB_ACTIVE_STATUSES.includes(status)) this.activeJobs.add(id);
      else if (JOB_ENDED_STATUSES.includes(status)) this.activeJobs.delete(id);
    } else if (this.kind === "license" && name === GOOGLE_AUTH_EVENT) {
      const status = typeof r?.status === "string" ? r.status : null;
      if (status !== null && GOOGLE_AUTH_ENDED_STATUSES.includes(status)) {
        this.oauthPending = false;
      }
    }
  }

  private observeReply(op: string, args: Record<string, unknown> | undefined, reply: unknown): void {
    const r = recordOf(reply);
    if (this.kind === "scraper") {
      if (JOB_START_OPS.includes(op)) {
        const id = jobIdOf(r, args ?? null);
        if (id !== null && r?.status === "running") this.activeJobs.add(id);
      } else if (JOB_STOP_OPS.includes(op)) {
        const id = jobIdOf(r, args ?? null);
        if (id !== null) this.activeJobs.delete(id);
      }
    } else if (this.kind === "license") {
      if (op === GOOGLE_AUTH_START_OP) {
        this.oauthPending = r?.pending === true;
      } else if (GOOGLE_AUTH_STOP_OPS.includes(op)) {
        this.oauthPending = false;
      }
    }
  }
}
