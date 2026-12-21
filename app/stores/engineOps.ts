/**
 * RS-V4 #230 / #232 cut-over: the one way the screens' stores call an op of `rsale-wa-worker`.
 *
 * `callEngine` starts the sidecar on first use (nothing else starts it for the license gate or the NET-1 screens),
 * waits a bounded time for it to be `running`, then sends the op through the app's `EngineClient` (#183).
 * `onEngineEvent` is the event side: the client already routes every `{"event":...}` line to `emitCoreEvent`, and a
 * store listens to that, so there is no second channel.
 *
 * Pure TSX with no native import, and no `fetch`: the engine owns every network call. Tests replace the caller with
 * `useEngineCaller(fake)`; the real path is covered by `EngineClient.test.ts` and the engine crate's own tests.
 */
import { WorkerError } from "../worker/errors";
import { onLocalEvent } from "./coreEvents";
import { callDesktopDaemon } from "./daemon";
import { engineClient, engineState, hasEngineFactoryOverride, startEngine } from "./engine";

/** One op call; `timeoutMs` overrides the client's 30 s (a country download takes minutes). */
export type EngineCall = (op: string, args?: Record<string, unknown>, o?: { timeoutMs?: number }) => Promise<unknown>;

/** How long a call waits for a starting engine before it fails (`WORKER_EXITED`, `maybeRan: false`). */
export const ENGINE_READY_WAIT_MS = 15_000;
const READY_STEP_MS = 50;

let caller: EngineCall | null = null;
let sleepFn: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Tests only: answer every op with `fake` (`null` goes back to the real engine). `sleep` replaces the ready wait. */
export function useEngineCaller(fake: EngineCall | null, sleep?: (ms: number) => Promise<void>): void {
  caller = fake;
  sleepFn = sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** True while a test has installed a custom caller via `useEngineCaller`. */
export function hasEngineCallerOverride(): boolean {
  return caller !== null;
}

async function readyClient(): Promise<ReturnType<typeof engineClient>> {
  let waited = 0;
  for (;;) {
    const state = engineState();
    if (state === "stopped" || state === "dead") startEngine();
    let c: ReturnType<typeof engineClient>;
    try {
      c = engineClient();
    } catch (e) {
      throw new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
    }
    if (c.state === "running") return c;
    if (c.state === "dead") throw new WorkerError("WORKER_DEAD", `engine is ${c.state}`, false);
    if (waited >= ENGINE_READY_WAIT_MS) throw new WorkerError("WORKER_EXITED", `engine is ${c.state}`, false);
    await sleepFn(READY_STEP_MS);
    waited += READY_STEP_MS;
  }
}

/** Runs one engine op (`wa` target on `rsale-daemon --desktop`, or test override when installed). Rejects with `WorkerError`. */
export async function callEngine(op: string, args?: Record<string, unknown>, o: { timeoutMs?: number } = {}): Promise<unknown> {
  if (caller !== null) return caller(op, args, o);
  if (hasEngineFactoryOverride()) {
    const c = await readyClient();
    return c.call(op, args, o);
  }
  return callDesktopDaemon("wa", op, args, o);
}

/** Listens to the engine's unsolicited events (`license-changed`, `catalog-progress`, ...). Returns the unsubscribe. */
export function onEngineEvent(handler: (name: string, data: unknown) => void): () => void {
  return onLocalEvent(handler);
}
