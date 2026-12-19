// RS #385 M4b: the app starts `rsale-wa-worker` (pure-Rul, same NDJSON wire as the old `rsale-engine`).
import { expect, test } from "nsh/test";
import { ENGINE_FILE, ENGINE_PROGRAM, EngineError, engineSpawnMessage, resolveEngineCommand } from "./engine";

test("the packaged engine is rsale-wa-worker, installed next to the runner", () => {
  expect(ENGINE_FILE).toBe("rsale-wa-worker");
  expect(ENGINE_PROGRAM).toBe("/opt/rsale/rsale-wa-worker");
  expect(ENGINE_PROGRAM.endsWith(`/${ENGINE_FILE}`)).toBe(true);
  expect(ENGINE_PROGRAM.includes("rsale-engine")).toBe(false);
});

test("resolveEngineCommand: linux defaults to the wa-worker, an absolute override wins, a bare name or another OS is refused", () => {
  expect(resolveEngineCommand(undefined, "linux")).toBe("/opt/rsale/rsale-wa-worker");
  expect(resolveEngineCommand("/tmp/dev/rsale-wa-worker", "linux")).toBe("/tmp/dev/rsale-wa-worker");
  // The legacy file name is just another absolute command to the app: nothing else is special-cased.
  expect(resolveEngineCommand("/opt/legacy/rsale-engine", "linux")).toBe("/opt/legacy/rsale-engine");
  for (const [cmd, platform] of [["rsale-wa-worker", "linux"], [undefined, "macos"], [undefined, "windows"]] as const) {
    let code = "";
    let retry = true;
    let message = "";
    try {
      resolveEngineCommand(cmd, platform);
    } catch (err) {
      const e = err as EngineError;
      code = e.code;
      retry = e.retry;
      message = e.message;
    }
    expect(code).toBe("SPAWN_FAILED");
    expect(retry).toBe(false);
    expect(message.includes("rsale-engine")).toBe(false);
  }
});

test("engineSpawnMessage names rsale-wa-worker for a missing file and does not retry what cannot work", () => {
  const missing = engineSpawnMessage(ENGINE_PROGRAM, { code: "ENOENT" });
  expect(missing.retry).toBe(false);
  expect(missing.message.includes("rsale-wa-worker is missing")).toBe(true);
  expect(missing.message.includes(ENGINE_PROGRAM)).toBe(true);
  expect(engineSpawnMessage(ENGINE_PROGRAM, { code: "EACCES" }).retry).toBe(false);
  expect(engineSpawnMessage(ENGINE_PROGRAM, new Error("boom")).retry).toBe(true);
});
