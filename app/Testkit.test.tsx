import { expect, test } from "nsh/test";
import { MAX_REQUEST_BYTES, WorkerError } from "./worker";
import {
  FakeWorker,
  FakeWorkerChild,
  MAX_PARSE_BYTES,
  MAX_REPLY_BYTES,
  MAX_REQUEST_LINE,
  rawId,
} from "./testkit/fakeWorker";
import { demoConversations, demoJobs } from "./testkit/fixtures";
import { MARKER, TEMP_DIR, memoryFs, namesRealData, normalize, prepareSandbox, shotsOnlyFrom, tempDir, throwawayError } from "./testkit/sandbox";
import { seededPool } from "./testkit/seedOps";

const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** The error a promise rejects with (fails the test when it resolves). */
async function rejection(promise: Promise<unknown>): Promise<WorkerError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkerError) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

/** A request line of exactly `size` UTF-8 bytes (without the newline), padded through `args.pad`. */
function lineOfSize(size: number): string {
  const base = '{"id":1,"op":"ping","args":{"pad":""}}';
  return `{"id":1,"op":"ping","args":{"pad":"${"y".repeat(size - utf8(base))}"}}`;
}

test("ping answers pong; the id comes back as the raw JSON text", async () => {
  const w = new FakeWorker();
  expect(await w.handleLine('{"id":7,"op":"ping"}')).toBe('{"id":7,"ok":"pong"}');
  expect(await w.handleLine('{"id":"a-1","op":"ping"}')).toBe('{"id":"a-1","ok":"pong"}');
  expect(await w.handleLine('{"id":null,"op":"ping","args":{}}\r')).toBe('{"id":null,"ok":"pong"}');
  expect(await w.handleLine('{"id":1.0,"op":"ping"}')).toBe('{"id":1.0,"ok":"pong"}');
  expect(await w.handleLine('{"id":9007199254740993,"op":"ping"}')).toBe('{"id":9007199254740993,"ok":"pong"}');
  expect(await w.handleLine('{"id":"a\\u0041\\/b\\"","op":"ping"}')).toBe('{"id":"a\\u0041\\/b\\"","ok":"pong"}');
  expect(await w.handleLine('{ "op" : "ping" , "id" : 12 }')).toBe('{"id":12,"ok":"pong"}');
  expect(rawId('{"args":{"id":5},"id":"x"}')).toBe('"x"');
});

test("protocol errors carry the documented negative codes and the worker stays up", async () => {
  const w = new FakeWorker();
  expect(parse(await w.handleLine("not json"))).toEqual({ id: null, err: { code: -100, message: "invalid request" } });
  expect(parse(await w.handleLine("[1]"))).toMatchObject({ id: null, err: { code: -100 } });
  expect(parse(await w.handleLine('{"op":"ping"}'))).toMatchObject({ id: null, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":1}'))).toMatchObject({ id: 1, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":1,"op":"ping","args":[]}'))).toMatchObject({ id: 1, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":{},"op":"ping"}'))).toMatchObject({ id: null, err: { code: -107 } });
  expect(parse(await w.handleLine('{"id":2,"op":"nope"}'))).toEqual({ id: 2, err: { code: -104, message: "unsupported op" } });
  expect(await w.handleLine('{"id":3,"op":"ping"}')).toBe('{"id":3,"ok":"pong"}');
});

