/**
 * RS #536: reactive store for the unified single-owner `rsale-daemon --desktop` process.
 *
 * Desktop GUI spawns a single `rsale-daemon --desktop --data-dir <dataDir>` process which:
 * - holds `daemon.lock` (or proxies to an already-running standalone `rsale-daemon` via `daemon.sock`);
 * - serves Local HTTP API `127.0.0.1:8787` (`/healthz`, `/v1/rpc`, `/mcp`);
 * - owns the channel workers (`wa`, `zalo`, `tg`) and multiplexes NDJSON RPC + push events over stdio.
 *
 * Channel stores (`engine.ts`, `zaloWorker.ts`, `telegramWorker.ts`) subscribe via `registerDaemonStateSync`
 * so existing screens (`SettingsScreen`, `ConversationScreen`, `TelegramAccounts`) stay reactive with zero
 * circular imports and 100% compatibility with per-channel test overrides.
 */
import process from "process";
import { signal } from "nsh";
import {
  DesktopDaemonClient,
  type DaemonChannelName,
  type DaemonChannelStatePayload,
  type DaemonChannelStatus,
  type DaemonTarget,
  type DesktopDaemonCallOptions,
  type DesktopDaemonClientOptions,
  type DesktopDaemonEvent,
  type DesktopDaemonState,
} from "../daemon";
import { WorkerError } from "../worker/errors";

export interface DesktopDaemonChannels {
  wa: DaemonChannelStatus;
  zalo: DaemonChannelStatus;
  tg: DaemonChannelStatus;
  email?: DaemonChannelStatus;
}

export type DesktopDaemonCall = (
  target: DaemonTarget,
  op: string,
  args?: Record<string, unknown>,
  o?: DesktopDaemonCallOptions,
) => Promise<unknown>;

export type DesktopDaemonFactory = (opts: DesktopDaemonClientOptions) => DesktopDaemonClient;

export interface DesktopDaemonSyncSnapshot {
  state: DesktopDaemonState;
  restarts: number;
  problem: string | null;
  permanent: boolean;
  channels: DesktopDaemonChannels;
  httpPort: number | null;
  httpListening: boolean;
  diagnostic: string | null;
  diagnostics: string[];
  callerActive: boolean;
}

export const DAEMON_READY_WAIT_MS = 15_000;
const READY_STEP_MS = 50;

const INITIAL_CHANNELS: DesktopDaemonChannels = { wa: "stopped", zalo: "stopped", tg: "stopped" };
const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const desktopDaemonState = signal<DesktopDaemonState>("stopped");
export const desktopDaemonRestarts = signal(0);
export const desktopDaemonProblem = signal<string | null>(null);
export const desktopDaemonPermanent = signal(false);
export const desktopDaemonHttpPort = signal<number | null>(null);
export const desktopDaemonHttpListening = signal(false);
export const desktopDaemonChannels = signal<DesktopDaemonChannels>({ ...INITIAL_CHANNELS });

let client: DesktopDaemonClient | null = null;
let defaultDataDir: string | null = null;
let customFactory: DesktopDaemonFactory | null = null;
let caller: DesktopDaemonCall | null = null;
let sleepFn: (ms: number) => Promise<void> = defaultSleep;
let lastDiagnostic: string | null = null;
let lastDiagnostics: string[] = [];

type SyncObserver = (snap: DesktopDaemonSyncSnapshot) => void;
const syncObservers = new Set<SyncObserver>();

function snapshot(): DesktopDaemonSyncSnapshot {
  return {
    state: desktopDaemonState(),
    restarts: desktopDaemonRestarts(),
    problem: desktopDaemonProblem(),
    permanent: desktopDaemonPermanent(),
    channels: desktopDaemonChannels(),
    httpPort: desktopDaemonHttpPort(),
    httpListening: desktopDaemonHttpListening(),
    diagnostic: lastDiagnostic,
    diagnostics: lastDiagnostics,
    callerActive: caller !== null,
  };
}

function notifyObservers(): void {
  const snap = snapshot();
  for (const fn of syncObservers) {
    try {
      fn(snap);
    } catch {
      /* channel observer error must not break daemon state updates */
    }
  }
}

