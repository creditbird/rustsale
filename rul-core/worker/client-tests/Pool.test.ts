// RS-V4 #166: unit tests of the worker pool client (app/worker) against a fake child. Headless:
//   nsh test Pool.test.ts
import { describe, expect, test } from "nsh/test";
import {
  IDEMPOTENCY_FIELD,
  KEYED_OPS,
  MAX_REQUEST_BYTES,
  type PoolEvent,
  type PoolOptions,
  WORKER_PROGRAM,
  WorkerError,
  WorkerPool,
  isAbsolutePath,
  laneOf,
  newIdempotencyKey,
  overBytes,
  startWorkerCore,
  stopWorkerCore,
  utf8Length,
  workerCore,
} from "../../../app/worker";
import { Abort, FakeSpawner, type FakeOptions, rejection, sleep } from "./fake";

function pool(fake: FakeOptions = {}, opts: PoolOptions = {}) {
  const spawner = new FakeSpawner(fake);
  const events: PoolEvent[] = [];
  const p = new WorkerPool({ readers: 2, timeoutMs: 2000, platform: "linux", spawn: spawner.spawn, onEvent: (e) => events.push(e), ...opts });
  return { p, spawner, events };
}

type Echo = { op: string; worker: string; pid: number; h: number | null };

describe("routing", () => {
  test("laneOf: reads are listed, everything else (unknown too) is a write", () => {
    expect(laneOf("leads.page")).toBe("read");
    expect(laneOf("util.lower")).toBe("read");
    expect(laneOf("util.somethingNew")).toBe("read");
    expect(laneOf("leads.create")).toBe("write");
    expect(laneOf("leads.updateStatus")).toBe("write");
    expect(laneOf("no.such.op")).toBe("write");
  });

  test("laneOf: the CRM ops of #170 follow their WORKER_PROTOCOL group (reads on the readers, effects on the writer)", () => {
    const reads = [
      "leads.details",
      "leads.categories",
      "leadsMore.list",
      "leadsMore.activities",
      "leadsMore.recentActivities",
      "leadsMore.outreachPage",
      "leadsMore.outreachIds",
      "deals.list",
      "categories.list",
      "categories.leads",
      "categories.forLead",
    ];
    const effects = [
      "leads.create",
      "leads.update",
      "leads.updateStatus",
      "leads.add",
      "leadsMore.update",
      "leadsMore.delete",
      "leadsMore.addActivity",
      "deals.create",
      "deals.updateStage",
      "deals.delete",
      "categories.create",
      "categories.delete",
      "categories.addLeads",
      "categories.removeLeads",
    ];
    for (const op of reads) expect(laneOf(op)).toBe("read");
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("laneOf: the conversation ops of #172, #173 and #261 follow their WORKER_PROTOCOL group", () => {
    const reads = [
      "conversationActions.pinnedMessages",
      "conversations.directChatAccounts",
      "conversations.timeline",
      "conversationActions.identityTimeline",
      "conversationActions.contactTimeline",
      "conversations.inboxPage",
      "conversations.inboxTop",
      "conversationNetwork.groupMembers",
      "conversationNetwork.whatsappAccounts",
      "zalo.accounts",
      "spool.pending",
    ];
    const effects = [
      "conversationActions.linkIdentity",
      "conversationActions.unlinkIdentity",
      "conversationActions.unlinkLead",
      "conversationActions.relinkLead",
      "conversationActions.pinMessage",
      "conversationActions.unpinMessage",
      "spool.done",
      "conversationActions.deleteConversation",
      "conversations.markRead",
    ];
    for (const op of reads) expect(laneOf(op)).toBe("read");
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("laneOf: the quick-template ops of #174 follow their WORKER_PROTOCOL group (the list on a reader, the writes on the writer)", () => {
    expect(laneOf("conversationActions.quickTemplates")).toBe("read");
    const effects = [
      "conversationActions.createQuickTemplate",
      "conversationActions.updateQuickTemplate",
      "conversationActions.deleteQuickTemplate",
      "conversationActions.markQuickTemplateUsed",
    ];
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("laneOf: the campaigns (#176) and settings/ai (#179) ops follow their WORKER_PROTOCOL group", () => {
    const reads = [
      "campaigns.outreachTemplates",
      "campaigns.whatsappCampaign",
      "campaigns.whatsappCampaigns",
      "campaigns.whatsappCampaignRecipients",
      "campaigns.unifiedCampaigns",
      "campaigns.unifiedCampaignSteps",
      "campaigns.unifiedCampaignSaveImpact",
      "campaigns.unifiedCampaignAnalytics",
      "settings.currency",
      "settings.notifications",
      "settings.tray",
      "settings.language",
      "ai.proposals",
      "ai.leadEvidenceContext",
    ];
    const effects = [
      "campaigns.createOutreachTemplate",
      "campaigns.updateOutreachTemplate",
      "campaigns.deleteOutreachTemplate",
      "campaigns.createWhatsappCampaign",
      "campaigns.populateWhatsappCampaignRecipients",
      "campaigns.pauseWhatsappCampaign",
      "campaigns.resumeWhatsappCampaign",
      "campaigns.cancelWhatsappCampaign",
      "campaigns.startUnifiedCampaign",
      "campaigns.pauseUnifiedCampaign",
      "campaigns.deleteUnifiedCampaign",
      "campaigns.enrollLeadsIntoCampaign",
      "campaigns.saveUnifiedCampaign",
      "settings.updateCurrency",
      "settings.updateNotifications",
      "settings.setCloseToTray",
      "settings.setDoNotDisturb",
      "settings.setLanguage",
      "ai.editProposal",
      "ai.reviewProposal",
    ];
    for (const op of reads) expect(laneOf(op)).toBe("read");
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("laneOf: the facebook ops of #180 follow their WORKER_PROTOCOL group", () => {
    const reads = [
      "facebook.accounts",
      "facebook.scheduledPosts",
      "facebook.commentAutomations",
      "facebook.commentLogs",
      "facebook.pageHealth",
    ];
    const effects = [
      "facebook.deleteAccount",
      "facebook.schedulePost",
      "facebook.publishPostNow",
      "facebook.cancelScheduledPost",
      "facebook.createCommentAutomation",
      "facebook.updateCommentAutomation",
      "facebook.deleteCommentAutomation",
      // Network or engine work; not Rul worker ops (#288), always a write if it is ever asked.
      "facebook.saveAccount",
      "facebook.discoverPages",
      "facebook.syncConversations",
      "facebook.ingestWebhookEvents",
    ];
    for (const op of reads) expect(laneOf(op)).toBe("read");
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("laneOf: the scraper ops of #181 follow their WORKER_PROTOCOL group", () => {
    const reads = [
      "googleMaps.listJobs",
      "googleMaps.getJob",
      "googleMapsMore.countryStatus",
      "googleMapsMore.areas",
      "googleMapsMore.searchAreas",
      "googleMapsMore.presetProvinces",
      "googleMapsMore.countries",
    ];
    const effects = ["googleMaps.deleteJob", "googleMaps.pauseQueuedJob"];
    for (const op of reads) expect(laneOf(op)).toBe("read");
    for (const op of effects) expect(laneOf(op)).toBe("write");
  });

  test("a CRM read goes to a reader, a CRM write to the writer", async () => {
    const { p, spawner } = pool();
    await p.ready();
    const writer = spawner.children[0];
    const r = await p.call<Echo>("deals.list", { limit: 5 });
    expect(r.worker).not.toBe(writer.name);
    const w = await p.call<Echo>("deals.create", { title: "x" });
    expect(w.worker).toBe(writer.name);
    await p.close();
  });

  test("writes go to the writer only, reads spread over the readers", async () => {
    const { p, spawner } = pool({ delayMs: 5 });
    await p.ready();
    const [writer, r1, r2] = spawner.children;
    const writes = await Promise.all(Array.from({ length: 6 }, () => p.call<Echo>("leads.create", { x: 1 })));
    expect(writes.every((r) => r.worker === writer.name)).toBe(true);
    const reads = await Promise.all(Array.from({ length: 8 }, () => p.call<Echo>("util.lower", { s: "A" })));
    const by = (n: string) => reads.filter((r) => r.worker === n).length;
    expect(by(writer.name)).toBe(0);
    expect(by(r1.name)).toBe(4);
    expect(by(r2.name)).toBe(4);
    expect(spawner.commands[0]).toBe(WORKER_PROGRAM);
    await p.close();
  });

  test("opts.lane overrides laneOf", async () => {
    const { p, spawner } = pool();
    const r = await p.call<Echo>("leads.page", {}, { lane: "write" });
    expect(r.worker).toBe(spawner.children[0].name);
    await p.close();
  });

  test("reads skip a restarting reader while another reader is running", async () => {
    const { p, spawner } = pool({ delayMs: 5 });
    await p.ready();
    const [, , r2] = spawner.children;
    p._kill("reader1");
    await sleep(1); // exit seen, restart still waiting for its backoff
    expect(p.stats().workers[1].pid).toBe(null);
    const reads = await Promise.all(Array.from({ length: 4 }, () => p.call<Echo>("util.lower", { s: "A" })));
    expect(reads.every((r) => r.worker === r2.name)).toBe(true);
    await p.close();
  });

  test("with every reader restarting, reads wait for one rather than going to the writer", async () => {
    const { p, spawner } = pool({}, { readers: 1 });
    await p.ready();
    p._kill("reader1");
    await sleep(1);
    const r = await p.call<Echo>("util.lower", { s: "A" });
    expect(r.worker).toBe(spawner.children[2].name); // the new reader1 process
    await p.close();
  });

  test("readers: 0 sends reads to the writer", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    expect(spawner.children.length).toBe(1);
    expect((await p.call<Echo>("leads.page")).worker).toBe(spawner.children[0].name);
    await p.close();
  });
});

describe("db handles", () => {
  test("openDb opens rw on the writer now and ro on a reader at its first read", async () => {
    const { p, spawner } = pool();
    const db = await p.openDb("app.db");
    const [writer, r1, r2] = spawner.children;
    expect([...writer.dbs.values()]).toEqual([{ path: "app.db", mode: "rw" }]);
    expect(r1.dbs.size + r2.dbs.size).toBe(0);
    const r = await p.call<Echo>("leads.page", { h: db.h });
    const reader = spawner.children.find((c) => c.name === r.worker)!;
    expect([...reader.dbs.values()]).toEqual([{ path: "app.db", mode: "ro" }]);
    expect(r.h).toBe([...reader.dbs.keys()][0]);
    await p.call("leads.create", { h: db.h });
    expect(writer.dbs.size).toBe(1);
    await p.close();
  });

  test("concurrent first reads on one reader share one db.open", async () => {
    const { p, spawner } = pool({ delayMs: 5 }, { readers: 1 });
    const db = await p.openDb("/d.db");
    await Promise.all(Array.from({ length: 5 }, () => p.call("leads.page", { h: db.h })));
    expect(spawner.children[1].got.filter((r) => r.op === "db.open").length).toBe(1);
    await p.close();
  });

  test("after a restart the pool reopens the db before the next call", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    const db = await p.openDb("/d.db");
    await p.call("leads.create", { h: db.h });
    p._kill("writer");
    await sleep(60);
    expect(spawner.children.length).toBe(2);
    const r = await p.call<Echo>("leads.create", { h: db.h });
    const fresh = spawner.children[1];
    expect(r.pid).toBe(fresh.pid);
    expect(fresh.got.map((g) => g.op)).toEqual(["db.open", "leads.create"]);
    expect(p.stats().workers[0]).toMatchObject({ generation: 2, restarts: 1, dead: false });
    await p.close();
  });

  test("a failed lazy db.open on a reader fails the call unsent (maybeRan false), code and message kept", async () => {
    const onOpen = (req: { args?: Record<string, unknown> }) =>
      req.args?.mode === "ro" ? { err: "Database error: unable to open database file" } : undefined;
    const { p, spawner } = pool({ onOpen }, { readers: 1 });
    const db = await p.openDb("app.db");
    expect(await rejection(p.call("leads.page", { h: db.h }))).toMatchObject({
      code: "APP_ERROR",
      maybeRan: false,
      message: "Database error: unable to open database file",
    });
    // the read op itself never reached the reader
    expect(spawner.children[1].got.some((r) => r.op === "leads.page")).toBe(false);
    await p.close();
  });

  test("a reader that dies during its lazy db.open is retried, and the call goes through", async () => {
    let crashed = false;
    const onOpen = (req: { args?: Record<string, unknown> }, child: { kill(): void }) => {
      if (req.args?.mode !== "ro" || crashed) return undefined;
      crashed = true;
      child.kill();
      return null;
    };
    const { p } = pool({ onOpen }, { readers: 1 });
    const db = await p.openDb("app.db");
    const r = await p.call<Echo>("leads.page", { h: db.h });
    expect(r.op).toBe("leads.page");
    expect(crashed).toBe(true);
    await p.close();
  });

  test("closeDb closes the handle on every worker that opened it; later use is INVALID_CALL", async () => {
    const { p, spawner } = pool({}, { readers: 1 });
    const db = await p.openDb("/d.db");
    await p.call("leads.page", { h: db.h });
    await p.closeDb(db);
    expect(spawner.children.map((c) => c.dbs.size)).toEqual([0, 0]);
    expect((await rejection(p.call("leads.page", { h: db.h }))).code).toBe("INVALID_CALL");
    expect(p.stats().openDbs).toBe(0);
    await p.close();
  });

  test("unknown handles and db.open/db.close through call() are INVALID_CALL, nothing sent", async () => {
    const { p, spawner } = pool();
    await p.ready();
    const before = spawner.children.map((c) => c.got.length);
    for (const call of [
      p.call("leads.page", { h: 42 }),
      p.call("leads.page", { h: "1" }),
      p.call("db.open", { path: "/x" }),
      p.call("db.close", { h: 1 }),
    ]) {
      expect(await rejection(call)).toMatchObject({ code: "INVALID_CALL", maybeRan: false });
    }
    expect(spawner.children.map((c) => c.got.length)).toEqual(before);
    await p.close();
  });
});

describe("errors", () => {
  test("string err is APP_ERROR with the legacy text; object err keeps its numeric code", async () => {
    const { p } = pool({
      respond: (req) =>
        req.op === "leads.get"
          ? { err: "Database query error: Query returned no rows" }
          : req.op === "nope"
            ? { err: { code: -104, message: "unknown op" } }
            : { ok: "pong" },
    });
    expect(await rejection(p.call("leads.get", { id: 9 }))).toMatchObject({
      code: "APP_ERROR",
      maybeRan: true,
      message: "Database query error: Query returned no rows",
    });
    expect(await rejection(p.call("nope"))).toMatchObject({ code: -104, maybeRan: true });
    const e = await p.call("leads.get").catch((x: unknown) => x);
    expect(e instanceof WorkerError).toBe(true);
    await p.close();
  });

  test("a reply with neither ok nor err is BAD_REPLY", async () => {
    const { p } = pool({ respond: (req) => (req.op === "odd" ? {} : { ok: null }) }, { readers: 0 });
    expect(await rejection(p.call("odd"))).toMatchObject({ code: "BAD_REPLY", maybeRan: true });
    expect(await p.call("fine")).toBe(null); // {"ok":null} is a real result
    await p.close();
  });

  test("args JSON cannot encode and a bad timeoutMs are INVALID_CALL, nothing sent", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    await p.ready();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await rejection(p.call("leads.create", { n: 1n }))).toMatchObject({ code: "INVALID_CALL", maybeRan: false });
    expect(await rejection(p.call("leads.create", cyclic))).toMatchObject({ code: "INVALID_CALL", maybeRan: false });
    expect(await rejection(p.call("ping", {}, { timeoutMs: -1 }))).toMatchObject({ code: "INVALID_CALL" });
    expect(await rejection(p.call("ping", {}, { timeoutMs: Number.NaN }))).toMatchObject({ code: "INVALID_CALL" });
    expect(spawner.children[0].got.map((g) => g.op)).toEqual(["ping"]);
    await p.close();
  });

  test("replies matching no call are reported as stray, not delivered", async () => {
    const { p, spawner, events } = pool({}, { readers: 0 });
    await p.ready();
    spawner.children[0].emit('{"id":null,"err":{"code":-100,"message":"invalid request"}}');
    spawner.children[0].emit("not json");
    expect(events.filter((e) => e.type === "stray").length).toBe(2);
    expect(await p.call("ping")).toBe("pong");
    await p.close();
  });
});

describe("read retries", () => {
  test("reads in flight on a reader that crashes are retried on another worker", async () => {
    const { p, spawner } = pool({ delayMs: 30 });
    await p.ready();
    const reads = Array.from({ length: 4 }, (_, i) => p.call<Echo>("leads.page", { i }));
    await sleep(5);
    p._kill("reader1");
    const got = await Promise.all(reads);
    expect(got.length).toBe(4);
    expect(got.some((r) => r.worker === spawner.children[1].name)).toBe(false);
    await p.close();
  });

  test("a caller-forced read of an unknown op is not retried after a crash", async () => {
    const { p } = pool({ delayMs: 30 }, { readers: 1 });
    await p.ready();
    const c = rejection(p.call("custom.thing", {}, { lane: "read" }));
    await sleep(5);
    p._kill("reader1");
    expect(await c).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    await p.close();
  });

  test("a shared lazy db.open keeps going for a caller with a longer deadline", async () => {
    const { p } = pool({ delayMs: 40 }, { readers: 1 });
    const db = await p.openDb("app.db");
    const short = rejection(p.call("leads.page", { h: db.h }, { timeoutMs: 15 }));
    const long = p.call<Echo>("leads.page", { h: db.h });
    expect(await short).toMatchObject({ code: "TIMEOUT", maybeRan: false });
    expect((await long).op).toBe("leads.page");
    await p.close();
  });
});

describe("limits", () => {
  test("a request line over 512 KiB is REQUEST_TOO_LARGE and never sent; just under goes through", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    await p.ready();
    const overhead = JSON.stringify({ id: 2, op: "util.lower", args: { s: "" } }).length + 1;
    const ok = await p.call<Echo>("util.lower", { s: "a".repeat(MAX_REQUEST_BYTES - overhead) });
    expect(ok.op).toBe("util.lower");
    const big = await rejection(p.call("util.lower", { s: "a".repeat(MAX_REQUEST_BYTES) }));
    expect(big).toMatchObject({ code: "REQUEST_TOO_LARGE", maybeRan: false });
    // multi-byte text counts in UTF-8 bytes: 200k × "ệ" (3 bytes) is ~600 KB
    expect((await rejection(p.call("util.lower", { s: "ệ".repeat(200_000) }))).code).toBe("REQUEST_TOO_LARGE");
    expect(spawner.children[0].got.length).toBe(2);
    await p.close();
  });

  test("a reply line over 1 MB is REPLY_TOO_LARGE", async () => {
    const { p } = pool({ respond: (req) => (req.op === "big" ? { ok: "x".repeat(1_000_001) } : { ok: 1 }) });
    expect(await rejection(p.call("big"))).toMatchObject({ code: "REPLY_TOO_LARGE", maybeRan: true });
    expect(await p.call("small")).toBe(1);
    await p.close();
  });

  test("utf8Length / overBytes", () => {
    expect(utf8Length("aé")).toBe(3);
    expect(utf8Length("ệ")).toBe(3);
    expect(utf8Length("😀")).toBe(4);
    expect(utf8Length("\ud800x")).toBe(4);
    expect(overBytes("ệệ", 5)).toBe(true);
    expect(overBytes("ệệ", 6)).toBe(false);
  });

  test("a full stdin queues lines in order and retries; past maxQueued is STDIN_FULL", async () => {
    const { p, spawner } = pool({ quotaFails: 2 }, { readers: 0, maxQueued: 4 });
    await p.ready();
    const calls = Array.from({ length: 4 }, (_, i) => p.call<Echo>("leads.create", { i }));
    const full = await rejection(p.call("leads.create", { i: 99 }));
    expect(full).toMatchObject({ code: "STDIN_FULL", maybeRan: false });
    await Promise.all(calls);
    const sent = spawner.children[0].got.filter((g) => g.op === "leads.create").map((g) => g.args?.i);
    expect(sent).toEqual([0, 1, 2, 3]);
    await p.close();
  });

  test("past maxQueuedBytes waiting for stdin is STDIN_FULL", async () => {
    const { p } = pool({ quotaFails: 3 }, { readers: 0, maxQueued: 100, maxQueuedBytes: 2500 });
    await p.ready();
    const s = "a".repeat(1000); // ~1050-byte lines
    const calls = [p.call("leads.create", { s }), p.call("leads.create", { s })];
    expect(await rejection(p.call("leads.create", { s }))).toMatchObject({ code: "STDIN_FULL", maybeRan: false });
    await Promise.all(calls);
    expect(await p.call("leads.create", { s })).toBeTruthy(); // the bytes were released as lines went out
    await p.close();
  });
});

describe("timeout and cancel", () => {
  test("a call stuck behind a full stdin times out unsent (maybeRan false)", async () => {
    const { p, spawner } = pool({ quotaFails: 1000 }, { readers: 0 });
    // the first write succeeds (ping); every later one hits the quota
    await p.call("ping");
    const r = await rejection(p.call("leads.create", {}, { timeoutMs: 30 }));
    expect(r).toMatchObject({ code: "TIMEOUT", maybeRan: false });
    expect(spawner.children[0].got.length).toBe(1);
    await p.close();
  });

  test("a hung call times out (maybeRan true) but a call behind it with a longer timeout keeps the worker", async () => {
    const { p, events } = pool({ respond: (req) => (req.op === "hang" ? null : { ok: req.op }) }, { readers: 0 });
    await p.ready();
    const hung = rejection(p.call("hang", {}, { timeoutMs: 40 }));
    const behind = rejection(p.call("leads.create", {}, { timeoutMs: 5000 }));
    expect(await hung).toMatchObject({ code: "TIMEOUT", maybeRan: true });
    expect(events.some((e) => e.type === "stall")).toBe(false);
    await p.close();
    expect(await behind).toMatchObject({ code: "WORKER_CLOSED", maybeRan: true });
  });

  test("a lone hung call stalls the worker: TIMEOUT for it, restart, and the next call works", async () => {
    const { p, spawner, events } = pool({ respond: (req) => (req.op === "hang" ? null : { ok: req.op }) }, { readers: 0 });
    await p.ready();
    expect(await rejection(p.call("hang", {}, { timeoutMs: 40 }))).toMatchObject({ code: "TIMEOUT", maybeRan: true });
    expect(events.some((e) => e.type === "stall")).toBe(true);
    await sleep(60);
    expect(spawner.children.length).toBe(2);
    expect(await p.call("leads.create")).toBe("leads.create");
    await p.close();
  });

  test("calls queued behind a stall get WORKER_EXITED (maybeRan true) when it is killed", async () => {
    const { p } = pool({ respond: (req) => (req.op === "hang" ? null : { ok: req.op }) }, { readers: 0, timeoutMs: 40 });
    await p.ready();
    const a = rejection(p.call("hang"));
    const b = rejection(p.call("custom.write")); // unkeyed: a keyed write (#168) is sent again instead
    expect(await a).toMatchObject({ code: "TIMEOUT", maybeRan: true });
    expect(await b).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    await p.close();
  });

  test("a late reply to a timed-out call is dropped quietly", async () => {
    const { p, events } = pool({ delayMs: 50 }, { readers: 0 });
    await p.ready();
    expect((await rejection(p.call("slow", {}, { timeoutMs: 10 }))).code).toBe("TIMEOUT");
    await sleep(80);
    expect(events.filter((e) => e.type === "stray")).toEqual([]);
    await p.close();
  });

  test("cancel: before sending → CANCELLED unsent; after sending → CANCELLED maybeRan true", async () => {
    const { p, events } = pool({ delayMs: 30 }, { readers: 0 });
    await p.ready();
    const pre = new Abort();
    pre.abort();
    expect(await rejection(p.call("x", {}, { signal: pre }))).toMatchObject({ code: "CANCELLED", maybeRan: false });
    const sig = new Abort();
    const sent = rejection(p.call("x", {}, { signal: sig }));
    await sleep(5);
    sig.abort();
    expect(await sent).toMatchObject({ code: "CANCELLED", maybeRan: true });
    await sleep(50);
    expect(events.filter((e) => e.type === "stray")).toEqual([]);
    expect(await p.call<Echo>("y").then((r) => r.op)).toBe("y");
    await p.close();
  });

  test("cancel of a call waiting for stdin removes it unsent", async () => {
    const { p, spawner } = pool({ quotaFails: 1000 }, { readers: 0 });
    await p.call("ping");
    const sig = new Abort();
    const c = rejection(p.call("leads.create", {}, { signal: sig }));
    await sleep(5);
    sig.abort();
    expect(await c).toMatchObject({ code: "CANCELLED", maybeRan: false });
    expect(p.stats().workers[0].queued).toBe(0);
    expect(spawner.children[0].got.length).toBe(1);
    await p.close();
  });
});

describe("idempotency keys (#168)", () => {
  const keyOf = (r: { args?: Record<string, unknown> }) => r.args?.[IDEMPOTENCY_FIELD];

  test("every keyed op is a write; a keyed write gets a fresh key per call, reads and other writes get none", async () => {
    for (const op of KEYED_OPS) expect(laneOf(op)).toBe("write");
    const { p, spawner } = pool({}, { readers: 1 });
    await p.ready();
    await p.call("leads.create", { name: "a" });
    await p.call("leads.create", { name: "b" });
    await p.call("leads.page", {});
    await p.call("custom.write", {});
    const got = spawner.children.flatMap((c) => c.got).filter((r) => r.op !== "ping");
    const creates = got.filter((r) => r.op === "leads.create");
    expect(creates.length).toBe(2);
    const [a, b] = creates.map(keyOf);
    expect(typeof a).toBe("string");
    expect(typeof b).toBe("string");
    expect(a).not.toBe(b);
    expect(creates[0].args?.name).toBe("a");
    for (const r of got.filter((r) => r.op !== "leads.create")) expect(keyOf(r)).toBe(undefined);
    await p.close();
  });

  test("a keyed write in flight when the writer crashes is sent again with the same key", async () => {
    const { p, spawner } = pool({ delayMs: 20 }, { readers: 0 });
    await p.ready();
    const c = p.call<Echo>("deals.create", { title: "x" });
    await sleep(5);
    p._kill("writer");
    const r = await c;
    expect(r.pid).toBe(spawner.children[1].pid);
    const sent = spawner.children.flatMap((ch) => ch.got).filter((g) => g.op === "deals.create");
    expect(sent.length).toBe(2);
    expect(typeof keyOf(sent[0])).toBe("string");
    expect(keyOf(sent[1])).toBe(keyOf(sent[0]));
    await p.close();
  });

  test("a keyed write that keeps crashing the writer stops after two crashes and keeps its key on the error", async () => {
    const crashy = (req: { op: string }, child: { kill(): void }) => {
      if (req.op === "leads.update") {
        child.kill();
        return null;
      }
      return { ok: true };
    };
    const { p, spawner } = pool({ respond: crashy }, { readers: 0, maxRestarts: 10 });
    await p.ready();
    const e = await p.call("leads.update", { id: 1 }).then(
      () => null,
      (err: unknown) => err as WorkerError,
    );
    expect(e).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    const sent = spawner.children.flatMap((ch) => ch.got).filter((g) => g.op === "leads.update");
    expect(sent.length).toBe(2);
    expect(e?.idempotencyKey).toBe(keyOf(sent[0]));
    await p.close();
  });

  test("a caller's key (in args or in opts) is used as is; a retry with it sends the same key", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    await p.ready();
    await p.call("leads.create", { name: "a", [IDEMPOTENCY_FIELD]: "k-args" });
    await p.call("leads.create", { name: "a" }, { idempotencyKey: "k-opts" });
    await p.call("leads.create", { name: "a" }, { idempotencyKey: "k-opts" });
    const keys = spawner.children[0].got.filter((g) => g.op === "leads.create").map(keyOf);
    expect(keys).toEqual(["k-args", "k-opts", "k-opts"]);
    await p.close();
  });

  test("a bad key is INVALID_CALL, nothing sent", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    await p.ready();
    for (const bad of ["", "x".repeat(129), 7, {}]) {
      const r = await rejection(p.call("leads.create", { [IDEMPOTENCY_FIELD]: bad }));
      expect(r).toMatchObject({ code: "INVALID_CALL", maybeRan: false });
    }
    expect(await rejection(p.call("leads.create", {}, { idempotencyKey: "é".repeat(65) }))).toMatchObject({
      code: "INVALID_CALL",
      maybeRan: false,
    });
    await p.call("leads.create", {}, { idempotencyKey: "x".repeat(128) });
    expect(spawner.children[0].got.filter((g) => g.op === "leads.create").length).toBe(1);
    await p.close();
  });

  test("a timed-out keyed write carries its key, so the caller can retry it safely", async () => {
    const { p } = pool({ respond: (req) => (req.op === "leads.create" ? null : { ok: true }) }, { readers: 0 });
    await p.ready();
    const e = await p.call("leads.create", {}, { timeoutMs: 30 }).then(
      () => null,
      (err: unknown) => err as WorkerError,
    );
    expect(e).toMatchObject({ code: "TIMEOUT", maybeRan: true });
    expect(typeof e?.idempotencyKey).toBe("string");
    await p.close();
  });

  test("newIdempotencyKey: unique, at most 128 bytes", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const k = newIdempotencyKey();
      expect(k.length > 0 && utf8Length(k) <= 128).toBe(true);
      seen.add(k);
    }
    expect(seen.size).toBe(1000);
  });
});

describe("restarts", () => {
  test("a crash rejects in-flight calls with WORKER_EXITED and the worker comes back", async () => {
    const { p, spawner, events } = pool({ delayMs: 20 }, { readers: 0 });
    await p.ready();
    // an unkeyed write: a keyed one (#168) would be sent again to the new process
    const calls = Array.from({ length: 4 }, () => rejection(p.call("custom.write")));
    await sleep(5);
    p._kill("writer");
    for (const c of calls) expect(await c).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    await sleep(60);
    expect(await p.call("ping")).toBe("pong");
    expect(spawner.children.length).toBe(2);
    expect(events.filter((e) => e.type === "start").length).toBe(2);
    await p.close();
  });

  test("calls made while the worker is down wait and go to the new process", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    await p.ready();
    p._kill("writer");
    await sleep(1);
    const r = await p.call<Echo>("leads.create");
    expect(r.pid).toBe(spawner.children[1].pid);
    await p.close();
  });

  test("after maxRestarts crashes in a row a reader is dead; reads fall back to other workers", async () => {
    const crashy = (req: { op: string }, child: { name: string; kill(): void }) => {
      if (req.op === "boom") {
        child.kill();
        return null;
      }
      return { ok: req.op };
    };
    const { p, events } = pool({ respond: crashy }, { readers: 1, maxRestarts: 2 });
    await p.ready();
    for (let i = 0; i < 3; i++) {
      expect((await rejection(p.call("boom", {}, { lane: "read" }))).code).toBe("WORKER_EXITED");
      await sleep(150);
    }
    expect(events.some((e) => e.type === "dead" && e.worker === "reader1")).toBe(true);
    expect(p.stats().workers[1].dead).toBe(true);
    // reads now go to the writer
    expect(await p.call("leads.page")).toBe("leads.page");
    await p.close();
  });

  test("a worker that cannot start is SPAWN_FAILED", async () => {
    const { p } = pool({ spawnFailures: 100 }, { readers: 0, maxRestarts: 1 });
    await sleep(80);
    expect(await rejection(p.call("ping"))).toMatchObject({ code: "SPAWN_FAILED", maybeRan: false });
    await p.close();
  });

  test("a reader that cannot start falls back to the writer", async () => {
    const spawner = new FakeSpawner();
    let spawns = 0;
    // the writer is spawned first and starts; every reader spawn fails
    const spawn = (command: string, args: string[]) => {
      if (spawns++ > 0) throw new Error("ENOENT: rustsale-rul-worker not found");
      return spawner.spawn(command, args);
    };
    const events: PoolEvent[] = [];
    const p = new WorkerPool({ readers: 1, maxRestarts: 1, platform: "linux", spawn, onEvent: (e) => events.push(e) });
    const db = await p.openDb("app.db");
    // asked while the reader is still between failed starts: it waits there, then moves to the writer
    const r = await p.call<Echo>("leads.page", { h: db.h });
    expect(r.worker).toBe(spawner.children[0].name);
    expect(p.stats().workers[1].dead).toBe(true);
    expect(events.some((e) => e.type === "dead" && e.worker === "reader1")).toBe(true);
    expect(await p.call("ping")).toBe("pong");
    await p.close();
  });

  test("a non-quota write error kills the child; the unsent call goes to the new process", async () => {
    const { p, spawner, events } = pool({}, { readers: 0 });
    await p.ready();
    spawner.children[0].failWrites = 1;
    const r = await p.call<Echo>("leads.create");
    expect(r.pid).toBe(spawner.children[1].pid);
    expect(spawner.children[0].got.some((q) => q.op === "leads.create")).toBe(false);
    expect(events.some((e) => e.type === "writeError" && e.worker === "writer")).toBe(true);
    await p.close();
  });

  test("a write error on a call bound to the old process fails it unsent, and the pool retries it", async () => {
    const { p, spawner } = pool({}, { readers: 0 });
    const db = await p.openDb("app.db");
    spawner.children[0].failWrites = 1;
    const r = await p.call<Echo>("leads.create", { h: db.h });
    expect(r.pid).toBe(spawner.children[1].pid);
    expect([...spawner.children[1].dbs.values()]).toEqual([{ path: "app.db", mode: "rw" }]);
    await p.close();
  });
});

