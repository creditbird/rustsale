// RS-V4 #392 (0.1.0-11): idle CPU/RAM optimization + Facebook Messenger sync poller events.
// Covers:
//   1. WorkerPool default readers=0 (1 writer at boot) + lazy scale-up of reader1 on concurrent read contention.
//   2. startCore() production path: zero eager util/scraper/media/license sidecars + conditional rustsale-wa-worker boot on >=1 enabled WA account.
//   3. Default pingIntervalMs === 60_000 in EngineSupervisor, ZaloWorkerSupervisor, and RulSidecarClient.
//   4. Zero fork/exec idle gates + 120s backoff + instant wake in unifiedCampaignScheduler & facebookPoller.
//   5. Messenger sync JSON fields & conversation-invalidated fan-out in facebookPoller.ts (contract with #390).
import { expect, test } from "nsh/test";
import { EngineClient, EngineSupervisor, type Timers } from "./engine";
import { RUL_SIDECAR_KINDS, RulSidecarClient, type RulSidecarKind } from "./sidecars/rulSidecar";
import { campaignHandlers } from "./stores/campaignsWorker";
import { configureCoreRuntime, startCore, switchDataDir } from "./stores/core";
import { registerRulPort } from "./stores/coreBridge";
import { emitCoreEvent } from "./stores/coreEventSource";
import { resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import { engineState, stopEngine, useEngineFactory } from "./stores/engine";
import { callEngine } from "./stores/engineOps";
import { saveDiscoveredPage } from "./stores/netEngine";
import {
  FB_ACCOUNT_UPDATED_EVENT,
  FB_POLLER_EVENT,
  FB_POLLER_IDLE_INTERVAL_MS,
  FB_POLLER_INTERVAL_MS,
  parsePollerOutput,
  pollFacebookCommentsOnce,
  realFacebookPollerDeps,
  startFacebookCommentPoller,
  useFacebookPollerDeps,
  wakeFacebookPoller,
  type PollerRunOutput,
} from "./stores/facebookPoller";
import {
  callUtilWorker,
  licenseWorkerState,
  mediaWorkerState,
  resetAllRulSidecarOverrides,
  scraperWorkerState,
  stopAllRulSidecars,
  useRulSidecarCaller,
  useRulSidecarFactory,
  utilWorkerState,
} from "./stores/rulSidecars";
import {
  CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS,
  CAMPAIGN_SCHEDULER_INTERVAL_MS,
  UNIFIED_CAMPAIGN_UPDATED_EVENT,
  realUnifiedCampaignSchedulerDeps,
  startUnifiedCampaignScheduler,
  tickUnifiedCampaignsOnce,
  useUnifiedCampaignSchedulerDeps,
  wakeUnifiedCampaignScheduler,
  type SchedulerRunOutput,
} from "./stores/unifiedCampaignScheduler";
import { eventually } from "./testing";
import type { ChildExit, ChildLike } from "./worker/client";
import { WorkerPool } from "./worker/pool";
import { ZaloWorkerSupervisor } from "./zalo/supervisor";

// ---- Shared test doubles ----

class ManualClock implements Timers {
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

class SyncPongChild implements ChildLike {
  readonly written: string[] = [];
  ended = false;
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(
    readonly pid: number,
    private readonly onOp?: (msg: { id?: unknown; op?: string; args?: Record<string, unknown> }) => unknown,
  ) {}
  write(data: string): void {
    this.written.push(data);
    for (const line of data.split("\n")) {
      if (line.trim() === "") continue;
      const msg = JSON.parse(line) as { id?: unknown; op?: string; args?: Record<string, unknown> };
      if (msg.op === "ping") {
        this.emit("stdout", JSON.stringify({ id: msg.id, ok: "pong" }));
      } else if (this.onOp !== undefined) {
        const res = this.onOp(msg);
        if (res !== undefined) {
          this.emit("stdout", JSON.stringify({ id: msg.id, ok: res }));
        }
      }
    }
  }
  end(): void {
    this.ended = true;
    this.emit("exit", { code: 0, signal: null });
  }
  kill(): void {
    this.emit("exit", { code: null, signal: "SIGTERM" });
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const list = this.h.get(event) ?? [];
    list.push(handler);
    this.h.set(event, list);
    return this;
  }
  emit(event: "stdout" | "exit", payload: string | ChildExit): void {
    for (const fn of this.h.get(event) ?? []) fn(payload as never);
  }
}

class PoolFakeChild implements ChildLike {
  readonly got: Array<{ id: number; op: string; args?: Record<string, unknown> }> = [];
  readonly openDbs = new Map<number, { path: string; mode: string }>();
  ended = false;
  private nextH = 1;
  private listeners = new Map<string, Array<(payload: never) => void>>();
  constructor(
    readonly pid: number,
    readonly label: string,
    private readonly delayMs: number,
  ) {}
  write(data: string): void {
    for (const raw of data.split("\n")) {
      if (raw.trim() === "") continue;
      const req = JSON.parse(raw) as { id: number; op: string; args?: Record<string, unknown> };
      this.got.push(req);
      const reply = (): string => {
        if (req.op === "ping") return JSON.stringify({ id: req.id, ok: "pong" });
        if (req.op === "db.open") {
          const h = this.nextH++;
          this.openDbs.set(h, {
            path: String(req.args?.path ?? ""),
            mode: String(req.args?.mode ?? ""),
          });
          return JSON.stringify({ id: req.id, ok: { h } });
        }
        if (req.op === "db.close") {
          this.openDbs.delete(Number(req.args?.h));
          return JSON.stringify({ id: req.id, ok: true });
        }
        return JSON.stringify({ id: req.id, ok: { worker: this.label, pid: this.pid, op: req.op } });
      };
      if (this.delayMs > 0 && req.op !== "ping" && req.op !== "db.open" && req.op !== "db.close") {
        setTimeout(() => this.emit("stdout", reply()), this.delayMs);
      } else {
        setTimeout(() => this.emit("stdout", reply()), 0);
      }
    }
  }
  end(): void {
    this.ended = true;
    setTimeout(() => this.emit("exit", { code: 0, signal: null }), 0);
  }
  kill(): void {
    setTimeout(() => this.emit("exit", { code: null, signal: "SIGTERM" }), 0);
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    return this;
  }
  private emit(event: "stdout" | "exit", payload: string | ChildExit): void {
    for (const fn of this.listeners.get(event) ?? []) fn(payload as never);
  }
}

function makePoolRig(opts: { readers?: number; delayMs?: number; lazyReaderIdleMs?: number } = {}) {
  const children: PoolFakeChild[] = [];
  const spawn = (): ChildLike => {
    const idx = children.length;
    const label = idx === 0 ? "writer" : `reader${idx}`;
    const c = new PoolFakeChild(1000 + idx, label, opts.delayMs ?? 0);
    children.push(c);
    return c;
  };
  const pool = new WorkerPool({
    platform: "linux",
    spawn,
    ...(opts.readers !== undefined ? { readers: opts.readers } : {}),
    ...(opts.lazyReaderIdleMs !== undefined ? { lazyReaderIdleMs: opts.lazyReaderIdleMs } : {}),
  });
  return { pool, children };
}

// ---- 1. WorkerPool default=1 worker + lazy reader1 on concurrent read contention ----

test("WorkerPool defaults to 1 writer process, stays at 1 when idle/sequential, and lazily spawns reader1 on concurrent read contention", async () => {
  const { pool, children } = makePoolRig({ delayMs: 25 });
  try {
    await pool.ready();
    expect(children.length).toBe(1);
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer"]);

    const db = await pool.openDb("/tmp/rs-392.db");
    // Sequential reads/writes keep only the single writer process.
    const seqRead = await pool.call<{ worker: string }>("leads.page", { h: db.h });
    expect(seqRead.worker).toBe("writer");
    const seqWrite = await pool.call<{ worker: string }>("leads.create", { h: db.h });
    expect(seqWrite.worker).toBe("writer");
    expect(children.length).toBe(1);
    expect(pool.stats().workers.length).toBe(1);

    // Concurrent contention: while writer holds an in-flight call, a read lazily scales up reader1.
    const [r1, r2, r3] = await Promise.all([
      pool.call<{ worker: string }>("leads.create", { h: db.h }),
      pool.call<{ worker: string }>("leads.page", { h: db.h }),
      pool.call<{ worker: string }>("leads.owners", { h: db.h }),
    ]);
    expect(r1.worker).toBe("writer");
    expect(r2.worker).toBe("reader1");
    expect(r3.worker).toBe("reader1");
    // Never scales past 1 lazy reader.
    expect(children.length).toBe(2);
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer", "reader1"]);
    expect([...children[0].openDbs.values()]).toEqual([{ path: "/tmp/rs-392.db", mode: "rw" }]);
    expect([...children[1].openDbs.values()]).toEqual([{ path: "/tmp/rs-392.db", mode: "ro" }]);

    // closeDb closes handles on both writer and lazily-spawned reader1 seamlessly.
    await pool.closeDb(db);
    expect(children[0].openDbs.size).toBe(0);
    expect(children[1].openDbs.size).toBe(0);
    expect(pool.stats().openDbs).toBe(0);
  } finally {
    await pool.close();
  }
  expect(children.every((c) => c.ended)).toBe(true);
});

test("WorkerPool respects explicit opts.readers (0 never lazy-scales; 2 spawns 3 workers eagerly)", async () => {
  const zero = makePoolRig({ readers: 0, delayMs: 20 });
  try {
    await zero.pool.ready();
    expect(zero.children.length).toBe(1);
    const res = await Promise.all([
      zero.pool.call<{ worker: string }>("leads.create"),
      zero.pool.call<{ worker: string }>("leads.page"),
      zero.pool.call<{ worker: string }>("leads.owners"),
    ]);
    expect(res.every((r) => r.worker === "writer")).toBe(true);
    expect(zero.children.length).toBe(1);
  } finally {
    await zero.pool.close();
  }

  const two = makePoolRig({ readers: 2 });
  try {
    await two.pool.ready();
    expect(two.children.length).toBe(3);
    expect(two.pool.stats().workers.map((w) => w.name)).toEqual(["writer", "reader1", "reader2"]);
  } finally {
    await two.pool.close();
  }
});

test("N1: lazy reader1 reaps itself after lazyReaderIdleMs, respawns cleanly on next burst, and explicit readers never reap", async () => {
  const { pool, children } = makePoolRig({ delayMs: 25, lazyReaderIdleMs: 40 });
  try {
    await pool.ready();
    const db = await pool.openDb("/tmp/rs-392-reap.db");

    // Burst 1 lazily spawns reader1 (workers.length === 2).
    const [w1, r1] = await Promise.all([
      pool.call<{ worker: string }>("leads.create", { h: db.h }),
      pool.call<{ worker: string }>("leads.page", { h: db.h }),
    ]);
    expect(w1.worker).toBe("writer");
    expect(r1.worker).toBe("reader1");
    expect(children.length).toBe(2);
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer", "reader1"]);

    // After lazyReaderIdleMs with no traffic, reader1 closes itself back down to 1 worker.
    await eventually(async () => pool.stats().workers.length === 1 && children[1].ended === true, 2000);
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer"]);
    expect(children[1].ended).toBe(true);

    // Burst 2 after reaping lazily spawns a fresh reader1 (children.length === 3) and reopens db seamlessly.
    const [w2, r2] = await Promise.all([
      pool.call<{ worker: string; op: string }>("leads.create", { h: db.h }),
      pool.call<{ worker: string; op: string }>("leads.page", { h: db.h }),
    ]);
    expect(w2.worker).toBe("writer");
    expect(r2.worker).toBe("reader2"); // 3rd spawned child in fake rig; pool names it reader1
    expect(r2.op).toBe("leads.page");
    expect(children.length).toBe(3);
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer", "reader1"]);
    expect([...children[2].openDbs.values()]).toEqual([{ path: "/tmp/rs-392-reap.db", mode: "ro" }]);
  } finally {
    await pool.close();
  }
  expect(children.every((c) => c.ended)).toBe(true);

  // Explicit opts.readers: 1 NEVER reaps even when lazyReaderIdleMs is set.
  const explicit = makePoolRig({ readers: 1, delayMs: 10, lazyReaderIdleMs: 40 });
  try {
    await explicit.pool.ready();
    await explicit.pool.call("leads.page");
    await new Promise((r) => setTimeout(r, 90));
    expect(explicit.pool.stats().workers.length).toBe(2);
    expect(explicit.children[1].ended).toBe(false);
  } finally {
    await explicit.pool.close();
  }
  expect(explicit.children.every((c) => c.ended)).toBe(true);
});

test("B1: startCore() waits for connectWorker to finish before starting zalo-worker, sidecars, and engine", async () => {
  const order: string[] = [];
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-392-order",
    isWorkerEnabled: () => true,
    connectWorker: async () => {
      order.push("connectWorker:start");
      await new Promise((r) => setTimeout(r, 15));
      order.push("connectWorker:end");
      return { keys: [], notes: [] };
    },
    startZaloWorker: () => {
      order.push("startZaloWorker");
    },
    startRulSidecars: () => {
      order.push("startRulSidecars");
    },
    hasEnabledWhatsappAccount: async () => {
      order.push("checkWa");
      return true;
    },
    startEngine: () => {
      order.push("startEngine");
    },
    disconnectWorker: async () => undefined,
    stopEngine: async () => undefined,
    stopZaloWorker: async () => undefined,
    stopRulSidecars: async () => undefined,
  });

  try {
    await startCore();
    expect(order).toEqual([
      "connectWorker:start",
      "connectWorker:end",
      "startZaloWorker",
      "startRulSidecars",
      "checkWa",
      "startEngine",
    ]);
    const endIdx = order.indexOf("connectWorker:end");
    expect(endIdx).toBeLessThan(order.indexOf("startZaloWorker"));
    expect(endIdx).toBeLessThan(order.indexOf("startRulSidecars"));
    expect(endIdx).toBeLessThan(order.indexOf("startEngine"));
  } finally {
    configureCoreRuntime(null);
  }
});

