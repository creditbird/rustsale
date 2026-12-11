/**
 * RS-V4 #187: the one seam between the app (or a test) and the Rul worker.
 *
 * `docs/v4/WORKER_PROTOCOL.md` (spike #157, PR #161) defines the wire: NDJSON over stdin/stdout, one request
 * `{id, op, args}` per line, one reply `{id, ok}` or `{id, err}` per line. The pool client (#166) will speak that
 * wire to real worker processes; the test harness speaks it to `fakeWorker.ts`. Both sit behind this interface,
 * so a test never knows which one answers, and plugging the pool in later changes one constructor call.
 */

/** A reply `err` that is an object: a protocol or worker error (`code` is negative). */
export interface ProtocolError {
  code: number;
  message: string;
}

/** The request line the client writes. */
export interface WorkerRequest {
  id: number | string | null;
  op: string;
  args?: Record<string, unknown>;
}

/** The reply line the worker writes: exactly one of `ok` and `err`. */
export type WorkerReply =
  | { id: number | string | null; ok: unknown }
  | { id: number | string | null; err: ProtocolError | string };

/** What `send` rejects with: the worker's `err`, kept apart from a transport failure. */
export class WorkerCallError extends Error {
  /** The protocol code (negative) for a worker error, `null` for an application (domain) error string. */
  readonly code: number | null;

  constructor(err: ProtocolError | string) {
    super(typeof err === "string" ? err : err.message);
    this.name = "WorkerCallError";
    this.code = typeof err === "string" ? null : err.code;
  }
}

/** Sends one op and resolves to its `ok`, or rejects with a `WorkerCallError`. */
export interface WorkerTransport {
  send(op: string, args?: Record<string, unknown>): Promise<unknown>;
}