/** Registers a channel store observer (`engine.ts`, `zaloWorker.ts`, `telegramWorker.ts`) without circular imports. */
export function registerDaemonStateSync(observer: SyncObserver): () => void {
  syncObservers.add(observer);
  if (isDesktopDaemonManaged()) {
    try {
      observer(snapshot());
    } catch {
      /* ignore */
    }
  }
  return () => {
    syncObservers.delete(observer);
  };
}

/** Sets the fallback data directory used when `rsale-daemon --desktop` lazily starts on first op. */
export function setDesktopDaemonDataDir(dir: string | null): void {
  defaultDataDir = dir !== null && dir.trim() !== "" ? dir.trim() : null;
}

/** True while the desktop daemon owns channel routing (active client, factory override, or caller override). */
export function isDesktopDaemonManaged(): boolean {
  return caller !== null || customFactory !== null || client !== null;
}

/** True while a test has installed a custom `DesktopDaemonClient` factory via `useDesktopDaemonFactory`. */
export function hasDesktopDaemonFactoryOverride(): boolean {
  return customFactory !== null;
}

/** True while a test has installed a custom caller via `useDesktopDaemonCaller`. */
export function hasDesktopDaemonCallerOverride(): boolean {
  return caller !== null;
}

function resetStateSignals(notify: boolean): void {
  desktopDaemonState.set("stopped");
  desktopDaemonRestarts.set(0);
  desktopDaemonProblem.set(null);
  desktopDaemonPermanent.set(false);
  desktopDaemonHttpPort.set(null);
  desktopDaemonHttpListening.set(false);
  desktopDaemonChannels.set({ ...INITIAL_CHANNELS });
  lastDiagnostic = null;
  lastDiagnostics = [];
  if (notify) notifyObservers();
}

/** Tests only: build the desktop daemon client with a fake child process. Resets any existing client. */
export function useDesktopDaemonFactory(f: DesktopDaemonFactory | null): void {
  const wasManaged = isDesktopDaemonManaged();
  customFactory = f;
  client = null;
  resetStateSignals(wasManaged || f !== null);
}

/** Tests only: answer every desktop daemon target op with `fake` (`null` restores live daemon). */
export function useDesktopDaemonCaller(
  fake: DesktopDaemonCall | null,
  sleep?: (ms: number) => Promise<void>,
): void {
  const wasManaged = isDesktopDaemonManaged();
  caller = fake;
  sleepFn = sleep ?? defaultSleep;
  if (fake === null && client === null && customFactory === null) {
    resetStateSignals(wasManaged);
  }
}

function applyChannelState(payload: DaemonChannelStatePayload): void {
  const cur = desktopDaemonChannels();
  const next: DesktopDaemonChannels = {
    wa: payload.wa ?? cur.wa,
    zalo: payload.zalo ?? cur.zalo,
    tg: payload.tg ?? cur.tg,
    ...(payload.email !== undefined || cur.email !== undefined ? { email: payload.email ?? cur.email } : {}),
  };
  desktopDaemonChannels.set(next);
  if (payload.httpPort !== undefined) desktopDaemonHttpPort.set(payload.httpPort);
  if (payload.httpListening !== undefined) desktopDaemonHttpListening.set(payload.httpListening);
  notifyObservers();
}

/** Updates one channel's cached status (e.g. after `daemon.startChannel` / `daemon.stopChannel`) and syncs channel stores. */
export function setDesktopDaemonChannelState(channel: DaemonChannelName, status: DaemonChannelStatus): void {
  const cur = desktopDaemonChannels();
  desktopDaemonChannels.set({ ...cur, [channel]: status });
  notifyObservers();
}

function sync(c: DesktopDaemonClient, e: DesktopDaemonEvent | null): void {
  desktopDaemonState.set(c.state);
  desktopDaemonRestarts.set(c.restarts);
  desktopDaemonPermanent.set(c.deadIsPermanent);
  if (e?.type === "dead") {
    desktopDaemonProblem.set(e.reason);
    desktopDaemonHttpListening.set(false);
  } else if (e?.type === "ready") {
    desktopDaemonProblem.set(null);
  } else if (e?.type === "stopped") {
    desktopDaemonHttpPort.set(null);
    desktopDaemonHttpListening.set(false);
    desktopDaemonChannels.set({ ...INITIAL_CHANNELS });
  } else if (e?.type === "diag") {
    lastDiagnostic = `${e.source}: ${e.detail}`;
    lastDiagnostics = c.diagnostics;
  }
  notifyObservers();
}

