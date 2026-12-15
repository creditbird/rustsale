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

export const engineState = signal<EngineState>("stopped");
export const engineRestarts = signal(0);
/** The last thing worth telling the person (a dead engine, a missing file). `null` while all is well. */
export const engineProblem = signal<string | null>(null);

let client: EngineClient | null = null;
let make: (opts: EngineClientOptions) => EngineClient = (opts) => new EngineClient(opts);

/** Tests only: build the client with a fake child process. Forgets any client made before. */
export function useEngineFactory(f: ((opts: EngineClientOptions) => EngineClient) | null): void {
  make = f ?? ((opts) => new EngineClient(opts));
  client = null;
  engineState.set("stopped");
  engineRestarts.set(0);
  engineProblem.set(null);
}

function sync(c: EngineClient, e: EngineEvent | null): void {
  engineState.set(c.state);
  engineRestarts.set(c.restarts);
  if (e?.type === "dead") engineProblem.set(e.reason);
  else if (e?.type === "ready") engineProblem.set(null);
}

/** The client of this process, made on first use. `dataDir` is `process.dataDir` (`null` on a host without one: it throws) unless a test gives its own. */
export function engineClient(opts: Partial<EngineClientOptions> = {}): EngineClient {
  if (client !== null) return client;
  const dataDir = opts.dataDir ?? process.dataDir;
  if (dataDir === null || dataDir === undefined) throw new Error("this host has no data directory, so the engine cannot start");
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

/** Starts the engine; a start that cannot work (file missing) shows up as `engineProblem`, never as a throw. */
export function startEngine(opts: Partial<EngineClientOptions> = {}): void {
  try {
    const c = engineClient(opts);
    c.start();
    sync(c, null);
  } catch (e) {
    engineState.set("dead");
    engineProblem.set(e instanceof Error ? e.message : String(e));
  }
}

/** Stops the engine and waits for the process to go. */
export async function stopEngine(): Promise<void> {
  if (client === null) return;
  const c = client;
  const stopped = c.stop();
  sync(c, null); // `stop()` sets `stopping` at once: the card shows it while the process goes
  await stopped;
  sync(c, null);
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