test("B1: startCore() spawns 0 zalo-worker, sidecars, or engine when connectWorker rejects or switchDataDir interrupts", async () => {
  let zaloStarts = 0;
  let sidecarStarts = 0;
  let engineStarts = 0;

  // Case 1: connectWorker rejects
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-392-fail",
    isWorkerEnabled: () => true,
    connectWorker: async () => {
      throw new Error("db.open failed");
    },
    startZaloWorker: () => {
      zaloStarts += 1;
    },
    startRulSidecars: () => {
      sidecarStarts += 1;
    },
    hasEnabledWhatsappAccount: async () => true,
    startEngine: () => {
      engineStarts += 1;
    },
    disconnectWorker: async () => undefined,
    stopEngine: async () => undefined,
    stopZaloWorker: async () => undefined,
    stopRulSidecars: async () => undefined,
  });

  try {
    await expect(startCore()).rejects.toThrow("db.open failed");
    expect(zaloStarts).toBe(0);
    expect(sidecarStarts).toBe(0);
    expect(engineStarts).toBe(0);

    // Case 2: switchDataDir interrupts while connectWorker is in flight
    let releaseConnect: (() => void) | null = null;
    configureCoreRuntime({
      readProcessDataDir: () => "/tmp/rs-392-race-dir",
      isWorkerEnabled: () => true,
      connectWorker: () =>
        new Promise<unknown>((resolve) => {
          releaseConnect = () => resolve({ keys: [], notes: [] });
        }),
      startZaloWorker: () => {
        zaloStarts += 1;
      },
      startRulSidecars: () => {
        sidecarStarts += 1;
      },
      hasEnabledWhatsappAccount: async () => true,
      startEngine: () => {
        engineStarts += 1;
      },
      disconnectWorker: async () => undefined,
      stopEngine: async () => undefined,
      stopZaloWorker: async () => undefined,
      stopRulSidecars: async () => undefined,
    });

    const staleBoot = startCore();
    await eventually(async () => releaseConnect !== null);
    await switchDataDir("/tmp/rs-392-other-dir");
    releaseConnect!();
    await staleBoot;
    expect(zaloStarts).toBe(0);
    expect(sidecarStarts).toBe(0);
    expect(engineStarts).toBe(0);
  } finally {
    configureCoreRuntime(null);
  }
});