/** Returns (or lazily builds) the app's single `DesktopDaemonClient`. */
export function desktopDaemonClient(opts: Partial<DesktopDaemonClientOptions> = {}): DesktopDaemonClient {
  if (client !== null) return client;
  const dataDir = opts.dataDir ?? defaultDataDir ?? process.dataDir;
  if (dataDir === null || dataDir === undefined) {
    throw new Error("this host has no data directory, so the desktop daemon cannot start");
  }
  const make = customFactory ?? ((o: DesktopDaemonClientOptions) => new DesktopDaemonClient(o));
  const c: DesktopDaemonClient = make({
    ...opts,
    dataDir,
    onChannelState: (st) => {
      applyChannelState(st);
      opts.onChannelState?.(st);
    },
    onEvent: (e) => {
      sync(c, e);
      opts.onEvent?.(e);
    },
  });
  client = c;
  return c;
}

/** Starts `rsale-daemon --desktop`; spawn/path failure is recorded in `desktopDaemonProblem`, never thrown. */
export function startDesktopDaemon(opts: Partial<DesktopDaemonClientOptions> = {}): void {
  if (opts.dataDir !== undefined) setDesktopDaemonDataDir(opts.dataDir);
  try {
    const c = desktopDaemonClient(opts);
    c.start();
    sync(c, null);
  } catch (e) {
    desktopDaemonState.set("dead");
    desktopDaemonPermanent.set(true);
    desktopDaemonProblem.set(e instanceof Error ? e.message : String(e));
    desktopDaemonHttpListening.set(false);
    notifyObservers();
  }
}

/** Stops `rsale-daemon --desktop` cleanly and resets the handle so a later start creates a fresh client. */
export async function stopDesktopDaemon(): Promise<void> {
  if (client === null) return;
  const c = client;
  client = null;
  const stopped = c.stop();
  sync(c, null);
  await stopped;
  desktopDaemonState.set("stopped");
  desktopDaemonPermanent.set(false);
  desktopDaemonProblem.set(null);
  desktopDaemonHttpPort.set(null);
  desktopDaemonHttpListening.set(false);
  desktopDaemonChannels.set({ ...INITIAL_CHANNELS });
  notifyObservers();
}

/** Cheap liveness check / transient revival when a screen opens (`Hội thoại`, `Cài đặt`). Never throws. */
export function nudgeDesktopDaemon(): boolean {
  if (client === null) return false;
  try {
    const did = client.nudge();
    sync(client, null);
    return did;
  } catch {
    return false;
  }
}

async function readyDaemonClient(): Promise<DesktopDaemonClient> {
  let waited = 0;
  let triedStart = false;
  for (;;) {
    let c: DesktopDaemonClient;
    try {
      c = desktopDaemonClient();
    } catch (e) {
      throw new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
    }
    if (c.state === "dead" && c.deadIsPermanent) {
      throw new WorkerError("WORKER_DEAD", desktopDaemonProblem() ?? "desktop daemon is dead", false);
    }
    const st = c.state;
    if (st === "stopped" || (st === "dead" && !triedStart)) {
      triedStart = true;
      startDesktopDaemon();
    } else if (st === "dead") {
      throw new WorkerError("WORKER_DEAD", desktopDaemonProblem() ?? `desktop daemon is ${st}`, false);
    }
    if (c.state === "running") return c;
    if (c.state === "dead") {
      throw new WorkerError("WORKER_DEAD", desktopDaemonProblem() ?? `desktop daemon is ${c.state}`, false);
    }
    if (waited >= DAEMON_READY_WAIT_MS) {
      throw new WorkerError("WORKER_EXITED", `desktop daemon is ${desktopDaemonState()}`, false);
    }
    await sleepFn(READY_STEP_MS);
    waited += READY_STEP_MS;
  }
}

/** Sends one targeted NDJSON RPC call (`wa` | `zalo` | `tg` | `daemon`) through `rsale-daemon --desktop`. */
export async function callDesktopDaemon(
  target: DaemonTarget,
  op: string,
  args?: Record<string, unknown>,
  o: DesktopDaemonCallOptions = {},
): Promise<unknown> {
  if (caller !== null) return caller(target, op, args, o);
  const c = await readyDaemonClient();
  return c.callTarget(target, op, args, o);
}
