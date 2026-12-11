/**
 * RS-V4 #187: an in-process worker that speaks `docs/v4/WORKER_PROTOCOL.md` (NDJSON, ids copied verbatim,
 * negative protocol codes, `err` as a string for a domain error). It has no Rul code and no database: an op is a
 * function from `args` to a result, so a fixture answers it. Everything the real worker does at the wire level
 * (§2 framing, §4 errors and limits) is kept, so a test that passes here fails in the same way against the pool.
 */
import { WorkerCallError, type ProtocolError, type WorkerReply, type WorkerTransport } from "./transport";

/** An op the fake serves. Throw `DomainError` for an application error (the reply's `err` is a string). */
export type OpHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

/** An application (domain) error: the legacy v3 message, sent as a string `err`. */
export class DomainError extends Error {}

/** Spike limits (§4). */
export const MAX_REQUEST_LINE = 1_048_576;
export const MAX_PARSE_BYTES = 524_288;
export const MAX_REPLY_BYTES = 1_000_000;
const MAX_ID_BYTES = 128;

const E_INVALID = { code: -100, message: "invalid request" } as const;
const E_REPLY_TOO_LARGE = { code: -102, message: "reply larger than 1000000 bytes" } as const;
const E_UNSUPPORTED = { code: -104, message: "unsupported op" } as const;
const E_LINE_TOO_LONG = { code: -106, message: "request line longer than 1048576 bytes" } as const;
const E_BAD_ID = { code: -107, message: "id must be a number, string or null (max 128 bytes)" } as const;

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function line(reply: WorkerReply): string {
  return JSON.stringify(reply);
}

function fail(id: number | string | null, err: ProtocolError): string {
  return line({ id, err });
}

/** The fake worker: feed it request lines, get reply lines, as the process on the other end of a pipe would. */
export class FakeWorker {
  private readonly ops = new Map<string, OpHandler>();
  /** Every request the worker accepted, in order (a test reads this to see what the app asked). */
  readonly seen: { op: string; args: Record<string, unknown> }[] = [];

  constructor(handlers: Readonly<Record<string, OpHandler>> = {}) {
    this.ops.set("ping", () => "pong");
    for (const [op, handler] of Object.entries(handlers)) this.ops.set(op, handler);
  }

  /** Adds or replaces one op. */
  serve(op: string, handler: OpHandler): this {
    this.ops.set(op, handler);
    return this;
  }

  /** One request line in, one reply line out (no trailing newline). A trailing `\r` is stripped, as §1 says. */
  async handleLine(raw: string): Promise<string> {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const size = utf8Length(text);
    if (size > MAX_REQUEST_LINE) return fail(null, E_LINE_TOO_LONG);
    if (size > MAX_PARSE_BYTES) return fail(null, E_INVALID);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail(null, E_INVALID);
    }
    if (!isObject(parsed)) return fail(null, E_INVALID);
    const id = parsed.id;
    if (id !== null && typeof id !== "number" && typeof id !== "string") {
      return fail(null, id === undefined ? E_INVALID : E_BAD_ID);
    }
    if (utf8Length(JSON.stringify(id)) > MAX_ID_BYTES) return fail(null, E_BAD_ID);
    const { op } = parsed;
    const args = parsed.args === undefined ? {} : parsed.args;
    if (typeof op !== "string" || !isObject(args)) return fail(id, E_INVALID);
    const handler = this.ops.get(op);
    if (handler === undefined) return fail(id, E_UNSUPPORTED);
    this.seen.push({ op, args });
    try {
      const ok = await handler(args);
      const reply = line({ id, ok: ok === undefined ? null : ok });
      return utf8Length(reply) > MAX_REPLY_BYTES ? fail(id, E_REPLY_TOO_LARGE) : reply;
    } catch (error) {
      if (error instanceof DomainError) return line({ id, err: error.message });
      return fail(id, E_INVALID);
    }
  }

  /** A transport that writes request lines to this worker and parses its reply lines. */
  transport(): WorkerTransport {
    let next = 1;
    return {
      send: async (op, args) => {
        const request = args === undefined ? { id: next++, op } : { id: next++, op, args };
        const reply = JSON.parse(await this.handleLine(JSON.stringify(request))) as WorkerReply;
        if ("err" in reply) throw new WorkerCallError(reply.err);
        return reply.ok;
      },
    };
  }
}
