/**
 * RS-V4 #187: headless test RPC bridge inside `app/harness/`.
 *
 * Headless `nsh test` runs the opened app in its own QuickJS VM with no `rustsale/native` module and no real
 * `rustsale-rul-worker` / `rustsale-engine` binaries. This bridge routes every `coreBridge` (`coreRoute.ts`) and
 * `engineOps` (`useEngineCaller`) call over `process.run("__rs_test_rpc__", [json])`, which `openTestApp()` in
 * `app/test/testCore.ts` intercepts via `open(..., { modules: { process: { "default.run": ... } } })` so both the
 * app VM and the test file share one stateful in-memory core plus per-test command overrides.
 */
import process from "process";
import { configureCoreRuntime } from "../stores/core";
import { CoreError } from "../stores/coreError";
import { registerRulPort, setRouteAllForTests } from "../stores/coreRoute";
import { useEngineCaller } from "../stores/engineOps";

export const TEST_RPC_PROGRAM = "__rs_test_rpc__";

interface RpcOk {
  ok: true;
  value: unknown;
}

interface RpcErr {
  ok: false;
  code: string;
  message: string;
}

type RpcReply = RpcOk | RpcErr;

async function rpcCall(key: string, args: unknown[]): Promise<unknown> {
  const payload = JSON.stringify({ key, args });
  const result = await process.run(TEST_RPC_PROGRAM, [payload]);
  if (result.stdout === "") {
    throw new CoreError("unavailable", `test RPC ${key} returned empty output (code=${result.code})`);
  }
  const parsed = JSON.parse(result.stdout) as RpcReply;
  if (!parsed.ok) {
    throw new CoreError(parsed.code || "internal", parsed.message || `${key} failed`);
  }
  return parsed.value;
}

export function installTestRpcBridge(): void {
  configureCoreRuntime({
    readProcessDataDir: () => {
      const dir = (process as { dataDir?: string | null }).dataDir;
      return typeof dir === "string" && dir !== "" ? dir : "/tmp/rustsale-v4-test-data";
    },
    connectWorker: async () => undefined,
    disconnectWorker: async () => undefined,
    startEngine: () => undefined,
    stopEngine: async () => undefined,
    isWorkerEnabled: () => false,
  });
  registerRulPort({
    call: (module, command, args) => rpcCall(`${module}.${command}`, args),
  });
  setRouteAllForTests(true);
  useEngineCaller((op, args) => rpcCall(`Engine.${op}`, args === undefined ? [] : [args]));
}
