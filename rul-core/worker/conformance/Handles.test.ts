// RS-V4 #215: the worker's handle table as a fixture table (see handles.ts). Run on the TUI host:
//   PATH="<dir of rustsale-rul-worker>:$PATH" nsh test Handles.test.ts --target tui
import { expect, open, test } from "nsh/test";

const BAD_HANDLE =
  "APP_ERROR: Database handle is not open in this worker (closed, from another worker, or from before a restart)";
const INVALID = "-100: invalid request";
const OPS = [
  "leads.page",
  "leads.get",
  "leads.create",
  "leads.update",
  "leads.updateStatus",
  "leads.listAll",
  "leads.owners",
  "db.info",
  "db.close",
];

test("forged, closed, reused, foreign and mistyped handles get errors; the worker stays up", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press("role:button[Handles]");
  await app.waitUntil(() => app.shows("text:done Handles") || app.shows("text:failed Handles"), {
    timeout: 90000,
  });
  const texts = app.texts();
  const r = JSON.parse(texts[texts.length - 1]) as Record<string, unknown>;
  expect(app.shows("text:done Handles")).toBe(true);

  // Forged: h <= 0 is an invalid request, every other value no one issued is an app error, on every op.
  const forged = r.forged as Record<string, string>;
  for (const op of OPS) {
    for (const name of ["zero", "negative"]) expect(forged[`${op}/${name}`]).toBe(INVALID);
    for (const name of [
      "one",
      "slot15",
      "h4096",
      "h12345",
      "twoPow20",
      "twoPow41plus7",
      "twoPow53minus1",
      "twoPow62",
    ]) {
      expect(forged[`${op}/${name}`]).toBe(BAD_HANDLE);
    }
  }
  expect(Object.keys(forged).length).toBe(OPS.length * 10);

  // Not an integer at all, or missing.
  expect(r.mistyped).toEqual({
    float: INVALID,
    string: INVALID,
    null: INVALID,
    bool: INVALID,
    array: INVALID,
    object: INVALID,
    missing: INVALID,
  });

  // Closed once: every op is an app error; closing again is the same error, never a second free.
  expect(r.closeOnce).toBe("ok");
  expect(r.afterClose).toEqual(Object.fromEntries(OPS.map((op) => [op, BAD_HANDLE])));
  expect(r.closeTwice).toBe(BAD_HANDLE);
  expect(r.closeThrice).toBe(BAD_HANDLE);

  // Slot reuse: a new generation, the old handle stays dead, neighbours are untouched.
  expect(r.distinct16).toBe(16);
  expect(r.reusedDiffers).toBe(true);
  expect(r.reusedSameSlot).toBe(true);
  expect(r.reusedOk).toBe("ok");
  expect(r.victimDead).toBe(BAD_HANDLE);
  expect(r.neighbourOk).toBe("ok");

  // The cap: 16 open at once, a close frees one, 40 open/close cycles leak nothing.
  expect(r.seventeenth).toBe("APP_ERROR: Too many open databases in this worker (max 16): close one first");
  expect(r.openAfterFree).toBe("ok");
  expect(r.cyclesOk).toBe("ok");

  // Another worker process: its handle is dead here, ours is dead there, and neither can close the other's.
  expect(r.otherWorkerOwn).toBe("ok");
  expect(r.otherWorkerHere).toBe(BAD_HANDLE);
  expect(r.thisWorkerThere).toBe(BAD_HANDLE);
  expect(r.otherWorkerCloseHere).toBe(BAD_HANDLE);
  expect(r.neighbourStillOk).toBe("ok");
  expect(r.otherStillOk).toBe("ok");

  expect(r.samePid).toBe(true);
  expect(r.pong).toBe("pong");
  expect(r.strays).toEqual([]);
});
