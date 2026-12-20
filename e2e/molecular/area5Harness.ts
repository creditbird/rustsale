/**
 * RS-V4 #335 — Sandboxed real-binary harness for Area 5 (`Hội thoại`: `ConversationScreen` + 12 subcomponents/modals).
 *
 * Drives the REAL installed `/opt/rsale/rsale-rul-worker` and `/opt/rsale/rsale-engine` through
 * the production `connectWorker` (`workerWire.ts` with `routeAll = false`, `convWorker`, `networkWorker`,
 * `quickWorker`, `crmWorker`, `engineBridge`, `mediaBridge`, `mediaSpool`).
 *
 * Hard isolation guarantees:
 * 1. `assertArea5Sandbox` refuses any directory outside `/tmp/rs-mol-alice-*` (never `~/.local/share/rsale`
 *    or `~/.config/autostart`).
 * 2. Every spawn of `rsale-engine` passes explicit `--secret-store file --secrets-dir <dir>/secrets --data-dir <dir>`
 *    with `DBUS_SESSION_BUS_ADDRESS` stripped from `env`, guaranteeing the owner's OS keyring is never read or written.
 */
import { mock } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EngineClient } from "../../app/engine/client";
import { ENGINE_PROGRAM } from "../../app/engine/locate";
import { type ChildLike, type SpawnFn } from "../../app/worker/client";
import { WORKER_PROGRAM } from "../../app/worker/locate";
import { WorkerPool } from "../../app/worker/pool";
import { ZaloWorkerClient } from "../../app/zalo/client";
import { ZALO_WORKER_PROGRAM } from "../../app/zalo/locate";

export const AREA5_SANDBOX_PREFIX = "/tmp/rs-mol-alice-";

export interface PickedStub {
  name: string;
  bytes: Uint8Array;
  status?: string;
}

export interface NshStubControl {
  pickedFiles: PickedStub[];
  clipboardImageUrl: string | null;
  copiedTexts: string[];
}

export function assertArea5Sandbox(dir: string): void {
  if (
    !dir.startsWith(AREA5_SANDBOX_PREFIX) ||
    dir.includes("..") ||
    dir.includes("rustsale-v4") ||
    dir.includes("com.rustsale") ||
    dir.includes("com.rsale") ||
    dir.includes("/rsale/") ||
    dir.endsWith("/rsale")
  ) {
    throw new Error(
      `Area 5 molecular harness refuses ${dir}: only ${AREA5_SANDBOX_PREFIX}* is allowed, never real user data`,
    );
  }
}

export async function area5BinariesExist(): Promise<boolean> {
  return (await Bun.file(WORKER_PROGRAM).exists()) && (await Bun.file(ENGINE_PROGRAM).exists());
}

export async function resolveArea5ZaloWorkerBin(): Promise<string | null> {
  const fromEnv = (process.env.RUSTSALE_ZALO_WORKER_BIN ?? "").trim();
  if (fromEnv && (await Bun.file(fromEnv).exists())) return fromEnv;
  if (await Bun.file(ZALO_WORKER_PROGRAM).exists()) return ZALO_WORKER_PROGRAM;
  return null;
}

function installNshRuntimeShim(ctrl: NshStubControl): void {
  mock.module("nsh", () => ({
    signal: <T>(initial: T) => {
      let value = initial;
      const cell = (() => value) as (() => T) & { set(next: T): void };
      cell.set = (next: T) => {
        value = next;
      };
      return cell;
    },
    computed: <T>(fn: () => T) => fn,
    effect: () => undefined,
    cleanup: () => undefined,
    Clipboard: {
      readImage: async () => (ctrl.clipboardImageUrl === null ? null : { url: ctrl.clipboardImageUrl }),
      writeText: async (text: string) => {
        ctrl.copiedTexts.push(text);
      },
    },
    Picker: {
      pickFiles: async () =>
        ctrl.pickedFiles.map((f) => ({
          name: f.name,
          size: f.bytes.length,
          status: f.status ?? "read",
          file: { bytes: async () => f.bytes },
        })),
    },
    Notifications: {
      requestPermission: async () => "granted",
      show: async () => true,
    },
  }));
  mock.module("nsh/desktop", () => ({
    Application: {
      launchAtLogin: async () => false,
      setLaunchAtLogin: async () => undefined,
    },
  }));
  mock.module("nsh/updater", () => ({
    Updater: {},
  }));
}

