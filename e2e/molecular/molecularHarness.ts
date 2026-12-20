/**
 * RS-V4 #335: molecular E2E harness for the real worker + engine, driven from `bun test`.
 *
 * `nsh test` is headless and has no `process.spawn` ("process is available on desktop hosts"), so a test opened by
 * it can never reach `/opt/rsale/*`. This harness runs the app's OWN `WorkerPool`, `EngineClient`,
 * `scraperHandlers` and `engineHandlers` (the same code `workerWire.connect` wires, with the same routing and the
 * same snake/camel normalisation) over real child processes spawned by Bun.
 *
 * Safety: every process runs in a folder under `/tmp/rs-mol-toro-*`, with `HOME`/`XDG_*` pointing into it. The
 * owner's real data folder (`~/.local/share/rsale`) is refused by `assertSandbox`.
 */
import { mock } from "bun:test";
import { EngineClient } from "../../app/engine/client";
import { ENGINE_PROGRAM } from "../../app/engine/locate";
import { aiHandlers } from "../../app/stores/aiWorker";
import { campaignHandlers } from "../../app/stores/campaignsWorker";
import { asCoreError } from "../../app/stores/coreError";
import { facebookHandlers } from "../../app/stores/facebookWorker";
import { scraperHandlers } from "../../app/stores/scraperWorker";
import { type ChildLike, type SpawnFn } from "../../app/worker/client";
import { WORKER_PROGRAM } from "../../app/worker/locate";
import { WorkerPool } from "../../app/worker/pool";

/**
 * `stores/engine.ts` (reached through `engineBridge` -> `engineOps`) imports the NSH runtime for `signal`, which Bun
 * cannot resolve. The bridge only reads those signals for the Settings card, so a plain cell is a faithful stand-in.
 */
function installNshShim(): void {
  mock.module("nsh", () => ({
    signal: <T>(initial: T) => {
      let value = initial;
      const cell = (() => value) as (() => T) & { set(next: T): void };
      cell.set = (next: T) => { value = next; };
      return cell;
    },
  }));
}

export const SANDBOX_PREFIX = "/tmp/rs-mol-toro-";

/** Throws unless `dir` is a folder this harness may write to. */
export function assertSandbox(dir: string): void {
  if (!dir.startsWith(SANDBOX_PREFIX) || dir.includes("..") || dir.includes("rustsale-v4") || dir.includes("com.rustsale") || dir.includes("com.rsale") || dir.includes("/rsale/") || dir.endsWith("/rsale")) {
    throw new Error(`molecular harness refuses ${dir}: only ${SANDBOX_PREFIX}* is allowed, never the real data folder`);
  }
}

/** Both binaries exist (a CI machine without the package skips the real-stack part). */
export async function realBinariesExist(): Promise<boolean> {
  return (await Bun.file(WORKER_PROGRAM).exists()) && (await Bun.file(ENGINE_PROGRAM).exists());
}

/** `process.spawn(…, { lines: true })` over `Bun.spawn`: `stdout` gives lines, `exit` gives `{code, signal}`. */
export function bunSpawn(cwd: string, extraEnv: Record<string, string> = {}): SpawnFn {
  assertSandbox(cwd);
  return (command, args) => {
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      XDG_DATA_HOME: `${cwd}/xdg-data`,
      XDG_CONFIG_HOME: `${cwd}/xdg-config`,
      XDG_CACHE_HOME: `${cwd}/xdg-cache`,
      // The engine's SecretStore defaults to the OS keyring, which is shared with the owner's session and holds
      // their real license login. A sandbox must use its own file store (found the hard way while probing, #335).
      RUSTSALE_SECRET_STORE: "file",
      RUSTSALE_SECRETS_DIR: `${cwd}/secrets`,
      RUSTSALE_DATA_DIR: cwd,
      // Read-only reuse of an installed Chromium (never a download into the sandbox: it is ~800 MB). Without this
      // variable the runtime reads as "not installed" and a resumed job would start downloading it.
      ...(process.env.CLOAKBROWSER_CACHE_DIR ? { CLOAKBROWSER_CACHE_DIR: process.env.CLOAKBROWSER_CACHE_DIR } : {}),
      ...extraEnv,
    };
    const proc = Bun.spawn([command, ...args], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const stdout: Array<(line: string) => void> = [];
    const exit: Array<(info: { code: number | null; signal: string | null }) => void> = [];
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of proc.stdout) {
        rest += decoder.decode(chunk, { stream: true });
        let i = rest.indexOf("\n");
        while (i >= 0) {
          const line = rest.slice(0, i);
          rest = rest.slice(i + 1);
          for (const h of stdout) h(line);
          i = rest.indexOf("\n");
        }
      }
      const code = await proc.exited;
      for (const h of exit) h({ code, signal: proc.signalCode ?? null });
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
        if (event === "stdout") stdout.push(handler as (line: string) => void);
        if (event === "exit") exit.push(handler as (info: { code: number | null; signal: string | null }) => void);
        return child;
      },
    };
    return child;
  };
}

