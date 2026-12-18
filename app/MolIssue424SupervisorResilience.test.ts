// RS #424: Zalo + Engine supervisors tolerate a slow pong (default 15 s), the Zalo supervisor leaves a transient `dead` by
// itself (cooldown / screen open) but never a fatal one, and its diagnostics never carry secrets.
import { expect, test } from "nsh/test";
import { EngineSupervisor } from "./engine";
import type { Timers } from "./engine";
import { ZALO_WORKER_NUDGE_MIN_GAP_MS, ZaloWorkerSupervisor, sanitizeWorkerDiagnostic } from "./zalo/supervisor";
import type { ZaloWorkerEvent } from "./zalo/supervisor";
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

/** `answers: "first"` pongs only the startup ping (so a later ping is answered by hand); `"all"` pongs everything. */
class Child implements ChildLike {
  killed = false;
  pings: string[] = [];
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(readonly pid: number, readonly answers: "first" | "all") {}
  write(data: string): void {
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m === null || !data.includes('"ping"')) return;
    this.pings.push(m[1] ?? "");
    if (this.answers === "all" || this.pings.length === 1) this.pong(m[1] ?? "");
  }
  pong(id: string): void {
    this.out(`{"id":"${id}","ok":"pong"}`);
  }
  end(): void {
    this.exit({ code: 0, signal: null });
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
  err(line: string): void {
    for (const f of this.h.get("stderr") ?? []) f(line as never);
  }
  exit(info: ChildExit): void {
    for (const f of this.h.get("exit") ?? []) f(info as never);
  }
}

function zaloRig(answers: "first" | "all", extra: Record<string, unknown> = {}) {
  const clock = new Clock();
  const events: ZaloWorkerEvent[] = [];
  const children: Child[] = [];
  const sup = new ZaloWorkerSupervisor({
    dataDir: "/data/rs",
    command: "/opt/x/rustsale-zalo-worker",
    timers: clock,
    onEvent: (e) => events.push(e),
    pingIntervalMs: 1_000,
    backoffMs: [100, 200],
    maxRestarts: 2,
    healthyMs: 5_000,
    shutdownGraceMs: 400,
    ...extra,
    spawn: () => {
      const c = new Child(100 + children.length + 1, answers);
      children.push(c);
      return c;
    },
  });
  return { sup, clock, events, children };
}

function engineRig(answers: "first" | "all") {
  const clock = new Clock();
  const children: Child[] = [];
  const sup = new EngineSupervisor({
    dataDir: "/data/rs",
    command: "/opt/x/rustsale-wa-worker",
    timers: clock,
    pingIntervalMs: 1_000,
    maxRestarts: 2,
    spawn: () => {
      const c = new Child(200 + children.length + 1, answers);
      children.push(c);
      return c;
    },
  });
  return { sup, clock, children };
}

/** Every crash until the worker gives up (`dead`). */
function crashUntilDead(r: ReturnType<typeof zaloRig>, code: number): void {
  for (let i = 0; i < 10 && r.sup.state !== "dead"; i++) {
    const c = r.children[r.children.length - 1];
    if (c !== undefined && r.sup.state !== "backoff") c.exit({ code, signal: null });
    r.clock.advance(300);
  }
}

// ---- (a) a late pong is not a stall ----

test("Zalo supervisor: a pong that arrives 10 s late does not kill the worker (default pingTimeoutMs 15 s)", () => {
  const r = zaloRig("first");
  r.sup.start();
  expect(r.sup.state).toBe("running");
  const c = r.children[0]!;
  r.clock.advance(1_000); // the periodic ping goes out, nobody answers
  expect(c.pings.length).toBe(2);
  r.clock.advance(10_000);
  expect(c.killed).toBe(false);
  expect(r.sup.state).toBe("running");
  c.pong(c.pings[1] ?? "");
  r.clock.advance(5_000);
  expect(c.killed).toBe(false);
  expect(r.sup.state).toBe("running");
});

test("Zalo supervisor: a worker that never answers is still killed, after 15 s", () => {
  const r = zaloRig("first");
  r.sup.start();
  const c = r.children[0]!;
  r.clock.advance(1_000);
  r.clock.advance(14_000);
  expect(c.killed).toBe(false);
  r.clock.advance(1_100);
  expect(c.killed).toBe(true);
  expect(r.events.some((e) => e.type === "stall")).toBe(true);
});

test("Engine supervisor: a pong 10 s late is tolerated, a mute worker is killed after 15 s", () => {
  const late = engineRig("first");
  late.sup.start();
  const c = late.children[0]!;
  late.clock.advance(1_000);
  late.clock.advance(10_000);
  expect(c.killed).toBe(false);
  c.pong(c.pings[1] ?? "");
  late.clock.advance(5_000);
  expect(c.killed).toBe(false);

  const mute = engineRig("first");
  mute.sup.start();
  const m = mute.children[0]!;
  mute.clock.advance(1_000);
  mute.clock.advance(14_000);
  expect(m.killed).toBe(false);
  mute.clock.advance(1_100);
  expect(m.killed).toBe(true);
});

// ---- (b) recovery from `dead` ----

