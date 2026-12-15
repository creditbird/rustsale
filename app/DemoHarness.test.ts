import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import { subscribeCoreEvents } from "./stores/coreEventSource";
import {
  DEMO_DEAL,
  DEMO_LEADS,
  Demo,
  MARKER,
  TEMP_DIR,
  configureDemoHarness,
  createDemoHarness,
  demoHarnessState,
  memoryFs,
  resetDemoHarness,
  seedViaWorkerOps,
} from "./test/demoHarness";
import { seededPool } from "./testkit/seedOps";

test("Demo.emit delivers events to subscribeCoreEvents with zero native Host", () => {
  const received: Array<[string, unknown]> = [];
  const stop = subscribeCoreEvents((name, payload) => {
    received.push([name, payload]);
  });
  try {
    Demo.emit("scrape-job-event", { jobId: "demo-job-1", status: "completed" });
    Demo.emit("conversation-invalidated", { conversationId: 1, reason: "message" });
  } finally {
    stop();
  }
  Demo.emit("scrape-job-event", { jobId: "ignored" });

  expect(received).toEqual([
    ["scrape-job-event", { jobId: "demo-job-1", status: "completed" }],
    ["conversation-invalidated", { conversationId: 1, reason: "message" }],
  ]);
});

test("Demo.shotsOnly mirrors native shots_only_from without reading process.env", () => {
  try {
    configureDemoHarness({});
    expect(Demo.shotsOnly()).toBeNull();

    configureDemoHarness({ shotsEnabled: "0", shotsOnly: "dashboard" });
    expect(Demo.shotsOnly()).toBeNull();

    configureDemoHarness({ shotsEnabled: "1" });
    expect(Demo.shotsOnly()).toBe("");

    configureDemoHarness({ shotsEnabled: "1", shotsOnly: "dashboard,leads" });
    expect(Demo.shotsOnly()).toBe("dashboard,leads");
  } finally {
    configureDemoHarness(null);
  }
});

