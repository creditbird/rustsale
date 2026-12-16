import { expect, test } from "nsh/test";
import { EngineClient, type EngineClientOptions, type Timers } from "./engine";
import { emitCoreEvent, onLocalEvent } from "./stores/coreEvents";
import { engineCanStart, engineCanStop, engineProblem, engineRestarts, engineState, engineStateLabel, startEngine, stopEngine, useEngineFactory } from "./stores/engine";
import { WorkerError } from "./worker/errors";
import type { ChildExit, ChildLike } from "./worker/client";

class Clock implements Timers {
  t = 0;
  private n = 0;
  private q = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown {
    const id = ++this.n;
    this.q.set(id, { at: this.t + ms, fn });
    return id;
  }
  clear(h: unknown): void {
    this.q.delete(h as number);
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let best: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.q) if (e[1].at <= end && (best === null || e[1].at < best[1].at)) best = e;
      if (best === null) break;
      this.q.delete(best[0]);
      this.t = best[1].at;
      best[1].fn();
    }
    this.t = end;
  }
}

/** Answers the supervisor's pings itself; every other request line is kept for the test to answer. */
class FakeChild implements ChildLike {
  readonly requests: { id: number; op: string; args?: unknown }[] = [];
  quotaFull = false;
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(readonly pid: number) {}
  write(data: string): void {
    if (this.quotaFull && !data.includes('"ping"')) throw Object.assign(new Error("stdin quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) {
      this.out(`{"id":"${m[1]}","ok":"pong"}`);
      return;
    }
    this.requests.push(JSON.parse(data) as { id: number; op: string; args?: unknown });
  }
  end(): void {
    this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.exit({ code: null, signal: "SIGTERM" });
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const l = this.h.get(event) ?? [];
    l.push(handler);
    this.h.set(event, l);
    return this;
  }
  out(line: string): void {
    for (const f of this.h.get("stdout") ?? []) f(line as never);
  }
  exit(info: ChildExit): void {
    for (const f of this.h.get("exit") ?? []) f(info as never);
  }
}

function rig(extra: Partial<EngineClientOptions> = {}, spawnThrows: unknown = null) {
  const clock = new Clock();
  const children: FakeChild[] = [];
  const events: [string, unknown][] = [];
  const client = new EngineClient({
    dataDir: "/data/rs",
    command: "/opt/x/rustsale-wa-worker",
    timers: clock,
    backoffMs: [100],
    pingIntervalMs: 1000,
    pingTimeoutMs: 300,
    maxRestarts: 1,
    shutdownGraceMs: 400,
    timeoutMs: 5000,
    onCoreEvent: (name, payload) => events.push([name, payload]),
    ...extra,
    spawn: () => {
      if (spawnThrows !== null) throw spawnThrows;
      const c = new FakeChild(200 + children.length);
      children.push(c);
      return c;
    },
  });
  return { client, clock, children, events };
}

async function code(p: Promise<unknown>): Promise<{ code: unknown; maybeRan: boolean } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof WorkerError ? { code: e.code, maybeRan: e.maybeRan } : null;
  }
}

test("a call writes {id, op, args} and resolves with ok", async () => {
  const r = rig();
  r.client.start();
  const p = r.client.call("zalo.verifySession", { accountKey: "a" });
  const req = r.children[0]?.requests[0];
  expect(req?.op).toBe("zalo.verifySession");
  expect(JSON.stringify(req?.args)).toBe('{"accountKey":"a"}');
  r.children[0]?.out(`{"id":${req?.id ?? 0},"ok":{"valid":true}}`);
  expect(JSON.stringify(await p)).toBe('{"valid":true}');
  expect(r.client.inFlight).toBe(0);
});

test("replies are matched by id, not by order", async () => {
  const r = rig();
  r.client.start();
  const a = r.client.call("a");
  const b = r.client.call("b");
  const [ra, rb] = r.children[0]?.requests ?? [];
  r.children[0]?.out(`{"id":${rb?.id ?? 0},"ok":"B"}`);
  r.children[0]?.out(`{"id":${ra?.id ?? 0},"ok":"A"}`);
  expect(await a).toBe("A");
  expect(await b).toBe("B");
});

test("err as text is APP_ERROR; err with a number is that protocol code", async () => {
  const r = rig();
  r.client.start();
  const a = r.client.call("a");
  const b = r.client.call("b");
  const [ra, rb] = r.children[0]?.requests ?? [];
  r.children[0]?.out(`{"id":${ra?.id ?? 0},"err":"Session not found"}`);
  r.children[0]?.out(`{"id":${rb?.id ?? 0},"err":{"code":-104,"message":"unsupported op"}}`);
  expect(await code(a)).toEqual({ code: "APP_ERROR", maybeRan: true });
  expect(await code(b)).toEqual({ code: -104, maybeRan: true });
});

test("an event line goes to the core event sink and settles no call", async () => {
  const r = rig();
  r.client.start();
  const p = r.client.call("a");
  r.children[0]?.out('{"event":"zalo-qr-code","data":{"image_base64":"x"}}');
  r.children[0]?.out("not json");
  r.children[0]?.out('{"id":999,"ok":1}');
  expect(JSON.stringify(r.events)).toBe('[["zalo-qr-code",{"image_base64":"x"}]]');
  expect(r.client.inFlight).toBe(1);
  r.children[0]?.out(`{"id":${r.children[0]?.requests[0]?.id ?? 0},"ok":null}`);
  expect(await p).toBeNull();
});