describe("resilience (#237)", () => {
  // #6: a worker that answers once and then crashes must not restart for ever.
  const crashAfterReply = (req: { op: string }, child: { kill(): void }) => {
    if (req.op === "boom") {
      child.kill();
      return null;
    }
    return { ok: req.op };
  };

  test("#6: a worker that replies once and then exits, 5 times in a row, becomes dead", async () => {
    const { p, events } = pool({ respond: crashAfterReply }, { readers: 0 });
    await p.ready();
    let served = 0;
    for (let i = 0; i < 5; i++) {
      const hello = await p.call("leads.create").then(
        () => true,
        () => false,
      );
      if (!hello) break;
      served++;
      expect((await rejection(p.call("boom"))).code).toBe("WORKER_EXITED");
    }
    // maxRestarts is 3: the 4th crash in a row finds the budget used up
    expect(served).toBe(4);
    expect(events.some((e) => e.type === "dead" && e.worker === "writer")).toBe(true);
    expect(p.stats().workers[0].dead).toBe(true);
    expect(await rejection(p.call("leads.create"))).toMatchObject({ code: "WORKER_DEAD", maybeRan: false });
    await p.close();
  });

  test("#6: a ping is not a good reply: ping then exit, repeatedly, still ends dead", async () => {
    const { p, events } = pool(
      {
        respond: (req, child) => {
          if (req.op === "ping") setTimeout(() => child.kill(), 0); // answers, then dies
          return { ok: req.op };
        },
      },
      { readers: 0, maxRestarts: 2 },
    );
    // every process answers its first ping and dies right after
    for (let i = 0; i < 6 && !events.some((e) => e.type === "dead"); i++) {
      await p.call("ping").catch(() => undefined);
      await sleep(150);
    }
    expect(events.some((e) => e.type === "dead" && e.worker === "writer")).toBe(true);
    await p.close();
  });

  test("#6: five good replies forgive earlier restarts, so a worker that really works is never dead", async () => {
    const { p, events } = pool({ respond: crashAfterReply }, { readers: 0 });
    await p.ready();
    for (let cycle = 0; cycle < 6; cycle++) {
      for (let i = 0; i < 5; i++) expect(await p.call("leads.create")).toBe("leads.create");
      expect((await rejection(p.call("boom"))).code).toBe("WORKER_EXITED");
    }
    expect(await p.call("leads.create")).toBe("leads.create");
    expect(events.some((e) => e.type === "dead")).toBe(false);
    expect(p.stats().workers[0].restarts).toBe(6);
    await p.close();
  });

  test("respawn: a worker that dies while idle after startup comes back by itself, below the dead threshold", async () => {
    const { p, spawner, events } = pool({}, { readers: 1 });
    const db = await p.openDb("app.db");
    await p.call("leads.page", { h: db.h });
    // lose the writer and the reader while nothing is running, three times; each time five good replies follow
    for (let round = 0; round < 3; round++) {
      p._kill("writer");
      p._kill("reader1");
      await sleep(80);
      const workers = p.stats().workers;
      expect(workers.every((w) => w.pid !== null && !w.dead)).toBe(true);
      for (let i = 0; i < 5; i++) {
        expect((await p.call<Echo>("leads.create", { h: db.h })).h).not.toBe(null);
        await p.call("leads.page", { h: db.h });
      }
    }
    expect(events.some((e) => e.type === "dead")).toBe(false);
    expect(events.filter((e) => e.type === "start").length).toBe(2 + 6);
    expect(spawner.alive().length).toBe(2);
    await p.close();
  });

  test("N1: when the only reader crashes with a read in flight, the read is served by the restarted reader", async () => {
    const { p, spawner } = pool({ delayMs: 30 }, { readers: 1 });
    const db = await p.openDb("app.db");
    await p.call("leads.page", { h: db.h }); // reader1 has opened the db
    const read = p.call<Echo>("leads.page", { h: db.h });
    await sleep(5);
    p._kill("reader1");
    const r = await read;
    expect(r.worker).toBe(spawner.children[2].name); // the new reader1 process, not the writer
    expect(spawner.children[0].got.some((q) => q.op === "leads.page")).toBe(false);
    await p.close();
  });

  test("N1: when every reader crashes together, the reads in flight still succeed and the writer is not used", async () => {
    const { p, spawner } = pool({ delayMs: 30 }, { readers: 2 });
    await p.ready();
    const reads = Array.from({ length: 6 }, (_, i) => p.call<Echo>("leads.page", { i }));
    await sleep(5);
    p._kill("reader1");
    p._kill("reader2");
    const got = await Promise.all(reads);
    expect(got.length).toBe(6);
    expect(got.some((r) => r.worker === spawner.children[0].name)).toBe(false);
    expect(p.stats().workers.some((w) => w.dead)).toBe(false);
    await p.close();
  });

  // B1 (Alice, #242): a read that crashes workers must never reach the writer, or one bad row ends the write path.
  const poison = (req: { op: string }, child: { kill(): void }) => {
    if (req.op === "leads.page") {
      child.kill();
      return null;
    }
    return { ok: req.op };
  };

  test("B1: a read that crashes two readers is an error for the caller and never reaches the writer", async () => {
    const { p, spawner } = pool({ respond: poison }, { readers: 3 });
    await p.ready();
    expect(await rejection(p.call("leads.page"))).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    const sent = spawner.children.flatMap((c) => c.got).filter((q) => q.op === "leads.page").length;
    expect(sent).toBe(2);
    expect(spawner.children[0].got.some((q) => q.op === "leads.page")).toBe(false);
    expect(p.stats().workers[0]).toMatchObject({ dead: false, restarts: 0 });
    await p.close();
  });

  test("B1: 6 bad reads mixed with writes: the writer stays alive and every write goes through", async () => {
    const { p, spawner, events } = pool({ respond: poison }, { readers: 3, maxRestarts: 8 });
    await p.ready();
    for (let i = 0; i < 6; i++) {
      expect((await rejection(p.call("leads.page", { i }))).code).toBe("WORKER_EXITED");
      expect(await p.call("leads.create", { i })).toBe("leads.create");
      await sleep(5);
    }
    expect(spawner.children[0].got.some((q) => q.op === "leads.page")).toBe(false);
    expect(p.stats().workers[0]).toMatchObject({ dead: false, restarts: 0 });
    expect(events.some((e) => e.type === "dead" && e.worker === "writer")).toBe(false);
    expect(await p.call("leads.create")).toBe("leads.create");
    await p.close();
  });

  test("B1: with the only reader dead for good, a read that crashed nothing yet may still use the writer", async () => {
    const { p, spawner } = pool({}, { readers: 1, maxRestarts: 0 });
    await p.ready();
    p._kill("reader1"); // maxRestarts 0: it is dead as soon as it exits
    await sleep(20);
    expect(p.stats().workers[1].dead).toBe(true);
    const r = await p.call<Echo>("leads.page");
    expect(r.worker).toBe(spawner.children[0].name);
    await p.close();
  });

  test("N2: an unkeyed write that reached the writer is never sent again (keyed ones: see #168)", async () => {
    const { p, spawner } = pool({ delayMs: 30 }, { readers: 1 });
    await p.ready();
    const write = rejection(p.call("custom.write"));
    await sleep(5);
    p._kill("writer");
    expect(await write).toMatchObject({ code: "WORKER_EXITED", maybeRan: true });
    await sleep(80);
    const sent = spawner.children.flatMap((c) => c.got).filter((q) => q.op === "custom.write").length;
    expect(sent).toBe(1);
    await p.close();
  });
});

