/**
 * Shared error type and worker-error mapper for the TSX core bridge (`workerWire.ts` and `engineBridge.ts`).
 *
 * Pure leaf module with no native or store imports so both the Rul worker wire and the engine sidecar bridge
 * can map errors to the native string codes that `failure()` in `core.ts` already understands.
 */
import { WorkerError } from "../worker/errors";

/** An error as the screens read it: `code` is one of the native codes (`failure()` in `core.ts`). */
export class CoreError extends Error {
  readonly code: string;
  userMessage?: boolean;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

/** SQLite reports another connection holds the lock: it clears by itself, so the user can retry. */
export function isTransientLock(message: string): boolean {
  return /database (table )?is (locked|busy)|sqlite_(busy|locked)/iu.test(message);
}

/**
 * State-machine refusals from `rsale-wa-worker` and the Rul worker (#354): the entity moved to another state before
 * the press landed. They are `conflict` (refresh the list), never `invalid_request` ("Dữ liệu chưa hợp lệ"), even when the
 * sentence says "invalid transition". Checked BEFORE the invalid/required/unsupported branch.
 */
const CONFLICT_PHRASES: readonly string[] = [
  "is not the active job",
  "only a running scrape job can be paused",
  "only a running scrape job can change stage",
  "only a queued scrape job can be paused",
  "only terminal",
  "is already active",
  "cannot start from",
  "cannot confirm action from",
  "cannot be cancelled from",
  "cannot pause",
  "invalid transition",
  "requires action confirmation",
  "retry requires a partial",
  "has no failed email enrichment",
  "changed while ",
  "lost a ",
];

/** Generic conflict words; checked after "unavailable" so "account already disconnected" stays `unavailable`. */
const CONFLICT_WORDS = /\b(already|conflict|duplicate|version mismatch|stale version)\b/iu;

/** True when `message` names a state-machine refusal (one of `CONFLICT_PHRASES`). */
export function isStateConflict(message: string): boolean {
  const m = message.toLowerCase();
  return CONFLICT_PHRASES.some((p) => m.includes(p));
}

/** True when `message` is any conflict: a state-machine refusal, a duplicate or a stale version. */
export function isConflictMessage(message: string): boolean {
  return isStateConflict(message) || CONFLICT_WORDS.test(message);
}

/**
 * The native code for a worker failure, so `failure()` shows the same sentence as before: a missing row is
 * `not_found`, a refused request is `invalid_request`, a worker that is gone, busy or too slow is `unavailable`.
 */
export function asCoreError(e: unknown): unknown {
  if (!(e instanceof WorkerError)) return e;
  if (isTransientLock(e.message)) return new CoreError("unavailable", e.message);
  if (e.code === "APP_ERROR") {
    if (/\bnot found\b/iu.test(e.message)) return new CoreError("not_found", e.message);
    if (isStateConflict(e.message)) return new CoreError("conflict", e.message);
    if (/\b(invalid|required|unsupported)\b|must not be empty/iu.test(e.message)) {
      return new CoreError("invalid_request", e.message);
    }
    if (/\b(not logged in|disconnected|unavailable|not running)\b/iu.test(e.message)) {
      return new CoreError("unavailable", e.message);
    }
    if (CONFLICT_WORDS.test(e.message)) return new CoreError("conflict", e.message);
    return new CoreError("invalid_request", e.message);
  }
  if (e.code === -100 || e.code === "INVALID_CALL" || e.code === "REQUEST_TOO_LARGE") {
    if (isStateConflict(e.message)) return new CoreError("conflict", e.message);
    return new CoreError("invalid_request", e.message);
  }
  if (typeof e.code === "string" || e.code === -102 || e.code === -103) return new CoreError("unavailable", e.message);
  return new CoreError("internal", e.message);
}