test("Zalo supervisor: a transient dead revives after the cooldown", () => {
  const r = zaloRig("all", { recoverCooldownMs: [30_000, 60_000] });
  r.sup.start();
  crashUntilDead(r, 1);
  expect(r.sup.state).toBe("dead");
  expect(r.sup.deadIsPermanent).toBe(false);
  const spawnedBefore = r.children.length;
  r.clock.advance(29_000);
  expect(r.sup.state).toBe("dead");
  r.clock.advance(2_000);
  expect(r.children.length).toBe(spawnedBefore + 1);
  expect(r.sup.state).toBe("running");
  expect(r.events.some((e) => e.type === "recover")).toBe(true);
});

test("Zalo supervisor: opening a screen (nudge) revives a transient dead, rate-limited", () => {
  const r = zaloRig("all", { autoRecover: false });
  r.sup.start();
  crashUntilDead(r, 1);
  expect(r.sup.state).toBe("dead");
  // autoRecover:false => permanent for the timer path, but the screen path is also refused
  expect(r.sup.nudge()).toBe(false);

  const r2 = zaloRig("all", { recoverCooldownMs: [10 * 60_000] });
  r2.sup.start();
  crashUntilDead(r2, 1);
  expect(r2.sup.state).toBe("dead");
  const n = r2.children.length;
  r2.clock.advance(ZALO_WORKER_NUDGE_MIN_GAP_MS + 1_000);
  expect(r2.sup.nudge()).toBe(true);
  expect(r2.children.length).toBe(n + 1);
  expect(r2.sup.state).toBe("running");
  r2.sup.nudge(); // a running worker only gets a health ping, never a second process
  expect(r2.children.length).toBe(n + 1);
});

test("Zalo supervisor: a nudge right after the last launch does not respawn in a loop", () => {
  const r = zaloRig("all", { recoverCooldownMs: [10 * 60_000] });
  r.sup.start();
  crashUntilDead(r, 1);
  expect(r.sup.state).toBe("dead");
  expect(r.sup.nudge()).toBe(false);
});

test("Zalo supervisor: fatal exit 75 stays dead for good (no cooldown, no nudge)", () => {
  const r = zaloRig("all", { recoverCooldownMs: [1_000] });
  r.sup.start();
  r.children[0]!.exit({ code: 75, signal: null });
  expect(r.sup.state).toBe("dead");
  expect(r.sup.deadIsPermanent).toBe(true);
  const n = r.children.length;
  r.clock.advance(10 * 60_000);
  expect(r.sup.nudge()).toBe(false);
  expect(r.children.length).toBe(n);
  expect(r.sup.state).toBe("dead");
});

test("Zalo supervisor: exit codes 64 and 78 are fatal too", () => {
  for (const code of [64, 78]) {
    const r = zaloRig("all", { recoverCooldownMs: [1_000] });
    r.sup.start();
    r.children[0]!.exit({ code, signal: null });
    expect(r.sup.deadIsPermanent).toBe(true);
    r.clock.advance(5 * 60_000);
    expect(r.children.length).toBe(1);
  }
});

test("Zalo supervisor: after an explicit stop() nothing revives it, until start()", async () => {
  const r = zaloRig("all", { recoverCooldownMs: [1_000] });
  r.sup.start();
  crashUntilDead(r, 1);
  expect(r.sup.state).toBe("dead");
  const stopping = r.sup.stop();
  r.clock.advance(5_000);
  await stopping;
  expect(r.sup.deadIsPermanent || r.sup.state === "stopped" || r.sup.state === "dead").toBe(true);
  const n = r.children.length;
  r.clock.advance(10 * 60_000);
  expect(r.sup.nudge()).toBe(false);
  expect(r.children.length).toBe(n);
  r.sup.start();
  expect(r.children.length).toBe(n + 1);
});

// ---- (c) diagnostics carry no secrets ----

test("sanitizeWorkerDiagnostic keeps only error codes / phase, never free text", () => {
  expect(sanitizeWorkerDiagnostic("cookie: zpw_sek=SECRETVALUE; imei=123456")).toBe(null);
  expect(sanitizeWorkerDiagnostic("Authorization: Bearer abc.def.ghi")).toBe(null);
  expect(sanitizeWorkerDiagnostic("tin nhắn: xin chào anh Nam, số 0901234567")).toBe(null);
  const s = sanitizeWorkerDiagnostic("connect failed ECONNRESET code=-307 phase=login token=hunter2 secret=abc");
  expect(s).not.toBe(null);
  expect(s).toContain("ECONNRESET");
  expect(s).toContain("-307");
  expect(s).toContain("phase=login");
  expect(s).not.toContain("hunter2");
  expect(s).not.toContain("secret");
  expect(s).not.toContain("token");
  expect((s ?? "").length).toBeLessThanOrEqual(160);
});

