/**
 * RS-V4 #166 (P2-1): errors and limits of the `rustsale-rul-worker` client.
 * Protocol: docs/v4/WORKER_PROTOCOL.md. API notes: issue #166 (pinned comment).
 */

/** Largest request line in bytes, newline included (`json_tape` parse cap). Larger calls are never sent. */
export const MAX_REQUEST_BYTES = 512 * 1024;

/** Largest reply line in bytes (the worker's reply buffer; it answers -102 itself when a result is bigger). */
export const MAX_REPLY_BYTES = 1_000_000;

export type WorkerFailure =
  /** The op failed: `{"err":"<legacy v3 message>"}`. The message is that text. */
  | "APP_ERROR"
  /** The worker ended while the call was in flight, or restarted before a call bound to it was sent. */
  | "WORKER_EXITED"
  /** The worker used up `maxRestarts`; nothing can take the call. */
  | "WORKER_DEAD"
  /** The pool (or worker) was closed. */
  | "WORKER_CLOSED"
  /** The worker could not be started at all. */
  | "SPAWN_FAILED"
  /** The encoded line is over `MAX_REQUEST_BYTES`; nothing was sent. */
  | "REQUEST_TOO_LARGE"
  /** A reply line was over `MAX_REPLY_BYTES` (protocol violation; the worker should send -102). */
  | "REPLY_TOO_LARGE"
  /** A reply line with the call's id but neither `ok` nor `err` (protocol violation). */
  | "BAD_REPLY"
  /** The backpressure queue of the worker is full (`maxQueued` calls or `maxQueuedBytes`); retry later. */
  | "STDIN_FULL"
  | "TIMEOUT"
  | "CANCELLED"
  /** A paged walk (`pages()` / `collectAll()`, #167) passed its `maxPages` or `maxItems` cap. */
  | "PAGE_LIMIT"
  /**
   * Client misuse: an unknown db handle, `db.open` / `db.close` sent through `call()`, args JSON cannot encode
   * (BigInt, a cycle), or a negative / NaN `timeoutMs`.
   */
  | "INVALID_CALL";

export class WorkerError extends Error {
  /** A worker protocol code (negative, -100..-107) or a client failure name. */
  readonly code: number | WorkerFailure;
  /**
   * True once the request line was written to the worker's stdin: the op may have run (and committed) even though
   * the caller got an error. False means the worker never saw it, so retrying cannot run it twice (#168).
   */
  readonly maybeRan: boolean;
  /**
   * The key a write in `KEYED_OPS` was sent with (#168). After a `maybeRan` failure, call again with this key
   * (`CallOptions.idempotencyKey`): the write runs at most once.
   */
  idempotencyKey?: string;

  constructor(code: number | WorkerFailure, message: string, maybeRan: boolean) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
    this.maybeRan = maybeRan;
  }
}

/** UTF-8 length of a JS string (lone surrogates count as 3 bytes, as U+FFFD). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Whether `line` (without its newline) is over `max` UTF-8 bytes, without scanning short lines. */
export function overBytes(line: string, max: number): boolean {
  if (line.length > max) return true;
  if (line.length * 3 <= max) return false;
  return utf8Length(line) > max;
}
