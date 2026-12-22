/**
 * RS #536: unit & integration tests for the unified Desktop Daemon client (`app/daemon/`),
 * reactive store (`app/stores/daemon.ts`), `startCore()` / `switchDataDir()` lifecycle,
 * channel control routing (`wa`/`zalo`/`tg`/`daemon`), event aliasing, and legacy override compatibility.
 */
import { expect, test } from "nsh/test";
import {
  DAEMON_ENV,
  DAEMON_FILE,
  DAEMON_PROGRAM,
  DAEMON_SPEC,
  DaemonError,
  DesktopDaemonClient,
  type DesktopDaemonClientOptions,
  type Timers,
  resolveDaemonCommand,
} from "./daemon";
import { EngineClient } from "./engine";
import { configureCoreRuntime, startCore, switchDataDir } from "./stores/core";
import { CoreError } from "./stores/coreError";
import { onLocalEvent } from "./stores/coreEvents";
import {
  callDesktopDaemon,
  desktopDaemonChannels,
  desktopDaemonHttpListening,
  desktopDaemonHttpPort,
  desktopDaemonPermanent,
  desktopDaemonProblem,
  desktopDaemonRestarts,
  desktopDaemonState,
  isDesktopDaemonManaged,
  startDesktopDaemon,
  stopDesktopDaemon,
  useDesktopDaemonCaller,
  useDesktopDaemonFactory,
} from "./stores/daemon";
import {
  engineProblem,
  engineRestarts,
  engineState,
  startEngine,
  stopEngine,
  useEngineFactory,
} from "./stores/engine";
import { engineHandlers } from "./stores/engineBridge";
import { callEngine, useEngineCaller } from "./stores/engineOps";
import { callTelegramWorker, mapTelegramError, useTelegramWorkerCaller } from "./stores/telegramOps";
import {
  telegramWorkerPermanent,
  telegramWorkerState,
  useTelegramWorkerFactory,
} from "./stores/telegramWorker";
import { callZaloWorker, useZaloWorkerCaller } from "./stores/zaloOps";
import {
  recoverZaloWorkerOnScreenOpen,
  zaloWorkerPermanent,
  zaloWorkerState,
  useZaloWorkerFactory,
} from "./stores/zaloWorker";
import { TELEGRAM_WORKER_MISSING_VI, TELEGRAM_WORKER_UNAVAILABLE_VI } from "./telegram/locate";
import type { ChildExit, ChildLike } from "./worker/client";
import { WorkerError } from "./worker/errors";
import { ZaloWorkerClient } from "./zalo";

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

interface DaemonWireReq {
  id: number;
  target: string;
  op: string;
  args: Record<string, unknown>;
}

class FakeDaemonChild implements ChildLike {
  readonly requests: DaemonWireReq[] = [];
  readonly pings: string[] = [];
  quotaFull = false;
  silentPings = false;
  ended = false;
  killed = false;
  private h = new Map<string, ((p: never) => void)[]>();

  constructor(
    readonly pid: number,
    readonly command: string,
    readonly args: string[],
    private readonly autoReply?: (req: DaemonWireReq) => { ok?: unknown; err?: unknown } | null,
  ) {}

