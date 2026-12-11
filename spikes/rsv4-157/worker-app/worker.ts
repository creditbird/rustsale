// Client for `rustsale-rul-worker`: one child process, NDJSON over stdio.
// Protocol: docs/v4/WORKER_PROTOCOL.md.
import process from "process";

/** Largest request line (bytes, newline included) the worker can parse. */
export const MAX_REQUEST_BYTES = 512 * 1024;

export type WorkerFailure =
  | "APP_ERROR" // the op failed: `{"err":"<legacy message>"}` (same text as the RLFX path)
  | "WORKER_EXITED" // the child ended while the call was pending
  | "WORKER_CLOSED" // the client was closed
  | "REQUEST_TOO_LARGE" // over MAX_REQUEST_BYTES, never sent
  | "STDIN_FULL" // NSH's 1 MiB pending-stdin quota is used up
  | "SPAWN_FAILED";

export class WorkerError extends Error {
  /** Worker error code (negative number) or a client failure name. */
  readonly code: number | WorkerFailure;
  constructor(code: number | WorkerFailure, message: string) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
  }
}

export interface WorkerOptions {
  command?: string;
  args?: string[];
  /** Restarts allowed in a row without a successful reply in between. */
  maxRestarts?: number;
  /** Called for replies that match no pending call (e.g. `"id":null`). */
  onStray?: (line: string) => void;
  /** Called after each (re)start with the new pid. */
  onStart?: (pid: number, generation: number) => void;
  onExit?: (info: ExitInfo) => void;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  error?: string;
  generation: number;
  rejected: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: WorkerError) => void;
}

interface Child {
  pid: number;
  write(data: string): void;
  end(): void;
  kill(): void;
  on(event: string, handler: (payload: never) => void): Child;
}

export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export class RulWorker {
  private child: Child | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private failures = 0;
  private closed = false;
  private gen = 0;
  private readonly opts: Required<Omit<WorkerOptions, "onStray" | "onStart" | "onExit">> &
    WorkerOptions;

  constructor(opts: WorkerOptions = {}) {
    this.opts = { command: "rustsale-rul-worker", args: [], maxRestarts: 3, ...opts };
    this.start();
  }

  get pid(): number | null {
    return this.child ? this.child.pid : null;
  }

  get generation(): number {
    return this.gen;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  /** Sends one request; resolves with `ok`, rejects with a WorkerError. */
  call<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const line = JSON.stringify(args === undefined ? { id, op } : { id, op, args }) + "\n";
    return new Promise<T>((resolve, reject) => {
      if (this.closed) return reject(new WorkerError("WORKER_CLOSED", "worker client closed"));
      const bytes = utf8Length(line);
      if (bytes > MAX_REQUEST_BYTES) {
        return reject(
          new WorkerError("REQUEST_TOO_LARGE", `request is ${bytes} bytes, max ${MAX_REQUEST_BYTES}`),
        );
      }
      const child = this.child ?? this.start();
      if (!child) return reject(new WorkerError("SPAWN_FAILED", "worker is not running"));
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        child.write(line);
      } catch (e) {
        this.pending.delete(id);
        const code = (e as { code?: string }).code;
        reject(
          code === "ERR_NSH_QUOTA_EXCEEDED"
            ? new WorkerError("STDIN_FULL", "worker stdin is full, retry later")
            : new WorkerError("WORKER_EXITED", String(e)),
        );
      }
    });
  }

  /** Writes raw text to the worker's stdin (tests only). Throws what `write` throws. */
  writeRaw(text: string): void {
    const child = this.child ?? this.start();
    if (!child) throw new WorkerError("SPAWN_FAILED", "worker is not running");
    child.write(text);
  }

  /** Simulates a crash: kills the child; the client restarts it. */
  crash(): void {
    this.child?.kill();
  }

  /** Closes stdin; the worker exits on EOF. Pending calls are rejected on exit. */
  close(): void {
    this.closed = true;
    const child = this.child;
    if (child) {
      try {
        child.end();
      } catch {
        child.kill();
      }
    }
  }

  private start(): Child | null {
    if (this.closed) return null;
    let child: Child;
    try {
      child = process.spawn(this.opts.command, this.opts.args, {
        lines: true,
        stdin: "pipe",
      }) as unknown as Child;
    } catch (e) {
      this.child = null;
      this.rejectAll(new WorkerError("SPAWN_FAILED", String(e)));
      return null;
    }
    const generation = ++this.gen;
    this.child = child;
    child.on("stdout", (line: string) => this.onLine(line));
    child.on("exit", (info: { code: number | null; signal: string | null; error?: string }) =>
      this.onExit(child, generation, info),
    );
    this.opts.onStart?.(child.pid, generation);
    return child;
  }

  private onLine(line: string): void {
    let msg: { id?: unknown; ok?: unknown; err?: string | { code: number; message: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      this.opts.onStray?.(line);
      return;
    }
    const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!p) {
      this.opts.onStray?.(line);
      return;
    }
    this.pending.delete(msg.id as number);
    this.failures = 0;
    if (msg.err === undefined) p.resolve(msg.ok);
    else if (typeof msg.err === "string") p.reject(new WorkerError("APP_ERROR", msg.err));
    else p.reject(new WorkerError(msg.err.code, msg.err.message));
  }

  private onExit(
    child: Child,
    generation: number,
    info: { code: number | null; signal: string | null; error?: string },
  ): void {
    if (this.child === child) this.child = null;
    const rejected = this.rejectAll(
      new WorkerError(
        this.closed ? "WORKER_CLOSED" : "WORKER_EXITED",
        `worker exited (code ${info.code}, signal ${info.signal})`,
      ),
    );
    this.opts.onExit?.({ ...info, generation, rejected });
    if (!this.closed && this.failures < this.opts.maxRestarts) {
      this.failures++;
      this.start();
    }
  }

  private rejectAll(err: WorkerError): number {
    const n = this.pending.size;
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.reject(err);
    return n;
  }
}