describe("pool lifetime", () => {
  test("close() rejects queued calls with WORKER_CLOSED and later calls too", async () => {
    const { p, spawner } = pool({ delayMs: 50 }, { readers: 0 });
    await p.ready();
    const pending = rejection(p.call("x"));
    await p.close();
    expect((await pending).code).toBe("WORKER_CLOSED");
    expect((await rejection(p.call("x"))).code).toBe("WORKER_CLOSED");
    expect(spawner.children[0].ended).toBe(true);
  });

  test("startWorkerCore is idempotent, opens the db, and can be retried after a failed start", async () => {
    const bad = new FakeSpawner({ spawnFailures: 100 });
    const failed = await rejection(
      startWorkerCore({ dbPath: "/d.db", pool: { platform: "linux", spawn: bad.spawn, readers: 0, maxRestarts: 0 } }),
    );
    expect(failed.code).toBe("SPAWN_FAILED");
    expect(workerCore()).toBe(null);
    const good = new FakeSpawner();
    const opts = { dbPath: "/d.db", pool: { platform: "linux", spawn: good.spawn, readers: 1 } };
    const [a, b] = await Promise.all([startWorkerCore(opts), startWorkerCore(opts)]);
    expect(a).toBe(b);
    expect(workerCore()).toBe(a);
    expect(await startWorkerCore(opts)).toBe(a);
    expect(good.children.length).toBe(2);
    expect([...good.children[0].dbs.values()]).toEqual([{ path: "/d.db", mode: "rw" }]);
    expect(await a.pool.call<Echo>("leads.page", { h: a.db.h }).then((r) => r.op)).toBe("leads.page");
    await stopWorkerCore();
    expect(workerCore()).toBe(null);
    expect(good.alive()).toEqual([]);
  });
});