  write(data: string): void {
    if (this.quotaFull && !data.includes('"ping"')) {
      throw Object.assign(new Error("stdin quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
    }
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) {
      this.pings.push(m[1]!);
      if (!this.silentPings) {
        this.out(`{"id":"${m[1]}","ok":"pong"}`);
      }
      return;
    }
    const req = JSON.parse(data) as DaemonWireReq;
    this.requests.push(req);
    const auto = this.autoReply?.(req);
    if (auto !== undefined && auto !== null) {
      if ("err" in auto) this.out(JSON.stringify({ id: req.id, err: auto.err }));
      else this.out(JSON.stringify({ id: req.id, ok: auto.ok }));
    }
  }

  end(): void {
    this.ended = true;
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

// =============================================================================
// 1. resolveDaemonCommand
// =============================================================================

test("resolveDaemonCommand enforces absolute paths, honors env override, and defaults to /opt/rsale/rsale-daemon on Linux", () => {
  expect(DAEMON_FILE).toBe("rsale-daemon");
  expect(DAEMON_PROGRAM).toBe("/opt/rsale/rsale-daemon");
  expect(DAEMON_ENV).toBe("RUSTSALE_DAEMON_BIN");
  expect(DAEMON_SPEC).toEqual({
    fileName: "rsale-daemon",
    program: "/opt/rsale/rsale-daemon",
    envVar: "RUSTSALE_DAEMON_BIN",
  });

  // Default Linux path
  expect(resolveDaemonCommand(undefined, "linux")).toBe("/opt/rsale/rsale-daemon");
  // Explicit absolute command wins over env
  expect(resolveDaemonCommand("/tmp/bin/rsale-daemon", "linux", { RUSTSALE_DAEMON_BIN: "/opt/other/rsale-daemon" })).toBe(
    "/tmp/bin/rsale-daemon",
  );
  // Env override when command omitted
  expect(resolveDaemonCommand(undefined, "linux", { RUSTSALE_DAEMON_BIN: " /tmp/dev/rsale-daemon " })).toBe(
    "/tmp/dev/rsale-daemon",
  );
  // Blank env falls back to default
  expect(resolveDaemonCommand(undefined, "linux", { RUSTSALE_DAEMON_BIN: "   " })).toBe("/opt/rsale/rsale-daemon");

  // Rejects bare / relative commands
  for (const bad of ["rsale-daemon", "./rsale-daemon", "../rsale-daemon", "bin/rsale-daemon"]) {
    expect(() => resolveDaemonCommand(bad, "linux")).toThrow(DaemonError);
    expect(() => resolveDaemonCommand(bad, "linux")).toThrow("not an absolute path");
    expect(() => resolveDaemonCommand(undefined, "linux", { RUSTSALE_DAEMON_BIN: bad })).toThrow("not an absolute path");
  }

  // Non-Linux without explicit command fails closed
  expect(() => resolveDaemonCommand(undefined, "darwin")).toThrow("no packaged rsale-daemon");
});

// =============================================================================
// 2. DesktopDaemonClient wire contract, ping/pong, callTarget, events & aliases
// =============================================================================

test("DesktopDaemonClient spawns with --desktop --data-dir (+ optional --port), answers ping/pong, and multiplexes callTarget", async () => {
  const clock = new Clock();
  const kids: FakeDaemonChild[] = [];
  const client = new DesktopDaemonClient({
    dataDir: "/tmp/rs-536-data",
    port: 18787,
    timers: clock,
    spawn: (cmd, args) => {
      const c = new FakeDaemonChild(1001 + kids.length, cmd, args);
      kids.push(c);
      return c;
    },
  });

  client.start();
  expect(client.state).toBe("running");
  expect(client.pid).toBe(1001);
  expect(kids[0]?.command).toBe("/opt/rsale/rsale-daemon");
  expect(kids[0]?.args).toEqual(["--desktop", "--data-dir", "/tmp/rs-536-data", "--port", "18787"]);
  expect(kids[0]?.pings).toEqual(["sup-1"]);

  // Default (no port) omits --port
  const kidsNoPort: FakeDaemonChild[] = [];
  const clientNoPort = new DesktopDaemonClient({
    dataDir: "/tmp/rs-536-default-port",
    timers: clock,
    spawn: (cmd, args) => {
      const c = new FakeDaemonChild(1100, cmd, args);
      kidsNoPort.push(c);
      return c;
    },
  });
  clientNoPort.start();
  expect(kidsNoPort[0]?.args).toEqual(["--desktop", "--data-dir", "/tmp/rs-536-default-port"]);
  await clientNoPort.stop();

  // Out-of-order targeted RPC calls across wa, zalo, tg, daemon
  const pWa = client.callTarget("wa", "conversationNetwork.startWhatsappQr", { attemptId: "a1" });
  const pZalo = client.callTarget("zalo", "zalo.verifySession", { imei: "imei-1" });
  const pTg = client.callTarget("tg", "conversationNetwork.startTelegramQr");
  const pDaemon = client.callTarget("daemon", "daemon.info");

  expect(kids[0]?.requests).toEqual([
    { id: 1, target: "wa", op: "conversationNetwork.startWhatsappQr", args: { attemptId: "a1" } },
    { id: 2, target: "zalo", op: "zalo.verifySession", args: { imei: "imei-1" } },
    { id: 3, target: "tg", op: "conversationNetwork.startTelegramQr", args: {} },
    { id: 4, target: "daemon", op: "daemon.info", args: {} },
  ]);

  kids[0]?.out(JSON.stringify({ id: 4, ok: { mode: "primary", httpPort: 18787, httpListening: true, pid: 1001, channels: { wa: "running", zalo: "running", tg: "stopped" } } }));
  kids[0]?.out(JSON.stringify({ id: 2, ok: { valid: true } }));
  kids[0]?.out(JSON.stringify({ id: 3, err: { code: -105, message: "rsale-tg-worker missing (ENOENT)" } }));
  kids[0]?.out(JSON.stringify({ id: 1, ok: { started: true } }));

  expect(await pDaemon).toEqual({
    mode: "primary",
    httpPort: 18787,
    httpListening: true,
    pid: 1001,
    channels: { wa: "running", zalo: "running", tg: "stopped" },
  });
  expect(await pZalo).toEqual({ valid: true });
  expect(await pWa).toEqual({ started: true });

  let tgErr: unknown = null;
  try {
    await pTg;
  } catch (e) {
    tgErr = e;
  }
  expect(tgErr instanceof WorkerError).toBe(true);
  expect((tgErr as WorkerError).code).toBe(-105);

  await client.stop();
  expect(client.state).toBe("stopped");
});

test("DesktopDaemonClient forwards unsolicited events with Zalo canonical aliases and payload normalization", async () => {
  const clock = new Clock();
  const heard: Array<[string, unknown]> = [];
  const stopSub = onLocalEvent((name, payload) => heard.push([name, payload]));
  const channelUpdates: unknown[] = [];
  let child: FakeDaemonChild | null = null;

  const client = new DesktopDaemonClient({
    dataDir: "/tmp/rs-536-events",
    timers: clock,
    onChannelState: (st) => channelUpdates.push(st),
    spawn: (cmd, args) => {
      child = new FakeDaemonChild(1200, cmd, args);
      return child;
    },
  });

  try {
    client.start();
    child!.out('{"event":"zalo-qr-generated","data":{"qrPath":"/tmp/rs-536-events/qr-spool/z1.png"}}');
    child!.out('{"event":"zalo-qr-scanned","data":{"displayName":"Minh"}}');
    child!.out('{"event":"zalo-qr-confirmed","data":{"accountKey":"imei-9"}}');
    child!.out('{"event":"conversation-delta","data":{"conversationId":42,"messageId":99}}');
    child!.out('{"event":"conversations-changed","data":{"conversationId":42,"reason":"message"}}');
    child!.out('{"event":"whatsapp-qr-code","data":{"qr":"wa-qr"}}');
    child!.out('{"event":"telegram-qr-code","data":{"token":"tg-qr"}}');
    child!.out('{"event":"daemon-channel-state","data":{"wa":"running","zalo":"running","tg":"stopped","httpPort":8787,"httpListening":true}}');

    expect(heard.map(([n]) => n)).toEqual([
      "zalo-qr-generated",
      "zalo-qr-code",
      "zalo-qr-scanned",
      "zalo-qr-confirmed",
      "zalo-qr-success",
      "conversation-delta",
      "conversation-message-delta",
      "conversations-changed",
      "conversation-invalidated",
      "whatsapp-qr-code",
      "telegram-qr-code",
      "daemon-channel-state",
    ]);
    expect(heard[1]?.[1]).toEqual({
      qrPath: "/tmp/rs-536-events/qr-spool/z1.png",
      qr_path: "/tmp/rs-536-events/qr-spool/z1.png",
    });
    expect(heard[2]?.[1]).toEqual({ displayName: "Minh", display_name: "Minh" });
    expect(channelUpdates).toEqual([
      { wa: "running", zalo: "running", tg: "stopped", httpPort: 8787, httpListening: true },
    ]);
  } finally {
    stopSub();
    await client.stop();
  }
});

// =============================================================================
// 3. Reactive store sync (`daemon-channel-state` -> channel stores) & -105 TG mapping
// =============================================================================

test("daemon-channel-state and fatal exit sync engineState, zaloWorkerState, telegramWorkerState, and permanent flags", async () => {
  const clock = new Clock();
  const kids: FakeDaemonChild[] = [];

  useDesktopDaemonFactory(
    (opts: DesktopDaemonClientOptions) =>
      new DesktopDaemonClient({
        ...opts,
        timers: clock,
        backoffMs: [100],
        maxRestarts: 1,
        spawn: (cmd, args) => {
          const c = new FakeDaemonChild(1300 + kids.length, cmd, args);
          kids.push(c);
          return c;
        },
      }),
  );

  try {
    expect(isDesktopDaemonManaged()).toBe(true);
    startDesktopDaemon({ dataDir: "/tmp/rs-536-sync" });
    expect(desktopDaemonState()).toBe("running");

    kids[0]!.out(
      JSON.stringify({
        event: "daemon-channel-state",
        data: { wa: "running", zalo: "running", tg: "stopped", httpPort: 8787, httpListening: true },
      }),
    );
    expect(desktopDaemonHttpPort()).toBe(8787);
    expect(desktopDaemonHttpListening()).toBe(true);
    expect(desktopDaemonChannels()).toEqual({ wa: "running", zalo: "running", tg: "stopped" });
    expect(engineState()).toBe("running");
    expect(zaloWorkerState()).toBe("running");
    expect(telegramWorkerState()).toBe("stopped");

    // Partial channel update -> tg becomes dead while wa/zalo keep running
    kids[0]!.out(
      JSON.stringify({
        event: "daemon-channel-state",
        data: { wa: "running", zalo: "running", tg: "dead", httpPort: 8787, httpListening: true },
      }),
    );
    expect(telegramWorkerState()).toBe("dead");
    expect(zaloWorkerState()).toBe("running");
    expect(engineState()).toBe("running");

    // Transient exit -> backoff + restart count synced
    kids[0]!.exit({ code: 1, signal: null });
    expect(desktopDaemonState()).toBe("backoff");
    expect(desktopDaemonRestarts()).toBe(1);
    expect(engineState()).toBe("backoff");
    expect(engineRestarts()).toBe(1);
    expect(zaloWorkerState()).toBe("backoff");
    expect(telegramWorkerState()).toBe("backoff");

    // Restart succeeds
    clock.advance(100);
    expect(desktopDaemonState()).toBe("running");
    expect(kids.length).toBe(2);

    // Fatal exit 64 -> permanently dead across daemon and synced channel stores
    kids[1]!.exit({ code: 64, signal: null });
    expect(desktopDaemonState()).toBe("dead");
    expect(desktopDaemonPermanent()).toBe(true);
    expect(desktopDaemonProblem() ?? "").toContain("fatal code 64");
    expect(engineState()).toBe("dead");
    expect(zaloWorkerState()).toBe("dead");
    expect(zaloWorkerPermanent()).toBe(true);
    expect(telegramWorkerState()).toBe("dead");
    expect(telegramWorkerPermanent()).toBe(true);

    await stopDesktopDaemon();
    expect(desktopDaemonState()).toBe("stopped");
    expect(desktopDaemonHttpListening()).toBe(false);
    expect(desktopDaemonHttpPort()).toBeNull();
    expect(engineState()).toBe("stopped");
    expect(zaloWorkerState()).toBe("stopped");
    expect(telegramWorkerState()).toBe("stopped");
  } finally {
    await stopDesktopDaemon();
    useDesktopDaemonFactory(null);
  }
});

test("error -105 from rsale-daemon target 'tg' distinguishes missing binary (ENOENT) vs transient unavailable via mapTelegramError and engineHandlers", async () => {
  const seenTargets: Array<{ target: string; op: string }> = [];
  useDesktopDaemonCaller(async (target, op) => {
    seenTargets.push({ target, op });
    throw new WorkerError(-105, "rsale-tg-worker is missing (ENOENT)", true);
  });

  try {
    // Direct mapTelegramError check: missing binary text -> TELEGRAM_WORKER_MISSING_VI
    const mappedMissing = mapTelegramError(new WorkerError(-105, "rsale-tg-worker is missing (ENOENT)", true));
    expect(mappedMissing instanceof CoreError).toBe(true);
    expect((mappedMissing as CoreError).code).toBe("unavailable");
    expect((mappedMissing as CoreError).message).toBe(TELEGRAM_WORKER_MISSING_VI);
    expect((mappedMissing as { userMessage?: unknown }).userMessage).toBe(true);

    // Direct mapTelegramError check: transient channel unavailability -> TELEGRAM_WORKER_UNAVAILABLE_VI
    const mappedUnavail = mapTelegramError(new WorkerError(-105, "channel worker unavailable", true));
    expect(mappedUnavail instanceof CoreError).toBe(true);
    expect((mappedUnavail as CoreError).code).toBe("unavailable");
    expect((mappedUnavail as CoreError).message).toBe(TELEGRAM_WORKER_UNAVAILABLE_VI);
    expect((mappedUnavail as { userMessage?: unknown }).userMessage).toBe(true);

    // Full path through engineHandlers -> callTelegramWorker -> callDesktopDaemon("tg", ...) -> mapTelegramError
    const handlers = engineHandlers();
    let caught: unknown = null;
    try {
      await handlers["ConversationNetwork.startTelegramQr"]!([{ attemptId: "tg-105" }]);
    } catch (e) {
      caught = e;
    }
    expect(seenTargets).toEqual([{ target: "tg", op: "conversationNetwork.startTelegramQr" }]);
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("unavailable");
    expect((caught as CoreError).message).toBe(TELEGRAM_WORKER_MISSING_VI);
    expect((caught as { userMessage?: unknown }).userMessage).toBe(true);
  } finally {
    useDesktopDaemonCaller(null);
  }
});

// =============================================================================
// 4. startCore() production mode, switchDataDir(), stopEngine()/startEngine(), recoverZaloWorkerOnScreenOpen()
// =============================================================================

test("startCore() in daemon mode spawns rsale-daemon once AFTER connectWorker and never spawns individual channel workers; switchDataDir stops it cleanly", async () => {
  const order: string[] = [];
  const daemonChildren: FakeDaemonChild[] = [];

  useDesktopDaemonFactory(
    (opts: DesktopDaemonClientOptions) =>
      new DesktopDaemonClient({
        ...opts,
        spawn: (cmd, args) => {
          order.push(`daemon:spawn:${args[2] ?? ""}`);
          const c = new FakeDaemonChild(1400 + daemonChildren.length, cmd, args);
          daemonChildren.push(c);
          return c;
        },
      }),
  );

  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-536-boot-a",
    isWorkerEnabled: () => true,
    connectWorker: async () => {
      order.push("connectWorker:start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("connectWorker:end");
      return { keys: [], notes: [] };
    },
    disconnectWorker: async () => {
      order.push("disconnectWorker");
    },
    stopRulSidecars: async () => undefined,
  });

  try {
    await startCore();
    expect(order).toEqual([
      "connectWorker:start",
      "connectWorker:end",
      "daemon:spawn:/tmp/rs-536-boot-a",
    ]);
    expect(daemonChildren.length).toBe(1);
    expect(daemonChildren[0]?.args).toEqual(["--desktop", "--data-dir", "/tmp/rs-536-boot-a"]);
    expect(desktopDaemonState()).toBe("running");
    expect(engineState()).toBe("stopped");
    expect(zaloWorkerState()).toBe("stopped");
    expect(telegramWorkerState()).toBe("stopped");

    // switchDataDir stops the old daemon cleanly and subsequent startCore spawns against the new dir
    await switchDataDir("/tmp/rs-536-boot-b");
    expect(daemonChildren[0]?.ended).toBe(true);
    expect(desktopDaemonState()).toBe("stopped");

    await startCore();
    expect(daemonChildren.length).toBe(2);
    expect(daemonChildren[1]?.args).toEqual(["--desktop", "--data-dir", "/tmp/rs-536-boot-b"]);
    expect(desktopDaemonState()).toBe("running");
  } finally {
    await switchDataDir(null);
    configureCoreRuntime(null);
    useDesktopDaemonFactory(null);
  }
});

test("startCore() with explicit startDaemon / stopDaemon deps skips legacy channel workers", async () => {
  const daemonStarts: string[] = [];
  let daemonStops = 0;
  let waStarts = 0;
  let zaloStarts = 0;
  let tgStarts = 0;

  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-536-dep-daemon",
    isWorkerEnabled: () => true,
    connectWorker: async () => ({ keys: [], notes: [] }),
    disconnectWorker: async () => undefined,
    startDaemon: (opts) => {
      daemonStarts.push(opts?.dataDir ?? "");
    },
    stopDaemon: async () => {
      daemonStops += 1;
    },
    startEngine: () => {
      waStarts += 1;
    },
    startZaloWorker: () => {
      zaloStarts += 1;
    },
    startTelegramWorker: () => {
      tgStarts += 1;
    },
    stopEngine: async () => undefined,
    stopZaloWorker: async () => undefined,
    stopTelegramWorker: async () => undefined,
    stopRulSidecars: async () => undefined,
  });

  try {
    await startCore();
    expect(daemonStarts).toEqual(["/tmp/rs-536-dep-daemon"]);
    expect(waStarts).toBe(0);
    expect(zaloStarts).toBe(0);
    expect(tgStarts).toBe(0);

    await switchDataDir("/tmp/rs-536-dep-daemon-2");
    expect(daemonStops).toBe(1);
  } finally {
    configureCoreRuntime(null);
  }
});