// ---- 2. Lazy-start pure-Rul sidecars + conditional rustsale-wa-worker boot ----

test("startCore() leaves util/scraper/media/license lazy and skips rustsale-wa-worker when 0 enabled WA accounts exist", async () => {
  let engineSpawns = 0;
  const sidecarSpawns: Record<RulSidecarKind, number> = { license: 0, util: 0, scraper: 0, media: 0 };
  let waRows: unknown[] = [];

  useEngineFactory(
    (opts) =>
      new EngineClient({
        ...opts,
        command: "/opt/rustsale-v4/rustsale-wa-worker",
        spawn: () => {
          engineSpawns += 1;
          return new SyncPongChild(2000 + engineSpawns);
        },
      }),
  );
  for (const kind of RUL_SIDECAR_KINDS) {
    useRulSidecarFactory(
      kind,
      (opts) =>
        new RulSidecarClient({
          ...opts,
          spawn: () => {
            sidecarSpawns[kind] += 1;
            return new SyncPongChild(3000 + sidecarSpawns[kind], (msg) => {
              if (msg.op === "util.hardwareId") return { hardware_id: "hwid-392" };
              return { ok: true };
            });
          },
        }),
    );
  }

  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      if (mod === "ConversationNetwork" && cmd === "whatsappAccounts") return waRows;
      return [];
    },
  });
  setRouteAllForTests(true);

  try {
    // 0 WA accounts -> 0 engine spawns, 0 sidecar spawns.
    configureCoreRuntime({
      readProcessDataDir: () => "/tmp/rs-392-no-wa",
      isWorkerEnabled: () => true,
      connectWorker: async () => ({ keys: [], notes: [] }),
      disconnectWorker: async () => undefined,
    });
    await startCore();
    expect(engineSpawns).toBe(0);
    expect(engineState()).toBe("stopped");
    expect(sidecarSpawns).toEqual({ license: 0, util: 0, scraper: 0, media: 0 });
    expect(licenseWorkerState()).toBe("stopped");
    expect(utilWorkerState()).toBe("stopped");
    expect(scraperWorkerState()).toBe("stopped");
    expect(mediaWorkerState()).toBe("stopped");

    // Disabled WA account only -> still 0 engine spawns.
    await switchDataDir("/tmp/rs-392-disabled-wa");
    waRows = [{ id: 1, enabled: 0, provider_account_key: "wa-off", display_name: "Off", phone_number: null }];
    await startCore();
    expect(engineSpawns).toBe(0);

    // >= 1 enabled WA account -> spawns rustsale-wa-worker once, still 0 eager pure-Rul sidecars.
    await switchDataDir("/tmp/rs-392-with-wa");
    waRows = [{ id: 7, provider_account_key: "wa-7", display_name: "Shop WA", phone_number: "+84901234567" }];
    await startCore();
    expect(engineSpawns).toBe(1);
    expect(engineState()).toBe("running");
    expect(sidecarSpawns).toEqual({ license: 0, util: 0, scraper: 0, media: 0 });

    // First op on util lazily starts ONLY util sidecar; license/scraper/media remain stopped.
    const hw = await callUtilWorker("util.hardwareId");
    expect(hw).toEqual({ hardware_id: "hwid-392" });
    expect(sidecarSpawns).toEqual({ license: 0, util: 1, scraper: 0, media: 0 });
    expect(utilWorkerState()).toBe("running");
    expect(scraperWorkerState()).toBe("stopped");
    expect(mediaWorkerState()).toBe("stopped");
    expect(licenseWorkerState()).toBe("stopped");
  } finally {
    await stopEngine();
    await stopAllRulSidecars();
    useEngineFactory(null);
    resetAllRulSidecarOverrides();
    configureCoreRuntime(null);
    registerRulPort(null);
    resetRoute();
  }
});

