// RS-V4 #166 & RS #742: the pool against either the in-process `librsale_worker` (`REAL_WORKER_LIB`) or
// the legacy `rsale-rul-worker` binary (`transport: "process"`).
//   ./test.sh                        -> builds legacy binary and runs on TUI host
//   REAL_WORKER_LIB=/abs/lib.so ./test.sh -> tests in-process `nsh-rul` transport against `librsale_worker.so`
// Headless runs without `REAL_WORKER_LIB` cannot spawn; there the test logs SKIP and passes.
import { expect, open, test } from "nsh/test";

test("pool: writer + 2 ro readers on the real worker", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press("role:button[Pool]");
  await app.waitUntil(
    () => app.shows("text:done Pool") || app.shows("text:failed Pool") || app.shows("text:no process"),
    { timeout: 30000 },
  );
  if (app.shows("text:no process")) {
    console.log("SKIP: no process on this host; run with --target tui or REAL_WORKER_LIB");
    return;
  }
  const texts = app.texts();
  const raw = texts[texts.length - 1];
  console.log(`Pool: ${raw.length > 800 ? raw.slice(0, 800) + "…" : raw}`);
  expect(app.shows("text:done Pool")).toBe(true);
  const r = JSON.parse(raw) as Record<string, unknown>;
  if (r.transport === "in-process") {
    expect(r).toMatchObject({
      transport: "in-process",
      created: 20,
      totals: [20],
      totalsAfterRestart: [20],
      oneRead: 20,
      reader1Generation: 1,
      dead: 0,
      tooLarge: "REQUEST_TOO_LARGE",
      lower: "xin chào",
      missing: "APP_ERROR",
    });
    expect(r.events).toEqual(["start"]);
  } else {
    expect(r).toMatchObject({
      transport: "process",
      created: 20,
      totals: [20],
      totalsAfterRestart: [20],
      oneRead: 20,
      pids: 3,
      reader1Generation: 2,
      dead: 0,
      tooLarge: "REQUEST_TOO_LARGE",
      lower: "xin chào",
      missing: "APP_ERROR",
    });
    expect(r.events).toEqual(["exit", "start"]);
  }
}, 60000);

test("#167: paging shrinks the page under 1 MB, listAll hits -102, spool files round-trip", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press("role:button[Large]");
  await app.waitUntil(
    () => app.shows("text:done Large") || app.shows("text:failed Large") || app.shows("text:no process"),
    { timeout: 60000 },
  );
  if (app.shows("text:no process")) {
    console.log("SKIP: no process on this host; run with --target tui or REAL_WORKER_LIB");
    return;
  }
  const texts = app.texts();
  const raw = texts[texts.length - 1];
  console.log(`Large: ${raw.length > 800 ? raw.slice(0, 800) + "…" : raw}`);
  expect(app.shows("text:done Large")).toBe(true);
  const r = JSON.parse(raw) as Record<string, unknown>;
  expect(r).toMatchObject({
    paged: 30,
    sorted: true,
    firstLimits: [50, 25, 12],
    listAll: -102,
    collected: 30,
    spoolPrefix: true,
    spoolText: "a,b\nKhách,1\n",
    gone: "ENOENT",
  });
}, 90000);
