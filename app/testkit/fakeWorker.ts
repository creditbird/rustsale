/**
 * RS-V4 #187: an in-process worker that speaks `docs/v4/WORKER_PROTOCOL.md` (NDJSON, the id copied back as the
 * raw JSON text, negative protocol codes, `err` as a string for a domain error). It has no Rul code and no
 * database: an op is a function from `args` to a result, so a fixture answers it.
 *
 * `FakeWorker` is the engine; `FakeWorkerChild` wraps it as the pool's `ChildLike`, so every test runs through the
 * real `WorkerPool` (routing, id matching, `REQUEST_TOO_LARGE`, `maybeRan`, restarts) with no second fake.
 */
import type { ChildExit, ChildLike, SpawnFn } from "../worker";

/** An op the fake serves. Throw `DomainError` for an application error (the reply's `err` is a string). */
export type OpHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

/** An application (domain) error: the legacy v3 message, sent as a string `err`. */
export class DomainError extends Error {}

/** Limits from the protocol doc §4. Sizes are UTF-8 bytes of the line without its newline (see PR notes). */
export const MAX_REQUEST_LINE = 1_048_576;
export const MAX_PARSE_BYTES = 524_288;
export const MAX_REPLY_BYTES = 1_000_000;
const MAX_ID_BYTES = 128;

const E_INVALID = { code: -100, message: "invalid request" } as const;
const E_REPLY_TOO_LARGE = { code: -102, message: "reply larger than 1000000 bytes" } as const;
const E_UNSUPPORTED = { code: -104, message: "unsupported op" } as const;
const E_LINE_TOO_LONG = { code: -106, message: "request line longer than 1048576 bytes" } as const;
const E_BAD_ID = { code: -107, message: "id must be a number, string or null (max 128 bytes)" } as const;
const E_UNKNOWN_HANDLE = "Database error: unknown handle";

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function skipSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  return i;
}

/** Index after the string that starts at `from` (a `"`). */
function endOfString(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** Index after the JSON value that starts at `from`; the text is already known to be valid JSON. */
function endOfValue(text: string, from: number): number {
  const first = text[from];
  if (first === '"') return endOfString(text, from);
  if (first === "{" || first === "[") {
    let depth = 0;
    let i = from;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        i = endOfString(text, i);
        continue;
      }
      if (c === "{" || c === "[") depth++;
      if (c === "}" || c === "]") depth--;
      i++;
      if (depth === 0) return i;
    }
    return i;
  }
  let i = from;
  while (i < text.length && !",}] \t\n\r".includes(text[i])) i++;
  return i;
}

/** The raw JSON text of the top-level `id` member (the last one, as `JSON.parse` keeps), or `undefined`. */
export function rawId(text: string): string | undefined {
  let i = skipSpace(text, 0);
  if (text[i] !== "{") return undefined;
  i++;
  let found: string | undefined;
  while (i < text.length) {
    i = skipSpace(text, i);
    if (text[i] === "}") break;
    const keyEnd = endOfString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipSpace(text, keyEnd);
    i = skipSpace(text, i + 1); // the colon
    const valueEnd = endOfValue(text, i);
    if (key === "id") found = text.slice(i, valueEnd);
    i = skipSpace(text, valueEnd);
    if (text[i] === ",") i++;
  }
  return found;
}

function failWith(rawIdText: string, err: { code: number; message: string }): string {
  return `{"id":${rawIdText},"err":${JSON.stringify(err)}}`;
}

/** The engine: feed it request lines, get reply lines, one at a time in request order (§2). */
export class FakeWorker {
  private readonly ops = new Map<string, OpHandler>();
  private readonly dbs = new Set<number>();
  private nextHandle = 1;
  private chain: Promise<unknown> = Promise.resolve();
  /** Every request the worker accepted, in order (a test reads this to see what the app asked). */
  readonly seen: { op: string; args: Record<string, unknown> }[] = [];
  /** Non-domain errors a handler threw (a bug in a test handler); the caller still sees `-100 invalid request`. */
  readonly failures: { op: string; error: unknown }[] = [];