export function bunArea5Spawn(cwd: string): SpawnFn {
  assertArea5Sandbox(cwd);
  const secretsDir = join(cwd, "secrets");
  mkdirSync(secretsDir, { recursive: true });

  return (command, rawArgs) => {
    const isEngine = command === ENGINE_PROGRAM || command.endsWith("/rsale-engine");
    const args =
      isEngine && !rawArgs.includes("--secret-store")
        ? ["--secret-store", "file", "--secrets-dir", secretsDir, ...rawArgs]
        : [...rawArgs];

    // Strip DBUS_SESSION_BUS_ADDRESS and pin HOME / XDG_* / RUSTSALE_SECRET_STORE inside the `/tmp` sandbox.
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      XDG_DATA_HOME: `${cwd}/xdg-data`,
      XDG_CONFIG_HOME: `${cwd}/xdg-config`,
      XDG_CACHE_HOME: `${cwd}/xdg-cache`,
      RUSTSALE_SECRET_STORE: "file",
      RUSTSALE_SECRETS_DIR: secretsDir,
      RUSTSALE_DATA_DIR: cwd,
    };

    const proc = Bun.spawn([command, ...args], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    const stdoutListeners: Array<(line: string) => void> = [];
    const exitListeners: Array<(info: { code: number | null; signal: string | null }) => void> = [];

    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of proc.stdout) {
        rest += decoder.decode(chunk, { stream: true });
        let idx = rest.indexOf("\n");
        while (idx >= 0) {
          const line = rest.slice(0, idx);
          rest = rest.slice(idx + 1);
          for (const listener of stdoutListeners) listener(line);
          idx = rest.indexOf("\n");
        }
      }
      const code = await proc.exited;
      for (const listener of exitListeners) listener({ code, signal: proc.signalCode ?? null });
    })();

    const child: ChildLike = {
      pid: proc.pid,
      write: (data) => {
        proc.stdin.write(data);
        void proc.stdin.flush();
      },
      end: () => {
        void proc.stdin.end();
      },
      kill: () => proc.kill(),
      on: (event, handler) => {
        if (event === "stdout") stdoutListeners.push(handler as (line: string) => void);
        if (event === "exit") {
          exitListeners.push(handler as (info: { code: number | null; signal: string | null }) => void);
        }
        return child;
      },
    };
    return child;
  };
}

export interface Area5RealStack {
  dir: string;
  dbPath: string;
  wiredKeys: readonly string[];
  wiredNotes: readonly string[];
  events: Array<{ name: string; payload: unknown }>;
  nshCtrl: NshStubControl;
  engine: EngineClient;
  zaloWorker: ZaloWorkerClient | null;
  pool: WorkerPool;
  callFacade(namespace: string, command: string, ...args: unknown[]): Promise<unknown>;
  backendFor(key: string): "rul" | "legacy";
  stop(): Promise<void>;
}

