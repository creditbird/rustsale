/**
 * RS-V4 #335: Test-only entry for Area 5 (`ConversationScreen` + 12 subcomponents/modals) molecular UI E2E.
 *
 * Unlike `TestApp.tsx` (`setRouteAllForTests(true)`), this harness keeps `routeAll = false` and runs the REAL
 * `startCore()` -> `connectWorker()` -> `workerWire.ts` (`convWorker`, `networkWorker`, `quickWorker`, `crmWorker`,
 * `engineBridge`, `mediaBridge`, `mediaSpool`) inside the app VM. Worker ops (`bus: "worker"`) and engine ops
 * (`bus: "engine"`) cross `process.run("__rs_mol_area5_rpc__", ...)` with `WorkerError` numeric/string codes intact,
 * while `mediaBridge` / `mediaSpool` execute directly against the sandboxed `gapModules(sys)` filesystem, picker,
 * clipboard, and `xdg-open` runner.
 */
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import process from "process";
import { mount, signal, Text, View } from "nsh";
import { Shell } from "../Shell";
import { configureCoreRuntime } from "../stores/core";
import { emitCoreEvent } from "../stores/coreEvents";
import { useEngineCaller } from "../stores/engineOps";
import { useTelegramWorkerCaller } from "../stores/telegramOps";
import { route } from "../stores/nav";
import { connectWorker, disconnectWorker, enableWorker } from "../stores/workerWire";
import { Button } from "../ui";
import type { WorkerCore } from "../worker/core";
import { WorkerError } from "../worker/errors";
import type { DbRef } from "../worker/pool";

export const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";

interface RpcOk {
  ok: true;
  value: unknown;
}

interface RpcErr {
  ok: false;
  workerCode: number | string;
  message: string;
  fatal?: boolean;
}

type RpcReply = RpcOk | RpcErr;

function readDataDir(): string {
  const dir = (process as { dataDir?: string | null }).dataDir;
  return typeof dir === "string" && dir !== "" ? dir : "/tmp/rs-mol-alice-ui-data";
}

async function callMolRpc(bus: "worker" | "engine" | "event", op: string, args: unknown): Promise<unknown> {
  const res = await process.run(MOL_AREA5_RPC, [JSON.stringify({ bus, op, args })]);
  if (!res.stdout) {
    throw new WorkerError(-108, `empty test RPC reply for ${bus}:${op}`, true);
  }
  const parsed = JSON.parse(res.stdout) as RpcReply;
  if (!parsed.ok) {
    throw new WorkerError(parsed.workerCode as never, parsed.message, Boolean(parsed.fatal));
  }
  return parsed.value;
}

let nextHandle = 20;
const rpcCore: WorkerCore = {
  pool: {
    call: (op: string, args?: Record<string, unknown>) => callMolRpc("worker", op, args ?? {}),
    openDb: async (path: string): Promise<DbRef> => {
      const h = nextHandle;
      nextHandle += 1;
      return { h, path };
    },
    closeDb: async () => undefined,
  },
  db: { h: 7, path: "rustsale.db" },
} as unknown as WorkerCore;

const wiredSummary = signal("unwired");

useEngineCaller((op, args) => callMolRpc("engine", op, args ?? {}));
useTelegramWorkerCaller((op, args) => callMolRpc("engine", op, args ?? {}));

configureCoreRuntime({
  readProcessDataDir: readDataDir,
  isWorkerEnabled: () => true,
  startEngine: () => undefined,
  stopEngine: async () => undefined,
  startTelegramWorker: () => undefined,
  stopTelegramWorker: async () => undefined,
  disconnectWorker: () => disconnectWorker({ stop: async () => undefined }),
  connectWorker: async () => {
    const dir = readDataDir();
    const w = await connectWorker({
      start: async () => rpcCore,
      dataDir: async () => dir,
    });
    wiredSummary.set(`wired:${w.keys.length}:notes:${w.notes.length}`);
    return w;
  },
});

enableWorker(true);
route.set("conversation");

async function flushQueuedEvents(): Promise<void> {
  const list = (await callMolRpc("event", "drain", {})) as Array<{ name: string; payload: unknown }> | null;
  if (!Array.isArray(list)) return;
  for (const ev of list) {
    emitCoreEvent(ev.name, ev.payload);
  }
}

function MolArea5App() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-60 flex-row items-center gap-1">
        <Text testID="mol5-wired">{wiredSummary()}</Text>
        <Button
          testID="mol5-emit-events"
          size="sm"
          label="mol5-ev"
          onPress={() => {
            void flushQueuedEvents();
          }}
        />
      </View>
    </View>
  );
}

mount(MolArea5App);