// RS #385 M4b (Gate 0 B1): after the upgrade the worker flips old WA accounts to `disconnected` (enabled stays 1), so
// `whatsappAccounts()` (connected/synced only) returns [] and the next boot must NOT spawn `rustsale-wa-worker` again.
test("RS #385 B1: upgrade boot spawns rustsale-wa-worker once for connected rows; after cleanup the next boots spawn 0; a WA op spawns it lazily", async () => {
  let engineSpawns = 0;
  const commands: string[] = [];
  const ops: string[] = [];
  let waRows: unknown[] = [];
  useEngineFactory(
    (opts) =>
      new EngineClient({
        ...opts,
        command: "/opt/rustsale-v4/rustsale-wa-worker",
        spawn: (command) => {
          engineSpawns += 1;
          commands.push(command);
          return new SyncPongChild(5000 + engineSpawns, (msg) => {
            ops.push(String(msg.op));
            return { ok: true };
          });
        },
      }),
  );
  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      if (mod === "ConversationNetwork" && cmd === "whatsappAccounts") return waRows;
      return [];
    },
  });
  setRouteAllForTests(true);
  // Same lifecycle deps for every boot (a real `disconnectWorker` would also drop the registered Rul port).
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-385-boot",
    isWorkerEnabled: () => true,
    connectWorker: async () => ({ keys: [], notes: [] }),
    disconnectWorker: async () => undefined,
  });
  const boot = async (dir: string) => {
    await switchDataDir(dir);
    await startCore();
  };
  try {
    // Upgrade boot: a legacy account is enabled=1 and still reported connected -> exactly one spawn (B1 cleanup runs in it).
    waRows = [{ id: 7, enabled: 1, connection_status: "connected", provider_account_key: "wa-7", display_name: "Shop WA", phone_number: null }];
    await boot("/tmp/rs-385-upgrade");
    expect(engineSpawns).toBe(1);
    expect(commands[0]).toBe("/opt/rustsale-v4/rustsale-wa-worker");
    expect(engineState()).toBe("running");

    // The worker flipped it to `disconnected`: the connected/synced-only list is empty -> next boots spawn nothing.
    waRows = [];
    await switchDataDir("/tmp/rs-385-after-cleanup-a");
    expect(engineState()).toBe("stopped");
    await boot("/tmp/rs-385-after-cleanup-b");
    await boot("/tmp/rs-385-after-cleanup-c");
    expect(engineSpawns).toBe(1);
    expect(engineState()).toBe("stopped");

    // The person opens the WA flow (Quét lại mã QR / Thêm tài khoản): the first WA op starts the worker on demand.
    await callEngine("conversationNetwork.startWhatsappQr", { attemptId: "wa-settings-test" });
    expect(engineSpawns).toBe(2);
    expect(ops.includes("conversationNetwork.startWhatsappQr")).toBe(true);
    expect(engineState()).toBe("running");
  } finally {
    await stopEngine();
    useEngineFactory(null);
    configureCoreRuntime(null);
    registerRulPort(null);
    resetRoute();
  }
});

// ---- 3. Default pingIntervalMs === 60_000 in EngineSupervisor, ZaloWorkerSupervisor, RulSidecarClient ----

