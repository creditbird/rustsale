/**
 * RS-V4 #166 (P2-1): TSX client for the `rustsale-rul-worker` pool. Import from here only.
 * API contract: issue #166 (pinned comment). Protocol: docs/v4/WORKER_PROTOCOL.md.
 */
export {
  MAX_REPLY_BYTES,
  MAX_REQUEST_BYTES,
  WorkerError,
  type WorkerFailure,
  overBytes,
  utf8Length,
} from "./errors";
export { type ChildExit, type ChildLike, type SpawnFn, type WorkerEvent, defaultSpawn } from "./client";
export {
  type AbortLike,
  type CallOptions,
  type DbRef,
  IDEMPOTENCY_FIELD,
  KEYED_OPS,
  MAX_IDEMPOTENCY_KEY_BYTES,
  type Lane,
  type PoolEvent,
  type PoolOptions,
  type PoolStats,
  READ_OPS,
  type WorkerStats,
  WorkerPool,
  laneOf,
  newIdempotencyKey,
} from "./pool";
export { type WorkerCore, type WorkerCoreOptions, startWorkerCore, stopWorkerCore, workerCore } from "./core";
export { WORKER_FILE, WORKER_PROGRAM, isAbsolutePath, resolveWorkerCommand, spawnFailureMessage } from "./locate";
export {
  type Caller,
  type CollectOptions,
  DEFAULT_MAX_ITEMS,
  DEFAULT_MAX_PAGES,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MAX_SPOOL_BYTES,
  type Page,
  type PageOptions,
  SPOOL_DIR,
  type SpoolFile,
  type SpoolFs,
  type SpoolOptions,
  checkDataPath,
  collectAll,
  isTooLarge,
  pages,
  withSpool,
  writeSpool,
} from "./large";
