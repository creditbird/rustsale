import { expect, test } from "nsh/test";
import { ENGINE_PROGRAM, EngineError, EngineSupervisor, resolveEngineCommand } from "./engine";
import type { EngineEvent, Timers } from "./engine";
import type { ChildExit, ChildLike } from "./worker/client";

/** Manual clock: timers fire only when the test advances time. */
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

class FakeChild implements ChildLike {
  readonly written: string[] = [];
  ended = false;
  killed = false;
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(
    readonly pid: number,
    readonly mode: "ok" | "mute" | "eof-exits",
  ) {}
  write(data: string): void {
    this.written.push(data);
    if (this.mode === "mute") return;
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) this.out(`{"id":"${m[1]}","ok":"pong"}`);
  }
  end(): void {
    this.ended = true;
    if (this.mode !== "mute") this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.killed = true;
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

function rig(modes: ("ok" | "mute" | "eof-exits" | "throw-enoent" | "throw-other")[], extra: Record<string, number> = {}) {
  const clock = new Clock();
  const events: EngineEvent[] = [];
  const lines: string[] = [];
  const children: FakeChild[] = [];
  const spawned: { command: string; args: string[] }[] = [];
  let n = 0;
  const sup = new EngineSupervisor({
    dataDir: "/data/rs",
    command: "/opt/x/rustsale-engine",
    timers: clock,
    onEvent: (e) => events.push(e),
    onLine: (l) => lines.push(l),
    backoffMs: [100, 200],
    pingIntervalMs: 1000,
    pingTimeoutMs: 300,
    maxRestarts: 2,
    healthyMs: 5000,
    shutdownGraceMs: 400,
    ...extra,
    spawn: (command, args) => {
      spawned.push({ command, args });
      const mode = modes[Math.min(n, modes.length - 1)] ?? "ok";
      n++;
      if (mode === "throw-enoent") throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      if (mode === "throw-other") throw new Error("boom");
      const c = new FakeChild(100 + n, mode);
      children.push(c);
      return c;
    },
  });
  return { sup, clock, events, lines, children, spawned };
}

test("start passes --data-dir and becomes running after the first pong", () => {
  const r = rig(["ok"]);
  r.sup.start();
  expect(r.spawned[0]?.command).toBe("/opt/x/rustsale-engine");
  expect(JSON.stringify(r.spawned[0]?.args)).toBe('["--data-dir","/data/rs"]');
  expect(r.sup.state).toBe("running");
  expect(r.events.some((e) => e.type === "ready")).toBe(true);
});

test("a ping goes out every interval and the reply is not passed to onLine", () => {
  const r = rig(["ok"]);
  r.sup.start();
  r.clock.advance(3000);
  expect(r.children[0]?.written.length).toBe(4);
  expect(r.lines.length).toBe(0);
  expect(r.sup.state).toBe("running");
});

test("other lines go to onLine and send() writes a line", () => {
  const r = rig(["ok"]);
  r.sup.start();
  r.children[0]?.out('{"event":"zalo.message","data":{}}');
  expect(r.lines[0]).toBe('{"event":"zalo.message","data":{}}');
  r.sup.send('{"id":1,"op":"x"}');
  expect(r.children[0]?.written.at(-1)).toBe('{"id":1,"op":"x"}\n');
});

test("send() before ready throws ENGINE_NOT_RUNNING", () => {
  const r = rig(["mute"]);
  r.sup.start();
  let code = "";
  try {
    r.sup.send("{}");
  } catch (err) {
    code = (err as EngineError).code;
  }
  expect(code).toBe("ENGINE_NOT_RUNNING");
});

test("no pong in time: stall, kill, restart after the backoff, then ready again", () => {
  const r = rig(["mute", "ok"]);
  r.sup.start();
  r.clock.advance(300);
  expect(r.children[0]?.killed).toBe(true);
  expect(r.events.some((e) => e.type === "stall")).toBe(true);
  expect(r.sup.state).toBe("backoff");
  r.clock.advance(100);
  expect(r.spawned.length).toBe(2);
  expect(r.sup.state).toBe("running");
  expect(r.sup.restarts).toBe(1);
});

test("restarts are bounded: dead after maxRestarts, no more spawns", () => {
  const r = rig(["mute"]);
  r.sup.start();
  r.clock.advance(300); // stall 1 -> backoff 100
  r.clock.advance(100 + 300); // restart 1, stall 2 -> backoff 200
  r.clock.advance(200 + 300); // restart 2, stall 3 -> dead (3 > 2)
  expect(r.sup.state).toBe("dead");
  expect(r.spawned.length).toBe(3);
  r.clock.advance(60_000);
  expect(r.spawned.length).toBe(3);
  let code = "";
  try {
    r.sup.send("{}");
  } catch (err) {
    code = (err as EngineError).code;
  }
  expect(code).toBe("ENGINE_DEAD");
});

test("a healthy run forgives earlier failures", () => {
  const r = rig(["mute", "ok"]);
  r.sup.start();
  r.clock.advance(300 + 100); // one failure, second process is up
  r.clock.advance(6000); // answers pings for longer than healthyMs
  r.children[1]?.exit({ code: 1, signal: null }); // crash: counts as failure 1 again, not 2
  expect(r.sup.state).toBe("backoff");
  r.clock.advance(100);
  expect(r.spawned.length).toBe(3);
});

test("a missing engine file is dead at once, with the path in the reason", () => {
  const r = rig(["throw-enoent"]);
  r.sup.start();
  expect(r.sup.state).toBe("dead");
  const dead = r.events.find((e) => e.type === "dead");
  expect(dead !== undefined && dead.type === "dead" && dead.reason.includes("/opt/x/rustsale-engine")).toBe(true);
  expect(r.spawned.length).toBe(1);
});

test("another spawn error is retried with backoff", () => {
  const r = rig(["throw-other", "ok"]);
  r.sup.start();
  expect(r.sup.state).toBe("backoff");
  r.clock.advance(100);
  expect(r.sup.state).toBe("running");
});

test("stop() closes stdin first and resolves once the engine exits 0 (no kill)", async () => {
  const r = rig(["ok"]);
  r.sup.start();
  await r.sup.stop();
  expect(r.children[0]?.ended).toBe(true);
  expect(r.children[0]?.killed).toBe(false);
  expect(r.sup.state).toBe("stopped");
  const stopped = r.events.find((e) => e.type === "stopped");
  expect(stopped !== undefined && stopped.type === "stopped" && stopped.clean).toBe(true);
});

test("stop() kills an engine that ignores EOF after the grace period", async () => {
  const r = rig(["mute"]);
  r.sup.start();
  const done = r.sup.stop();
  expect(r.children[0]?.ended).toBe(true);
  expect(r.children[0]?.killed).toBe(false);
  r.clock.advance(400);
  await done;
  expect(r.children[0]?.killed).toBe(true);
  expect(r.sup.state).toBe("stopped");
});

test("stop() during backoff cancels the restart", async () => {
  const r = rig(["mute"]);
  r.sup.start();
  r.clock.advance(300);
  expect(r.sup.state).toBe("backoff");
  await r.sup.stop();
  r.clock.advance(10_000);
  expect(r.spawned.length).toBe(1);
  expect(r.sup.state).toBe("stopped");
});

test("start() again after stop spawns a new process", async () => {
  const r = rig(["ok"]);
  r.sup.start();
  await r.sup.stop();
  r.sup.start();
  expect(r.spawned.length).toBe(2);
  expect(r.sup.state).toBe("running");
});

test("command resolution: packaged path on linux, absolute only, never PATH", () => {
  expect(resolveEngineCommand(undefined, "linux")).toBe(ENGINE_PROGRAM);
  expect(resolveEngineCommand("/x/y", "linux")).toBe("/x/y");
  let bare = "";
  try {
    resolveEngineCommand("rustsale-engine", "linux");
  } catch (err) {
    bare = (err as EngineError).code;
  }
  expect(bare).toBe("SPAWN_FAILED");
  let mac = "";
  try {
    resolveEngineCommand(undefined, "macos");
  } catch (err) {
    mac = (err as EngineError).code;
  }
  expect(mac).toBe("SPAWN_FAILED");
});

test("dataDir must be absolute", () => {
  let code = "";
  try {
    new EngineSupervisor({ dataDir: "rel/dir", command: "/x/y" });
  } catch (err) {
    code = (err as EngineError).code;
  }
  expect(code).toBe("SPAWN_FAILED");
});
