import { type CoreEventListener, emitCoreEvent, onLocalEvent } from "./coreEvents";

/**
 * The one way a screen or store listens to core events (#184, #190a):
 * `EngineClient` routes every unsolicited `{"event":...}` frame from `rustsale-engine` into `emitCoreEvent`,
 * and worker-side writes plus test harnesses emit through `emitCoreEvent` as well. Subscribing to `onLocalEvent`
 * receives both with zero `rustsale/native` (`Host.onEvent`) dependency.
 */
export function subscribeCoreEvents(listener: CoreEventListener): () => void {
  return onLocalEvent(listener);
}

export { emitCoreEvent, type CoreEventListener };