test("Demo.tempDir and Demo.prepare enforce native sandbox safety rules and idempotency", async () => {
  const fs = memoryFs();
  const h = createDemoHarness({ fs, tempBase: TEMP_DIR });

  expect(await h.tempDir()).toBe(TEMP_DIR);

  const dir = `${TEMP_DIR}/rustsale-v4-test-demo`;
  await h.prepare(dir);
  expect(fs.files.has(`${dir}/${MARKER}`)).toBe(true);
  // Idempotent on an already-marked sandbox.
  await h.prepare(dir);

  // Refuses real app data folders before creating anything.
  for (const bad of [
    `${TEMP_DIR}/com.rustsale.crm`,
    `${TEMP_DIR}/com.rustsale.crm.v3-dev`,
    `${TEMP_DIR}/Com.RustSale.CRM/sub`,
    `${TEMP_DIR}/rustsale-v4`,
  ]) {
    let caught: unknown = null;
    try {
      await h.prepare(bad);
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("invalid_request");
    expect(fs.dirs.has(bad)).toBe(false);
  }

  // Refuses relative paths, traversal outside temp, and non-empty unmarked dirs.
  await expect(h.prepare("tmp/relative")).rejects.toThrow();
  await expect(h.prepare("/home/arch/demo")).rejects.toThrow();
  await expect(h.prepare(`${TEMP_DIR}/../etc/demo`)).rejects.toThrow();
  fs.files.set(`${TEMP_DIR}/nonempty/data.db`, "x");
  await expect(h.prepare(`${TEMP_DIR}/nonempty`)).rejects.toThrow();
});

test("Demo.seed and Demo.seedZaloAccount refuse unprepared sandboxes and stay idempotent once prepared", async () => {
  const fs = memoryFs();
  configureDemoHarness({ fs, tempBase: TEMP_DIR });
  try {
    // Calling seed before prepare fails with invalid_request.
    let err: unknown = null;
    try {
      await Demo.seed();
    } catch (e) {
      err = e;
    }
    expect(err instanceof CoreError).toBe(true);
    expect((err as CoreError).code).toBe("invalid_request");

    const dir = `${TEMP_DIR}/rustsale-v4-test-seed`;
    await Demo.prepare(dir);

    expect(await Demo.seed()).toEqual({ longConversationId: 1, longConversationMessages: 30 });
    expect(await Demo.seed()).toEqual({ longConversationId: 1, longConversationMessages: 30 });

    const snap = demoHarnessState();
    expect(snap.activeDir).toBe(dir);
    expect(snap.conversations).toHaveLength(3);
    expect(snap.conversations[0].messages).toHaveLength(30);
    expect(snap.jobs).toHaveLength(4);
    expect(snap.jobs[0].places).toHaveLength(25);
    expect(snap.account?.key).toBe("demo-account");

    expect(await Demo.seedZaloAccount()).toEqual({ accountKey: "demo-zalo-uid" });
    expect(await Demo.seedZaloAccount()).toEqual({ accountKey: "demo-zalo-uid" });
    expect(demoHarnessState().zaloAccount?.imei).toBe("demo-zalo-session");

    resetDemoHarness();
    expect(demoHarnessState().activeDir).toBeNull();
  } finally {
    configureDemoHarness(null);
  }
});

test("Demo.seed and Demo.seedZaloAccount run over real WorkerPool with test seed ops", async () => {
  const fs = memoryFs();
  const { pool, state } = seededPool();
  const h = createDemoHarness({ fs, tempBase: TEMP_DIR, worker: pool, workerMode: "test-ops" });
  try {
    await h.prepare(`${TEMP_DIR}/rustsale-v4-pool-seed`);
    expect(await h.seed()).toEqual({ longConversationId: 1, longConversationMessages: 30 });
    expect(await h.seed()).toEqual({ longConversationId: 1, longConversationMessages: 30 });
    expect(state.conversations).toHaveLength(3);
    expect(state.jobs).toHaveLength(4);

    expect(await h.seedZaloAccount()).toEqual({ accountKey: "demo-zalo-uid" });
    expect(state.zaloAccount?.zaloUid).toBe("demo-zalo-uid");
  } finally {
    await pool.close();
  }
});

test("domain-ops worker seeding calls leads.add, deals.create, and conv.apply cleanly", async () => {
  const calls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  let nextLeadId = 10;
  const fakeWorker = {
    call: async (op: string, args?: Record<string, unknown>) => {
      calls.push({ op, args });
      if (op === "leads.add") {
        nextLeadId += 1;
        return { id: nextLeadId };
      }
      return { ok: true };
    },
  };

  const fs = memoryFs();
  const h = createDemoHarness({ fs, tempBase: TEMP_DIR, worker: fakeWorker, workerMode: "domain-ops" });
  await h.prepare(`${TEMP_DIR}/rustsale-v4-domain-seed`);
  const seeded = await h.seed();
  expect(seeded).toEqual({ longConversationId: 1, longConversationMessages: 30 });
  // Second call is idempotent and makes zero extra worker calls.
  await h.seed();

  const zalo = await h.seedZaloAccount();
  expect(zalo).toEqual({ accountKey: "demo-zalo-uid" });

  expect(calls.map((c) => c.op)).toEqual([
    "leads.add",
    "leads.add",
    "leads.add",
    "deals.create",
    "conv.apply",
    "conv.apply",
  ]);
  expect(calls[0].args?.name).toBe(DEMO_LEADS[0].name);
  expect(calls[3].args).toEqual({
    leadId: 11,
    title: DEMO_DEAL.title,
    amount: DEMO_DEAL.amount,
    stage: DEMO_DEAL.stage,
  });

  // Direct helper check as well.
  const direct = await seedViaWorkerOps(fakeWorker);
  expect(direct).toEqual({ longConversationId: 1, longConversationMessages: 30 });
});