test("limits: each boundary is accepted at the limit and refused one byte over", async () => {
  const w = new FakeWorker({ big: (args) => "x".repeat(Number(args.n)) });
  // id: 128 bytes of raw JSON text
  expect(parse(await w.handleLine(`{"id":"${"i".repeat(126)}","op":"ping"}`))).toMatchObject({ ok: "pong" });
  expect(parse(await w.handleLine(`{"id":"${"i".repeat(127)}","op":"ping"}`))).toMatchObject({ id: null, err: { code: -107 } });
  // request line the parser accepts: 524,288 bytes
  expect(parse(await w.handleLine(lineOfSize(MAX_PARSE_BYTES)))).toMatchObject({ id: 1, ok: "pong" });
  expect(parse(await w.handleLine(lineOfSize(MAX_PARSE_BYTES + 1)))).toEqual({ id: null, err: { code: -100, message: "invalid request" } });
  // request line buffer: 1,048,576 bytes (over the parser limit, so -100 until one byte over)
  expect(parse(await w.handleLine(lineOfSize(MAX_REQUEST_LINE)))).toMatchObject({ id: null, err: { code: -100 } });
  expect(parse(await w.handleLine(lineOfSize(MAX_REQUEST_LINE + 1)))).toMatchObject({ id: null, err: { code: -106 } });
  // reply: 1,000,000 bytes, counted over the whole reply line `{"id":..,"ok":..}`
  const overhead = utf8('{"id":1,"ok":""}');
  const atLimit = await w.handleLine(`{"id":1,"op":"big","args":{"n":${MAX_REPLY_BYTES - overhead}}}`);
  expect(utf8(atLimit)).toBe(MAX_REPLY_BYTES);
  expect(parse(atLimit)).toMatchObject({ id: 1 });
  expect(parse(await w.handleLine(`{"id":1,"op":"big","args":{"n":${MAX_REPLY_BYTES - overhead + 1}}}`))).toEqual({
    id: 1,
    err: { code: -102, message: "reply larger than 1000000 bytes" },
  });
});

test("replies come back in request order even when an earlier op is slower", async () => {
  const w = new FakeWorker({
    slow: async () => {
      await sleep(30);
      return "slow";
    },
  });
  const order: string[] = [];
  const first = w.handleLine('{"id":1,"op":"slow"}').then((reply) => order.push(reply));
  const second = w.handleLine('{"id":2,"op":"ping"}').then((reply) => order.push(reply));
  await Promise.all([first, second]);
  expect(order).toEqual(['{"id":1,"ok":"slow"}', '{"id":2,"ok":"pong"}']);
});

test("lines the pool never sends (over 512 KiB, bad id) are answered with id null through a child", async () => {
  const child = new FakeWorkerChild(new FakeWorker());
  const got: string[] = [];
  child.on("stdout", ((line: string) => got.push(line)) as (p: never) => void);
  child.write(`${lineOfSize(MAX_PARSE_BYTES + 1)}\n`);
  child.write(`${lineOfSize(MAX_REQUEST_LINE + 1)}\n`);
  child.write('{"id":[1],"op":"ping"}\n');
  child.write('{"id":4,"op":"ping"}\n');
  while (got.length < 4) await sleep(5);
  expect(got.map((line) => parse(line).id)).toEqual([null, null, null, 4]);
  expect(got.map((line) => (parse(line).err as { code?: number } | undefined)?.code)).toEqual([-100, -106, -107, undefined]);
  child.end();
});

test("through the real pool: a domain error is APP_ERROR with maybeRan, a protocol error keeps its code", async () => {
  const { pool } = seededPool();
  try {
    const domain = await rejection(pool.call("test.fail"));
    expect(domain).toMatchObject({ code: "APP_ERROR", message: "Database query error: Query returned no rows", maybeRan: true });
    const err = await rejection(pool.call("test.nope"));
    expect(err).toMatchObject({ name: "WorkerError", code: -104, message: "unsupported op", maybeRan: true });
    expect(await pool.call("ping")).toBe("pong");
  } finally {
    await pool.close();
  }
});

test("through the real pool: the client guard answers REQUEST_TOO_LARGE before the worker sees anything", async () => {
  const { pool, workers } = seededPool();
  try {
    await pool.ready();
    const before = workers.reduce((n, w) => n + w.seen.length, 0);
    const err = await rejection(pool.call("util.lower", { s: "a".repeat(MAX_REQUEST_BYTES) }));
    expect(err).toMatchObject({ code: "REQUEST_TOO_LARGE", maybeRan: false });
    expect(workers.reduce((n, w) => n + w.seen.length, 0)).toBe(before);
  } finally {
    await pool.close();
  }
});