export interface RealStack {
  dir: string;
  /** One facade key as the screens call it (`GoogleMaps.createJob`, …) with its positional args. */
  call(key: string, ...args: unknown[]): Promise<unknown>;
  /** Engine events (`google-maps-scrape-job-event`, `catalog-progress`, …) as `[name, payload]`. */
  events: Array<[string, unknown]>;
  /** Raw `rustsale.db` path inside the sandbox (for direct SQL checks). */
  dbPath: string;
  stop(): Promise<void>;
}

/** Starts the real worker pool (+ `rustsale.db`) and the real engine in `dir`. */
export async function startRealStack(dir: string, opts: { catalog?: boolean; env?: Record<string, string>; workerCommand?: string } = {}): Promise<RealStack> {
  assertSandbox(dir);
  installNshShim();
  const { engineHandlers } = await import("../../app/stores/engineBridge");
  await Bun.$`mkdir -p ${dir}`.quiet();
  const spawn = bunSpawn(dir, opts.env);
  const events: Array<[string, unknown]> = [];
  const engine = new EngineClient({
    dataDir: dir,
    spawn,
    command: ENGINE_PROGRAM,
    platform: "linux",
    onCoreEvent: (name, payload) => { events.push([name, payload]); },
    timeoutMs: 60_000,
  } as ConstructorParameters<typeof EngineClient>[0]);
  engine.start();
  for (let i = 0; i < 600 && engine.state !== "running"; i += 1) {
    if (engine.state === "dead") throw new Error("the real engine died on start");
    await new Promise((r) => setTimeout(r, 50));
  }
  if (engine.state !== "running") throw new Error(`the real engine did not become ready (${engine.state})`);
  const pool = new WorkerPool({ spawn, command: opts.workerCommand ?? process.env.RUSTSALE_WORKER_BIN ?? WORKER_PROGRAM, platform: "linux" });
  await pool.ready();
  const db = await pool.openDb("rustsale.db");
  const catalog = opts.catalog === false ? null : await pool.openDb("administrative-catalog/catalog.db").catch(() => null);
  const worker = { call: (op: string, args?: Record<string, unknown>) => pool.call(op, { ...(args ?? {}), h: db.h }) };
  const catalogWorker = catalog === null ? worker : { call: (op: string, args?: Record<string, unknown>) => pool.call(op, { ...(args ?? {}), h: catalog.h }) };
  const staticWorker = { call: (op: string, args?: Record<string, unknown>) => pool.call(op, args) };
  // Tier 4 (#354): the campaign / Facebook / AI state machines run in the worker; failures surface as the app's
  // CoreError exactly as `workerWire.guarded` does, so a refused transition is `CoreError("conflict")` here too.
  const guard = (h: Record<string, (args: unknown[]) => Promise<unknown>>): Record<string, (args: unknown[]) => Promise<unknown>> =>
    Object.fromEntries(Object.entries(h).map(([k, fn]) => [k, async (args: unknown[]) => {
      try { return await fn(args); } catch (e) { throw asCoreError(e); }
    }]));
  const handlers = {
    ...guard(scraperHandlers(worker, catalogWorker, staticWorker) as Record<string, (args: unknown[]) => Promise<unknown>>),
    ...guard(campaignHandlers(worker) as Record<string, (args: unknown[]) => Promise<unknown>>),
    ...guard(facebookHandlers(worker) as Record<string, (args: unknown[]) => Promise<unknown>>),
    ...guard(aiHandlers(worker) as Record<string, (args: unknown[]) => Promise<unknown>>),
    ...engineHandlers((op, args) => engine.call(op, args as Record<string, unknown> | undefined)),
  } as Record<string, (args: unknown[]) => Promise<unknown>>;
  return {
    dir,
    events,
    dbPath: `${dir}/rustsale.db`,
    call: (key, ...args) => {
      const h = handlers[key];
      if (h === undefined) return Promise.reject(new Error(`no handler for ${key}`));
      return h(args);
    },
    stop: async () => {
      await engine.stop().catch(() => undefined);
      await pool.close().catch(() => undefined);
      await Bun.$`rm -rf ${dir}`.quiet().catch(() => undefined);
    },
  };
}
