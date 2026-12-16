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
  killCount = 0;
  throwOnPingWrite: Error | null = null;
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(
    readonly pid: number,
    readonly mode: "ok" | "mute" | "eof-exits" | "manual-stop" | "zombie" | "manual-pong",
  ) {}
  write(data: string): void {
    this.written.push(data);
    if (this.throwOnPingWrite !== null && data.includes('"ping"')) throw this.throwOnPingWrite;
    if (this.mode === "mute" || this.mode === "manual-pong") return;
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) this.out(`{"id":"${m[1]}","ok":"pong"}`);
  }
  end(): void {
    this.ended = true;
    if (this.mode === "ok" || this.mode === "eof-exits") this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.killed = true;
    this.killCount++;
    if (this.mode !== "zombie") this.exit({ code: null, signal: "SIGTERM" });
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

type FakeMode = "ok" | "mute" | "eof-exits" | "manual-stop" | "zombie" | "manual-pong" | "throw-enoent" | "throw-other";

function rig(modes: FakeMode[], extra: Record<string, unknown> = {}) {
  const clock = new Clock();
  const events: EngineEvent[] = [];
  const lines: string[] = [];
  const children: FakeChild[] = [];
  const spawned: { command: string; args: string[] }[] = [];
  let n = 0;
  const sup = new EngineSupervisor({
    dataDir: "/data/rs",
    command: "/opt/x/rustsale-wa-worker",
    timers: clock,
    onEvent: (e) => events.push(e),
    onLine: (l) => lines.push(l),
    backoffMs: [100, 200],
    startupTimeoutMs: 300,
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
  expect(r.spawned[0]?.command).toBe("/opt/x/rustsale-wa-worker");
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
  expect(dead !== undefined && dead.type === "dead" && dead.reason.includes("/opt/x/rustsale-wa-worker")).toBe(true);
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
    resolveEngineCommand("rustsale-wa-worker", "linux");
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

test("dataDir must be absolute and free of control characters", () => {
  for (const bad of ["rel/dir", "/data/rs\0evil", "/data/rs\n--flag", "/data/rs\r", "/data/rs\x1b"]) {
    let code = "";
    try {
      new EngineSupervisor({ dataDir: bad, command: "/x/y" });
    } catch (err) {
      code = (err as EngineError).code;
    }
    expect(code).toBe("SPAWN_FAILED");
  }
});

test("B1: stop() then start() without await relaunches once the old process exits", async () => {
  const r = rig(["manual-stop", "ok"]);
  r.sup.start();
  expect(r.sup.state).toBe("running");
  const stopDone = r.sup.stop();
  expect(r.sup.state).toBe("stopping");
  // send() while stopping throws ENGINE_STOPPED and does not write to closed stdin.
  const beforeWrites = r.children[0]?.written.length ?? 0;
  let sendCode = "";
  try {
    r.sup.send('{"id":1,"op":"x"}');
  } catch (err) {
    sendCode = (err as EngineError).code;
  }
  expect(sendCode).toBe("ENGINE_STOPPED");
  expect(r.children[0]?.written.length).toBe(beforeWrites);
  // start() during stopping queues a relaunch rather than being swallowed.
  r.sup.start();
  expect(r.sup.state).toBe("stopping");
  expect(r.spawned.length).toBe(1);
  r.children[0]?.exit({ code: 0, signal: null });
  await stopDone;
  expect(r.spawned.length).toBe(2);
  expect(r.sup.state).toBe("running");
});

test("B1: stop(); start(); stop() cancels the queued relaunch", async () => {
  const r = rig(["manual-stop", "ok"]);
  r.sup.start();
  const p1 = r.sup.stop();
  r.sup.start();
  const p2 = r.sup.stop();
  expect(p1).toBe(p2);
  r.children[0]?.exit({ code: 0, signal: null });
  await p1;
  expect(r.spawned.length).toBe(1);
  expect(r.sup.state).toBe("stopped");
});

test("B2: startupTimeoutMs allows slow first pong longer than pingTimeoutMs", () => {
  const r = rig(["manual-pong"], { startupTimeoutMs: 5000, pingTimeoutMs: 300 });
  r.sup.start();
  expect(r.sup.state).toBe("starting");
  r.clock.advance(2000); // well past pingTimeoutMs (300 ms), within startupTimeoutMs (5000 ms)
  expect(r.children[0]?.killed).toBe(false);
  expect(r.events.some((e) => e.type === "stall")).toBe(false);
  r.children[0]?.out('{"id":"sup-1","ok":"pong"}');
  expect(r.sup.state).toBe("running");
  expect(r.events.some((e) => e.type === "ready")).toBe(true);
});

test("B2: slow op (5 s) does not stall when engine answers ping independently or emits stdout", () => {
  const r = rig(["ok"], { pingIntervalMs: 1000, pingTimeoutMs: 300 });
  r.sup.start();
  r.sup.send('{"id":7,"op":"slow.op"}');
  // 5 s pass while op 7 is running; independent pings answer on time -> no stall.
  r.clock.advance(5000);
  r.children[0]?.out('{"id":7,"ok":{"done":true}}');
  expect(r.events.some((e) => e.type === "stall")).toBe(false);
  expect(r.sup.state).toBe("running");
  expect(r.lines.at(-1)).toBe('{"id":7,"ok":{"done":true}}');
});

test("B2: stdout activity clears pending stall timer and absorbs late pong", () => {
  const r = rig(["manual-pong"], { startupTimeoutMs: 1000, pingIntervalMs: 1000, pingTimeoutMs: 300 });
  r.sup.start();
  r.children[0]?.out('{"id":"sup-1","ok":"pong"}');
  expect(r.sup.state).toBe("running");
  // Quiet for 1000 ms -> ping sup-2 sent.
  r.clock.advance(1000);
  // Before pingTimeoutMs (300 ms), an event arrives -> cancels stall timer and resets quiet timer.
  r.clock.advance(200);
  r.children[0]?.out('{"event":"lead-import-progress","data":{"processed_rows":10}}');
  r.clock.advance(200); // past original 1300 ms deadline, still alive!
  expect(r.events.some((e) => e.type === "stall")).toBe(false);
  expect(r.children[0]?.killed).toBe(false);
  // Late pong for sup-2 arrives later: must be absorbed, never passed to onLine.
  r.children[0]?.out('{"id":"sup-2","ok":"pong"}');
  expect(r.lines.length).toBe(1);
  expect(r.lines[0]).toBe('{"event":"lead-import-progress","data":{"processed_rows":10}}');
});

test("N2: stop() hard cap resolves clean:false if kill() never emits exit, and second stop() shares Promise", async () => {
  const r = rig(["zombie"], { shutdownGraceMs: 400 });
  r.sup.start();
  const p1 = r.sup.stop();
  r.clock.advance(200);
  const p2 = r.sup.stop(); // must not reset the grace timer
  expect(p1).toBe(p2);
  r.clock.advance(200); // t=400 -> kill() called
  expect(r.children[0]?.killCount).toBe(1);
  expect(r.sup.state).toBe("stopping");
  r.clock.advance(400); // t=800 (2 * shutdownGraceMs) -> hard cap resolves
  await p1;
  expect(r.sup.state).toBe("stopped");
  const stopped = r.events.find((e) => e.type === "stopped");
  expect(stopped !== undefined && stopped.type === "stopped" && stopped.clean === false).toBe(true);
});

test("N4: pong arriving while stopping does not mark running or emit ready", async () => {
  const r = rig(["manual-pong"]);
  r.sup.start();
  expect(r.sup.state).toBe("starting");
  const done = r.sup.stop();
  expect(r.sup.state).toBe("stopping");
  r.children[0]?.out('{"id":"sup-1","ok":"pong"}');
  expect(r.sup.state).toBe("stopping");
  expect(r.events.some((e) => e.type === "ready")).toBe(false);
  r.children[0]?.exit({ code: 0, signal: null });
  await done;
  expect(r.sup.state).toBe("stopped");
});

test("#214 N1: fatal exit code 75 (engine.lock busy) goes straight to dead without restarting", () => {
  const r = rig(["ok"]);
  r.sup.start();
  r.children[0]?.exit({ code: 75, signal: null });
  expect(r.sup.state).toBe("dead");
  expect(r.sup.restarts).toBe(0);
  expect(r.spawned.length).toBe(1);
  const dead = r.events.find((e) => e.type === "dead");
  expect(dead !== undefined && dead.type === "dead" && dead.reason.includes("75")).toBe(true);
});

test("fatal exit codes 64 (EX_USAGE) and 78 (EX_CONFIG) go straight to dead without restarting", () => {
  for (const code of [64, 78]) {
    const r = rig(["ok"]);
    r.sup.start();
    r.children[0]?.exit({ code, signal: null });
    expect(r.sup.state).toBe("dead");
    expect(r.sup.restarts).toBe(0);
    expect(r.spawned.length).toBe(1);
    const dead = r.events.find((e) => e.type === "dead");
    expect(dead !== undefined && dead.type === "dead" && dead.reason.includes(String(code))).toBe(true);
  }
});

test("ping write error (back-pressure) emits ping-write-error event", () => {
  const r = rig(["manual-pong"]);
  r.sup.start();
  r.children[0]?.out('{"id":"sup-1","ok":"pong"}');
  if (r.children[0]) r.children[0].throwOnPingWrite = Object.assign(new Error("stdin full"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
  r.clock.advance(1000);
  const ev = r.events.find((e) => e.type === "ping-write-error");
  expect(ev !== undefined && ev.type === "ping-write-error" && ev.error.includes("stdin full")).toBe(true);
});
