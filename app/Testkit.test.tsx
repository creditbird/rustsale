import { expect, test } from "nsh/test";
import { DomainError, FakeWorker } from "./testkit/fakeWorker";
import { demoConversations, demoJobs } from "./testkit/fixtures";
import { MARKER, memoryFs, namesRealData, normalize, prepareSandbox, shotsOnlyFrom, tempDir, throwawayError } from "./testkit/sandbox";
import { seededWorker } from "./testkit/seedOps";
import { WorkerCallError } from "./testkit/transport";

const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;

test("ping answers pong and the id is copied back verbatim", async () => {
  const w = new FakeWorker();
  expect(parse(await w.handleLine('{"id":7,"op":"ping"}'))).toEqual({ id: 7, ok: "pong" });
  expect(parse(await w.handleLine('{"id":"a-1","op":"ping"}'))).toEqual({ id: "a-1", ok: "pong" });
  expect(parse(await w.handleLine('{"id":null,"op":"ping","args":{}}\r'))).toEqual({ id: null, ok: "pong" });
});

test("protocol errors carry the documented negative codes and the worker stays up", async () => {
  const w = new FakeWorker();
  expect(parse(await w.handleLine("not json"))).toEqual({ id: null, err: { code: -100, message: "invalid request" } });
  expect(parse(await w.handleLine("[1]"))).toMatchObject({ id: null, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":1}'))).toMatchObject({ id: 1, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":1,"op":"ping","args":[]}'))).toMatchObject({ id: 1, err: { code: -100 } });
  expect(parse(await w.handleLine('{"id":{},"op":"ping"}'))).toMatchObject({ id: null, err: { code: -107 } });
  expect(parse(await w.handleLine('{"id":2,"op":"nope"}'))).toEqual({ id: 2, err: { code: -104, message: "unsupported op" } });
  expect(parse(await w.handleLine('{"id":3,"op":"ping"}'))).toEqual({ id: 3, ok: "pong" });
});

test("size limits: a long id, a long line and a big reply are refused", async () => {
  const w = new FakeWorker({ big: () => "x".repeat(1_000_001) });
  expect(parse(await w.handleLine(JSON.stringify({ id: "i".repeat(200), op: "ping" })))).toMatchObject({ err: { code: -107 } });
  const pad = "y".repeat(600_000);
  expect(parse(await w.handleLine(JSON.stringify({ id: 1, op: "ping", args: { pad } })))).toMatchObject({ id: null, err: { code: -100 } });
  expect(parse(await w.handleLine(`{"id":1,"op":"ping","args":{"pad":"${"z".repeat(1_100_000)}"}}`))).toMatchObject({ err: { code: -106 } });
  expect(parse(await w.handleLine('{"id":9,"op":"big"}'))).toEqual({ id: 9, err: { code: -102, message: "reply larger than 1000000 bytes" } });
});

test("a domain error is a string err; the transport turns both kinds into WorkerCallError", async () => {
  const w = new FakeWorker({
    gone: () => {
      throw new DomainError("Database query error: Query returned no rows");
    },
  });
  expect(parse(await w.handleLine('{"id":1,"op":"gone"}'))).toEqual({ id: 1, err: "Database query error: Query returned no rows" });
  const t = w.transport();
  await expect(t.send("gone")).rejects.toMatchObject({ code: null, message: "Database query error: Query returned no rows" });
  await expect(t.send("nope")).rejects.toMatchObject({ name: "WorkerCallError" });
  await expect(t.send("nope")).rejects.toMatchObject({ code: -104 });
  expect(await t.send("ping")).toBe("pong");
});

test("the seed ops give what Demo.seed and Demo.seedZaloAccount resolve, and seeding twice adds nothing", async () => {
  const { worker, state } = seededWorker();
  const t = worker.transport();
  expect(await t.send("test.seed")).toEqual({ longConversationId: 1, longConversationMessages: 30 });
  expect(await t.send("test.seed")).toEqual({ longConversationId: 1, longConversationMessages: 30 });
  expect(state.conversations).toHaveLength(3);
  expect(state.jobs).toHaveLength(4);
  expect(await t.send("test.seedZaloAccount")).toEqual({ accountKey: "demo-zalo-uid" });
  expect(await t.send("test.seedZaloAccount")).toEqual({ accountKey: "demo-zalo-uid" });
});

test("fixtures match the native seed: counts, unread line, sticker and photo, the retry jobs", () => {
  const [one, two, three] = demoConversations();
  expect([one.messages.length, two.messages.length, three.messages.length]).toEqual([30, 4, 5]);
  expect(one.messages[0].text).toBe("Anh/chị cho em hỏi báo giá lô hàng số 0 ạ?");
  expect(one.messages[1].text).toBe("Dạ em gửi báo giá lô 1 trong hôm nay ạ.");
  expect(three.messages.map((m) => m.contentType)).toEqual(["text", "text", "sticker", "image", "text"]);
  expect(three.messages[4]).toMatchObject({ providerMessageId: "demo-thread-3-unread", direction: "inbound", text: "Bên mình còn hàng không ạ?" });
  const jobs = demoJobs(25);
  expect(jobs.map((j) => [j.id, j.status, j.places.length])).toEqual([
    ["demo-job-1", "completed", 25],
    ["demo-job-2", "paused", 5],
    ["demo-job-3", "partial", 3],
    ["demo-job-4", "partial", 3],
  ]);
  expect(jobs[0].places[0].phone).toBeNull();
  expect(jobs[0].places[1].phone).toBe("0910000137");
  expect(jobs[0].places[0].name).toBe("quán cà phê số 0");
  expect(jobs[2]).toMatchObject({ totalUnits: 2, processedUnits: 1, failedUnits: 1 });
  expect(jobs[3].places[0].enrichmentStatus).toBe("failed");
});

test("the sandbox rules: real data folders and folders outside temp are refused", async () => {
  expect(namesRealData("/tmp/com.rustsale.crm.v3-dev/x")).toBe(true);
  expect(namesRealData("/tmp/Com.RustSale.CRM")).toBe(true);
  expect(namesRealData("/tmp/rustsale-v4")).toBe(true);
  expect(namesRealData("/tmp/rustsale-v4-test-1")).toBe(false);
  expect(throwawayError("/home/u/x", "/tmp")).not.toBeNull();
  expect(throwawayError("/tmp/x", "/tmp")).toBeNull();
  expect(throwawayError("/tmpx/x", "/tmp")).not.toBeNull();
  expect(shotsOnlyFrom(undefined, "a")).toBeNull();
  expect(shotsOnlyFrom("0", "a")).toBeNull();
  expect(shotsOnlyFrom("1", undefined)).toBe("");
  expect(shotsOnlyFrom("1", "dashboard,leads")).toBe("dashboard,leads");
  expect(normalize("/tmp//a/./b/../c")).toBe("/tmp/a/c");
  const temp = await tempDir();
  const fs = memoryFs();
  const dir = `${temp}/rs187-sandbox`;
  await prepareSandbox(dir, fs);
  expect(fs.files.has(`${dir}/${MARKER}`)).toBe(true);
  await prepareSandbox(dir, fs);
  await expect(prepareSandbox(`${temp}/com.rustsale.crm-x`, fs)).rejects.toThrow();
  await expect(prepareSandbox("/home/u/demo", fs)).rejects.toThrow();
  await expect(prepareSandbox(`${temp}/../etc/x`, fs)).rejects.toThrow();
  fs.files.set(`${temp}/busy/file`, "x");
  await expect(prepareSandbox(`${temp}/busy`, fs)).rejects.toThrow();
});
