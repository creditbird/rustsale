// RS #414 (M3): idle auto-stop (45 s) of the 4 auxiliary pure-Rul sidecars and its guards.
//   - license / util / scraper / media stop themselves when idle and a later `callRulSidecar` respawns them transparently;
//   - never while a call is in flight, a scrape job runs (scraper) or a VietQR payment poll runs (license);
//   - an unsolicited event restarts the idle window;
//   - a call that lands while the worker is `stopping` (idle reap in progress) respawns it and succeeds (no WORKER_EXITED).
import { expect, test } from "nsh/test";
import {
  RUL_SIDECAR_IDLE_TIMEOUT_MS,
  RUL_SIDECAR_KINDS,
  RulSidecarClient,
  type RulSidecarKind,
} from "./sidecars/rulSidecar";
import {
  callRulSidecar,
  ensureMediaWorkerReady,
  resetAllRulSidecarOverrides,
  rulSidecarClient,
  setRulSidecarDataDir,
  stopRulSidecar,
  useRulSidecarCaller,
  useRulSidecarFactory,
} from "./stores/rulSidecars";
import type { Timers } from "./zalo/supervisor";
import type { ChildLike } from "./worker/client";

class ManualClock implements Timers {
  private t = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown {
    this.seq += 1;
    this.timers.set(this.seq, { at: this.t + ms, fn });
    return this.seq;
  }
  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  now(): number {
    return this.t;
  }
  /** Moves the clock and runs every timer that falls due, in order. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers) if (e[1].at <= end && (next === null || e[1].at < next[1].at)) next = e;
      if (next === null) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
    this.t = end;
  }
  get pending(): number {
    return this.timers.size;
  }
}

type Op = { id?: unknown; op?: string; args?: Record<string, unknown> };

class FakeChild implements ChildLike {
  ended = false;
  private readonly h = new Map<string, Array<(p: never) => void>>();
  constructor(
    readonly pid: number,
    private readonly onOp: (msg: Op) => unknown,
    private readonly manualExit: boolean,
  ) {}
  write(data: string): void {
    for (const line of data.split("\n")) {
      if (line.trim() === "") continue;
      const msg = JSON.parse(line) as Op;
      if (msg.op === "ping") this.fire("stdout", JSON.stringify({ id: msg.id, ok: "pong" }));
      else {
        const res = this.onOp(msg);
        if (res !== undefined) this.fire("stdout", JSON.stringify({ id: msg.id, ok: res }));
      }
    }
  }
  end(): void {
    this.ended = true;
    if (!this.manualExit) this.finishExit();
  }
  finishExit(): void {
    this.fire("exit", { code: 0, signal: null });
  }
  kill(): void {
    this.fire("exit", { code: null, signal: "SIGTERM" });
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const list = this.h.get(event) ?? [];
    list.push(handler);
    this.h.set(event, list);
    return this;
  }
  reply(id: unknown, ok: unknown): void {
    this.fire("stdout", JSON.stringify({ id, ok }));
  }
  event(name: string, data: unknown): void {
    this.fire("stdout", JSON.stringify({ event: name, data }));
  }
  private fire(event: "stdout" | "exit", payload: unknown): void {
    for (const fn of this.h.get(event) ?? []) fn(payload as never);
  }
}

interface Rig {
  clock: ManualClock;
  children: FakeChild[];
  client: () => RulSidecarClient;
}

function rig(kind: RulSidecarKind, onOp: (msg: Op) => unknown = () => ({ ok: true }), manualExit = false): Rig {
  const clock = new ManualClock();
  const children: FakeChild[] = [];
  setRulSidecarDataDir("/tmp/rs414-idle");
  useRulSidecarCaller(kind, null, () => new Promise((resolve) => { setTimeout(resolve, 0); }));
  useRulSidecarFactory(
    kind,
    (opts) =>
      new RulSidecarClient({
        ...opts,
        timers: clock,
        spawn: () => {
          const c = new FakeChild(5000 + children.length, onOp, manualExit);
          children.push(c);
          return c;
        },
      }),
  );
  return { clock, children, client: () => rulSidecarClient(kind) };
}

async function done(): Promise<void> {
  for (const kind of RUL_SIDECAR_KINDS) await stopRulSidecar(kind).catch(() => undefined);
  resetAllRulSidecarOverrides();
}

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
const IDLE = RUL_SIDECAR_IDLE_TIMEOUT_MS;

test("the idle timeout is 45 s", () => {
  expect(RUL_SIDECAR_IDLE_TIMEOUT_MS).toBe(45_000);
});

test("all 4 sidecars stop after 45 s idle and the next call respawns them with the right answer", async () => {
  try {
    for (const kind of RUL_SIDECAR_KINDS) {
      const r = rig(kind, (msg) => ({ echo: msg.op }));
      expect(await callRulSidecar(kind, "x.first")).toEqual({ echo: "x.first" });
      expect(r.client().state).toBe("running");
      r.clock.advance(IDLE - 1);
      expect(r.client().state).toBe("running");
      r.clock.advance(1);
      await flush();
      expect(r.client().state).toBe("stopped");
      expect(r.children.length).toBe(1);
      expect(r.children[0].ended).toBe(true);
      expect(await callRulSidecar(kind, "x.second")).toEqual({ echo: "x.second" });
      expect(r.children.length).toBe(2);
      expect(r.client().state).toBe("running");
      await stopRulSidecar(kind);
    }
  } finally {
    await done();
  }
});

test("no idle stop while a call is in flight; the window starts after the reply", async () => {
  try {
    let slowId: unknown = null;
    const r = rig("util", (msg) => {
      if (msg.op !== "util.slow") return { ok: true };
      slowId = msg.id;
      return undefined;
    });
    await callRulSidecar("util", "util.warm");
    let settled: unknown = null;
    const slow = callRulSidecar("util", "util.slow", {}, { timeoutMs: 0 }).then((v) => { settled = v; });
    await flush();
    expect(r.client().inFlight).toBe(1);
    r.clock.advance(IDLE * 3);
    await flush();
    expect(r.client().state).toBe("running");
    r.children[0].reply(slowId, { late: true });
    await slow;
    expect(settled).toEqual({ late: true });
    r.clock.advance(IDLE - 1);
    expect(r.client().state).toBe("running");
    r.clock.advance(1);
    await flush();
    expect(r.client().state).toBe("stopped");
  } finally {
    await done();
  }
});

test("an unsolicited event restarts the idle window", async () => {
  try {
    const r = rig("scraper");
    await callRulSidecar("scraper", "catalog.status");
    r.clock.advance(30_000);
    r.children[0].event("catalog-progress", { code: "VN", phase: "import" });
    r.clock.advance(30_000);
    expect(r.client().state).toBe("running");
    r.clock.advance(15_000);
    await flush();
    expect(r.client().state).toBe("stopped");
  } finally {
    await done();
  }
});

test("scraper never idles with a running job (RPC reply or event) and rests after it ends", async () => {
  try {
    for (const ending of ["completed", "partial", "failed", "cancelled", "paused", "paused_requires_action", "paused_limit_reached", "interrupted"]) {
      const r = rig("scraper", (msg) => (msg.op === "googleMaps.createJob" ? { id: "job-1", status: "running" } : { ok: true }));
      await callRulSidecar("scraper", "googleMaps.createJob", { name: "x" });
      expect(r.client().isBusy()).toBe(true);
      r.clock.advance(IDLE * 4);
      await flush();
      expect(r.client().state).toBe("running");
      // the end event frees the busy flag and re-arms a full idle window
      r.children[0].event("google-maps-scrape-job-event", { job_id: "job-1", status: ending });
      expect(r.client().isBusy()).toBe(false);
      r.clock.advance(IDLE - 1);
      expect(r.client().state).toBe("running");
      r.clock.advance(1);
      await flush();
      expect(r.client().state).toBe("stopped");
      await stopRulSidecar("scraper");
    }
    // a job that only ever shows up as an event, and a queued reply that is not busy
    const r = rig("scraper", (msg) => (msg.op === "googleMaps.createJob" ? { id: "job-q", status: "queued" } : { ok: true }));
    await callRulSidecar("scraper", "googleMaps.createJob", {});
    expect(r.client().isBusy()).toBe(false);
    r.children[0].event("google-maps-scrape-job-event", { job_id: "job-e", status: "running" });
    r.clock.advance(IDLE * 2);
    await flush();
    expect(r.client().state).toBe("running");
    await callRulSidecar("scraper", "googleMaps.pauseJob", { job_id: "job-e" });
    expect(r.client().isBusy()).toBe(false);
  } finally {
    await done();
  }
});

test("scraper resumeJob / retry replies mark busy and cancelJob releases it", async () => {
  try {
    const r = rig("scraper", (msg) => {
      if (msg.op === "googleMaps.cancelJob") return { id: msg.args?.job_id, status: "cancelled" };
      return { id: msg.args?.job_id, status: "running" };
    });
    for (const op of ["googleMaps.resumeJob", "googleMapsMore.retryFailedUnits", "googleMapsMore.retryEmailEnrichment"]) {
      await callRulSidecar("scraper", op, { job_id: `j-${op}` });
      expect(r.client().isBusy()).toBe(true);
      await callRulSidecar("scraper", "googleMaps.cancelJob", { job_id: `j-${op}` });
      expect(r.client().isBusy()).toBe(false);
    }
  } finally {
    await done();
  }
});

test("license never idles while the payment poll runs and rests once polling is false", async () => {
  try {
    const r = rig("license", (msg) => {
      if (msg.op === "license.createPayment") return { transaction: null, polling: true };
      if (msg.op === "license.stopPaymentPolling") return { stopped: true };
      return { ok: true };
    });
    await callRulSidecar("license", "license.createPayment", {});
    expect(r.client().isBusy()).toBe(true);
    r.clock.advance(IDLE * 4);
    await flush();
    expect(r.client().state).toBe("running");
    r.children[0].event("license-payment-updated", { order_code: 1, status: "completed", polling: false });
    expect(r.client().isBusy()).toBe(false);
    r.clock.advance(IDLE);
    await flush();
    expect(r.client().state).toBe("stopped");
    await stopRulSidecar("license");

    // stopPaymentPolling releases the flag as well
    const r2 = rig("license", (msg) => {
      if (msg.op === "license.status") return { polling: true };
      if (msg.op === "license.stopPaymentPolling") return { stopped: true };
      return { ok: true };
    });
    await callRulSidecar("license", "license.status", {});
    expect(r2.client().isBusy()).toBe(true);
    await callRulSidecar("license", "license.stopPaymentPolling", {});
    expect(r2.client().isBusy()).toBe(false);
    r2.clock.advance(IDLE);
    await flush();
    expect(r2.client().state).toBe("stopped");
  } finally {
    await done();
  }
});

test("license never idles while Google OAuth PKCE is pending and rests after completion, cancel, timeout, or error", async () => {
  try {
    // 1. Every terminal `license-google-auth` status releases `oauthPending` and re-arms the 45 s idle window.
    for (const status of ["completed", "canceled", "timeout", "error"]) {
      const r = rig("license", (msg) => {
        if (msg.op === "license.signInWithGoogle") {
          return {
            pending: true,
            auth_url: "https://auth.rsale.test/auth/v1/authorize?provider=google",
            redirect_to: "http://127.0.0.1:43123/callback",
            expires_in_ms: 180_000,
          };
        }
        return { ok: true };
      });
      await callRulSidecar("license", "license.signInWithGoogle", {});
      expect(r.client().isBusy()).toBe(true);
      r.clock.advance(IDLE * 4);
      await flush();
      expect(r.client().state).toBe("running");

      r.children[0].event("license-google-auth", { status });
      expect(r.client().isBusy()).toBe(false);
      r.clock.advance(IDLE - 1);
      expect(r.client().state).toBe("running");
      r.clock.advance(1);
      await flush();
      expect(r.client().state).toBe("stopped");
      await stopRulSidecar("license");
    }

    // 2. Explicit cancel, signOut, and password signIn replies also clear `oauthPending`.
    for (const stopOp of ["license.cancelGoogleSignIn", "license.signOut", "license.signIn"]) {
      const r = rig("license", (msg) => {
        if (msg.op === "license.signInWithGoogle") {
          return { pending: true, auth_url: "https://auth.rsale.test/auth/v1/authorize?provider=google" };
        }
        if (msg.op === "license.cancelGoogleSignIn") return { canceled: true };
        return { ok: true };
      });
      await callRulSidecar("license", "license.signInWithGoogle", {});
      expect(r.client().isBusy()).toBe(true);
      await callRulSidecar("license", stopOp, {});
      expect(r.client().isBusy()).toBe(false);
      r.clock.advance(IDLE);
      await flush();
      expect(r.client().state).toBe("stopped");
      await stopRulSidecar("license");
    }

    // 3. Payment polling and Google OAuth compose independently via OR; signOut clears both.
    const r3 = rig("license", (msg) => {
      if (msg.op === "license.createPayment") return { transaction: null, polling: true };
      if (msg.op === "license.signInWithGoogle") return { pending: true, auth_url: "https://auth.rsale.test/authorize" };
      if (msg.op === "license.cancelGoogleSignIn") return { canceled: true };
      return { ok: true };
    });
    await callRulSidecar("license", "license.createPayment", {});
    await callRulSidecar("license", "license.signInWithGoogle", {});
    expect(r3.client().isBusy()).toBe(true);
    await callRulSidecar("license", "license.cancelGoogleSignIn", {});
    // Payment poll is still running, so the worker stays busy.
    expect(r3.client().isBusy()).toBe(true);
    r3.clock.advance(IDLE * 2);
    await flush();
    expect(r3.client().state).toBe("running");
    await callRulSidecar("license", "license.signOut", {});
    expect(r3.client().isBusy()).toBe(false);
    r3.clock.advance(IDLE);
    await flush();
    expect(r3.client().state).toBe("stopped");
  } finally {
    await done();
  }
});

test("a call that lands while the sidecar is stopping (idle reap) respawns it and succeeds", async () => {
  try {
    const r = rig("media", (msg) => ({ echo: msg.op }), true);
    await callRulSidecar("media", "media.first");
    r.clock.advance(IDLE);
    await flush();
    // the child has been asked to leave but has not exited yet: the window the slot signal does not show
    expect(r.client().state).toBe("stopping");
    const racing = callRulSidecar("media", "media.race");
    await flush();
    expect(r.children.length).toBe(1);
    r.children[0].finishExit();
    expect(await racing).toEqual({ echo: "media.race" });
    expect(r.children.length).toBe(2);
    expect(r.client().state).toBe("running");
    // this rig's children only leave when told to: let the final stop finish
    const closing = stopRulSidecar("media");
    r.children[r.children.length - 1].finishExit();
    await closing;
  } finally {
    await done();
  }
});

test("idleTimeoutMs 0 disables the idle stop", async () => {
  try {
    const clock = new ManualClock();
    const children: FakeChild[] = [];
    setRulSidecarDataDir("/tmp/rs414-idle");
    useRulSidecarCaller("util", null, () => new Promise((resolve) => { setTimeout(resolve, 0); }));
    useRulSidecarFactory(
      "util",
      (opts) =>
        new RulSidecarClient({
          ...opts,
          idleTimeoutMs: 0,
          timers: clock,
          spawn: () => {
            const c = new FakeChild(6000, () => ({ ok: true }), false);
            children.push(c);
            return c;
          },
        }),
    );
    await callRulSidecar("util", "util.ping2");
    clock.advance(IDLE * 10);
    await flush();
    expect(rulSidecarClient("util").state).toBe("running");
  } finally {
    await done();
  }
});

// ---- RS #451: ensureMediaWorkerReady wakes the media worker BEFORE the app writes into attachment-spool/ ----

test("RS #451: ensureMediaWorkerReady is a no-op under a test caller (no worker is spawned)", async () => {
  try {
    const r = rig("media");
    useRulSidecarCaller("media", async () => ({ ok: true }));
    await ensureMediaWorkerReady();
    expect(r.children.length).toBe(0);
  } finally {
    await done();
  }
});

test("RS #451: ensureMediaWorkerReady starts a cold worker, claims it from the idle reaper, and respawns a reaped one", async () => {
  try {
    const r = rig("media", (msg) => ({ echo: msg.op }));
    expect(r.children.length).toBe(0);
    await ensureMediaWorkerReady(); // cold: spawned and running before any file is written
    expect(r.children.length).toBe(1);
    expect(r.client().state).toBe("running");
    r.clock.advance(IDLE * 3); // claimed: the reaper must not stop it before the staging call arrives
    await flush();
    expect(r.client().state).toBe("running");
    expect(await callRulSidecar("media", "conversationNetwork.stageAttachmentPaths")).toEqual({ echo: "conversationNetwork.stageAttachmentPaths" });
    r.clock.advance(IDLE); // the call re-arms the idle window as usual
    await flush();
    expect(r.client().state).toBe("stopped");
    await ensureMediaWorkerReady(); // reaped: respawned
    expect(r.children.length).toBe(2);
    expect(r.client().state).toBe("running");
  } finally {
    await done();
  }
});
