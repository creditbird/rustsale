/**
 * RS-V4 #370 (M4-UI): headless NSH molecular harness with separate `worker`, `engine`, and `zalo` RPC buses.
 * Proves at the live UI boundary that Zalo ops (including `sendZaloFriendRequest` from GroupMemberProfileModal
 * and Zalo-channel Outbox sends) strictly cross the `zalo` bus (`rustsale-zalo-worker`), while WhatsApp/Messenger/Email
 * outbox ops cross the `engine` bus (`rustsale-wa-worker`).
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
import { route } from "../stores/nav";
import { connectWorker, disconnectWorker, enableWorker } from "../stores/workerWire";
import { useZaloWorkerCaller } from "../stores/zaloOps";
import { Button } from "../ui";
import type { WorkerCore } from "../worker/core";
import { WorkerError } from "../worker/errors";
import type { DbRef } from "../worker/pool";

export const MOL_370_RPC = "__rs_mol_370_rpc__";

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
  return typeof dir === "string" && dir !== "" ? dir : "/tmp/rs-mol-370-ui-data";
}

async function callMolRpc(bus: "worker" | "engine" | "zalo" | "event", op: string, args: unknown): Promise<unknown> {
  const res = await process.run(MOL_370_RPC, [JSON.stringify({ bus, op, args })]);
  if (!res.stdout) {
    throw new WorkerError(-108, `empty test RPC reply for ${bus}:${op}`, true);
  }
  const parsed = JSON.parse(res.stdout) as RpcReply;
  if (!parsed.ok) {
    throw new WorkerError(parsed.workerCode as never, parsed.message, Boolean(parsed.fatal));
  }
  return parsed.value;
}

let nextHandle = 30;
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
useZaloWorkerCaller((op, args) => callMolRpc("zalo", op, args ?? {}));

configureCoreRuntime({
  readProcessDataDir: readDataDir,
  isWorkerEnabled: () => true,
  startEngine: () => undefined,
  stopEngine: async () => undefined,
  startZaloWorker: () => undefined,
  stopZaloWorker: async () => undefined,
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

function MolIssue370App() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-0 flex-row items-center gap-1">
        <Text testID="mol370-wired">{wiredSummary()}</Text>
        <Button
          testID="mol370-emit-events"
          size="sm"
          label="mol370-ev"
          onPress={() => {
            void flushQueuedEvents();
          }}
        />
      </View>
    </View>
  );
}

mount(MolIssue370App);