test("through the real pool: a reply that does not fit is -102 and the worker stays up", async () => {
  const { pool, workers } = seededPool();
  try {
    await pool.ready();
    for (const w of workers) w.serve("test.big", () => "x".repeat(MAX_REPLY_BYTES));
    const err = await rejection(pool.call("test.big"));
    expect(err).toMatchObject({ code: -102, maybeRan: true });
    expect(await pool.call("ping")).toBe("pong");
  } finally {
    await pool.close();
  }
});

test("a non-domain error from a handler is recorded in worker.failures and still replies -100", async () => {
  const { pool, workers } = seededPool();
  try {
    for (const w of workers) w.serve("test.bug", () => (null as unknown as { x: number }).x);
    const err = await rejection(pool.call("test.bug"));
    expect(err).toMatchObject({ code: -100 });
    const failed = workers.flatMap((w) => w.failures);
    expect(failed).toHaveLength(1);
    expect(failed[0].op).toBe("test.bug");
    expect(await pool.call("ping")).toBe("pong");
  } finally {
    await pool.close();
  }
});

test("through the real pool: the seed ops give what Demo.seed and Demo.seedZaloAccount resolve; seeding twice adds nothing", async () => {
  const { pool, state } = seededPool();
  try {
    expect(await pool.call("test.seed")).toEqual({ longConversationId: 1, longConversationMessages: 30 });
    expect(await pool.call("test.seed")).toEqual({ longConversationId: 1, longConversationMessages: 30 });
    expect(state.conversations).toHaveLength(3);
    expect(state.jobs).toHaveLength(4);
    expect(await pool.call("test.seedZaloAccount")).toEqual({ accountKey: "demo-zalo-uid" });
    expect(await pool.call("test.seedZaloAccount")).toEqual({ accountKey: "demo-zalo-uid" });
    const db = await pool.openDb("/tmp/rs187-fake.db");
    const job = await pool.call<{ units: { id: string; status: string }[] }>("test.job", { h: db.h, id: "demo-job-3" });
    expect(job.units.map((u) => [u.id, u.status])).toEqual([
      ["demo-job-3-unit", "completed"],
      ["demo-job-3-failed", "failed"],
    ]);
    await pool.closeDb(db);
    const closed = await rejection(pool.call("test.job", { h: db.h, id: "demo-job-3" }));
    expect(closed).toMatchObject({ code: "INVALID_CALL", maybeRan: false });
  } finally {
    await pool.close();
  }
});