export async function startArea5RealStack(dir: string): Promise<Area5RealStack> {
  assertArea5Sandbox(dir);
  mkdirSync(join(dir, "administrative-catalog"), { recursive: true });
  mkdirSync(join(dir, "secrets"), { recursive: true });

  const nshCtrl: NshStubControl = {
    pickedFiles: [],
    clipboardImageUrl: null,
    copiedTexts: [],
  };
  installNshRuntimeShim(nshCtrl);

  const coreBridge = (await import("../../app/stores/coreBridge")) as Record<
    string,
    Record<string, (...a: unknown[]) => Promise<unknown>>
  >;
  const { backendFor, resetRoute, setRouteAllForTests } = await import("../../app/stores/coreRoute");
  const { emitCoreEvent, onLocalEvent } = await import("../../app/stores/coreEvents");
  const { useEngineCaller } = await import("../../app/stores/engineOps");
  const { connectWorker, disconnectWorker, enableWorker } = await import("../../app/stores/workerWire");
  const { useZaloWorkerCaller } = await import("../../app/stores/zaloOps");

  const spawn = bunArea5Spawn(dir);
  const events: Array<{ name: string; payload: unknown }> = [];

  // Capture BOTH engine NDJSON events and TSX-emitted `convWorker` events (`conversation-invalidated`)!
  const unsubEvents = onLocalEvent((name, payload) => {
    events.push({ name, payload });
  });

  const engine = new EngineClient({
    dataDir: dir,
    spawn,
    command: ENGINE_PROGRAM,
    platform: "linux",
    onCoreEvent: (name, payload) => {
      emitCoreEvent(name, payload);
    },
    timeoutMs: 30_000,
  } as ConstructorParameters<typeof EngineClient>[0]);

  engine.start();
  for (let i = 0; i < 400 && engine.state !== "running"; i += 1) {
    if (engine.state === "dead") throw new Error("rsale-engine died during Area 5 startup");
    await new Promise((r) => setTimeout(r, 25));
  }
  if (engine.state !== "running") {
    throw new Error(`rsale-engine failed to enter running state (${engine.state})`);
  }

  // Trigger a core op on engine first so `CoreHost` runs all conversation SQLite migrations on `<dir>/rustsale.db`!
  await engine.call("license.status", {});
  await engine
    .call("conversationNetwork.startDirect", {
      channelAccountId: 999_999,
      phoneOrExternalId: "0900000000",
      initialMessage: "init",
    })
    .catch(() => undefined);

  const pool = new WorkerPool({
    spawn,
    command: WORKER_PROGRAM,
    platform: "linux",
    readers: 1,
    timeoutMs: 15_000,
  });
  await pool.ready();
  const mainDb = await pool.openDb("rustsale.db");

  // RS-V4 #370: start real `rsale-zalo-worker` when installed (9th binary) so Zalo ops & Zalo outbox route to it.
  let zaloWorker: ZaloWorkerClient | null = null;
  const zaloWorkerBin = await resolveArea5ZaloWorkerBin();
  if (zaloWorkerBin !== null) {
    zaloWorker = new ZaloWorkerClient({
      dataDir: dir,
      spawn,
      command: zaloWorkerBin,
      platform: "linux",
      onCoreEvent: (name, payload) => {
        emitCoreEvent(name, payload);
      },
      timeoutMs: 30_000,
    } as ConstructorParameters<typeof ZaloWorkerClient>[0]);
    zaloWorker.start();
    for (let i = 0; i < 400 && zaloWorker.state !== "running"; i += 1) {
      if (zaloWorker.state === "dead") throw new Error("rsale-zalo-worker died during Area 5 startup");
      await new Promise((r) => setTimeout(r, 25));
    }
    if (zaloWorker.state !== "running") {
      throw new Error(`rsale-zalo-worker failed to enter running state (${zaloWorker.state})`);
    }
  }

  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  setRouteAllForTests(false);
  enableWorker(true);
  useEngineCaller((op, args, opts) => engine.call(op, args as Record<string, unknown> | undefined, opts));
  if (zaloWorker !== null) {
    const zw = zaloWorker;
    useZaloWorkerCaller((op, args, opts) => zw.call(op, args as Record<string, unknown> | undefined, opts));
  } else {
    useZaloWorkerCaller(null);
  }

  const wired = await connectWorker({
    start: async () => ({ pool, db: mainDb }) as never,
    dataDir: async () => dir,
  });

  return {
    dir,
    dbPath: join(dir, "rustsale.db"),
    wiredKeys: wired.keys,
    wiredNotes: wired.notes,
    events,
    nshCtrl,
    engine,
    zaloWorker,
    pool,
    backendFor,
    callFacade: async (namespace, command, ...args) => {
      const ns = coreBridge[namespace];
      const fn = ns?.[command];
      if (typeof fn !== "function") {
        throw new Error(`coreBridge has no ${namespace}.${command}`);
      }
      return fn(...args);
    },
    stop: async () => {
      unsubEvents();
      useZaloWorkerCaller(null);
      useEngineCaller(null);
      await disconnectWorker({ stop: async () => undefined }).catch(() => undefined);
      resetRoute();
      await zaloWorker?.stop().catch(() => undefined);
      await engine.stop().catch(() => undefined);
      await pool.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