test("stopEngine(), startEngine(), and recoverZaloWorkerOnScreenOpen() route through daemon control ops while keeping daemon/Zalo/:8787 alive", async () => {
  const kids: FakeDaemonChild[] = [];
  const controlOps: Array<{ target: string; op: string; args: Record<string, unknown> }> = [];

  useDesktopDaemonFactory(
    (opts: DesktopDaemonClientOptions) =>
      new DesktopDaemonClient({
        ...opts,
        spawn: (cmd, args) => {
          const c = new FakeDaemonChild(1500 + kids.length, cmd, args, (req) => {
            if (req.target === "daemon") {
              controlOps.push({ target: req.target, op: req.op, args: req.args });
              if (req.op === "daemon.stopChannel") return { ok: { channel: req.args.channel, state: "stopped" } };
              if (req.op === "daemon.startChannel") return { ok: { channel: req.args.channel, state: "running" } };
            }
            return { ok: { echoed: req.op } };
          });
          kids.push(c);
          return c;
        },
      }),
  );

  try {
    startDesktopDaemon({ dataDir: "/tmp/rs-536-ctrl" });
    kids[0]!.out(
      JSON.stringify({
        event: "daemon-channel-state",
        data: { wa: "running", zalo: "running", tg: "stopped", httpPort: 8787, httpListening: true },
      }),
    );
    expect(engineState()).toBe("running");
    expect(zaloWorkerState()).toBe("running");

    // stopEngine stops ONLY the wa channel; daemon, Zalo, and :8787 remain running!
    await stopEngine();
    expect(engineState()).toBe("stopped");
    expect(desktopDaemonState()).toBe("running");
    expect(zaloWorkerState()).toBe("running");
    expect(desktopDaemonHttpListening()).toBe(true);
    expect(desktopDaemonHttpPort()).toBe(8787);
    expect(controlOps).toEqual([{ target: "daemon", op: "daemon.stopChannel", args: { channel: "wa" } }]);

    // startEngine calls daemon.startChannel { channel: "wa" }
    startEngine();
    await flushMicrotasks();
    expect(engineState()).toBe("running");
    expect(engineProblem()).toBeNull();
    expect(controlOps[1]).toEqual({ target: "daemon", op: "daemon.startChannel", args: { channel: "wa" } });

    // Channel RPC forwarding through callEngine/callZaloWorker/callTelegramWorker
    expect(await callEngine("wa.status")).toEqual({ echoed: "wa.status" });
    expect(await callZaloWorker("zalo.status")).toEqual({ echoed: "zalo.status" });
    expect(await callTelegramWorker("tg.status")).toEqual({ echoed: "tg.status" });
    const nonDaemonReqs = kids[0]!.requests.filter((r) => r.target !== "daemon");
    expect(nonDaemonReqs.map((r) => `${r.target}:${r.op}`)).toEqual(["wa:wa.status", "zalo:zalo.status", "tg:tg.status"]);

    // recoverZaloWorkerOnScreenOpen nudges daemon AND restarts zalo channel if stopped/dead
    kids[0]!.out(
      JSON.stringify({
        event: "daemon-channel-state",
        data: { wa: "running", zalo: "stopped", tg: "stopped", httpPort: 8787, httpListening: true },
      }),
    );
    expect(zaloWorkerState()).toBe("stopped");
    const pingsBefore = kids[0]!.pings.length;
    const did = recoverZaloWorkerOnScreenOpen();
    expect(did).toBe(true);
    expect(kids[0]!.pings.length).toBeGreaterThan(pingsBefore);
    await flushMicrotasks();
    expect(controlOps[2]).toEqual({ target: "daemon", op: "daemon.startChannel", args: { channel: "zalo" } });
    expect(zaloWorkerState()).toBe("running");
  } finally {
    await stopDesktopDaemon();
    useDesktopDaemonFactory(null);
  }
});