test("by default an event reaches subscribers of emitCoreEvent (the screens' source)", () => {
  const heard: string[] = [];
  const stop = onLocalEvent((name) => { heard.push(name); });
  const clock = new Clock();
  const child = new FakeChild(1);
  const client = new EngineClient({ dataDir: "/d", command: "/opt/x/e", timers: clock, spawn: () => child });
  client.start();
  child.out('{"event":"whatsapp-qr-code","data":null}');
  stop();
  emitCoreEvent("after", null);
  expect(heard).toEqual(["whatsapp-qr-code"]);
});

test("a call in flight when the engine exits fails WORKER_EXITED with maybeRan; a call while it is down never ran", async () => {
  const r = rig({ maxRestarts: 0 });
  r.client.start();
  const p = r.client.call("a");
  r.children[0]?.exit({ code: 1, signal: null });
  expect(await code(p)).toEqual({ code: "WORKER_EXITED", maybeRan: true });
  expect(r.client.state).toBe("dead");
  expect(await code(r.client.call("b"))).toEqual({ code: "WORKER_DEAD", maybeRan: false });
});

test("a call times out, and its late reply is dropped quietly", async () => {
  const r = rig({ timeoutMs: 1000 });
  r.client.start();
  const p = r.client.call("slow");
  const id = r.children[0]?.requests[0]?.id ?? 0;
  r.clock.advance(1001);
  expect(await code(p)).toEqual({ code: "TIMEOUT", maybeRan: true });
  r.children[0]?.out(`{"id":${id},"ok":1}`);
  expect(r.client.inFlight).toBe(0);
});

test("a request over the line limit is refused before it is written", async () => {
  const r = rig();
  r.client.start();
  expect(await code(r.client.call("big", { s: "x".repeat(600_000) }))).toEqual({ code: "REQUEST_TOO_LARGE", maybeRan: false });
  expect(r.children[0]?.requests.length).toBe(0);
});

test("a full stdin fails at once with STDIN_FULL and leaves nothing pending", async () => {
  const r = rig();
  r.client.start();
  if (r.children[0] !== undefined) r.children[0].quotaFull = true;
  expect(await code(r.client.call("a"))).toEqual({ code: "STDIN_FULL", maybeRan: false });
  expect(r.client.inFlight).toBe(0);
});

test("stop() ends the engine and fails what was in flight", async () => {
  const r = rig();
  r.client.start();
  const p = r.client.call("a");
  await r.client.stop();
  expect((await code(p))?.maybeRan).toBe(true);
  expect(r.client.state).toBe("stopped");
});

test("the Settings store follows the engine: running, restarts, dead with a reason, stopped", async () => {
  const clock = new Clock();
  const kids: FakeChild[] = [];
  useEngineFactory((o) => new EngineClient({
    ...o, command: "/opt/x/e", timers: clock, backoffMs: [100], maxRestarts: 1, shutdownGraceMs: 100,
    spawn: () => { const c = new FakeChild(300 + kids.length); kids.push(c); return c; },
  }));
  startEngine({ dataDir: "/data/rs" });
  expect(engineState()).toBe("running");
  kids[0]?.exit({ code: 1, signal: null });
  expect(engineState()).toBe("backoff");
  expect(engineRestarts()).toBe(1);
  clock.advance(100);
  expect(engineState()).toBe("running");
  kids[1]?.exit({ code: 1, signal: null });
  expect(engineState()).toBe("dead");
  expect((engineProblem() ?? "").includes("gave up")).toBe(true);
  startEngine();
  expect(engineState()).toBe("running");
  expect(engineProblem()).toBeNull();
  await stopEngine();
  expect(engineState()).toBe("stopped");
  useEngineFactory(null);
});

test("startEngine never throws: a missing file shows as a problem", () => {
  useEngineFactory((o) => new EngineClient({
    ...o, command: "/opt/x/e", timers: new Clock(),
    spawn: () => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }); },
  }));
  startEngine({ dataDir: "/data/rs" });
  expect(engineState()).toBe("dead");
  expect((engineProblem() ?? "").includes("missing")).toBe(true);
  useEngineFactory(null);
});

test("the Settings card knows `stopping`: a label of its own, no Start and no Stop while the process goes", async () => {
  const clock = new Clock();
  const kids: FakeChild[] = [];
  // A real engine exits some time after its stdin closes. The plain FakeChild exits inside `end()`, so the whole stop
  // would finish before the card could show `stopping`: this child holds its exit until the test lets it go.
  class SlowExitChild extends FakeChild {
    end(): void {}
  }
  useEngineFactory((o) => new EngineClient({
    ...o, command: "/opt/x/e", timers: clock, shutdownGraceMs: 100,
    spawn: () => { const c = new SlowExitChild(400 + kids.length); kids.push(c); return c; },
  }));
  startEngine({ dataDir: "/data/rs" });
  expect(engineState()).toBe("running");
  expect(engineCanStop("running")).toBe(true);
  expect(engineCanStart("running")).toBe(false);
  const done = stopEngine();
  expect(engineState()).toBe("stopping");
  expect(engineStateLabel("stopping")).toBe("Đang dừng…");
  expect(engineCanStart("stopping")).toBe(false);
  expect(engineCanStop("stopping")).toBe(false);
  kids[0]?.exit({ code: 0, signal: null });
  await done;
  expect(engineState()).toBe("stopped");
  expect(engineCanStart("stopped")).toBe(true);
  expect(engineCanStop("stopped")).toBe(false);
  expect(engineCanStart("dead")).toBe(true);
  expect(engineCanStop("dead")).toBe(false);
  expect(engineCanStop("backoff")).toBe(true);
  expect(engineCanStart("backoff")).toBe(false);
  useEngineFactory(null);
});
