// RS-V4 #166: a fake `rustsale-rul-worker` child for the pool's unit tests (no process, runs headless).
// It speaks the NDJSON protocol in memory: each written line is parsed and answered by `respond`,
// after `delayMs`, in order, like the real single-threaded worker.
import type { ChildExit, ChildLike, SpawnFn } from "../../../app/worker";

export interface Req {
  id: number;
  op: string;
  args?: Record<string, unknown>;
}

/** Return the reply object without `id` (`{ok}` or `{err}`), a raw line, or null to never answer. */
export type Respond = (req: Req, child: FakeChild) => Record<string, unknown> | string | null;

export interface FakeOptions {
  respond?: Respond;
  delayMs?: number;
  /** Throw ERR_NSH_QUOTA_EXCEEDED for this many writes after each successful one … */
  quotaFails?: number;
  /** Throw from spawn this many times (counted per FakeSpawner). */
  spawnFailures?: number;
  /** Answers db.open instead of the built-in handle table when it returns a reply (or null to hang); undefined = default. */
  onOpen?: (req: Req, child: FakeChild) => ReturnType<Respond> | undefined;
}

let pids = 1000;

export class FakeChild implements ChildLike {
  readonly pid = pids++;
  readonly name: string;
  readonly got: Req[] = [];
  alive = true;
  ended = false;
  /** The next this-many writes throw a non-quota error (EPIPE-like) without writing. */
  failWrites = 0;
  /** Handles this process opened: its handle → {path, mode}. */
  readonly dbs = new Map<number, { path: string; mode: string }>();
  private nextH = 1;
  private quotaLeft = 0;
  private readonly handlers = new Map<string, ((p: never) => void)[]>();
  private chain: Promise<void> = Promise.resolve();

  constructor(
    name: string,
    private readonly o: FakeOptions,
  ) {
    this.name = name;
  }

  write(data: string): void {
    if (!this.alive) throw new Error("EPIPE");
    if (this.failWrites > 0) {
      this.failWrites--;
      const e = new Error("write EIO") as Error & { code: string };
      e.code = "EIO";
      throw e;
    }
    if (this.quotaLeft > 0) {
      this.quotaLeft--;
      const e = new Error("pending stdin over 1 MiB") as Error & { code: string };
      e.code = "ERR_NSH_QUOTA_EXCEEDED";
      throw e;
    }
    this.quotaLeft = this.o.quotaFails ?? 0;
    for (const line of data.split("\n")) {
      if (line === "") continue;
      const req = JSON.parse(line) as Req;
      this.got.push(req);
      this.chain = this.chain.then(() => this.answer(req));
    }
  }

  end(): void {
    this.ended = true;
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

  /** Sends a raw stdout line. */
  emit(line: string): void {
    if (!this.alive) return;
    for (const h of this.handlers.get("stdout") ?? []) (h as (l: string) => void)(line);
  }

  exit(info: ChildExit): void {
    if (!this.alive) return;
    this.alive = false;
    // as NSH does: the exit event comes on a later turn
    setTimeout(() => {
      for (const h of this.handlers.get("exit") ?? []) (h as (i: ChildExit) => void)(info);
    }, 0);
  }

  private async answer(req: Req): Promise<void> {
    const delay = this.o.delayMs ?? 0;
    await new Promise((r) => setTimeout(r, delay));
    if (!this.alive) return;
    const reply = this.reply(req);
    if (reply === null) return new Promise<void>(() => undefined); // hang: nothing behind it is answered either
    this.emit(typeof reply === "string" ? reply : JSON.stringify({ id: req.id, ...reply }));
  }

  private reply(req: Req): Record<string, unknown> | string | null {
    if (req.op === "db.open") {
      const custom = this.o.onOpen?.(req, this);
      if (custom !== undefined) return custom;
      const h = this.nextH++;
      this.dbs.set(h, { path: String(req.args?.path), mode: String(req.args?.mode ?? "rw") });
      return { ok: { h } };
    }
    if (req.op === "db.close") {
      return this.dbs.delete(req.args?.h as number) ? { ok: true } : { err: "Database error: unknown handle" };
    }
    if (req.args?.h !== undefined && !this.dbs.has(req.args.h as number)) {
      return { err: "Database error: unknown handle" };
    }
    if (this.o.respond) return this.o.respond(req, this);
    if (req.op === "ping") return { ok: "pong" };
    return { ok: { op: req.op, worker: this.name, pid: this.pid, h: req.args?.h ?? null } };
  }
}

/** Spawns FakeChild processes; keeps every one it made so tests can look at them. */
export class FakeSpawner {
  readonly children: FakeChild[] = [];
  readonly commands: string[] = [];
  private failuresLeft: number;

  constructor(private readonly o: FakeOptions = {}) {
    this.failuresLeft = o.spawnFailures ?? 0;
  }

  readonly spawn: SpawnFn = (command, args) => {
    this.commands.push([command, ...args].join(" "));
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error("ENOENT: rustsale-rul-worker not found");
    }
    const c = new FakeChild(`child${this.children.length + 1}`, this.o);
    this.children.push(c);
    return c;
  };

  alive(): FakeChild[] {
    return this.children.filter((c) => c.alive);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The rejection of `p` (fails if it resolves). */
export async function rejection(p: Promise<unknown>): Promise<{ code: unknown; maybeRan: unknown; message: string }> {
  try {
    const v = await p;
    throw new Error(`expected a rejection, got ${JSON.stringify(v)}`);
  } catch (e) {
    const err = e as { code?: unknown; maybeRan?: unknown; message?: string };
    if (err.code === undefined) throw e;
    return { code: err.code, maybeRan: err.maybeRan, message: String(err.message) };
  }
}

/** A minimal AbortSignal stand-in (NSH may not ship AbortController). */
export class Abort {
  aborted = false;
  private fns: (() => void)[] = [];
  addEventListener(_: "abort", fn: () => void): void {
    this.fns.push(fn);
  }
  removeEventListener(_: "abort", fn: () => void): void {
    this.fns = this.fns.filter((f) => f !== fn);
  }
  abort(): void {
    this.aborted = true;
    for (const f of this.fns.splice(0)) f();
  }
}