  constructor(handlers: Readonly<Record<string, OpHandler>> = {}) {
    this.ops.set("ping", () => "pong");
    this.ops.set("db.open", () => {
      const h = this.nextHandle++;
      this.dbs.add(h);
      return { h };
    });
    this.ops.set("db.close", (args) => {
      if (typeof args.h !== "number" || !this.dbs.delete(args.h)) throw new DomainError(E_UNKNOWN_HANDLE);
      return true;
    });
    for (const [op, handler] of Object.entries(handlers)) this.ops.set(op, handler);
  }

  /** Adds or replaces one op. */
  serve(op: string, handler: OpHandler): this {
    this.ops.set(op, handler);
    return this;
  }

  /**
   * One request line in, one reply line out (no trailing newline). A trailing `\r` is stripped, as §1 says.
   * Calls queue: replies come back in request order even when a handler is slower than the next one.
   */
  handleLine(raw: string): Promise<string> {
    const run = this.chain.then(() => this.process(raw));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async process(raw: string): Promise<string> {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const size = utf8Length(text);
    if (size > MAX_REQUEST_LINE) return failWith("null", E_LINE_TOO_LONG);
    if (size > MAX_PARSE_BYTES) return failWith("null", E_INVALID);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return failWith("null", E_INVALID);
    }
    if (!isObject(parsed)) return failWith("null", E_INVALID);
    const idText = rawId(text);
    if (idText === undefined) return failWith("null", E_INVALID);
    const id = parsed.id;
    if (id !== null && typeof id !== "number" && typeof id !== "string") return failWith("null", E_BAD_ID);
    if (utf8Length(idText) > MAX_ID_BYTES) return failWith("null", E_BAD_ID);
    const { op } = parsed;
    const args = parsed.args === undefined ? {} : parsed.args;
    if (typeof op !== "string" || !isObject(args)) return failWith(idText, E_INVALID);
    const handler = this.ops.get(op);
    if (handler === undefined) return failWith(idText, E_UNSUPPORTED);
    if (args.h !== undefined && op !== "db.close" && (typeof args.h !== "number" || !this.dbs.has(args.h))) {
      return `{"id":${idText},"err":${JSON.stringify(E_UNKNOWN_HANDLE)}}`;
    }
    this.seen.push({ op, args });
    try {
      const ok = await handler(args);
      const reply = `{"id":${idText},"ok":${JSON.stringify(ok === undefined ? null : ok)}}`;
      return utf8Length(reply) > MAX_REPLY_BYTES ? failWith(idText, E_REPLY_TOO_LARGE) : reply;
    } catch (error) {
      if (error instanceof DomainError) return `{"id":${idText},"err":${JSON.stringify(error.message)}}`;
      this.failures.push({ op, error });
      return failWith(idText, E_INVALID);
    }
  }
}

let nextPid = 5000;

/** A `ChildLike` backed by a `FakeWorker`: `write` takes NDJSON, replies come back on the `stdout` event. */
export class FakeWorkerChild implements ChildLike {
  readonly pid = nextPid++;
  alive = true;
  private readonly handlers = new Map<string, ((payload: never) => void)[]>();

  constructor(readonly worker: FakeWorker) {}

  write(data: string): void {
    if (!this.alive) throw new Error("EPIPE");
    for (const line of data.split("\n")) {
      if (line === "") continue;
      void this.worker.handleLine(line).then((reply) => {
        if (!this.alive) return;
        for (const handler of this.handlers.get("stdout") ?? []) (handler as (l: string) => void)(reply);
      });
    }
  }

  end(): void {
    this.exit({ code: 0, signal: null });
  }

  kill(): void {
    this.exit({ code: null, signal: "SIGKILL" });
  }

  on(event: string, handler: (payload: never) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  private exit(info: ChildExit): void {
    if (!this.alive) return;
    this.alive = false;
    // as NSH does: the exit event comes on a later turn
    setTimeout(() => {
      for (const handler of this.handlers.get("exit") ?? []) (handler as (i: ChildExit) => void)(info);
    }, 0);
  }
}

/** A `SpawnFn` for `WorkerPool`: each process gets its own `FakeWorker` from `make` (its own db handles). */
export function fakeSpawn(make: () => FakeWorker): SpawnFn {
  return () => new FakeWorkerChild(make());
}
