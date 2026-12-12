/** RS-V4 #182 (P2-8): lifecycle of the engine sidecar (spawn, health, restart, stop). Transport is separate. */
export { ENGINE_FILE, ENGINE_PROGRAM, EngineError, engineSpawnMessage, resolveEngineCommand } from "./locate";
export {
  ENGINE_LOCK_EXIT_CODE,
  type EngineEvent,
  type EngineSpawn,
  type EngineState,
  EngineSupervisor,
  type EngineSupervisorOptions,
  type Timers,
  realTimers,
} from "./supervisor";
export { type EngineCallOptions, EngineClient, type EngineClientOptions } from "./client";
