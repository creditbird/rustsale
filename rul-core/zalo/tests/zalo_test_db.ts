/**
 * RS #719 — shared SQLite opener for the Zalo e2e tests.
 *
 * Every connection a test opens on a database that a real `rsale-zalo-worker` may be writing (the worker enables WAL and
 * runs its schema statements in `open_db`) gets a busy timeout, so a read that lands on the worker's short exclusive lock
 * waits for it instead of throwing `SQLITE_BUSY: database is locked`. Use these instead of `new Database(path)` in
 * `rul-core/zalo/tests/*.test.ts`. Temp databases only; nothing here logs row content.
 */
import { Database } from "bun:sqlite";

/** How long a connection waits for a lock held by the worker (a lock lasts milliseconds; this is not a test timeout). */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** Read-write connection (seed / checks) with a busy timeout. */
export function openDb(path: string): Database {
  const db = new Database(path);
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  return db;
}

/** Read-only connection with a busy timeout. */
export function openReadOnly(path: string): Database {
  const db = new Database(path, { readonly: true });
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  return db;
}
