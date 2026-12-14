/** RS-V4 #370 (M4-UI): pure-TSX NDJSON client and supervisor for `rustsale-zalo-worker`. */
export {
  ZALO_WORKER_FILE,
  ZALO_WORKER_PROGRAM,
  ZaloWorkerError,
  resolveZaloWorkerCommand,
  zaloWorkerSpawnMessage,
} from "./locate";
export {
  ZALO_WORKER_CONFIG_EXIT_CODE,
  ZALO_WORKER_LOCK_EXIT_CODE,
  ZALO_WORKER_USAGE_EXIT_CODE,
  type Timers,
  type ZaloWorkerEvent,
  type ZaloWorkerSpawn,
  type ZaloWorkerState,
  ZaloWorkerSupervisor,
  type ZaloWorkerSupervisorOptions,
  realTimers,
} from "./supervisor";
export {
  type ZaloWorkerCallOptions,
  ZaloWorkerClient,
  type ZaloWorkerClientOptions,
} from "./client";
