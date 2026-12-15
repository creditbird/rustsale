// RS-V4 #215: the handle table (`h`) of the worker, as a fixture table. Every op that takes an `h`
// is called with forged, closed, reused, foreign and mistyped handles; each one must answer with
// an error and the worker must keep its pid. `h` is an opaque token (docs/v4/WORKER_PROTOCOL.md §3).
import { RulWorker, WorkerError } from "./worker";

type Report = Record<string, unknown>;

/** `ok` or `<code>: <message>` of one call. */
async function outcome(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => "ok",
    (e: unknown) => (e instanceof WorkerError ? `${e.code}: ${e.message}` : String(e)),
  );
}

const PAGE = { query: { sort: "name" }, limit: 50 };

/** Ops that read the `h` of their request, with the other members they need to get that far. */
const OPS: [string, Record<string, unknown>][] = [
  ["leads.page", PAGE],
  ["leads.get", { id: 1 }],
  ["leads.create", { name: "X", company: "Y", status: "New", value: 1, owner: "Lan", email: "", phone: "" }],
  ["leads.update", { id: 1, name: "X" }],
  ["leads.updateStatus", { id: 1, status: "Won" }],
  ["leads.listAll", {}],
  ["leads.owners", {}],
  ["db.info", {}],
  ["db.close", {}],
];

/** Handles no one issued: the QA values of #161 B1 (12345, 4096, 2^62) and the edges around them. */
const FORGED: [string, number][] = [
  ["zero", 0],
  ["one", 1],
  ["slot15", 15],
  ["h4096", 4096],
  ["h12345", 12345],
  ["negative", -1],
  ["twoPow20", 2 ** 20],
  ["twoPow41plus7", 2 ** 41 + 7],
  ["twoPow53minus1", 2 ** 53 - 1],
  ["twoPow62", 2 ** 62],
];

/** Members of `h` that are not an integer at all: invalid request (`-100`), never a crash. */
const MISTYPED: [string, unknown][] = [
  ["float", 1.5],
  ["string", "12345"],
  ["null", null],
  ["bool", true],
  ["array", [1]],
  ["object", { h: 1 }],
];

export async function handles(w: RulWorker, strays: string[]): Promise<Report> {
  const out: Report = {};
  const pid = w.pid;
  const strayCount = strays.length;
  const open = () =>
    w.call<{ h: number }>("db.open", { path: "conformance.db", mode: "rw" }).then((r) => r.h);
  const page = (h: number) => outcome(w.call("leads.page", { h, ...PAGE }));

  // 1. Forged handles on every op that takes one.
  const forged: Record<string, string> = {};
  for (const [op, rest] of OPS) {
    for (const [name, h] of FORGED) forged[`${op}/${name}`] = await outcome(w.call(op, { h, ...rest }));
  }
  out.forged = forged;

  // 2. Mistyped / missing `h`.
  const mistyped: Record<string, string> = {};
  for (const [name, h] of MISTYPED) mistyped[name] = await outcome(w.call("leads.page", { h, ...PAGE }));
  mistyped.missing = await outcome(w.call("leads.page", PAGE));
  out.mistyped = mistyped;

  // 3. Closed handle: every op, then close twice.
  const closedH = await open();
  out.closeOnce = await outcome(w.call("db.close", { h: closedH }));
  const afterClose: Record<string, string> = {};
  for (const [op, rest] of OPS) afterClose[op] = await outcome(w.call(op, { h: closedH, ...rest }));
  out.afterClose = afterClose;
  out.closeTwice = await outcome(w.call("db.close", { h: closedH }));
  out.closeThrice = await outcome(w.call("db.close", { h: closedH }));

  // 4. Slot reuse (ABA): the freed slot is reissued with a new generation, the old h stays dead.
  const all: number[] = [];
  for (let i = 0; i < 16; i++) all.push(await open());
  out.distinct16 = new Set(all).size;
  const victim = all[3];
  await w.call("db.close", { h: victim });
  const reused = await open();
  out.reusedDiffers = reused !== victim;
  out.reusedSameSlot = (reused & 0xf) === (victim & 0xf);
  out.reusedOk = await page(reused);
  out.victimDead = await page(victim);
  out.neighbourOk = await page(all[4]);

  // 5. The cap: the 17th open is an app error, a close frees one, nothing leaks after 40 cycles.
  out.seventeenth = await outcome(w.call("db.open", { path: "conformance.db", mode: "rw" }));
  await w.call("db.close", { h: reused });
  out.openAfterFree = await outcome(w.call("db.open", { path: "conformance.db", mode: "rw" }));
  await w.call("db.close", { h: all[0] });
  for (let i = 0; i < 40; i++) await w.call("db.close", { h: await open() });
  out.cyclesOk = await outcome(w.call("db.open", { path: "conformance.db", mode: "rw" }));

  // 6. A second worker process: its handle is not valid in this one, and the other way round.
  const strays2: string[] = [];
  const w2 = new RulWorker({ onStray: (l) => strays2.push(l) });
  try {
    const h2 = await w2.call<{ h: number }>("db.open", { path: "conformance.db", mode: "rw" }).then((r) => r.h);
    out.otherWorkerOwn = await outcome(w2.call("leads.page", { h: h2, ...PAGE }));
    out.otherWorkerHere = await page(h2);
    out.thisWorkerThere = await outcome(w2.call("leads.page", { h: all[4], ...PAGE }));
    // A handle of another worker must not close or free a slot here either.
    out.otherWorkerCloseHere = await outcome(w.call("db.close", { h: h2 }));
    out.neighbourStillOk = await page(all[4]);
    out.otherStillOk = await outcome(w2.call("leads.page", { h: h2, ...PAGE }));
  } finally {
    w2.close();
  }

  out.samePid = w.pid === pid;
  out.pong = await w.call("ping");
  out.strays = strays.slice(strayCount);
  for (const h of all) if (h !== victim) await outcome(w.call("db.close", { h }));
  return out;
}
