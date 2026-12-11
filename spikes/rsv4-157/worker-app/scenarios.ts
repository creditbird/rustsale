// Scenarios the spike app runs against the real worker. Each returns a JSON-able report;
// the tests press the matching button and assert on it.
import { MAX_REQUEST_BYTES, RulWorker, WorkerError } from "./worker";

const now: () => number =
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? () => performance.now()
    : () => Date.now();

type Report = Record<string, unknown>;

function errCode(e: unknown): unknown {
  return e instanceof WorkerError ? e.code : String(e);
}

async function openDb(w: RulWorker): Promise<number> {
  const r = await w.call<{ h: number }>("db.open", { path: "spike.db", mode: "rw" });
  return r.h;
}

async function seed(w: RulWorker, h: number, n: number): Promise<void> {
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const k = String(i).padStart(4, "0");
    calls.push(
      w.call("leads.create", {
        h,
        name: `Khách hàng ${k}`,
        company: `Công ty ${i % 17}`,
        status: "New",
        value: 10.5,
        owner: "Lan",
        email: "a@b.vn",
        phone: "0900000001",
      }),
    );
  }
  await Promise.all(calls);
}

const PAGE = { query: { sort: "name" }, limit: 50 };

/** ping, conv.normalize and leads.page round trips. */
export async function smoke(w: RulWorker): Promise<Report> {
  const pong = await w.call("ping");
  const conv = await w.call<{ channel: string }>("conv.normalize", {
    channel: "messenger",
    nowMs: 1700000000000,
    pageId: "p1",
    threads: [],
    knownMessages: [],
  });
  const h = await openDb(w);
  await seed(w, h, 3);
  const page = await w.call<{ items: unknown[]; total: number }>("leads.page", { h, ...PAGE });
  const lower = await w.call("util.lower", { s: "XIN CHÀO" });
  const unknown = await w.call("nope.op").catch(errCode);
  const missing = await w
    .call("leads.get", { h, id: 999999 })
    .catch((e: unknown) => (e instanceof WorkerError ? `${e.code}: ${e.message}` : String(e)));
  return {
    pong,
    channel: conv.channel,
    items: page.items.length,
    total: page.total,
    lower,
    unknown,
    missing,
  };
}

/** 16 concurrent leads.page calls on one worker: ids multiplexed, all answered. */
export async function concurrent(w: RulWorker): Promise<Report> {
  const h = await openDb(w);
  await seed(w, h, 60);
  const res = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      w.call<{ items: { id: number }[] }>("leads.page", { h, query: { sort: "name" }, limit: i + 1 }),
    ),
  );
  return { answered: res.length, sizes: res.map((r) => r.items.length), inFlight: w.inFlight };
}

/** A malformed line gets an `"id":null` error and the worker stays up. */
export async function malformed(w: RulWorker, strays: string[]): Promise<Report> {
  const pidBefore = w.pid;
  w.writeRaw("this is not json\n");
  w.writeRaw('{"id":[1],"op":"ping"}\n');
  w.writeRaw('{"id":7,"op":42}\n');
  const pong = await w.call("ping");
  return { strays: [...strays], pong, samePid: w.pid === pidBefore };
}

/** Kill the worker with calls in flight: they reject, the client restarts it. */
export async function crash(w: RulWorker): Promise<Report> {
  const h = await openDb(w);
  await seed(w, h, 50);
  const pidBefore = w.pid;
  const genBefore = w.generation;
  const calls = Array.from({ length: 16 }, () =>
    w.call("leads.page", { h, ...PAGE }).then(
      () => "ok",
      (e) => errCode(e),
    ),
  );
  w.crash();
  const outcomes = await Promise.all(calls);
  const pong = await w.call("ping");
  return {
    rejected: outcomes.filter((o) => o === "WORKER_EXITED").length,
    resolved: outcomes.filter((o) => o === "ok").length,
    other: outcomes.filter((o) => o !== "ok" && o !== "WORKER_EXITED"),
    restarted: w.generation === genBefore + 1 && w.pid !== pidBefore,
    pong,
  };
}

/** Requests and replies near the limits. */
export async function limits(w: RulWorker, strays: string[]): Promise<Report> {
  const out: Report = {};
  // ~500 KiB request and reply: under the worker's 512 KiB parse limit and 1,000,000 B reply buffer.
  const big = "a".repeat(500 * 1024);
  const r = await w.call<string>("util.lower", { s: big }).catch(errCode);
  out.near512k = typeof r === "string" ? r.length : r;
  // Over the parse limit: refused client-side, never sent.
  out.over512k = await w.call("util.lower", { s: "a".repeat(MAX_REQUEST_BYTES) }).catch(errCode);
  // 900 KiB raw line: sent (under NSH's 1 MiB stdin quota), the worker cannot parse it.
  const before = strays.length;
  await writeRetry(w, `{"id":1,"op":"util.lower","args":{"s":"${"b".repeat(900 * 1024)}"}}\n`);
  // 1.5 MiB line in 3 writes: over the worker's 1 MiB line buffer.
  for (let i = 0; i < 3; i++) await writeRetry(w, "c".repeat(512 * 1024));
  await writeRetry(w, "\n");
  // One 1.2 MiB write: NSH refuses it synchronously.
  try {
    w.writeRaw("d".repeat(1200 * 1024));
    out.write1200k = "accepted";
  } catch (e) {
    out.write1200k = (e as { code?: string }).code ?? String(e);
  }
  await writeRetry(w, "\n"); // ends the line if the write above was taken; ignored otherwise
  out.pongAfter = await w.call("ping");
  out.strays = strays.slice(before);
  return out;
}

/** Writes raw text, waiting while NSH's 1 MiB pending-stdin quota is full. */
async function writeRetry(w: RulWorker, text: string): Promise<void> {
  for (let t = 0; ; t++) {
    try {
      w.writeRaw(text);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_NSH_QUOTA_EXCEEDED" || t > 400) throw e;
      await new Promise((res) => setTimeout(res, 5));
    }
  }
}

function pct(sorted: number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, i)] * 1000) / 1000;
}

/** leads.page latency at N requests in flight (one worker; the worker runs them in order). */
export async function bench(w: RulWorker, samples = 400): Promise<Report> {
  const h = await openDb(w);
  await seed(w, h, 400);
  for (let i = 0; i < 50; i++) await w.call("leads.page", { h, ...PAGE });
  const rows: Report[] = [];
  for (const conc of [1, 4, 8, 16]) {
    const lat: number[] = [];
    let issued = 0;
    const t0 = now();
    const lane = async () => {
      while (issued < samples) {
        issued++;
        const s = now();
        await w.call("leads.page", { h, ...PAGE });
        lat.push(now() - s);
      }
    };
    await Promise.all(Array.from({ length: conc }, lane));
    const wall = now() - t0;
    lat.sort((a, b) => a - b);
    rows.push({
      conc,
      n: lat.length,
      p50: pct(lat, 50),
      p99: pct(lat, 99),
      rps: Math.round((lat.length / wall) * 1000),
    });
  }
  return { clock: typeof performance !== "undefined" ? "performance.now" : "Date.now", rows };
}