// =============================================================================
// 5. Legacy test overrides keep 100% priority over desktop daemon
// =============================================================================

test("legacy overrides (useEngineCaller, useZaloWorkerCaller, useTelegramWorkerCaller, per-channel factories, configureCoreRuntime) keep 100% priority", async () => {
  const daemonCalls: string[] = [];
  useDesktopDaemonCaller(async (target, op) => {
    daemonCalls.push(`${target}:${op}`);
    return { via: "daemon" };
  });

  useEngineCaller(async (op) => ({ via: "engine-override", op }));
  useZaloWorkerCaller(async (op) => ({ via: "zalo-override", op }));
  useTelegramWorkerCaller(async (op) => ({ via: "tg-override", op }));

  try {
    expect(await callEngine("wa.ping")).toEqual({ via: "engine-override", op: "wa.ping" });
    expect(await callZaloWorker("zalo.ping")).toEqual({ via: "zalo-override", op: "zalo.ping" });
    expect(await callTelegramWorker("tg.ping")).toEqual({ via: "tg-override", op: "tg.ping" });
    expect(daemonCalls).toEqual([]);

    // Removing caller overrides falls straight back to desktop daemon
    useEngineCaller(null);
    useZaloWorkerCaller(null);
    useTelegramWorkerCaller(null);
    expect(await callEngine("wa.ping")).toEqual({ via: "daemon" });
    expect(await callZaloWorker("zalo.ping")).toEqual({ via: "daemon" });
    expect(await callTelegramWorker("tg.ping")).toEqual({ via: "daemon" });
    expect(daemonCalls).toEqual(["wa:wa.ping", "zalo:zalo.ping", "tg:tg.ping"]);

    // Direct factory overrides also beat desktop daemon
    useEngineFactory(
      (opts) =>
        new EngineClient({
          ...opts,
          command: "/opt/rsale/rsale-wa-worker",
          spawn: (cmd, args) => new FakeDaemonChild(1600, cmd, args, () => ({ ok: { via: "wa-factory" } })),
        }),
    );
    useZaloWorkerFactory(
      (opts) =>
        new ZaloWorkerClient({
          ...opts,
          spawn: (cmd, args) => new FakeDaemonChild(1601, cmd, args, () => ({ ok: { via: "zalo-factory" } })),
        }),
    );
    useTelegramWorkerFactory(
      (opts) =>
        new ZaloWorkerClient({
          ...opts,
          spawn: (cmd, args) => new FakeDaemonChild(1602, cmd, args, () => ({ ok: { via: "tg-factory" } })),
        }),
    );
    startEngine({ dataDir: "/tmp/rs-536-legacy" });
    expect(await callEngine("wa.direct")).toEqual({ via: "wa-factory" });
    expect(await callDesktopDaemon("daemon", "daemon.info")).toEqual({ via: "daemon" });
    expect(daemonCalls).toEqual(["wa:wa.ping", "zalo:zalo.ping", "tg:tg.ping", "daemon:daemon.info"]);
  } finally {
    await stopEngine();
    useEngineCaller(null);
    useZaloWorkerCaller(null);
    useTelegramWorkerCaller(null);
    useEngineFactory(null);
    useZaloWorkerFactory(null);
    useTelegramWorkerFactory(null);
    useDesktopDaemonCaller(null);
  }
});

