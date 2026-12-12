import { Host } from "rustsale/native";
import { type CoreEventListener, joinCoreEventSources } from "./coreEvents";

/**
 * The one way a screen or store listens to core events (#184): the native core's events (`Host.onEvent`) and the
 * ones the host emits after a worker write (`emitCoreEvent`) reach the same `listener`, and the returned function
 * stops both. When the core's events move to the engine sidecar (P2-8, #182) only this file changes.
 */
export function subscribeCoreEvents(listener: CoreEventListener): () => void {
  return joinCoreEventSources((l) => Host.onEvent(l), listener);
}
