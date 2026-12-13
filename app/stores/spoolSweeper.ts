/**
 * RS-V4 #261: the host's spool sweeper. The worker has no file access, so the files of deleted conversations are
 * removed here: `spool.pending` names a batch of queued files (oldest first), this file unlinks them, and
 * `spool.done` drops the rows it handled (`docs/v4/rul-core-db.md` §10, `WORKER_PROTOCOL.md` §3).
 *
 * Same rules as v3 `cleanup_spool_files` (`crates/rustsale-core/src/conversation/repository.rs`):
 * - a path an attachment still names arrives in `shared`: its row is dropped, the file stays;
 * - a path outside the spool (relative, `..`, NUL, another folder) is never unlinked, its row is dropped;
 * - a file that is already gone counts as removed;
 * - any other unlink failure keeps the row for the next sweep.
 * A blank path is dropped too (v3 leaves it in the table forever).
 *
 * Not wired yet, on purpose: while the native core runs (`Host.start`), its start-up recovery
 * (`recover_outbox_startup` -> `cleanup_spool_files`) drains the same table on every start, and `fs.write` does not
 * grant the spool (`scripts/v4/nsh-capabilities`, #185). Wire it, with a `fs.write` grant of
 * `${dataDir}/attachments-spool`, when `deleteConversation` moves to the worker or the native core goes away.
 * Never throws: the answer says what happened.
 */
import { isAbsolute, normalize, relative } from "path";
import fsPromises from "fs/promises";
import type { CrmWorker } from "./crmWorker";

/** Paths per round; equal to the worker's cap (`SPOOL_BATCH` in `rul-core/conversations/src/db/spool.rs`). */
export const SPOOL_BATCH = 200;
/** Rounds per sweep at most (40,000 files); the next start goes on from there. */
export const SPOOL_MAX_ROUNDS = 200;

/** The file call the sweeper makes. */
export interface SpoolFs {
  unlink(path: string): Promise<void>;
}

/** `fs/promises` of nsh; `unlink` needs `${dataDir}/attachments-spool` in the `fs.write` grants of `nsh.json`. */
export function realSpoolFs(): SpoolFs {
  return { unlink: (path) => fsPromises.unlink(path) as Promise<void> };
}

export interface SweepResult {
  /** Files unlinked, or found already gone. */
  removed: number;
  /** Rows dropped without touching a file: shared, outside the spool, or blank. */
  skipped: number;
  /** Files that could not be unlinked; their rows stay. */
  failed: number;
  /** Rows the worker said were left after the last round. */
  left: number;
  /** Why the sweep stopped early (for the log, never shown to the person); `null` when the queue was drained. */
  note: string | null;
}

function codeOf(e: unknown): unknown {
  return e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
}

/** nsh types `path.relative` as `unknown`; same guard as `gapShims.ts`. */
function isRelativeFn(value: unknown): value is (from: string, to: string) => string {
  return typeof value === "function";
}

/** Whether `path` is a file strictly inside `root` (absolute, no NUL, no `..` segment). */
export function insideSpool(path: string, root: string): boolean {
  if (path.includes("\0") || !isAbsolute(path)) return false;
  if (path.split(/[/\\]/).includes("..")) return false;
  // Without `path.relative` nothing is provably inside: never unlink.
  if (!isRelativeFn(relative)) return false;
  const rel = relative(normalize(root), normalize(path));
  return rel !== "" && rel !== ".." && !/^\.\.[/\\]/.test(rel) && !isAbsolute(rel);
}

interface Pending {
  paths: string[];
  shared: string[];
  total: number;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
}

function asPending(reply: unknown): Pending {
  const o = reply !== null && typeof reply === "object" ? (reply as Record<string, unknown>) : {};
  return { paths: strings(o.paths), shared: strings(o.shared), total: typeof o.total === "number" ? o.total : 0 };
}

/** Drains the spool queue of the worker's open database. `root` is `spoolDir(dataDir)`. */
export async function sweepSpool(worker: CrmWorker, fs: SpoolFs, root: string): Promise<SweepResult> {
  const out: SweepResult = { removed: 0, skipped: 0, failed: 0, left: 0, note: null };
  for (let round = 0; round < SPOOL_MAX_ROUNDS; round += 1) {
    let pending: Pending;
    try {
      pending = asPending(await worker.call("spool.pending", { limit: SPOOL_BATCH }));
    } catch (e) {
      out.note = `spool.pending failed: ${String((e as { message?: unknown })?.message ?? e)}`;
      return out;
    }
    out.left = pending.total;
    if (pending.paths.length === 0 && pending.shared.length === 0) return out;
    const done: string[] = [];
    for (const path of pending.shared) {
      done.push(path);
      out.skipped += 1;
    }
    for (const path of pending.paths) {
      const trimmed = path.trim();
      if (trimmed === "" || !insideSpool(trimmed, root)) {
        done.push(path);
        out.skipped += 1;
        continue;
      }
      try {
        await fs.unlink(trimmed);
        done.push(path);
        out.removed += 1;
      } catch (e) {
        const code = codeOf(e);
        if (code === "ENOENT") {
          done.push(path);
          out.removed += 1;
        } else if (code === "ERR_ACCESS_DENIED") {
          // No `fs.write` grant on the spool: nothing else will work either. Report what was handled so far.
          out.failed += 1;
          out.note = "the attachment spool is outside the fs.write grants";
          break;
        } else {
          out.failed += 1;
        }
      }
    }
    if (done.length > 0) {
      try {
        await worker.call("spool.done", { paths: done });
      } catch (e) {
        out.note = `spool.done failed: ${String((e as { message?: unknown })?.message ?? e)}`;
        return out;
      }
      out.left = Math.max(0, pending.total - done.length);
    }
    if (out.note !== null) return out;
    // Every file of this round failed: the next round would read the same paths again.
    if (done.length === 0) {
      out.note = `${pending.paths.length} spool files could not be removed`;
      return out;
    }
  }
  out.note = `stopped after ${SPOOL_MAX_ROUNDS} rounds`;
  return out;
}
