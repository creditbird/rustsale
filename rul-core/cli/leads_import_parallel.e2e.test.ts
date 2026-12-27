// RS #457 B1 (QA @ d0b6452): 4 parallel `rsale-cli leads import` processes against ONE real
// rsale-daemon + SQLite DB must all succeed and must not overwrite each other's staged file.
//
// Everything runs inside a mktemp dir: the daemon gets --data-dir <tmp>/data, the CLI gets
// RSALE_DATA_DIR=<tmp>/data, HOME / XDG_* point at <tmp>, and every inherited RSALE_* / RUSTSALE_*
// variable is dropped. The user's real data dir (~/.local/share/rsale) is never touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const ROOT = resolve(import.meta.dir, "../..");
const TOKEN = "tok-parallel-import-e2e-4242";

const TMP = mkdtempSync(join(tmpdir(), "rs457-par-"));
const DATA = join(TMP, "data");
let daemon: ReturnType<typeof Bun.spawn> | null = null;
let apiUrl = "";
let cliBin = "";

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("RSALE_") && !k.startsWith("RUSTSALE_")) env[k] = v;
  }
  return { ...env, HOME: TMP, XDG_DATA_HOME: join(TMP, "xdg-data"), XDG_CONFIG_HOME: join(TMP, "xdg-config"), ...extra };
}

async function run(cmd: string[], env: Record<string, string>) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function build(script: string, outName: string): Promise<string> {
  const out = join(TMP, outName);
  const rul = process.env.RUL_BIN || Bun.which("rul") || join(homedir(), ".cargo/bin/rul"); // HOME is redirected for the children, so pass rul & stdlib explicitly
  const stdlib = process.env.RUL_STDLIB_DIR ?? [join(homedir(), "Project/rul/stdlib"), join(ROOT, "../rul/stdlib"), join(ROOT, "../../rul/stdlib"), "/usr/local/share/rul/stdlib"].find((d) => existsSync(join(d, "sqlite_stmt.rul"))) ?? "";
  const extra: Record<string, string> = { RUL_BIN: rul };
  if (stdlib) extra.RUL_STDLIB_DIR = stdlib;
  const r = await run(["bash", join(ROOT, "scripts/v4", script), out], cleanEnv(extra));
  if (r.code !== 0) throw new Error(`${script} failed:\n${r.err}\n${r.out}`);
  const bin = r.out.trim().split("\n").pop() as string;
  if (!existsSync(bin)) throw new Error(`${script} did not produce ${bin}`);
  return bin;
}

function existingBin(...candidates: (string | undefined)[]): string | null {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

beforeAll(async () => {
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const preDaemon = existingBin(process.env.RSALE_DAEMON_BIN, process.env.RUSTSALE_DAEMON_BIN);
  const preCli = existingBin(process.env.RSALE_CLI_BIN, process.env.RUSTSALE_CLI_BIN);
  const preWorker = existingBin(process.env.RSALE_WORKER_BIN, process.env.RUSTSALE_WORKER_BIN, process.env.CI ? undefined : "/opt/rsale/rsale-rul-worker");
  const preEngine = existingBin(process.env.RSALE_WA_WORKER_BIN, process.env.RUSTSALE_WA_WORKER_BIN, process.env.CI ? undefined : "/opt/rsale/rsale-wa-worker");
  const preUtil = existingBin(process.env.RSALE_UTIL_WORKER_BIN, process.env.RUSTSALE_UTIL_WORKER_BIN, process.env.CI ? undefined : "/opt/rsale/rsale-util-worker");
  const [daemonBin, cli, workerBin, engineBin, utilBin] = await Promise.all([
    preDaemon ? Promise.resolve(preDaemon) : build("build-rul-daemon.sh", "bin-daemon"),
    preCli ? Promise.resolve(preCli) : build("build-rul-cli.sh", "bin-cli"),
    preWorker ? Promise.resolve(preWorker) : build("build-rul-worker.sh", "bin-worker"),
    preEngine ? Promise.resolve(preEngine) : build("build-rul-wa-worker.sh", "bin-wa-worker"),
    preUtil ? Promise.resolve(preUtil) : build("build-rul-util-worker.sh", "bin-util-worker"),
  ]);
  cliBin = cli;
  const stderrPath = join(TMP, "daemon.stderr.log");
  daemon = Bun.spawn(
    [daemonBin, "--data-dir", DATA, "--secret-store", "env", "--port", "0", "--worker-bin", workerBin, "--engine-bin", engineBin, "--util-worker-bin", utilBin],
    { stdin: "ignore", stdout: "ignore", stderr: Bun.file(stderrPath), env: cleanEnv({ RSALE_LOCAL_API_TOKEN: TOKEN }) },
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const m = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8").match(/listening on http:\/\/127\.0\.0\.1:(\d+)/) : null;
    if (m) { apiUrl = `http://127.0.0.1:${m[1]}`; break; }
    await Bun.sleep(50);
  }
  if (!apiUrl) throw new Error(`daemon did not start:\n${existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""}`);
  expect((await fetch(`${apiUrl}/healthz`)).status).toBe(200);
}, 240_000);

afterAll(async () => {
  if (daemon) {
    daemon.kill("SIGTERM");
    await Promise.race([daemon.exited, Bun.sleep(3000)]);
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
  rmSync(TMP, { recursive: true, force: true });
});

const cli = (args: string[]) =>
  run([cliBin, ...args], cleanEnv({ RSALE_API_URL: apiUrl, RSALE_LOCAL_API_TOKEN: TOKEN, RSALE_DATA_DIR: DATA }));

describe("rsale-cli leads import: parallel runs on a real daemon (RS #457 B1)", () => {
  test("4 parallel imports of 4 different CSVs: 4/4 exit 0, all 12 leads present, 0 lost, 0 stray files in import-spool", async () => {
    const files = [1, 2, 3, 4].map((n) => {
      const f = join(TMP, `par-${n}.csv`);
      let body = "name,phone\n";
      for (const [k, l] of ["A", "B", "C"].entries()) body += `Par${n}${l},09${n}${k + 1}000001\n`; // 10-digit VN mobile, unique per row
      writeFileSync(f, body);
      return f;
    });
    const rs = await Promise.all(files.map((f) => cli(["leads", "import", "--file", f, "--phone-col", "1"])));
    for (const [i, r] of rs.entries()) {
      expect({ i, code: r.code, err: r.err.slice(0, 200) }).toEqual({ i, code: 0, err: r.err.slice(0, 200) });
      const j = JSON.parse(r.out);
      expect(j.ok).toBe(true);
    }
    const db = new Database(join(DATA, "rustsale.db"), { readonly: true });
    const rows = db.query("SELECT name, phone FROM leads WHERE name LIKE 'Par%' ORDER BY name").all() as { name: string; phone: string }[];
    db.close();
    const want = [1, 2, 3, 4].flatMap((n) => ["A", "B", "C"].map((l) => `Par${n}${l}`));
    expect(rows.map((r) => r.name)).toEqual(want);
    expect(rows.length).toBe(12);
    expect(new Set(rows.map((r) => r.phone)).size).toBe(12);
    expect(readdirSync(join(DATA, "import-spool"))).toEqual([]);
  }, 120_000);
});
