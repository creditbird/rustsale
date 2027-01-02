/**
 * RS-V4 #380 (M4), RS #743 (Wave 2), & RS #744 (Wave 3): reactive store & RPC routers for the 4 pure-Rul sidecars
 * (`license`, `util`, `scraper`, `media`).
 *
 * Transport routing order (`callRulSidecar` & `ensureMediaWorkerReady`):
 *   1. `useRulSidecarCaller` (`s.caller !== null`) -> invoke test caller (`ensureMediaWorkerReady` is a no-op).
 *   2. `useRulSidecarFactory` (`s.factory !== null`) -> legacy `RulSidecarClient` child-process path
 *      (preserves 100% compatibility with `RulSidecarIdleReap.test.ts`, `PerUserIsolation740.test.tsx`,
 *      and `IdlePerfAndMessengerPoller.test.ts`).
 *   3. `useEngineCaller` (`hasEngineCallerOverride()` without sidecar overrides) -> fallback `callEngine`
 *      (`ensureMediaWorkerReady` is a no-op).
 *   4. Production default:
 *      - `"media"`, `"util"`, & `"license"`: in-process `nsh-rul` (`RLFX` v1 `RulInProcessSidecar` over
 *        `librsale_media` / `librsale_util` / `librsale_license`, zero `process.spawn` cold start,
 *        zero 45 s idle-reap, RS #451 `media.sweepSpools`, RS #740 per-user `close()` cleanup while
 *        keeping `"license"` pinned to root `<baseDataDir>` across sign-out / user switch).
 *      - `"scraper"`: persistent child-process `RulSidecarClient`.
 */
import process from "process";
import { signal } from "nsh";
import {
  IN_PROCESS_RUL_SIDECAR_KINDS,
  type InProcessRulSidecarKind,
  isInProcessRulSidecarKind,
} from "../sidecars/locate";
import {
  RUL_SIDECAR_KINDS,
  RulSidecarClient,
  type RulSidecarCallOptions as LegacyRulSidecarCallOptions,
  type RulSidecarClientOptions,
  type RulSidecarEvent,
  type RulSidecarKind,
  type RulSidecarState,
} from "../sidecars/rulSidecar";
import {
  type AbortSignalLike,
  RulInProcessSidecar,
  type RulInProcessSidecarOptions,
} from "../sidecars/rulTransport";
import { WorkerError } from "../worker/errors";
import { callEngine, hasEngineCallerOverride } from "./engineOps";

export type RulSidecarCallOptions = LegacyRulSidecarCallOptions & {
  signal?: AbortSignalLike;
};

export type RulSidecarCall = (
  op: string,
  args?: Record<string, unknown>,
  o?: RulSidecarCallOptions,
) => Promise<unknown>;

export type RulSidecarFactory = (opts: RulSidecarClientOptions) => RulSidecarClient;

export const RUL_SIDECAR_READY_WAIT_MS = 15_000;
const READY_STEP_MS = 50;

/** User-scoped pure-Rul sidecars that follow the active user workspace and stop on sign-out / user switch. */
export const USER_RUL_SIDECAR_KINDS = ["util", "scraper", "media"] as const;