// =============================================================================
// 6. RS #553: Long-RPC ping deferral (never kill daemon during valid 180s download,
//    while still detecting genuine idle or post-deadline stalls)
// =============================================================================

test("RS #553: DesktopDaemonClient defers watchdog pings while a 180s long RPC is in-flight past 75s, then resumes normal pinging", async () => {
  const clock = new Clock();
  const events: string[] = [];
  let child: FakeDaemonChild | null = null;

  const client = new DesktopDaemonClient({
    dataDir: "/tmp/rs-553-long-rpc",
    timers: clock,
    pingIntervalMs: 60_000,
    pingTimeoutMs: 15_000,
    onEvent: (e) => events.push(e.type),
    spawn: (cmd, args) => {
      child = new FakeDaemonChild(2553, cmd, args);
      return child;
    },
  });

  try {
    client.start();
    expect(client.state).toBe("running");
    expect(child!.pings).toEqual(["sup-1"]);

    // Simulate rsale-daemon blocked waiting on rsale-tg-worker for a 180s download (cannot answer pings meanwhile)
    child!.silentPings = true;
    const downloadPromise = client.callTarget("tg", "telegram.downloadMedia", { attachmentId: 99 }, { timeoutMs: 180_000 });

    // Advance well past pingIntervalMs (60s) + pingTimeoutMs (15s) = 75s -> up to 130s!
    clock.advance(130_000);
    expect(child!.killed).toBe(false);
    expect(client.state).toBe("running");
    expect(events).not.toContain("stall");
    expect(child!.pings).toEqual(["sup-1"]); // ping was deferred instead of sent & timed out

    // Even a screen nudge during an active long RPC must not send a ping that would kill the daemon
    expect(client.nudge()).toBe(false);
    clock.advance(20_000); // t = 150s (30s left on 180s deadline)
    expect(child!.killed).toBe(false);
    expect(events).not.toContain("stall");

    // Download completes at t = 150s
    child!.silentPings = false;
    child!.out(JSON.stringify({ id: 1, ok: { localPath: "/tmp/rs-553-long-rpc/attachments-spool/tg_att_99.mp4" } }));
    expect(await downloadPromise).toEqual({ localPath: "/tmp/rs-553-long-rpc/attachments-spool/tg_att_99.mp4" });

    // Once idle again, a genuine stall MUST still be detected and killed at 60s + 15s = 75s
    child!.silentPings = true;
    clock.advance(60_000);
    expect(child!.pings.length).toBe(2);
    expect(child!.killed).toBe(false);
    clock.advance(15_000);
    expect(events).toContain("stall");
    expect(child!.killed).toBe(true);
  } finally {
    await client.stop();
  }
});

