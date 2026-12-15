// RS-V4 #166: harness app for the pool's real-worker test (Real.test.ts). Pure TSX, no "rust" in nsh.json.
// The unit tests (Pool.test.ts) use a fake child and do not open it.
import { mount, signal, Text, View } from "nsh";
import process from "process";
import { WorkerError, WorkerPool, collectAll, pages, withSpool, writeSpool } from "../../../app/worker";
import { readFile } from "fs/promises";
import { REAL_WORKER } from "./workerPath";

type Report = Record<string, unknown>;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const code = (e: unknown) => (e instanceof WorkerError ? e.code : String(e));

/** Writer + 2 readers on one WAL db: routing, ro readers see the writer's commits, reader restart, limits. */
async function poolScenario(): Promise<Report> {
  const events: string[] = [];
  const pool = new WorkerPool({ command: REAL_WORKER, readers: 2, timeoutMs: 10_000, onEvent: (e) => events.push(e.type) });
  try {
    await pool.ready();
    const db = await pool.openDb(`pool-${Date.now()}.db`);
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        pool.call("leads.create", {
          h: db.h,
          name: `Khách hàng ${String(i).padStart(2, "0")}`,
          company: "Công ty",
          status: "New",
          value: 10.5,
          owner: "Lan",
          email: "a@b.vn",
          phone: "0900000001",
        }),
      ),
    );
    const page = { query: { sort: "name" }, limit: 50 };
    const reads = await Promise.all(
      Array.from({ length: 12 }, () => pool.call<{ total: number }>("leads.page", { h: db.h, ...page })),
    );
    const afterReads = pool.stats().workers;
    pool._kill("reader1");
    await sleep(300);
    const again = await Promise.all(
      Array.from({ length: 6 }, () => pool.call<{ total: number }>("leads.page", { h: db.h, ...page })),
    );
    const one = await pool.call<{ total: number }>("leads.page", { h: db.h, ...page }, { lane: "read" });
    const tooLarge = await pool.call("util.lower", { s: "ệ".repeat(200_000) }).catch(code);
    const lower = await pool.call("util.lower", { s: "XIN CHÀO" });
    const missing = await pool.call("leads.get", { h: db.h, id: 999999 }).catch(code);
    const stats = pool.stats().workers;
    return {
      created: created.length,
      totals: [...new Set(reads.map((r) => r.total))],
      totalsAfterRestart: [...new Set(again.map((r) => r.total))],
      oneRead: one.total,
      pids: new Set(afterReads.map((w) => w.pid)).size,
      reader1Generation: stats[1].generation,
      dead: stats.filter((w) => w.dead).length,
      tooLarge,
      lower,
      missing,
      events: [...new Set(events)].sort(),
    };
  } finally {
    await pool.close();
  }
}

/** #167: big rows are paged with a shrinking limit, the unpaged listAll fails with -102, spool files round-trip. */
async function largeScenario(): Promise<Report> {
  const pool = new WorkerPool({ command: REAL_WORKER, readers: 1, timeoutMs: 20_000 });
  try {
    await pool.ready();
    const db = await pool.openDb(`large-${Date.now()}.db`);
    // 30 leads of ~60 KB each: ~1.8 MB in all, so 50 rows (or 25) do not fit one 1,000,000-byte reply.
    for (let i = 0; i < 30; i++) {
      await pool.call("leads.create", {
        h: db.h,
        name: `Khách ${String(i).padStart(2, "0")}`,
        company: "C".repeat(60_000),
        status: "New",
        value: 1,
        owner: "Lan",
        email: "a@b.vn",
        phone: "0900000001",
      });
    }
    const limits: number[] = [];
    const counting = {
      call: <T,>(op: string, args?: Record<string, unknown>) => {
        limits.push(args?.limit as number);
        return pool.call<T>(op, args);
      },
    };
    const names: string[] = [];
    for await (const page of pages<{ name: string }>(counting, "leads.page", { h: db.h, query: { sort: "name" } }, { limit: 50 })) {
      for (const l of page.items) names.push(l.name);
    }
    const listAll = await pool.call("leads.listAll", { h: db.h }).catch(code);
    const all = await collectAll<{ name: string }>(pool, "leads.page", { h: db.h, query: { sort: "name" } });
    const spool = await withSpool("a,b\nKhách,1\n", async (path) => ({ path, text: await readFile(path, "utf8") }));
    const leftover = await writeSpool("x");
    const gone = await leftover.remove().then(() => readFile(leftover.path, "utf8")).catch((e) => (e as { code?: string }).code);
    return {
      paged: names.length,
      sorted: names.every((n, i) => i === 0 || names[i - 1] <= n),
      firstLimits: limits.slice(0, 3),
      listAll,
      collected: all.length,
      spoolPrefix: spool.path.startsWith("spool/req-"),
      spoolText: spool.text,
      gone,
    };
  } finally {
    await pool.close();
  }
}

function App() {
  const status = signal("idle");
  const report = signal("");
  // Headless `nsh test` has a `process` whose spawn throws "process is available on desktop hosts".
  const hasProcess = signal(typeof (process as { spawn?: unknown } | undefined)?.spawn === "function");
  const run = (name: string, f: () => Promise<unknown>) => async () => {
    status.set(`running ${name}`);
    try {
      report.set(JSON.stringify(await f()));
      status.set(`done ${name}`);
    } catch (e) {
      if (/available on desktop hosts/.test(String(e))) hasProcess.set(false);
      report.set(JSON.stringify({ error: String(e), code: code(e) }));
      status.set(`failed ${name}`);
    }
  };
  return (
    <View class="flex-1 gap-2 p-4">
      <Text testID="status">{hasProcess() ? status() : "no process"}</Text>
      <View role="button" onPress={run("Pool", poolScenario)} class="border px-2">
        <Text>Pool</Text>
      </View>
      <View role="button" onPress={run("Large", largeScenario)} class="border px-2">
        <Text>Large</Text>
      </View>
      <Text testID="report" class="text-xs">{report()}</Text>
    </View>
  );
}

mount(App);