interface SidecarSlot {
  readonly state: ReturnType<typeof signal<RulSidecarState>>;
  readonly restarts: ReturnType<typeof signal<number>>;
  readonly problem: ReturnType<typeof signal<string | null>>;
  client: RulSidecarClient | null;
  inProcess: RulInProcessSidecar | null;
  inProcessOpts: Partial<RulInProcessSidecarOptions> | null;
  factory: RulSidecarFactory | null;
  caller: RulSidecarCall | null;
  sleepFn: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeSlot(): SidecarSlot {
  return {
    state: signal<RulSidecarState>("stopped"),
    restarts: signal(0),
    problem: signal<string | null>(null),
    client: null,
    inProcess: null,
    inProcessOpts: null,
    factory: null,
    caller: null,
    sleepFn: defaultSleep,
  };
}

const slots: Record<RulSidecarKind, SidecarSlot> = {
  license: makeSlot(),
  util: makeSlot(),
  scraper: makeSlot(),
  media: makeSlot(),
};
let defaultUserDataDir: string | null = null;
let licenseRootDataDir: string | null = null;

/**
 * Sets the active user data directory for user-scoped pure-Rul sidecars (`util`, `scraper`, `media`).
 * Never redirects `rsale-license-worker`, which stays pinned to the root `<baseDataDir>` (`RS #740`).
 */
export function setRulSidecarDataDir(dir: string | null): void {
  defaultUserDataDir = dir !== null && dir.trim() !== "" ? dir.trim() : null;
}

/**
 * Pins the root data directory used by `rsale-license-worker` (tests and root baseDir sync from `core.ts`).
 * Always points to `<baseDataDir>`, never to `<baseDataDir>/users/<user_id>`.
 */
export function setLicenseSidecarDataDir(dir: string | null): void {
  licenseRootDataDir = dir !== null && dir.trim() !== "" ? dir.trim() : null;
}

/** Reactive status signals for each pure-Rul sidecar. */
export const licenseWorkerState = slots.license.state;
export const utilWorkerState = slots.util.state;
export const scraperWorkerState = slots.scraper.state;
export const mediaWorkerState = slots.media.state;

export const licenseWorkerProblem = slots.license.problem;
export const utilWorkerProblem = slots.util.problem;
export const scraperWorkerProblem = slots.scraper.problem;
export const mediaWorkerProblem = slots.media.problem;

function syncSlot(kind: RulSidecarKind, c: RulSidecarClient, e: RulSidecarEvent | null): void {
  const s = slots[kind];
  s.state.set(c.state);
  s.restarts.set(c.restarts);
  if (e?.type === "dead") s.problem.set(e.reason);
  else if (e?.type === "ready") s.problem.set(null);
}

function resolveSidecarDataDir(kind: RulSidecarKind, explicitDataDir?: string): string {
  const hostDataDir =
    typeof process.dataDir === "string" && process.dataDir.trim() !== "" ? process.dataDir : null;
  const dataDir =
    kind === "license"
      ? (explicitDataDir ??
          licenseRootDataDir ??
          hostDataDir ??
          (defaultUserDataDir !== null && !/[/\\]users[/\\][0-9a-f-]{36}$/iu.test(defaultUserDataDir)
            ? defaultUserDataDir
            : null))
      : (explicitDataDir ?? defaultUserDataDir ?? hostDataDir);
  if (dataDir === null || dataDir === undefined) {
    throw new Error(`this host has no data directory, so the ${kind} worker cannot start`);
  }
  return dataDir;
}

/** Tests only: override the client factory for one sidecar kind. */
export function useRulSidecarFactory(kind: RulSidecarKind, factory: RulSidecarFactory | null): void {
  const s = slots[kind];
  s.factory = factory;
  s.client = null;
  if (s.inProcess !== null) {
    const old = s.inProcess;
    s.inProcess = null;
    void old.close().catch(() => undefined);
  }
  s.state.set("stopped");
  s.restarts.set(0);
  s.problem.set(null);
}

/**
 * Tests only: inject in-process `nsh-rul` options (`openRulModule`, `rulModule`, `openUrlFn`, `libPath`, `env`,
 * `platform`, `timers`, `reapIntervalMs`, `onCoreEvent`) for `"media"`, `"util"`, or `"license"`.
 * Reset by `resetAllRulSidecarOverrides()`.
 */
export function useInProcessSidecarOptions(
  kind: InProcessRulSidecarKind,
  opts: Partial<RulInProcessSidecarOptions> | null,
): void {
  const s = slots[kind];
  s.inProcessOpts = opts;
  if (s.inProcess !== null) {
    const old = s.inProcess;
    s.inProcess = null;
    void old.close().catch(() => undefined);
  }
  s.state.set("stopped");
  s.restarts.set(0);
  s.problem.set(null);
}

/** Tests only: override the RPC caller for one sidecar kind (`null` restores live routing). */
export function useRulSidecarCaller(
  kind: RulSidecarKind,
  fake: RulSidecarCall | null,
  sleep?: (ms: number) => Promise<void>,
): void {
  const s = slots[kind];
  s.caller = fake;
  s.sleepFn = sleep ?? defaultSleep;
}

/** Tests only: reset all 4 sidecar caller, factory, and in-process option overrides. */
export function resetAllRulSidecarOverrides(): void {
  for (const kind of RUL_SIDECAR_KINDS) {
    useRulSidecarCaller(kind, null);
    useRulSidecarFactory(kind, null);
  }
  for (const kind of IN_PROCESS_RUL_SIDECAR_KINDS) {
    useInProcessSidecarOptions(kind, null);
  }
}

export function hasRulSidecarOverride(kind: RulSidecarKind): boolean {
  const s = slots[kind];
  return s.caller !== null || s.factory !== null || s.inProcessOpts !== null;
}

/** Returns (or lazily creates) the persistent `RulSidecarClient` for `kind`. */
export function rulSidecarClient(
  kind: RulSidecarKind,
  opts: Partial<Omit<RulSidecarClientOptions, "kind">> = {},
): RulSidecarClient {
  const s = slots[kind];
  if (s.client !== null) return s.client;
  const dataDir = resolveSidecarDataDir(kind, opts.dataDir);
  const make = s.factory ?? ((o: RulSidecarClientOptions) => new RulSidecarClient(o));
  const c = make({
    ...opts,
    kind,
    dataDir,
    onEvent: (e) => {
      syncSlot(kind, c, e);
      opts.onEvent?.(e);
    },
  });
  s.client = c;
  return c;
}

/** Returns (or lazily creates) the in-process `RulInProcessSidecar` for `"media"`, `"util"`, or `"license"` (`RS #743`/`#744`). */
export function rulInProcessSidecar(
  kind: InProcessRulSidecarKind,
  opts: Partial<Omit<RulInProcessSidecarOptions, "kind">> = {},
): RulInProcessSidecar {
  const s = slots[kind];
  const merged = { ...(s.inProcessOpts ?? {}), ...opts };
  const dataDir = resolveSidecarDataDir(kind, merged.dataDir);
  if (s.inProcess !== null && !s.inProcess.isClosed && s.inProcess.dataDir === dataDir) {
    return s.inProcess;
  }
  if (s.inProcess !== null) {
    const stale = s.inProcess;
    s.inProcess = null;
    void stale.close().catch(() => undefined);
  }
  const userOnStateChange = merged.onStateChange;
  const inst = new RulInProcessSidecar({
    ...merged,
    kind,
    dataDir,
    onStateChange: (state, problem) => {
      if (s.inProcess === inst) {
        s.state.set(state);
        if (problem !== undefined) s.problem.set(problem);
        else if (state === "running") s.problem.set(null);
      }
      userOnStateChange?.(state, problem);
    },
  });
  s.inProcess = inst;
  return inst;
}

/** Starts one pure-Rul sidecar; failures are recorded in its problem signal, never thrown. */
export function startRulSidecar(
  kind: RulSidecarKind,
  opts: Partial<Omit<RulSidecarClientOptions, "kind">> = {},
): void {
  const s = slots[kind];
  if (s.factory === null && isInProcessRulSidecarKind(kind)) {
    try {
      const ip = rulInProcessSidecar(kind, opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {});
      void ip.ensureReady().catch((e: unknown) => {
        if (s.inProcess === ip) {
          s.state.set("dead");
          s.problem.set(e instanceof Error ? e.message : String(e));
        }
      });
    } catch (e) {
      s.state.set("dead");
      s.problem.set(e instanceof Error ? e.message : String(e));
    }
    return;
  }
  try {
    const c = rulSidecarClient(kind, opts);
    c.start();
    syncSlot(kind, c, null);
  } catch (e) {
    s.state.set("dead");
    s.problem.set(e instanceof Error ? e.message : String(e));
  }
}

/** Stops one pure-Rul sidecar (in-process or child-process) cleanly and resets its handle. */
export async function stopRulSidecar(kind: RulSidecarKind): Promise<void> {
  const s = slots[kind];
  const tasks: Promise<void>[] = [];

  if (s.inProcess !== null) {
    const ip = s.inProcess;
    s.inProcess = null;
    s.state.set("stopping");
    tasks.push(
      ip.close().finally(() => {
        if (s.inProcess === null && s.client === null) {
          s.state.set("stopped");
          s.restarts.set(0);
          s.problem.set(null);
        }
      }),
    );
  }

  if (s.client !== null) {
    const c = s.client;
    s.client = null;
    const stopped = c.stop();
    syncSlot(kind, c, null);
    tasks.push(
      stopped.then(() => {
        syncSlot(kind, c, null);
      }),
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

/**
 * Starts all 4 pure-Rul sidecars (`license`, `util`, `scraper`, `media`) against `opts.dataDir`.
 * Kept exported for backwards compatibility; production boot (`app/stores/core.ts`) leaves all 4
 * sidecars lazy-started via `callRulSidecar()` on first op (#392).
 */
export function startAllRulSidecars(opts: { dataDir?: string } = {}): void {
  for (const kind of RUL_SIDECAR_KINDS) {
    startRulSidecar(kind, opts);
  }
}

/** Stops ONLY user-scoped pure-Rul sidecars (`util`, `scraper`, `media`), keeping `rsale-license-worker` alive (`RS #740`). */
export async function stopUserRulSidecars(): Promise<void> {
  await Promise.all(USER_RUL_SIDECAR_KINDS.map((kind) => stopRulSidecar(kind).catch(() => undefined)));
}

/** Stops all 4 pure-Rul sidecars cleanly. */
export async function stopAllRulSidecars(): Promise<void> {
  await Promise.all(RUL_SIDECAR_KINDS.map((kind) => stopRulSidecar(kind).catch(() => undefined)));
}

async function readySidecar(kind: RulSidecarKind): Promise<RulSidecarClient> {
  const s = slots[kind];
  let waited = 0;
  for (;;) {
    let c: RulSidecarClient;
    try {
      c = rulSidecarClient(kind);
    } catch (e) {
      throw new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
    }
    // RS #414: read the client's own state, not the slot signal. An idle-reaped sidecar stops itself, and the signal
    // only catches up on `stopped`: in the `stopping` window (restartAfterStop) the next call must queue a respawn.
    const st = c.state;
    if (st === "stopped" || st === "dead" || st === "stopping") {
      startRulSidecar(kind);
      try {
        c = rulSidecarClient(kind);
      } catch (e) {
        throw new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
      }
    }
    if (c.state === "running") {
      // Claim the worker before the call so an idle timer firing in this very millisecond cannot reap it.
      c.cancelIdleTimer();
      return c;
    }
    if (c.state === "dead") throw new WorkerError("WORKER_DEAD", `${kind} worker is ${c.state}`, false);
    if (waited >= RUL_SIDECAR_READY_WAIT_MS) {
      throw new WorkerError("WORKER_EXITED", `${kind} worker is ${c.state}`, false);
    }
    await s.sleepFn(READY_STEP_MS);
    waited += READY_STEP_MS;
  }
}

/**
 * Calls one op on the given pure-Rul sidecar.
 * Priority: `useRulSidecarCaller` -> `useRulSidecarFactory` -> `useEngineCaller` fallback ->
 * in-process `RulInProcessSidecar` for `"media"`, `"util"`, & `"license"` (`RS #743`/`#744`)
 * or `RulSidecarClient` for `"scraper"`.
 */
export async function callRulSidecar(
  kind: RulSidecarKind,
  op: string,
  args?: Record<string, unknown>,
  o: RulSidecarCallOptions = {},
): Promise<unknown> {
  const s = slots[kind];
  if (s.caller !== null) return s.caller(op, args, o);
  if (s.factory !== null) {
    const c = await readySidecar(kind);
    return c.call(op, args, o);
  }
  if (s.inProcessOpts === null && hasEngineCallerOverride()) return callEngine(op, args, o);
  if (isInProcessRulSidecarKind(kind)) {
    let ip: RulInProcessSidecar;
    try {
      ip = rulInProcessSidecar(kind);
    } catch (e) {
      throw e instanceof WorkerError
        ? e
        : new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
    }
    return ip.call(op, args, o);
  }
  const c = await readySidecar(kind);
  return c.call(op, args, o);
}

/**
 * RS #451 & RS #743: ensures the media worker has completed `media.sweepSpools` for the active `dataDir`
 * BEFORE the app writes a file into `attachment-spool/`. Without it a paste/drop on a cold media worker
 * lets the initial sweep delete the fresh incoming copy. A no-op under a test caller/engine mock.
 */
export async function ensureMediaWorkerReady(): Promise<void> {
  const s = slots.media;
  if (s.caller !== null) return;
  if (s.factory !== null) {
    const c = await readySidecar("media");
    // `readySidecar` already claims the worker; repeated so the claim is explicit and survives a refactor of it.
    c.cancelIdleTimer();
    return;
  }
  if (s.inProcessOpts === null && hasEngineCallerOverride()) return;
  let ip: RulInProcessSidecar;
  try {
    ip = rulInProcessSidecar("media");
  } catch (e) {
    throw e instanceof WorkerError
      ? e
      : new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
  }
  await ip.ensureReady();
}

export const callLicenseWorker: RulSidecarCall = (op, args, o) => callRulSidecar("license", op, args, o);
export const callUtilWorker: RulSidecarCall = (op, args, o) => callRulSidecar("util", op, args, o);
export const callScraperWorker: RulSidecarCall = (op, args, o) => callRulSidecar("scraper", op, args, o);
export const callMediaWorker: RulSidecarCall = (op, args, o) => callRulSidecar("media", op, args, o);