test("EngineSupervisor, ZaloWorkerSupervisor, and RulSidecarClient default pingIntervalMs to 60_000 ms", async () => {
  // EngineSupervisor default pingIntervalMs
  const engClock = new ManualClock();
  let engChild: SyncPongChild | null = null;
  const engSup = new EngineSupervisor({
    dataDir: "/tmp/rs-392-ping",
    command: "/opt/rustsale-v4/rustsale-wa-worker",
    timers: engClock,
    spawn: () => {
      engChild = new SyncPongChild(4001);
      return engChild;
    },
  });
  engSup.start();
  expect(engSup.state).toBe("running");
  expect(engChild!.written.length).toBe(1); // initial startup ping only
  engClock.advance(59_999);
  expect(engChild!.written.length).toBe(1); // no ping at 10s, 30s, or 59.999s
  engClock.advance(1);
  expect(engChild!.written.length).toBe(2); // health ping fires at 60_000 ms
  engClock.advance(60_000);
  expect(engChild!.written.length).toBe(3);
  await engSup.stop();

  // ZaloWorkerSupervisor default pingIntervalMs
  const zaloClock = new ManualClock();
  let zaloChild: SyncPongChild | null = null;
  const zaloSup = new ZaloWorkerSupervisor({
    dataDir: "/tmp/rs-392-ping",
    command: "/opt/rustsale-v4/rustsale-zalo-worker",
    timers: zaloClock,
    spawn: () => {
      zaloChild = new SyncPongChild(4002);
      return zaloChild;
    },
  });
  zaloSup.start();
  expect(zaloSup.state).toBe("running");
  expect(zaloChild!.written.length).toBe(1);
  zaloClock.advance(59_999);
  expect(zaloChild!.written.length).toBe(1);
  zaloClock.advance(1);
  expect(zaloChild!.written.length).toBe(2);
  await zaloSup.stop();

  // RulSidecarClient inherits ZaloWorkerSupervisor's 60_000 ms default ping interval
  const sidecarClock = new ManualClock();
  let sidecarChild: SyncPongChild | null = null;
  const sidecar = new RulSidecarClient({
    kind: "scraper",
    dataDir: "/tmp/rs-392-ping",
    // RS #414: this test measures the ping cadence; the 45 s idle auto-stop would end the worker before the 60 s ping.
    idleTimeoutMs: 0,
    timers: sidecarClock,
    spawn: () => {
      sidecarChild = new SyncPongChild(4003);
      return sidecarChild;
    },
  });
  sidecar.start();
  expect(sidecar.state).toBe("running");
  expect(sidecarChild!.written.length).toBe(1);
  sidecarClock.advance(59_999);
  expect(sidecarChild!.written.length).toBe(1);
  sidecarClock.advance(1);
  expect(sidecarChild!.written.length).toBe(2);
  await sidecar.stop();
});

// ---- 4. Idle zero-fork/exec gates + 120s backoff + instant wake ----

test("unifiedCampaignScheduler does 0 fork/exec when idle, backs off to 120s, and wakes immediately on event or wakeUnifiedCampaignScheduler()", async () => {
  let active = false;
  let runCount = 0;
  const registeredIntervals: number[] = [];
  let currentTick: (() => void) | null = null;
  let nextHandle = 1;
  const clearedHandles: number[] = [];

  const stop = startUnifiedCampaignScheduler({
    dataDir: () => "/tmp/rs-392-campaign",
    emit: () => undefined,
    callEngine: async () => ({}),
    hasActiveCampaigns: async () => active,
    run: async (): Promise<SchedulerRunOutput> => {
      runCount += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      currentTick = fn;
      registeredIntervals.push(ms);
      return nextHandle++;
    },
    clearIntervalFn: (h) => {
      clearedHandles.push(h as number);
    },
  });

  try {
    expect(registeredIntervals).toEqual([CAMPAIGN_SCHEDULER_INTERVAL_MS]);

    // Idle tick -> 0 fork/exec, backs off to 120_000 ms.
    currentTick!();
    await eventually(async () => registeredIntervals.length === 2);
    expect(runCount).toBe(0);
    expect(registeredIntervals).toEqual([CAMPAIGN_SCHEDULER_INTERVAL_MS, CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS]);
    expect(clearedHandles).toEqual([1]);

    // Another idle tick -> still 0 fork/exec, stays at 120_000 ms.
    currentTick!();
    await new Promise((r) => setTimeout(r, 10));
    expect(runCount).toBe(0);
    expect(registeredIntervals.length).toBe(2);

    // Campaign becomes active + core event fires -> wakes immediately, resets to 10_000 ms, and runs.
    active = true;
    emitCoreEvent(UNIFIED_CAMPAIGN_UPDATED_EVENT, { ok: true, source: "ui" });
    await eventually(async () => runCount === 1);
    expect(registeredIntervals).toEqual([
      CAMPAIGN_SCHEDULER_INTERVAL_MS,
      CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS,
      CAMPAIGN_SCHEDULER_INTERVAL_MS,
    ]);

    // Back to idle -> backs off again, then explicit wakeUnifiedCampaignScheduler() wakes it immediately.
    active = false;
    currentTick!();
    await eventually(async () => registeredIntervals.length === 4);
    expect(registeredIntervals[3]).toBe(CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS);
    expect(runCount).toBe(1);

    active = true;
    wakeUnifiedCampaignScheduler();
    await eventually(async () => runCount === 2);
    expect(registeredIntervals[4]).toBe(CAMPAIGN_SCHEDULER_INTERVAL_MS);
  } finally {
    stop();
    useUnifiedCampaignSchedulerDeps(null);
  }
});

test("realUnifiedCampaignSchedulerDeps().hasActiveCampaigns checks Campaigns.unifiedCampaigns() safely", async () => {
  let rows: unknown[] = [];
  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      if (mod === "Campaigns" && cmd === "unifiedCampaigns") return rows;
      return [];
    },
  });
  setRouteAllForTests(true);
  useUnifiedCampaignSchedulerDeps(null);

  try {
    const check = realUnifiedCampaignSchedulerDeps().hasActiveCampaigns!;
    // 0 campaigns -> false (skips even boot recovery).
    expect(await check()).toBe(false);

    // Non-empty DB with PAUSED campaign -> true once while bootRecoveryPending, false after recovery completes.
    rows = [{ id: 1, status: "PAUSED" }];
    expect(await check()).toBe(true);
    await tickUnifiedCampaignsOnce({
      silent: true,
      deps: {
        dataDir: () => "/tmp/rs-392-boot-rec",
        emit: () => undefined,
        callEngine: async () => ({}),
        hasActiveCampaigns: check,
        run: async () => ({
          code: 0,
          signal: null,
          stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
          stderr: "",
        }),
      },
    });
    expect(await check()).toBe(false);

    // ACTIVE campaign -> true.
    rows = [{ id: 1, status: "PAUSED" }, { id: 2, status: "ACTIVE" }];
    expect(await check()).toBe(true);
  } finally {
    useUnifiedCampaignSchedulerDeps(null);
    registerRulPort(null);
    resetRoute();
  }
});

