/**
 * RS-V4 #380 (M4): reactive store & RPC routers for the 4 new pure-Rul sidecars
 * (`rsale-license-worker`, `rsale-util-worker`, `rsale-scraper-worker`, `rsale-media-worker`).
 *
 * Backwards-compatibility rule for unit tests:
 *   When a legacy test installs `useEngineCaller(fake)` without installing a sidecar-specific caller/factory
 *   override (`useRulSidecarCaller` / `useRulSidecarFactory`), calls transparently fall back to `callEngine`
 *   (identical to `engineBridge.ts`'s `defaultZaloCaller` pattern), so 100% of existing unit tests stay green.
 *   In production (no `useEngineCaller` mock) or when a sidecar override is installed, every op routes directly
 *   to its dedicated pure-Rul sidecar.
 */
import process from "process";
import { signal } from "nsh";
import {
  RUL_SIDECAR_KINDS,
  RulSidecarClient,
  type RulSidecarCallOptions,
  type RulSidecarClientOptions,
  type RulSidecarEvent,
  type RulSidecarKind,
  type RulSidecarState,
} from "../sidecars/rulSidecar";
import { WorkerError } from "../worker/errors";
import { callEngine, hasEngineCallerOverride } from "./engineOps";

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

/** Tests only: override the client factory for one sidecar kind. */
export function useRulSidecarFactory(kind: RulSidecarKind, factory: RulSidecarFactory | null): void {
  const s = slots[kind];
  s.factory = factory;
  s.client = null;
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

/** Tests only: reset all 4 sidecar caller and factory overrides. */
export function resetAllRulSidecarOverrides(): void {
  for (const kind of RUL_SIDECAR_KINDS) {
    useRulSidecarCaller(kind, null);
    useRulSidecarFactory(kind, null);
  }
}

export function hasRulSidecarOverride(kind: RulSidecarKind): boolean {
  const s = slots[kind];
  return s.caller !== null || s.factory !== null;
}

/** Returns (or lazily creates) the persistent `RulSidecarClient` for `kind`. */
export function rulSidecarClient(
  kind: RulSidecarKind,
  opts: Partial<Omit<RulSidecarClientOptions, "kind">> = {},
): RulSidecarClient {
  const s = slots[kind];
  if (s.client !== null) return s.client;
  const hostDataDir =
    typeof process.dataDir === "string" && process.dataDir.trim() !== "" ? process.dataDir : null;
  const dataDir =
    kind === "license"
      ? (opts.dataDir ??
          licenseRootDataDir ??
          hostDataDir ??
          (defaultUserDataDir !== null && !/[/\\]users[/\\][0-9a-f-]{36}$/iu.test(defaultUserDataDir)
            ? defaultUserDataDir
            : null))
      : (opts.dataDir ?? defaultUserDataDir ?? hostDataDir);
  if (dataDir === null || dataDir === undefined) {
    throw new Error(`this host has no data directory, so the ${kind} worker cannot start`);
  }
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

/** Starts one pure-Rul sidecar; spawn failures are recorded in its problem signal, never thrown. */
export function startRulSidecar(
  kind: RulSidecarKind,
  opts: Partial<Omit<RulSidecarClientOptions, "kind">> = {},
): void {
  const s = slots[kind];
  try {
    const c = rulSidecarClient(kind, opts);
    c.start();
    syncSlot(kind, c, null);
  } catch (e) {
    s.state.set("dead");
    s.problem.set(e instanceof Error ? e.message : String(e));
  }
}

/** Stops one pure-Rul sidecar cleanly and resets its handle so a later start creates a fresh client. */
export async function stopRulSidecar(kind: RulSidecarKind): Promise<void> {
  const s = slots[kind];
  if (s.client === null) return;
  const c = s.client;
  s.client = null;
  const stopped = c.stop();
  syncSlot(kind, c, null);
  await stopped;
  syncSlot(kind, c, null);
}

/**
 * Starts all 4 pure-Rul sidecars (`license`, `util`, `scraper`, `media`) against `opts.dataDir`.
 * Kept exported for backwards compatibility; production boot (`app/stores/core.ts`) leaves all 4
 * sidecars lazy-started via `callRulSidecar()` -> `readySidecar(kind)` on first op (#392).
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
 * Calls one NDJSON op on the given pure-Rul sidecar.
 * Honors sidecar overrides first, falls back to `callEngine` when a legacy test mocked `useEngineCaller(fake)`,
 * and otherwise invokes the dedicated pure-Rul sidecar client.
 */
export async function callRulSidecar(
  kind: RulSidecarKind,
  op: string,
  args?: Record<string, unknown>,
  o: RulSidecarCallOptions = {},
): Promise<unknown> {
  const s = slots[kind];
  if (s.caller !== null) return s.caller(op, args, o);
  if (s.factory === null && hasEngineCallerOverride()) return callEngine(op, args, o);
  const c = await readySidecar(kind);
  return c.call(op, args, o);
}

/**
 * RS #451: wakes the pure-Rul media worker (its start runs `sweep_spools()` and reaches `running`) and claims it from
 * the idle reaper BEFORE the app writes a file into `attachment-spool/`. Without it a paste/drop on a cold or
 * idle-reaped worker lets the start-up sweep delete the fresh incoming copy. A no-op under a test caller/engine mock.
 */
export async function ensureMediaWorkerReady(): Promise<void> {
  const s = slots.media;
  if (s.caller !== null) return;
  if (s.factory === null && hasEngineCallerOverride()) return;
  const c = await readySidecar("media");
  // `readySidecar` already claims the worker; repeated so the claim is explicit and survives a refactor of it.
  c.cancelIdleTimer();
}

export const callLicenseWorker: RulSidecarCall = (op, args, o) => callRulSidecar("license", op, args, o);
export const callUtilWorker: RulSidecarCall = (op, args, o) => callRulSidecar("util", op, args, o);
export const callScraperWorker: RulSidecarCall = (op, args, o) => callRulSidecar("scraper", op, args, o);
export const callMediaWorker: RulSidecarCall = (op, args, o) => callRulSidecar("media", op, args, o);
