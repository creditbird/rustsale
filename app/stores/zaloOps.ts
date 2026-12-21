/**
 * RS-V4 #370 (M4-UI): single entry point for calling NDJSON ops on the pure-Rul `rsale-zalo-worker` sidecar.
 *
 * Mirrors `app/stores/engineOps.ts`: lazily starts `rsale-zalo-worker` on first use, waits up to
 * `ZALO_WORKER_READY_WAIT_MS` for `running`, then dispatches through `ZaloWorkerClient`.
 * Tests replace the transport with `useZaloWorkerCaller(fake)` (or `useZaloWorkerFactory(fake)`).
 */
import { WorkerError } from "../worker/errors";
import { onLocalEvent } from "./coreEvents";
import { callDesktopDaemon } from "./daemon";
import { hasZaloWorkerFactoryOverride, startZaloWorker, zaloWorkerClient, zaloWorkerState } from "./zaloWorker";

/** One NDJSON op call to `rsale-zalo-worker`. */
export type ZaloWorkerCall = (
  op: string,
  args?: Record<string, unknown>,
  o?: { timeoutMs?: number },
) => Promise<unknown>;

/** Max wait for a starting `rsale-zalo-worker` before rejecting (`WORKER_EXITED`, `maybeRan: false`). */
export const ZALO_WORKER_READY_WAIT_MS = 15_000;
const READY_STEP_MS = 50;

let caller: ZaloWorkerCall | null = null;
let sleepFn: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Tests only: answer every Zalo worker op with `fake` (`null` restores the real sidecar). */
export function useZaloWorkerCaller(fake: ZaloWorkerCall | null, sleep?: (ms: number) => Promise<void>): void {
  caller = fake;
  sleepFn = sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** True while a test has installed a custom caller via `useZaloWorkerCaller`. */
export function hasZaloWorkerCallerOverride(): boolean {
  return caller !== null;
}

async function readyClient(): Promise<ReturnType<typeof zaloWorkerClient>> {
  let waited = 0;
  for (;;) {
    const state = zaloWorkerState();
    if (state === "stopped" || state === "dead") startZaloWorker();
    let c: ReturnType<typeof zaloWorkerClient>;
    try {
      c = zaloWorkerClient();
    } catch (e) {
      throw new WorkerError("WORKER_DEAD", e instanceof Error ? e.message : String(e), false);
    }
    if (c.state === "running") return c;
    if (c.state === "dead") throw new WorkerError("WORKER_DEAD", `zalo worker is ${c.state}`, false);
    if (waited >= ZALO_WORKER_READY_WAIT_MS) {
      throw new WorkerError("WORKER_EXITED", `zalo worker is ${c.state}`, false);
    }
    await sleepFn(READY_STEP_MS);
    waited += READY_STEP_MS;
  }
}

/** Runs one NDJSON op on `zalo` (`rsale-daemon --desktop`, or test override when installed). Rejects with `WorkerError`. */
export async function callZaloWorker(
  op: string,
  args?: Record<string, unknown>,
  o: { timeoutMs?: number } = {},
): Promise<unknown> {
  if (caller !== null) return caller(op, args, o);
  if (hasZaloWorkerFactoryOverride()) {
    const c = await readyClient();
    return c.call(op, args, o);
  }
  return callDesktopDaemon("zalo", op, args, o);
}

/** Subscribes to unsolicited events emitted by `rsale-zalo-worker` (routed via `emitCoreEvent`). */
export function onZaloWorkerEvent(handler: (name: string, data: unknown) => void): () => void {
  return onLocalEvent(handler);
}