test("facebookPoller does 0 fork/exec when 0 active Fanpages exist, backs off to 120s, and wakes on account update or wakeFacebookPoller()", async () => {
  let active = false;
  let runCount = 0;
  const registeredIntervals: number[] = [];
  let currentTick: (() => void) | null = null;
  let nextHandle = 1;

  const stop = startFacebookCommentPoller({
    dataDir: () => "/tmp/rs-392-fb",
    emit: () => undefined,
    hasActiveFacebookPages: async () => active,
    run: async (): Promise<PollerRunOutput> => {
      runCount += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      currentTick = fn;
      registeredIntervals.push(ms);
      return nextHandle++;
    },
    clearIntervalFn: () => undefined,
  });

  try {
    expect(registeredIntervals).toEqual([FB_POLLER_INTERVAL_MS]);

    // Idle tick -> 0 fork/exec, backs off to 120_000 ms.
    currentTick!();
    await eventually(async () => registeredIntervals.length === 2);
    expect(runCount).toBe(0);
    expect(registeredIntervals).toEqual([FB_POLLER_INTERVAL_MS, FB_POLLER_IDLE_INTERVAL_MS]);

    // Manual poll (silent: false) still runs immediately even when idle.
    const manual = await pollFacebookCommentsOnce({
      silent: false,
      deps: {
        dataDir: () => "/tmp/rs-392-fb",
        emit: () => undefined,
        hasActiveFacebookPages: async () => false,
        run: async () => {
          runCount += 1;
          return {
            code: 0,
            signal: null,
            stdout: '{"ok":{"pages_polled":0,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
            stderr: "",
          };
        },
      },
    });
    expect(manual.ok).toBe(true);
    expect(runCount).toBe(1);

    // Go idle again, then wake via Facebook account update event.
    currentTick!();
    await eventually(async () => registeredIntervals.at(-1) === FB_POLLER_IDLE_INTERVAL_MS);
    expect(runCount).toBe(1);

    active = true;
    emitCoreEvent(FB_ACCOUNT_UPDATED_EVENT, { pageId: "p-1" });
    await eventually(async () => runCount === 2);
    expect(registeredIntervals.at(-1)).toBe(FB_POLLER_INTERVAL_MS);

    // Go idle again, then wake via wakeFacebookPoller().
    active = false;
    currentTick!();
    await eventually(async () => registeredIntervals.at(-1) === FB_POLLER_IDLE_INTERVAL_MS);
    active = true;
    wakeFacebookPoller();
    await eventually(async () => runCount === 3);
    expect(registeredIntervals.at(-1)).toBe(FB_POLLER_INTERVAL_MS);
  } finally {
    stop();
    useFacebookPollerDeps(null);
  }
});

test("realFacebookPollerDeps().hasActiveFacebookPages uses strict allowlist tokenStatus === 'valid'", async () => {
  let accounts: unknown[] = [];
  resetRoute();
  registerRulPort({
    call: async (mod, cmd) => {
      if (mod === "Facebook" && cmd === "accounts") return accounts;
      return [];
    },
  });
  setRouteAllForTests(true);

  try {
    const check = realFacebookPollerDeps().hasActiveFacebookPages!;
    expect(await check()).toBe(false);

    accounts = [
      { channelAccountId: 1, pageId: "p1", tokenStatus: "expired" },
      { channelAccountId: 2, pageId: "p2", tokenStatus: "revoked" },
      { channelAccountId: 3, pageId: "p3", tokenStatus: "invalid" },
      { channelAccountId: 4, pageId: "p4", tokenStatus: "" },
      { channelAccountId: 5, pageId: "p5" },
    ];
    expect(await check()).toBe(false);

    accounts = [
      { channelAccountId: 3, pageId: "p3", tokenStatus: "invalid" },
      { channelAccountId: 6, pageId: "p6", tokenStatus: "valid" },
    ];
    expect(await check()).toBe(true);
  } finally {
    registerRulPort(null);
    resetRoute();
  }
});

test("wakePending race: wakeFacebookPoller() while idle check is inFlight triggers immediate re-check and never overwrites to 120s", async () => {
  let active = false;
  let runCount = 0;
  let releaseFirstGate: ((v: boolean) => void) | null = null;
  let gateCalls = 0;
  const registeredIntervals: number[] = [];
  let currentTick: (() => void) | null = null;
  let nextHandle = 1;

  const stop = startFacebookCommentPoller({
    dataDir: () => "/tmp/rs-392-fb-race",
    emit: () => undefined,
    hasActiveFacebookPages: () => {
      gateCalls += 1;
      if (gateCalls === 1) {
        return new Promise<boolean>((resolve) => {
          releaseFirstGate = resolve;
        });
      }
      return Promise.resolve(active);
    },
    run: async (): Promise<PollerRunOutput> => {
      runCount += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      currentTick = fn;
      registeredIntervals.push(ms);
      return nextHandle++;
    },
    clearIntervalFn: () => undefined,
  });

  try {
    // Tick 1 starts and blocks inside hasActiveFacebookPages() (inFlight !== null).
    currentTick!();
    expect(gateCalls).toBe(1);
    expect(runCount).toBe(0);

    // User connects a Fanpage while tick 1 is still inFlight -> wakeFacebookPoller() queues wakePending.
    active = true;
    wakeFacebookPoller();
    expect(runCount).toBe(0);

    // Stale tick 1 resolves false -> must NOT back off to 120s and must immediately re-tick and invoke run().
    releaseFirstGate!(false);
    await eventually(async () => runCount === 1);
    expect(gateCalls).toBe(2);
    expect(registeredIntervals).toEqual([FB_POLLER_INTERVAL_MS]);
    expect(registeredIntervals).not.toContain(FB_POLLER_IDLE_INTERVAL_MS);
  } finally {
    stop();
    useFacebookPollerDeps(null);
  }
});

