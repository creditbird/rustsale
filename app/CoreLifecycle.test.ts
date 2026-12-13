import { expect, test } from "nsh/test";
import {
  configureCoreRuntime,
  coreDataDir,
  ensureCoreStarted,
  importDataDir,
  startCore,
  switchDataDir,
} from "./stores/core";
import { CoreError } from "./stores/coreError";
import { emitCoreEvent, subscribeCoreEvents } from "./stores/coreEventSource";

test("startCore and ensureCoreStarted initialize WorkerPool + EngineClient once on process.dataDir", async () => {
  let workerStarts = 0;
  const engineStarts: Array<{ dataDir?: string } | undefined> = [];
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-v4-core-test",
    isWorkerEnabled: () => true,
    connectWorker: async () => {
      workerStarts += 1;
      return { keys: [], notes: [] };
    },
    startEngine: (opts) => {
      engineStarts.push(opts);
    },
    disconnectWorker: async () => undefined,
    stopEngine: async () => undefined,
  });

  try {
    await Promise.all([startCore(), ensureCoreStarted()]);
    expect(workerStarts).toBe(1);
    expect(engineStarts).toEqual([{ dataDir: "/tmp/rs-v4-core-test" }]);
    expect(await coreDataDir()).toBe("/tmp/rs-v4-core-test");
    expect(await importDataDir()).toBe("/tmp/rs-v4-core-test");
  } finally {
    configureCoreRuntime(null);
  }
});

test("switchDataDir resets startup state, disconnects previous runtime, and updates coreDataDir", async () => {
  let disconnects = 0;
  let engineStops = 0;
  const engineDirs: string[] = [];
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-v4-default",
    isWorkerEnabled: () => true,
    connectWorker: async () => ({ keys: [], notes: [] }),
    startEngine: (opts) => {
      if (opts?.dataDir) engineDirs.push(opts.dataDir);
    },
    disconnectWorker: async () => {
      disconnects += 1;
    },
    stopEngine: async () => {
      engineStops += 1;
    },
  });

  try {
    expect(await coreDataDir()).toBe("/tmp/rs-v4-default");
    await switchDataDir("/tmp/rs-v4-sandbox-1");
    expect(disconnects).toBe(1);
    expect(engineStops).toBe(1);
    expect(await coreDataDir()).toBe("/tmp/rs-v4-sandbox-1");
    expect(engineDirs).toEqual(["/tmp/rs-v4-default", "/tmp/rs-v4-sandbox-1"]);

    // Switching back to null returns to process.dataDir.
    await switchDataDir(null);
    expect(await coreDataDir()).toBe("/tmp/rs-v4-default");
  } finally {
    configureCoreRuntime(null);
  }
});

test("coreDataDir fails with data_folder_denied when no dataDir is available", async () => {
  configureCoreRuntime({
    readProcessDataDir: () => undefined,
    isWorkerEnabled: () => false,
    connectWorker: async () => ({ keys: [], notes: [] }),
  });

  try {
    let caught: unknown = null;
    try {
      await coreDataDir();
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("data_folder_denied");
  } finally {
    configureCoreRuntime(null);
  }
});

test("startCore retries cleanly after a failed connectWorker", async () => {
  let attempts = 0;
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rs-v4-retry",
    isWorkerEnabled: () => true,
    startEngine: () => undefined,
    connectWorker: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient boot failure");
      return { keys: [], notes: [] };
    },
  });

  try {
    await expect(startCore()).rejects.toThrow("transient boot failure");
    await startCore();
    expect(attempts).toBe(2);
  } finally {
    configureCoreRuntime(null);
  }
});

test("subscribeCoreEvents receives emitCoreEvent frames without native Host and stops after unsubscribe", () => {
  const seen: Array<[string, unknown]> = [];
  const stop = subscribeCoreEvents((name, payload) => {
    seen.push([name, payload]);
  });
  emitCoreEvent("lead-import-progress", { processed_rows: 10, total_rows: 20, percentage: 50 });
  emitCoreEvent("zalo-qr-code", { path: "/tmp/qr.png" });
  stop();
  emitCoreEvent("zalo-qr-code", { path: "/tmp/ignored.png" });

  expect(seen).toEqual([
    ["lead-import-progress", { processed_rows: 10, total_rows: 20, percentage: 50 }],
    ["zalo-qr-code", { path: "/tmp/qr.png" }],
  ]);
});
