// RS-V4 #166: harness app for the pool's real-worker test (Real.test.ts). Pure TSX, no "rust" in nsh.json.
// The unit tests (Pool.test.ts) use a fake child and do not open it.
import { mount, signal, Text, View } from "nsh";
import process from "process";
import { WorkerError, WorkerPool } from "../../../app/worker";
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
      <Text testID="report" class="text-xs">{report()}</Text>
    </View>
  );
}

mount(App);