test("wakePending race: wakeUnifiedCampaignScheduler() while idle check is inFlight triggers immediate re-check and never overwrites to 120s", async () => {
  let active = false;
  let runCount = 0;
  let releaseIdleTickGate: ((v: boolean) => void) | null = null;
  let gateCalls = 0;
  const registeredIntervals: number[] = [];
  let currentTick: (() => void) | null = null;
  let nextHandle = 1;

  const stop = startUnifiedCampaignScheduler({
    dataDir: () => "/tmp/rs-392-uc-race",
    emit: () => undefined,
    callEngine: async () => ({}),
    hasActiveCampaigns: () => {
      gateCalls += 1;
      // Call 1 puts scheduler into 120s idle backoff; Call 2 stalls mid-flight while wake() arrives.
      if (gateCalls === 2) {
        return new Promise<boolean>((resolve) => {
          releaseIdleTickGate = resolve;
        });
      }
      return Promise.resolve(active);
    },
    run: async (): Promise<SchedulerRunOutput> => {
      runCount += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      currentTick = fn;
      registeredIntervals.push(ms);
      return nextHandle++;
    },
    clearIntervalFn: () => undefined,
  });

  try {
    // First idle tick backs off from 10s -> 120s.
    currentTick!();
    await eventually(async () => registeredIntervals.at(-1) === CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS);
    expect(runCount).toBe(0);

    // Second tick (at 120s) enters hasActiveCampaigns() and stalls mid-flight.
    currentTick!();
    expect(gateCalls).toBe(2);

    // User starts a campaign mid-flight -> wake() resets interval to 10s and sets wakePending.
    active = true;
    wakeUnifiedCampaignScheduler();
    expect(registeredIntervals.at(-1)).toBe(CAMPAIGN_SCHEDULER_INTERVAL_MS);

    // Stale tick 2 resolves false -> must NOT revert to 120s; immediately re-ticks and runs!
    releaseIdleTickGate!(false);
    await eventually(async () => runCount === 1);
    expect(gateCalls).toBe(3);
    expect(registeredIntervals.at(-1)).toBe(CAMPAIGN_SCHEDULER_INTERVAL_MS);
  } finally {
    stop();
    useUnifiedCampaignSchedulerDeps(null);
  }
});

test("production wake hooks: saveDiscoveredPage() wakes facebookPoller and campaignHandlers writes wake unifiedCampaignScheduler", async () => {
  // 1. netEngine.saveDiscoveredPage -> wakeFacebookPoller()
  let fbActive = false;
  let fbRuns = 0;
  const fbIntervals: number[] = [];
  let fbTick: (() => void) | null = null;
  const stopFb = startFacebookCommentPoller({
    dataDir: () => "/tmp/rs-392-hook-fb",
    emit: () => undefined,
    hasActiveFacebookPages: async () => fbActive,
    run: async () => {
      fbRuns += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      fbTick = fn;
      fbIntervals.push(ms);
      return fbIntervals.length;
    },
    clearIntervalFn: () => undefined,
  });

  useRulSidecarCaller("scraper", async (op) => {
    if (op === "facebook.saveAccount") return { ok: true };
    return {};
  });

  try {
    fbTick!();
    await eventually(async () => fbIntervals.at(-1) === FB_POLLER_IDLE_INTERVAL_MS);
    expect(fbRuns).toBe(0);

    fbActive = true;
    await saveDiscoveredPage({ pageRef: "ref-392", name: "Page 392", avatarUrl: null });
    await eventually(async () => fbRuns === 1);
    expect(fbIntervals.at(-1)).toBe(FB_POLLER_INTERVAL_MS);
  } finally {
    stopFb();
    useFacebookPollerDeps(null);
    resetAllRulSidecarOverrides();
  }

  // 2. campaignsWorker.ts (startUnifiedCampaign, saveUnifiedCampaign, enrollLeadsIntoCampaign) -> wakeUnifiedCampaignScheduler()
  let ucActive = false;
  let ucRuns = 0;
  const ucIntervals: number[] = [];
  let ucTick: (() => void) | null = null;
  const stopUc = startUnifiedCampaignScheduler({
    dataDir: () => "/tmp/rs-392-hook-uc",
    emit: () => undefined,
    callEngine: async () => ({}),
    hasActiveCampaigns: async () => ucActive,
    run: async () => {
      ucRuns += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn, ms) => {
      ucTick = fn;
      ucIntervals.push(ms);
      return ucIntervals.length;
    },
    clearIntervalFn: () => undefined,
  });

  const handlers = campaignHandlers({
    call: async () => 1,
  });

  try {
    for (const invoke of [
      () => handlers["Campaigns.startUnifiedCampaign"]([42]),
      () => handlers["Campaigns.saveUnifiedCampaign"]([{ name: "C1" }, []]),
      () => handlers["Campaigns.enrollLeadsIntoCampaign"]([42, [1, 2]]),
    ]) {
      ucActive = false;
      ucTick!();
      await eventually(async () => ucIntervals.at(-1) === CAMPAIGN_SCHEDULER_IDLE_INTERVAL_MS);
      const before = ucRuns;

      ucActive = true;
      await invoke();
      await eventually(async () => ucRuns === before + 1);
      expect(ucIntervals.at(-1)).toBe(CAMPAIGN_SCHEDULER_INTERVAL_MS);
    }
    expect(ucRuns).toBe(3);
  } finally {
    stopUc();
    useUnifiedCampaignSchedulerDeps(null);
  }
});

// ---- 5. Messenger Sync JSON contract & conversation-invalidated fan-out ----