test("diagnostics from stderr, exit and stall reach events and the getter without leaking secrets", () => {
  const r = zaloRig("first");
  r.sup.start();
  const c = r.children[0]!;
  c.err("GET https://wpa.chat.zalo.me/?zpw_sek=COOKIESECRET&imei=IMEISECRET failed: ECONNRESET");
  c.err("message body: Mật khẩu của tôi là hunter2");
  r.clock.advance(1_000);
  r.clock.advance(15_100); // stall -> kill -> exit(SIGTERM)
  const details = r.events.filter((e) => e.type === "diag").map((e) => (e.type === "diag" ? `${e.source}:${e.detail}` : ""));
  const all = details.join("\n") + "\n" + (r.sup.diagnostic ?? "");
  expect(all).toContain("ECONNRESET");
  expect(all).toContain("stall");
  expect(all).toContain("exit");
  for (const bad of ["COOKIESECRET", "IMEISECRET", "hunter2", "Mật khẩu", "zpw_sek", "wpa.chat"]) expect(all).not.toContain(bad);
});

// ---- RS #432: `zw diag <code> <value>` counters from the worker are kept; everything else stays out ----

test("RS #432 sanitizeWorkerDiagnostic keeps numeric `zw diag` lines and nothing else on them", () => {
  expect(sanitizeWorkerDiagnostic("zw diag 6 521")).toBe("zw diag 6 521");
  expect(sanitizeWorkerDiagnostic("zw diag 2 5")).toBe("zw diag 2 5");
  expect(sanitizeWorkerDiagnostic("zw diag 4 0")).toBe("zw diag 4 0");
  expect(sanitizeWorkerDiagnostic("zw diag 7 0")).toBe("zw diag 7 0");
  expect(sanitizeWorkerDiagnostic("  zw diag 6 -69  ")).toBe("zw diag 6 -69");
  expect(sanitizeWorkerDiagnostic("zw diag 1234 123456 7 -8")).toBe("zw diag 1234 123456 7 -8");
  // Anything that is not purely numeric, too long, or has extra words is not a `zw diag` line.
  for (const bad of [
    "zw diag 6 521 cookie=abc",
    "zw diag 6 hunter2",
    "zw diag abc 5",
    "zw diag 12345 1",
    "zw diag 1 1234567",
    "zw diag 1 2 3 4 5",
    "zw diag 6 521\nzpw_sek=SECRET",
    "prefix zw diag 6 521",
    "zw diag",
    "zw diag 6",
  ]) {
    const out = sanitizeWorkerDiagnostic(bad);
    expect((out ?? "").startsWith("zw diag 6 521 ")).toBe(false);
    for (const leak of ["cookie", "hunter2", "SECRET", "zpw_sek", "abc"]) expect(out ?? "").not.toContain(leak);
  }
  expect(sanitizeWorkerDiagnostic("zw diag 6 521 cookie=abc")).toBe(null);
  expect(sanitizeWorkerDiagnostic("zw diag 6 hunter2")).toBe(null);
  expect(sanitizeWorkerDiagnostic("zw diag 12345 1")).toBe(null);
});

test("RS #432 ZaloWorkerSupervisor records `zw diag` lines in `diagnostic` and a ring of the last 20, secrets stay out", () => {
  const r = zaloRig("first");
  r.sup.start();
  const c = r.children[0]!;
  c.err("zw diag 4 0");
  c.err("zw diag 2 5");
  c.err("zw diag 6 521");
  c.err("zw diag 7 0");
  c.err("zw diag 9 9 zpw_sek=COOKIESECRET");
  c.err("message body: Mật khẩu của tôi là hunter2");
  expect(r.sup.diagnostic).toBe("stderr: zw diag 7 0");
  expect(r.sup.diagnostics).toEqual(["stderr: zw diag 4 0", "stderr: zw diag 2 5", "stderr: zw diag 6 521", "stderr: zw diag 7 0"]);
  const diags = r.events.filter((e) => e.type === "diag").map((e) => (e.type === "diag" ? e.detail : ""));
  expect(diags).toEqual(["zw diag 4 0", "zw diag 2 5", "zw diag 6 521", "zw diag 7 0"]);
  expect(r.sup.diagnostics.join("\n")).not.toMatch(/COOKIESECRET|hunter2|zpw_sek|Mật khẩu/u);
  // Bounded: flooding one process never grows memory past the ring (20) and a copy is returned.
  for (let i = 0; i < 100; i++) c.err(`zw diag 1 ${i}`);
  const ring = r.sup.diagnostics;
  expect(ring.length).toBeLessThanOrEqual(20);
  ring.push("tamper");
  expect(r.sup.diagnostics).not.toContain("tamper");
});

// ---- screen notice (Vietnamese, only when something is wrong => no flicker while healthy) ----

import { zaloWorkerNotice } from "./stores/zaloWorker";

test("zaloWorkerNotice is silent while healthy and explains backoff / dead in Vietnamese", () => {
  expect(zaloWorkerNotice("running", false)).toBe(null);
  expect(zaloWorkerNotice("starting", false)).toBe(null);
  expect(zaloWorkerNotice("stopped", false)).toBe(null);
  expect(zaloWorkerNotice("backoff", false)).toContain("tự kết nối lại");
  expect(zaloWorkerNotice("dead", false)).toContain("tự thử lại");
  expect(zaloWorkerNotice("dead", true)).toContain("đóng cửa sổ RSale khác");
});
