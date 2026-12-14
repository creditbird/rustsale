// Runs against the real worker on a desktop development host:
//   PATH="<dir of rustsale-rul-worker>:$PATH" nsh test --target tui
// (headless runs have no `process`; the TUI host does, with a data directory per `open`).
import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

async function runScenario(name: string, timeout = 20000): Promise<{ app: App; r: Record<string, unknown> }> {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press(`role:button[${name}]`);
  await app.waitUntil(() => app.shows(`text:done ${name}`) || app.shows(`text:failed ${name}`), { timeout });
  const texts = app.texts();
  const raw = texts[texts.length - 1];
  console.log(`${name}: ${raw.length > 600 ? raw.slice(0, 600) + "…" : raw}`);
  expect(app.shows(`text:done ${name}`)).toBe(true);
  return { app, r: JSON.parse(raw) };
}

test("ping, conv.normalize and leads.page round trip", async () => {
  const { r } = await runScenario("Smoke");
  expect(r).toMatchObject({ pong: "pong", channel: "messenger", items: 3, total: 3, lower: "xin chào", unknown: -104 });
  expect(r.missing).toBe("APP_ERROR: Database query error: Query returned no rows");
});

test("16 concurrent calls are multiplexed by id", async () => {
  const { r } = await runScenario("Concurrent");
  expect(r.answered).toBe(16);
  expect(r.sizes).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  expect(r.inFlight).toBe(0);
});

test("a malformed line gets an error reply and the worker stays up", async () => {
  const { r } = await runScenario("Malformed");
  expect(r.pong).toBe("pong");
  expect(r.samePid).toBe(true);
  expect(r.strays).toEqual([
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}',
    '{"id":null,"err":{"code":-107,"message":"id must be a number, string or null (max 128 bytes)"}}',
    '{"id":7,"err":{"code":-100,"message":"invalid request"}}',
  ]);
});

test("a crash rejects pending calls and the client restarts the worker", async () => {
  const { r } = await runScenario("Crash");
  expect(r.other).toEqual([]);
  expect((r.rejected as number) + (r.resolved as number)).toBe(16);
  expect(r.rejected as number).toBeGreaterThan(0);
  expect(r.restarted).toBe(true);
  expect(r.pong).toBe("pong");
});

test("pages over the 1 MB reply buffer stop at the byte budget and the worker stays up (QA B1 of #247, #261)", async () => {
  const { r } = await runScenario("BigPage", 60000);
  expect(r).toEqual({
    timeline100Partial: true,
    identity100Partial: true,
    timelineWalk: { pages: 4, distinct: 60, err: null },
    identityWalk: { pages: 4, distinct: 60, err: null },
    timeline5: 5,
    identity5: 5,
    pong: "pong",
    samePid: true,
  });
});

test("payloads near the limits", async () => {
  const { r } = await runScenario("Limits");
  expect(r.near512k).toBe(500 * 1024);
  expect(r.over512k).toBe("REQUEST_TOO_LARGE");
  expect(r.write1200k).toBe("ERR_NSH_QUOTA_EXCEEDED");
  expect(r.pongAfter).toBe("pong");
  expect(r.strays).toEqual([
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}',
    '{"id":null,"err":{"code":-106,"message":"request line of 1048576 bytes or more"}}',
  ]);
});

const BAD_HANDLE =
  "APP_ERROR: Database handle is not open in this worker (closed, from another worker, or from before a restart)";
const BAD_PATH =
  "APP_ERROR: Database path must be relative to the data dir: no '..' segment, no leading slash or drive letter, no 'file:' prefix";

test("bad handles, paths, NUL bytes and long lines get errors, the worker stays up", async () => {
  const { r } = await runScenario("Hardening", 60000);
  expect(r).toMatchObject({
    hSafeInt: true,
    validPage: "ok",
    bogus: BAD_HANDLE,
    bogusBig: BAD_HANDLE,
    otherGen: BAD_HANDLE,
    otherSlot: BAD_HANDLE,
    afterClose: BAD_HANDLE,
    closeTwice: BAD_HANDLE,
    reopenNewH: true,
    seventeenth: "APP_ERROR: Too many open databases in this worker (max 16): close one first",
    afterFree: "ok",
    nulPath: "-100: invalid request",
    dotdot: BAD_PATH,
    dotdotInner: BAD_PATH,
    dotdotBackslash: BAD_PATH,
    absolute: BAD_PATH,
    backslashRoot: BAD_PATH,
    drive: BAD_PATH,
    fileUri: BAD_PATH,
    empty: BAD_PATH,
    dotsInName: "ok",
    pongAfterLines: "pong",
    samePid: true,
    restarted: true,
    pongAfterCrash: "pong",
    preRestart: BAD_HANDLE,
  });
  expect(r.lineStrays).toEqual([
    '{"id":"n2","err":{"code":-100,"message":"invalid request"}}',
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}', // 1,000,000 B
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}', // 1,000,001 B
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}', // 1,048,575 B
    '{"id":null,"err":{"code":-106,"message":"request line of 1048576 bytes or more"}}', // 1,048,576 B
  ]);
});

test("a call past callTimeoutMs rejects with TIMEOUT and the worker is restarted", async () => {
  const { r } = await runScenario("Timeout");
  expect(r).toMatchObject({ code: "TIMEOUT", restarted: true, inFlight: 0 });
});

// RS-V4 #354: the state machine of the queue's pause button, on the real worker and a real SQLite file.
test("googleMaps.pauseQueuedJob: only a queued job is paused; every other state, bad argument and handle is refused", async () => {
  const { r } = await runScenario("PauseJob", 60000);
  const REFUSED = "APP_ERROR: only a queued scrape job can be paused";
  expect(r.seedExit).toBe(0);
  expect(r.keyedSeedExit).toBe(0);
  const before = r.before as Record<string, unknown>;
  const after = r.after as Record<string, unknown>;
  expect(before).toMatchObject({ status: "queued", action_required: "blocked", event_sequence: 5, version: 7 });
  expect(r.queued).toEqual({ id: "j-queued", status: "paused" });
  expect(after).toMatchObject({ status: "paused", action_required: null, event_sequence: 6, version: 8 });
  expect(after.updated_at).not.toBe(before.updated_at);
  expect(r.refused).toEqual({
    running: "APP_ERROR: scrape job is already active",
    paused: REFUSED,
    completed: REFUSED,
    cancelled: REFUSED,
    failed: REFUSED,
    partial: REFUSED,
    interrupted: REFUSED,
  });
  expect(Object.values(r.untouched as Record<string, boolean>).every((v) => v)).toBe(true);
  expect(r.again).toBe(REFUSED);
  expect(r.afterAgain).toEqual(after);
  expect(r.keyed).toEqual({ id: "j-keyed", status: "paused" });
  expect(r.missing).toBe("APP_ERROR: scrape job was not found");
  expect(r.max128).toBe("APP_ERROR: scrape job was not found");
  const INVALID = "-100: invalid request";
  expect(r.bad).toEqual({
    noJobId: INVALID,
    emptyJobId: INVALID,
    longJobId: INVALID,
    numberJobId: INVALID,
    noHandle: INVALID,
    stringHandle: INVALID,
    zeroHandle: INVALID,
    floatHandle: INVALID,
    forgedHandle: BAD_HANDLE,
  });
  expect(r.pong).toBe("pong");
  expect(r.samePid).toBe(true);
  expect(r.noStrays).toBe(true);
});
