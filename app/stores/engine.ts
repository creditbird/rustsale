/**
 * RS-V4 #183 (P2-8b): the engine sidecar as the screens see it. One `EngineClient` for the app, created on the first
 * `startEngine()`, and signals the Settings card reads: the state, the restart count and the last problem.
 *
 * The engine's events go to `emitCoreEvent` (the client's default), so the screens that already call
 * `subscribeCoreEvents` (#184) hear them with no change. Nothing here starts the engine by itself: `startEngine()` is
 * called from the Settings card, and later from `startCore()` once the first engine op is routed to it.
 */
import process from "process";
import { signal } from "nsh";
import { EngineClient, type EngineClientOptions, type EngineEvent, type EngineState } from "../engine";
import {
  callDesktopDaemon,
  desktopDaemonState,
  hasDesktopDaemonCallerOverride,
  isDesktopDaemonManaged,
  registerDaemonStateSync,
  setDesktopDaemonChannelState,
  setDesktopDaemonDataDir,
  startDesktopDaemon,
} from "./daemon";

export const engineState = signal<EngineState>("stopped");
export const engineRestarts = signal(0);
/** The last thing worth telling the person (a dead engine, a missing file). `null` while all is well. */
export const engineProblem = signal<string | null>(null);

let client: EngineClient | null = null;
let defaultDataDir: string | null = null;
let customFactory: ((opts: EngineClientOptions) => EngineClient) | null = null;
let channelOpSeq = 0;

/** Sets the fallback data directory used when the WhatsApp worker sidecar starts (RS #740). */
export function setEngineDataDir(dir: string | null): void {
  defaultDataDir = dir !== null && dir.trim() !== "" ? dir.trim() : null;
}

/** Tests only: build the client with a fake child process. Forgets any client made before. */
export function useEngineFactory(f: ((opts: EngineClientOptions) => EngineClient) | null): void {
  customFactory = f;
  client = null;
  channelOpSeq += 1;
  engineState.set("stopped");
  engineRestarts.set(0);
  engineProblem.set(null);
}

/** True while a test has installed a custom `EngineClient` factory via `useEngineFactory`. */
export function hasEngineFactoryOverride(): boolean {
  return customFactory !== null;
}

registerDaemonStateSync((snap) => {
  if (hasEngineFactoryOverride()) return;
  engineRestarts.set(snap.restarts);
  if (snap.state === "running" || snap.callerActive) {
    engineState.set(snap.channels.wa);
    if (snap.channels.wa === "running" || snap.channels.wa === "stopped") {
      engineProblem.set(null);
    } else if (snap.problem !== null) {
      engineProblem.set(snap.problem);
    }
    return;
  }
  if (snap.state === "stopped") {
    engineState.set("stopped");
    engineProblem.set(null);
    return;
  }
  if (snap.state === "dead") {
    engineState.set("dead");
    engineProblem.set(snap.problem);
    return;
  }
  if (snap.state === "backoff") {
    engineState.set("backoff");
    return;
  }
  if (snap.state === "stopping") {
    if (engineState() !== "stopped") engineState.set("stopping");
    return;
  }
  if (engineState() === "dead" || engineState() === "backoff") {
    engineState.set("starting");
  }
});

function sync(c: EngineClient, e: EngineEvent | null): void {
  engineState.set(c.state);
  engineRestarts.set(c.restarts);
  if (e?.type === "dead") engineProblem.set(e.reason);
  else if (e?.type === "ready") engineProblem.set(null);
}

/** The client of this process, made on first use. `dataDir` is `process.dataDir` (`null` on a host without one: it throws) unless a test gives its own. */
export function engineClient(opts: Partial<EngineClientOptions> = {}): EngineClient {
  if (client !== null) return client;
  const dataDir = opts.dataDir ?? defaultDataDir ?? process.dataDir;
  if (dataDir === null || dataDir === undefined) throw new Error("this host has no data directory, so the engine cannot start");
  const make = customFactory ?? ((o: EngineClientOptions) => new EngineClient(o));
  const c: EngineClient = make({
    ...opts,
    dataDir,
    onEvent: (e) => {
      sync(c, e);
      opts.onEvent?.(e);
    },
  });
  client = c;
  return c;
}