test("RS #553: DesktopDaemonClient still kills daemon when a 180s long RPC genuinely hangs past its deadline, and defers an already-in-flight ping", async () => {
  const clock = new Clock();
  const events: string[] = [];
  const kids: FakeDaemonChild[] = [];

  const client = new DesktopDaemonClient({
    dataDir: "/tmp/rs-553-long-hang",
    timers: clock,
    pingIntervalMs: 60_000,
    pingTimeoutMs: 15_000,
    maxRestarts: 0,
    autoRecover: false,
    onEvent: (e) => events.push(e.type),
    spawn: (cmd, args) => {
      const c = new FakeDaemonChild(2600 + kids.length, cmd, args);
      kids.push(c);
      return c;
    },
  });

  try {
    client.start();
    const child = kids[0]!;
    child.silentPings = true;

    // Ping fires at t=60s while idle; at t=65s (before pingTimeoutMs=15s expires) a 180s RPC starts
    clock.advance(60_000);
    expect(child.pings).toEqual(["sup-1", "sup-2"]);
    clock.advance(5_000);
    const hangingRpc = client.callTarget("tg", "telegram.downloadMedia", { attachmentId: 100 }, { timeoutMs: 180_000 });

    // At t=75s (15s after sup-2), the ping timeout sees the active 180s RPC (deadline t=245s) and defers instead of killing!
    clock.advance(15_000);
    expect(child.killed).toBe(false);
    expect(events).not.toContain("stall");

    // Advance to t=244s (1s before the 180s RPC expires): still alive!
    clock.advance(164_000);
    expect(child.killed).toBe(false);

    // At t=245s (deadline reached), the RPC rejects with TIMEOUT and the watchdog catches the stall and kills the hung daemon
    clock.advance(1_000);
    await expect(hangingRpc).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(events).toContain("stall");
    expect(child.killed).toBe(true);
  } finally {
    await client.stop();
  }
});