test("parsePollerOutput parses all 4 messenger_* fields, defaults cleanly for older binaries, and filters/caps conversation IDs at 50", () => {
  // Older binary output (no messenger_* fields) -> defaults to 0 / [].
  const legacy = parsePollerOutput(
    '{"ok":{"pages_polled":1,"posts_scanned":1,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
  );
  expect(legacy).toEqual({
    pages_polled: 1,
    posts_scanned: 1,
    comments_seen: 0,
    matched: 0,
    liked: 0,
    public_replied: 0,
    private_replied: 0,
    skipped: 0,
    failed: 0,
    messenger_pages_synced: 0,
    messenger_conversations_checked: 0,
    messenger_messages_ingested: 0,
    messenger_updated_conversation_ids: [],
  });

  // New binary output with noisy IDs + >50 IDs -> filters to finite positive ints, dedupes, caps at 50.
  const rawIds: unknown[] = [0, -7, 1.5, "12", null, 10, 10, ...Array.from({ length: 65 }, (_, i) => i + 1)];
  const parsed = parsePollerOutput(
    JSON.stringify({
      ok: {
        pages_polled: 2,
        posts_scanned: 3,
        comments_seen: 4,
        matched: 1,
        liked: 1,
        public_replied: 0,
        private_replied: 0,
        skipped: 0,
        failed: 0,
        messenger_pages_synced: 2,
        messenger_conversations_checked: 14,
        messenger_messages_ingested: 5,
        messenger_updated_conversation_ids: rawIds,
      },
    }) + "\n",
  );
  expect(parsed).not.toBeNull();
  expect(parsed!.messenger_pages_synced).toBe(2);
  expect(parsed!.messenger_conversations_checked).toBe(14);
  expect(parsed!.messenger_messages_ingested).toBe(5);
  expect(parsed!.messenger_updated_conversation_ids.length).toBe(50);
  expect(parsed!.messenger_updated_conversation_ids[0]).toBe(10);
  expect(parsed!.messenger_updated_conversation_ids.every((id) => Number.isInteger(id) && id > 0)).toBe(true);
});

test("pollFacebookCommentsOnce emits conversation-invalidated per updated conversationId (or 0 fallback) and FB_POLLER_EVENT on silent messenger ingest", async () => {
  const emitted: Array<{ name: string; payload: unknown }> = [];

  try {
    // Specific updated conversation IDs
    const r1 = await pollFacebookCommentsOnce({
      silent: true,
      deps: {
        dataDir: () => "/tmp/rs-392-msg",
        emit: (name, payload) => emitted.push({ name, payload }),
        run: async () => ({
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            ok: {
              pages_polled: 1,
              posts_scanned: 0,
              comments_seen: 0,
              matched: 0,
              liked: 0,
              public_replied: 0,
              private_replied: 0,
              skipped: 0,
              failed: 0,
              messenger_pages_synced: 1,
              messenger_conversations_checked: 4,
              messenger_messages_ingested: 3,
              messenger_updated_conversation_ids: [101, 202],
            },
          }) + "\n",
          stderr: "",
        }),
      },
    });
    expect(r1.ok).toBe(true);
    expect(emitted).toEqual([
      {
        name: "conversation-invalidated",
        payload: {
          conversationId: 101,
          leadId: null,
          channel: "messenger",
          reason: "messenger_sync",
          messageId: null,
        },
      },
      {
        name: "conversation-invalidated",
        payload: {
          conversationId: 202,
          leadId: null,
          channel: "messenger",
          reason: "messenger_sync",
          messageId: null,
        },
      },
      {
        name: FB_POLLER_EVENT,
        payload: {
          ok: true,
          source: "background",
          stats: {
            pages_polled: 1,
            posts_scanned: 0,
            comments_seen: 0,
            matched: 0,
            liked: 0,
            public_replied: 0,
            private_replied: 0,
            skipped: 0,
            failed: 0,
            messenger_pages_synced: 1,
            messenger_conversations_checked: 4,
            messenger_messages_ingested: 3,
            messenger_updated_conversation_ids: [101, 202],
          },
        },
      },
    ]);

    // Empty updated IDs with messenger_messages_ingested > 0 -> fallback conversationId: 0
    emitted.length = 0;
    const r2 = await pollFacebookCommentsOnce({
      silent: true,
      deps: {
        dataDir: () => "/tmp/rs-392-msg",
        emit: (name, payload) => emitted.push({ name, payload }),
        run: async () => ({
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            ok: {
              pages_polled: 1,
              posts_scanned: 0,
              comments_seen: 0,
              matched: 0,
              liked: 0,
              public_replied: 0,
              private_replied: 0,
              skipped: 0,
              failed: 0,
              messenger_pages_synced: 1,
              messenger_conversations_checked: 2,
              messenger_messages_ingested: 1,
              messenger_updated_conversation_ids: [],
            },
          }) + "\n",
          stderr: "",
        }),
      },
    });
    expect(r2.ok).toBe(true);
    expect(emitted.length).toBe(2);
    expect(emitted[0]).toEqual({
      name: "conversation-invalidated",
      payload: {
        conversationId: 0,
        leadId: null,
        channel: "messenger",
        reason: "messenger_sync",
        messageId: null,
      },
    });
    expect(emitted[1]?.name).toBe(FB_POLLER_EVENT);

    // Zero ingested + zero matched + zero failed in silent mode -> quiet (no events)
    emitted.length = 0;
    const r3 = await pollFacebookCommentsOnce({
      silent: true,
      deps: {
        dataDir: () => "/tmp/rs-392-msg",
        emit: (name, payload) => emitted.push({ name, payload }),
        run: async () => ({
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            ok: {
              pages_polled: 1,
              posts_scanned: 0,
              comments_seen: 0,
              matched: 0,
              liked: 0,
              public_replied: 0,
              private_replied: 0,
              skipped: 0,
              failed: 0,
              messenger_pages_synced: 1,
              messenger_conversations_checked: 2,
              messenger_messages_ingested: 0,
              messenger_updated_conversation_ids: [],
            },
          }) + "\n",
          stderr: "",
        }),
      },
    });
    expect(r3.ok).toBe(true);
    expect(emitted.length).toBe(0);
  } finally {
    useFacebookPollerDeps(null);
  }
});