/** Starts the engine (or the `wa` channel via `rsale-daemon --desktop`); failures show up in `engineProblem`, never throw. */
export function startEngine(opts: Partial<EngineClientOptions> = {}): void {
  if (hasEngineFactoryOverride()) {
    try {
      const c = engineClient(opts);
      c.start();
      sync(c, null);
    } catch (e) {
      engineState.set("dead");
      engineProblem.set(e instanceof Error ? e.message : String(e));
    }
    return;
  }
  const seq = ++channelOpSeq;
  try {
    if (opts.dataDir !== undefined) setDesktopDaemonDataDir(opts.dataDir);
    if (!hasDesktopDaemonCallerOverride()) {
      const ds = desktopDaemonState();
      if (ds === "stopped" || ds === "dead") {
        startDesktopDaemon(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {});
      }
    }
    engineState.set("starting");
    engineProblem.set(null);
    void callDesktopDaemon("daemon", "daemon.startChannel", { channel: "wa" })
      .then((res) => {
        if (seq !== channelOpSeq || hasEngineFactoryOverride()) return;
        const st = (res as { state?: unknown } | null)?.state;
        const next = st === "stopped" || st === "dead" ? st : "running";
        setDesktopDaemonChannelState("wa", next);
        engineState.set(next);
        if (next === "running") engineProblem.set(null);
      })
      .catch((e) => {
        if (seq !== channelOpSeq || hasEngineFactoryOverride()) return;
        engineState.set("dead");
        engineProblem.set(e instanceof Error ? e.message : String(e));
      });
  } catch (e) {
    engineState.set("dead");
    engineProblem.set(e instanceof Error ? e.message : String(e));
  }
}

/** Stops the engine (or only the `wa` channel when managed by `rsale-daemon --desktop`, keeping daemon/Zalo/:8787 alive). */
export async function stopEngine(): Promise<void> {
  if (hasEngineFactoryOverride()) {
    if (client === null) return;
    const c = client;
    client = null;
    const stopped = c.stop();
    sync(c, null); // `stop()` sets `stopping` at once: the card shows it while the process goes
    await stopped;
    sync(c, null);
    return;
  }
  if (!isDesktopDaemonManaged()) {
    if (client === null) return;
    const c = client;
    client = null;
    const stopped = c.stop();
    sync(c, null);
    await stopped;
    sync(c, null);
    return;
  }
  const seq = ++channelOpSeq;
  if (!hasDesktopDaemonCallerOverride()) {
    const ds = desktopDaemonState();
    if (ds === "stopped" || ds === "dead" || ds === "stopping") {
      setDesktopDaemonChannelState("wa", "stopped");
      engineState.set("stopped");
      return;
    }
  }
  engineState.set("stopping");
  try {
    await callDesktopDaemon("daemon", "daemon.stopChannel", { channel: "wa" });
    if (seq !== channelOpSeq || hasEngineFactoryOverride()) return;
    setDesktopDaemonChannelState("wa", "stopped");
    engineState.set("stopped");
  } catch (e) {
    if (seq !== channelOpSeq || hasEngineFactoryOverride()) return;
    const ds = desktopDaemonState();
    if (ds === "stopped" || ds === "dead") {
      setDesktopDaemonChannelState("wa", "stopped");
      engineState.set(ds);
    } else {
      engineState.set("dead");
      engineProblem.set(e instanceof Error ? e.message : String(e));
    }
  }
}

/** Start is offered only when no process is up or coming up; `stopping` waits until the old process has gone. */
export function engineCanStart(s: EngineState): boolean {
  return s === "stopped" || s === "dead";
}

/** Stop is offered while there is something to stop; `stopping` is already on its way. */
export function engineCanStop(s: EngineState): boolean {
  return s === "starting" || s === "running" || s === "backoff";
}

/** The words the Settings card shows for a state (Vietnamese, as the rest of the screen). */
export function engineStateLabel(s: EngineState): string {
  switch (s) {
    case "stopped": return "Đã dừng";
    case "starting": return "Đang khởi động…";
    case "running": return "Đang chạy";
    case "backoff": return "Gặp lỗi, đang khởi động lại…";
    case "stopping": return "Đang dừng…";
    case "dead": return "Không chạy được";
  }
}