test("fixtures match the native seed: counts, unread line, sticker and photo, the retry jobs", () => {
  const [one, two, three] = demoConversations();
  expect([one.messages.length, two.messages.length, three.messages.length]).toEqual([30, 4, 5]);
  expect(demoConversations().map((c) => [c.kind, c.status, c.lastMessageAt])).toEqual([
    ["direct", "active", "2026-07-20T09:00:00.000Z"],
    ["direct", "active", "2026-07-20T09:00:00.000Z"],
    ["direct", "active", "2026-07-20T09:00:00.000Z"],
  ]);
  expect(one.messages[0].text).toBe("Anh/chị cho em hỏi báo giá lô hàng số 0 ạ?");
  expect(one.messages[0].senderIdentity).toBe("demo-thread-1");
  expect(one.messages[1].text).toBe("Dạ em gửi báo giá lô 1 trong hôm nay ạ.");
  expect(one.messages[1].senderIdentity).toBeNull();
  expect(three.messages.map((m) => m.contentType)).toEqual(["text", "text", "sticker", "image", "text"]);
  expect(three.messages[4]).toMatchObject({
    providerMessageId: "demo-thread-3-unread",
    direction: "inbound",
    text: "Bên mình còn hàng không ạ?",
    at: "2026-07-20T08:20:00.000Z",
    senderIdentity: "demo-thread-3",
  });
  const jobs = demoJobs(25);
  expect(jobs.map((j) => [j.id, j.status, j.places.length, j.processedUnits, j.totalUnits, j.qualified])).toEqual([
    ["demo-job-1", "completed", 25, 10, 10, 25],
    ["demo-job-2", "paused", 5, 5, 10, 5],
    ["demo-job-3", "partial", 3, 1, 2, 3],
    ["demo-job-4", "partial", 3, 3, 10, 3],
  ]);
  expect(jobs[0]).toMatchObject({ mode: "keyword", headless: true, startedAt: "2026-07-20T09:00:00.000Z" });
  expect(jobs[0].places[0].phone).toBeNull();
  expect(jobs[0].places[1].phone).toBe("0910000137");
  expect(jobs[0].places[0].name).toBe("quán cà phê số 0");
  expect(jobs[0].places[2]).toMatchObject({ detailStatus: "completed", importStatus: "pending", dedupKey: "demo-job-1:2" });
  expect(jobs[2]).toMatchObject({ totalUnits: 2, processedUnits: 1, failedUnits: 1 });
  expect(jobs[2].units[1]).toEqual({
    id: "demo-job-3-failed",
    jobId: "demo-job-3",
    unitKey: "unit-failed",
    status: "failed",
    attemptCount: 4,
    lastErrorKind: "navigation_timeout",
    lastErrorMessage: "navigation timed out",
    at: "2026-07-20T09:00:00.000Z",
  });
  expect(jobs.map((j) => j.units.length)).toEqual([1, 1, 2, 1]);
  expect(jobs[3].places[0].enrichmentStatus).toBe("failed");
  expect(jobs[3].places[1].enrichmentStatus).toBe("pending");
});

test("the sandbox rules: real data folders, relative paths and folders outside temp are refused", async () => {
  expect(namesRealData("/tmp/com.rustsale.crm.v3-dev/x")).toBe(true);
  expect(namesRealData("/tmp/Com.RustSale.CRM")).toBe(true);
  expect(namesRealData("/tmp/rustsale-v4")).toBe(true);
  expect(namesRealData("/tmp/rsale")).toBe(true);
  expect(namesRealData("/tmp/com.rsale.crm")).toBe(true);
  expect(namesRealData("/tmp/rsale-test-1")).toBe(false);
  expect(namesRealData("/tmp/rustsale-v4-test-1")).toBe(false);
  expect(throwawayError("/home/u/x", "/tmp")).not.toBeNull();
  expect(throwawayError("/tmp/x", "/tmp")).toBeNull();
  expect(throwawayError("/tmpx/x", "/tmp")).not.toBeNull();
  expect(shotsOnlyFrom(undefined, "a")).toBeNull();
  expect(shotsOnlyFrom("0", "a")).toBeNull();
  expect(shotsOnlyFrom("1", undefined)).toBe("");
  expect(shotsOnlyFrom("1", "dashboard,leads")).toBe("dashboard,leads");
  expect(normalize("/tmp//a/./b/../c")).toBe("/tmp/a/c");
  expect(() => normalize("tmp/x")).toThrow();
  expect(await tempDir()).toBe(TEMP_DIR);
  const fs = memoryFs();
  const dir = `${TEMP_DIR}/rs187-sandbox`;
  await prepareSandbox(dir, fs);
  expect(fs.files.has(`${dir}/${MARKER}`)).toBe(true);
  await prepareSandbox(dir, fs);
  await expect(prepareSandbox(`${TEMP_DIR}/com.rustsale.crm-x`, fs)).rejects.toThrow();
  await expect(prepareSandbox("/home/u/demo", fs)).rejects.toThrow();
  await expect(prepareSandbox("tmp/relative", fs)).rejects.toThrow();
  await expect(prepareSandbox(`${TEMP_DIR}/../etc/x`, fs)).rejects.toThrow();
  fs.files.set(`${TEMP_DIR}/busy/file`, "x");
  await expect(prepareSandbox(`${TEMP_DIR}/busy`, fs)).rejects.toThrow();
});