// RS-V4 #241: the worker is started by the absolute path of the packaged file, never by a name PATH could resolve.
describe("worker command: no PATH lookup (#241)", () => {
  test("by default every child is started by the absolute path of the installed worker", async () => {
    const { p, spawner } = pool();
    await p.ready();
    expect(WORKER_PROGRAM).toBe("/opt/rustsale-v4/rustsale-rul-worker");
    expect(spawner.commands.length).toBe(3);
    // the command is the whole string before the first argument; none is a bare name
    expect(spawner.commands.every((c) => c === WORKER_PROGRAM)).toBe(true);
    expect(spawner.commands.some((c) => c === "rustsale-rul-worker")).toBe(false);
    await p.close();
  });

  test("a bare or relative command is refused before anything starts", () => {
    for (const command of ["rustsale-rul-worker", "./rustsale-rul-worker", "bin/rustsale-rul-worker", "~/.local/bin/rustsale-rul-worker", ""]) {
      const spawner = new FakeSpawner();
      let thrown: unknown = null;
      try {
        new WorkerPool({ command, platform: "linux", spawn: spawner.spawn });
      } catch (e) {
        thrown = e;
      }
      expect(thrown instanceof WorkerError).toBe(true);
      expect((thrown as WorkerError).code).toBe("SPAWN_FAILED");
      expect((thrown as WorkerError).maybeRan).toBe(false);
      expect(spawner.commands).toEqual([]);
    }
  });

  test("an absolute command of the caller (a development build) is used as given", async () => {
    const { p, spawner } = pool({}, { command: "/tmp/build/rustsale-rul-worker" });
    await p.ready();
    expect(spawner.commands.every((c) => c === "/tmp/build/rustsale-rul-worker")).toBe(true);
    await p.close();
  });

  test("a platform the package has no worker for needs an explicit absolute command", () => {
    const spawner = new FakeSpawner();
    let thrown: unknown = null;
    try {
      new WorkerPool({ platform: "macos", spawn: spawner.spawn });
    } catch (e) {
      thrown = e;
    }
    expect((thrown as WorkerError).code).toBe("SPAWN_FAILED");
    expect(spawner.commands).toEqual([]);
    const ok = new WorkerPool({ platform: "macos", command: "/opt/x/rustsale-rul-worker", spawn: spawner.spawn });
    expect(ok instanceof WorkerPool).toBe(true);
    return ok.close();
  });

  test("a missing worker file is reported with its path and the fix", async () => {
    const { p } = pool({ spawnFailures: 100 }, { readers: 0, maxRestarts: 1 });
    await sleep(80);
    const err = await rejection(p.call("ping"));
    expect(err.code).toBe("SPAWN_FAILED");
    expect(err.message).toContain(WORKER_PROGRAM);
    expect(err.message).toContain("missing");
    expect(err.message).toContain("reinstall");
    await p.close();
  });

  test("isAbsolutePath: POSIX and Windows roots only", () => {
    for (const path of ["/opt/x", "C:\\x\\w.exe", "d:/x"]) expect(isAbsolutePath(path)).toBe(true);
    for (const path of ["x", "./x", "../x", "~/x", "x/y", ""]) expect(isAbsolutePath(path)).toBe(false);
  });
});
