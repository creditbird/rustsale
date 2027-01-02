/**
 * RS-V4 #166 (P2-1): the app-wide worker pool, the stand-in for the native `Host.start()` in `app/core.ts`.
 *
 * Moving `startCore()` and its callers onto it happens per wave behind `RUL_PARITY` / `RUL_HANDLERS`
 * (docs/v4/phase2-tsx-migration-plan.md); this file only owns the pool's lifetime.
 */
import { type DbRef, type PoolOptions, WorkerPool } from "./pool";

export interface WorkerCore {
  pool: WorkerPool;
  db: DbRef;
}

export interface WorkerCoreOptions {
  /**
   * The app database, relative to the worker's working directory (`process.dataDir` or per-user
   * `<baseDataDir>/users/<user_id>`): `db.open` refuses absolute paths and `..`
   * (docs/v4/WORKER_PROTOCOL.md §1). Example: `"rsale.db"`.
   */
  dbPath: string;
  /** Optional working directory forwarded to `WorkerPool` (`RS #740` per-user workspace). */
  cwd?: string;
  pool?: PoolOptions;
}

let current: WorkerCore | null = null;
let starting: Promise<WorkerCore> | null = null;

/**
 * Starts the pool, waits for every worker to answer, and opens the app database. Calling it again returns the
 * same core (the options of later calls are ignored). If the start fails, the pool is closed and a later call
 * tries again.
 */
export function startWorkerCore(opts: WorkerCoreOptions): Promise<WorkerCore> {
  if (current !== null) return Promise.resolve(current);
  if (starting !== null) return starting;
  const attempt = (async () => {
    const poolOpts: PoolOptions =
      opts.cwd !== undefined ? { ...opts.pool, cwd: opts.pool?.cwd ?? opts.cwd } : (opts.pool ?? {});
    const pool = new WorkerPool(poolOpts);
    try {
      await pool.ready();
      const db = await pool.openDb(opts.dbPath);
      return { pool, db };
    } catch (err) {
      await pool.close();
      throw err;
    }
  })();
  starting = attempt;
  attempt.then(
    (core) => {
      if (starting === attempt) {
        current = core;
        starting = null;
      }
    },
    () => {
      if (starting === attempt) starting = null;
    },
  );
  return attempt;
}

/** The started core, or null before `startWorkerCore` resolves (and after `stopWorkerCore`). */
export function workerCore(): WorkerCore | null {
  return current;
}

/** Closes the pool. A start still in progress is waited for, then closed. */
export async function stopWorkerCore(): Promise<void> {
  const pending = starting;
  starting = null;
  const core = current;
  current = null;
  if (core !== null) await core.pool.close();
  if (pending !== null) {
    try {
      const late = await pending;
      await late.pool.close();
    } catch {
      // the start failed and closed its own pool
    }
  }
}
