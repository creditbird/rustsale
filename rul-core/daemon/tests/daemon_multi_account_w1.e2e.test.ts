import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const BUILD_TG = join(REPO_ROOT, "scripts/v4/build-rul-tg-worker.sh");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function listChildren(parentPid: number): Array<{ pid: number; comm: string; cmdline: string; state: string }> {
  const out: Array<{ pid: number; comm: string; cmdline: string; state: string }> = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) continue;
      const comm = stat.slice(stat.indexOf("(") + 1, rparen);
      const rest = stat.slice(rparen + 2).split(" ");
      const state = rest[0] || "";
      const ppid = Number(rest[1]);
      if (ppid === parentPid) {
        let cmdline = comm;
        try {
          cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").trim() || comm;
        } catch {
          // ignore
        }
        out.push({ pid: Number(entry), comm, cmdline, state });
      }
    } catch {
      // process exited while scanning
    }
  }
  return out;
}

function countOpenFds(pid: number): number {
  return readdirSync(`/proc/${pid}/fd`).length;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class NdjsonProc {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  private waiters: Array<(line: any) => void> = [];
  stderrPath: string;
  private closed = false;

  constructor(cmd: string[], opts: { env?: Record<string, string>; stderrPath: string }) {
    this.stderrPath = opts.stderrPath;
    this.proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(opts.stderrPath),
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    this.pumpStdout();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const raw = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (raw.trim().length > 0) {
            let parsed: any = { _raw: raw };
            try {
              parsed = JSON.parse(raw);
            } catch {
              // keep raw
            }
            this.lines.push(parsed);
            const ws = this.waiters.splice(0, this.waiters.length);
            for (const w of ws) w(parsed);
          }
          idx = buf.indexOf("\n");
        }
      }
    } catch {
      // stream closed
    }
  }

  send(obj: unknown) {
    const stdin = this.proc.stdin as any;
    stdin.write(JSON.stringify(obj) + "\n");
    stdin.flush?.();
  }

  closeStdin() {
    if (this.closed) return;
    this.closed = true;
    (this.proc.stdin as any).end();
  }

  async waitFor(pred: (msg: any) => boolean, timeoutMs = 8000): Promise<any> {
    for (const m of this.lines) {
      if (pred(m)) return m;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      const hit = await new Promise<any>((resolveWait) => {
        const timer = setTimeout(() => resolveWait(null), Math.min(rem, 150));
        this.waiters.push((m) => {
          clearTimeout(timer);
          resolveWait(m);
        });
      });
      if (hit && pred(hit)) return hit;
      for (const m of this.lines) {
        if (pred(m)) return m;
      }
    }
    const stderr = existsSync(this.stderrPath) ? readFileSync(this.stderrPath, "utf8") : "";
    throw new Error(
      `waitFor timed out after ${timeoutMs}ms.\nCaptured stdout (${this.lines.length}): ${JSON.stringify(this.lines.slice(-10))}\nstderr:\n${stderr}`,
    );
  }

  async rpc(req: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    const id = req.id;
    this.send(req);
    return this.waitFor((m) => m && Object.prototype.hasOwnProperty.call(m, "id") && m.id === id, timeoutMs);
  }

  async stop() {
    try {
      this.closeStdin();
      await Promise.race([this.proc.exited, Bun.sleep(2500)]);
      if (this.proc.exitCode === null) {
        this.proc.kill("SIGTERM");
        await Promise.race([this.proc.exited, Bun.sleep(1500)]);
      }
      if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function createMockWorkerScript(path: string, channelName: "whatsapp" | "zalo" | "telegram") {
  const src = `#!/usr/bin/env bun
const args = process.argv.slice(2);
let dataDir = "";
let accountId = 0;
let loginOnly = false;
let attemptId = "";
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--data-dir") { dataDir = args[++i] || ""; }
  else if (a.startsWith("--data-dir=")) { dataDir = a.slice(11); }
  else if (a === "--account-id") { accountId = Number(args[++i] || "0"); }
  else if (a.startsWith("--account-id=")) { accountId = Number(a.slice(13)); }
  else if (a === "--login-only") { loginOnly = true; }
  else if (a === "--attempt-id") { attemptId = args[++i] || ""; }
  else if (a.startsWith("--attempt-id=")) { attemptId = a.slice(13); }
}

const ch = ${JSON.stringify(channelName)};
const writeLine = (obj: unknown) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

process.on("SIGTERM", () => process.exit(0));

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl >= 0) {
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (raw) {
      let req: any = {};
      try { req = JSON.parse(raw); } catch {}
      const id = req.id ?? null;
      const op = String(req.op ?? "");
      const opArgs = req.args ?? {};

      // Push event test trigger
      if (opArgs && opArgs.emitEvent) {
        writeLine({ event: String(opArgs.emitEvent), data: { fromPid: process.pid, channel: ch } });
      }

      // B2 regression trigger: emit a push event whose nested message.id & textContent contain exact RPC id
      if (opArgs && opArgs.emitNestedIdCollision) {
        writeLine({
          event: "conversation-message-delta",
          data: {
            conversationId: 5,
            message: { id: id, textContent: "\\"id\\":" + String(id) },
          },
        });
      }

      // Login flows
      if (op === "zalo.startQrLogin" || op === "conversationNetwork.startWhatsappQr" || op === "conversationNetwork.startTelegramQr" || op === "conversationNetwork.startTelegramPhone") {
        const effAttempt = attemptId || String(opArgs.attemptId || "att-mock");
        writeLine({
          id,
          ok: {
            pid: process.pid,
            channel: ch,
            loginOnly,
            attemptId: effAttempt,
            accountId,
            op,
          },
        });
        if (opArgs.completeWithAccountId) {
          const newId = Number(opArgs.completeWithAccountId);
          setTimeout(() => {
            writeLine({
              event: ch + "-login-success",
              data: { channelAccountId: newId, channel: ch, attemptId: effAttempt },
            });
            setTimeout(() => process.exit(0), 20);
          }, 40);
        }
      } else if (op === "conversationNetwork.submitTelegramCode" || op === "conversationNetwork.submitTelegramPassword") {
        writeLine({
          id,
          ok: {
            pid: process.pid,
            channel: ch,
            loginOnly,
            attemptId,
            step: op,
          },
        });
        if (opArgs.completeWithAccountId) {
          const newId = Number(opArgs.completeWithAccountId);
          setTimeout(() => {
            writeLine({
              event: "telegram-login-success",
              data: { channelAccountId: newId, channel: "telegram", attemptId },
            });
            setTimeout(() => process.exit(0), 20);
          }, 30);
        }
      } else if (op === "conversationNetwork.cancelWhatsappQr" || op === "conversationNetwork.cancelTelegramLogin") {
        writeLine({ id, ok: { cancelled: true, pid: process.pid, loginOnly, attemptId } });
      } else {
        writeLine({
          id,
          ok: {
            pid: process.pid,
            channel: ch,
            accountId,
            loginOnly,
            attemptId,
            op,
            dataDir,
            proxyUrl: process.env.RSALE_PROXY_URL || null,
            args: opArgs,
          },
        });
      }
    }
    nl = buf.indexOf("\\n");
  }
}
process.exit(0);
`;
  writeFileSync(path, src, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function initBaseDb(workerBin: string, tgBin: string, dir: string): string {
  const dbPath = join(dir, "rustsale.db");
  const w = Bun.spawnSync([workerBin], {
    cwd: dir,
    stdin: new TextEncoder().encode(
      JSON.stringify({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } }) + "\n",
    ),
  });
  if (!existsSync(dbPath)) {
    throw new Error(`failed to initialize base rustsale.db: ${w.stderr.toString()}`);
  }
  const m = Bun.spawnSync([tgBin, `--data-dir=${dir}`], {
    cwd: dir,
    stdin: new TextEncoder().encode(JSON.stringify({ id: 1, op: "telegram.migrateDb", args: {} }) + "\n"),
  });
  if (m.exitCode !== 0 && !m.stdout.toString().includes('"ok"')) {
    throw new Error(`failed to run telegram.migrateDb: ${m.stdout.toString()} ${m.stderr.toString()}`);
  }
  return dbPath;
}

describe("RS #569 Wave 1 Track 2: Multi-Account Schema, 6 accounts.* RPCs, Dynamic Pool, Ephemeral Login & Smart Router", () => {
  let rootTmp = "";
  let binDir = "";
  let daemonBin = "";
  let workerBin = "";
  let realTgBin = "";
  let mockWa = "";
  let mockZalo = "";
  let mockTg = "";

  beforeAll(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "rs569-w1-e2e-"));
    binDir = join(rootTmp, "bin");
    mkdirSync(binDir, { recursive: true });

    const ensureBin = (rsaleVar: string, legacyVar: string, name: string, script: string): string => {
      const fromEnv = process.env[rsaleVar] || process.env[legacyVar];
      if (fromEnv && existsSync(fromEnv)) return fromEnv;
      const r = Bun.spawnSync(["bash", script, binDir], { cwd: REPO_ROOT });
      if (r.exitCode !== 0) throw new Error(`build ${name} failed: ${r.stderr.toString()}`);
      return join(binDir, name);
    };

    daemonBin = ensureBin("RSALE_DAEMON_BIN", "RUSTSALE_DAEMON_BIN", "rsale-daemon", BUILD_DAEMON);
    workerBin = ensureBin("RSALE_WORKER_BIN", "RUSTSALE_WORKER_BIN", "rsale-rul-worker", BUILD_WORKER);
    realTgBin = ensureBin("RSALE_TG_WORKER_BIN", "RUSTSALE_TG_WORKER_BIN", "rsale-tg-worker", BUILD_TG);

    mockWa = join(binDir, "mock-wa-worker");
    mockZalo = join(binDir, "mock-zalo-worker");
    mockTg = join(binDir, "mock-tg-worker");
    createMockWorkerScript(mockWa, "whatsapp");
    createMockWorkerScript(mockZalo, "zalo");
    createMockWorkerScript(mockTg, "telegram");
  });

  afterAll(() => {
    if (rootTmp && existsSync(rootTmp)) {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  test("1. Idempotent 2x migration (generated pre-#569 DB + fresh DB) & all 6 accounts.* RPCs over Desktop NDJSON + HTTP /v1/rpc (401/403 scope checks)", async () => {
    // 1a. 2x migration of a pre-#569 database built here. The developer's real database is never read.
    {
      const legacyDir = join(rootTmp, "t1-legacy");
      mkdirSync(legacyDir, { recursive: true });
      const legacyDbPath = initBaseDb(workerBin, realTgBin, legacyDir);
      {
        const db = new Database(legacyDbPath);
        db.run(
          `INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at)
           VALUES ('zalo', 'legacy-zl-1', 'Legacy Zalo One', '2026-01-01', '2026-01-01'),
                  ('zalo', 'legacy-zl-2', 'Legacy Zalo Two', '2026-01-02', '2026-01-02'),
                  ('whatsapp', 'legacy-wa-1', 'Legacy WA', '2026-01-03', '2026-01-03')`,
        );
        // A used database has counter rows; the migration must keep them.
        db.run(
          `INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count)
           VALUES (1, '2026-01-03', 3, 1, 0)`,
        );
        db.close();
      }

      const snapshotCounts = (p: string) => {
        const db = new Database(p, { readonly: true });
        const integ = (db.query("PRAGMA integrity_check").all() as any[]).map((r) => Object.values(r)[0]);
        const tables = (
          db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as any[]
        ).map((r) => r.name as string);
        const counts: Record<string, number> = {};
        for (const t of tables) {
          counts[t] = Number((db.query(`SELECT COUNT(*) AS c FROM "${t}"`).get() as any).c);
        }
        const cols = (db.query("PRAGMA table_info(channel_accounts)").all() as any[]).map((r) => r.name as string);
        const idxs = (
          db.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='channel_accounts'").all() as any[]
        ).map((r) => r.name as string);
        db.close();
        return { integ, counts, cols, idxs };
      };

      const before = snapshotCounts(legacyDbPath);
      expect(before.integ).toEqual(["ok"]);
      expect(before.cols).not.toContain("label");
      expect(before.counts["channel_accounts"]).toBe(3);
      expect(before.counts["account_daily_counters"]).toBe(1);

      for (const run of [1, 2]) {
        const d = new NdjsonProc(
          [
            daemonBin,
            "--desktop",
            "--data-dir",
            legacyDir,
            "--secret-store",
            "env",
            "--port",
            "0",
            "--worker-bin",
            workerBin,
            "--wa-worker-bin",
            join(rootTmp, "no-wa"),
            "--zalo-worker-bin",
            join(rootTmp, "no-zalo"),
            "--tg-worker-bin",
            join(rootTmp, "no-tg"),
          ],
          {
            stderrPath: join(rootTmp, `t1-legacy-run${run}.err`),
            env: { RSALE_MAINT_DISABLED: "1", RSALE_GC_DISABLED: "1" },
          },
        );
        try {
          await d.waitFor((m) => m.event === "daemon-channel-state");
          const listResp = await d.rpc({ id: run, op: "accounts.list", args: { includeDisabled: true } });
          expect(Array.isArray(listResp.ok)).toBe(true);
          expect(listResp.ok.length).toBe(before.counts["channel_accounts"]);
        } finally {
          await d.stop();
        }
        const after = snapshotCounts(legacyDbPath);
        expect(after.integ).toEqual(["ok"]);
        for (const [tbl, cnt] of Object.entries(before.counts)) {
          if (tbl === "app_metadata") {
            expect(after.counts[tbl]).toBeGreaterThanOrEqual(cnt);
          } else {
            expect(after.counts[tbl]).toBe(cnt);
          }
        }
        for (const col of [
          "label",
          "color_tag",
          "is_default",
          "paused_at",
          "proxy_url",
          "rate_policy_json",
          "health_json",
        ]) {
          expect(after.cols).toContain(col);
        }
        expect(after.idxs).toContain("idx_channel_accounts_default_per_channel");
      }
    }

    // 1b. Test all 6 accounts.* RPCs over BOTH Desktop NDJSON and HTTP /v1/rpc with Bearer scopes
    const dir = join(rootTmp, "t1-rpcs");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-1', 'Zalo One', 1, 'connected', ?, ?),
                ('zalo', 'zl-2', 'Zalo Two', 1, 'connected', ?, ?),
                ('zalo', 'zl-dis', 'Zalo Disabled', 0, 'disconnected', ?, ?),
                ('whatsapp', 'wa-1', 'WA One', 1, 'connected', ?, ?)`,
        [nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso],
      );
      db.close();
    }

    const tokRead = "tok-rs569-read-only";
    const tokInbox = "tok-rs569-inbox-only";
    const tokCrm = "tok-rs569-crm-write";
    const tokTimeline = "tok-rs569-timeline-only";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "read-bot", sha256: sha256Hex(tokRead), scopes: ["read"] },
        { name: "inbox-bot", sha256: sha256Hex(tokInbox), scopes: ["inbox"] },
        { name: "crm-bot", sha256: sha256Hex(tokCrm), scopes: ["read", "crm_write"] },
        { name: "tl-bot", sha256: sha256Hex(tokTimeline), scopes: ["timeline"] },
      ]),
      { mode: 0o600 },
    );

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t1-rpcs.err") },
    );

    try {
      const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;

      // Seed daily counters for account 1 after migration created account_daily_counters
      {
        const db = new Database(dbPath);
        const dayUtc = new Date().toISOString().slice(0, 10);
        db.run(
          `INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at)
           VALUES (1, ?, 18, 5, 1, ?)`,
          [dayUtc, nowIso],
        );
        db.close();
      }

      const httpRpc = async (tok: string | null, body: unknown) => {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (tok) headers["Authorization"] = `Bearer ${tok}`;
        const r = await fetch(`${baseUrl}/v1/rpc`, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: r.status, json: await r.json() };
      };

      // HTTP 401 without token
      const unauth = await httpRpc(null, { target: "daemon", op: "accounts.list", args: {} });
      expect(unauth.status).toBe(401);

      // HTTP 403 timeline-only cannot call accounts.list (needs read/inbox)
      const f403List = await httpRpc(tokTimeline, { target: "daemon", op: "accounts.list", args: {} });
      expect(f403List.status).toBe(403);

      // HTTP 403 read-only cannot call accounts.updateMeta / setDefault / pause / resume (needs crm_write)
      for (const writeOp of ["accounts.updateMeta", "accounts.setDefault", "accounts.pause", "accounts.resume"]) {
        const res = await httpRpc(tokRead, { target: "daemon", op: writeOp, args: { id: 1 } });
        expect(res.status).toBe(403);
      }

      // HTTP 200 inbox-only & read-only can call accounts.list & accounts.health
      const listInbox = await httpRpc(tokInbox, { target: "daemon", op: "accounts.list", args: {} });
      expect(listInbox.status).toBe(200);
      expect(listInbox.json.ok).toBe(true);
      expect(listInbox.json.result.length).toBe(3); // excludes disabled zl-dis

      const acc1 = listInbox.json.result.find((a: any) => a.id === 1);
      expect(acc1.channel).toBe("zalo");
      expect(acc1.providerAccountKey).toBe("zl-1");
      expect(acc1.colorTag).toBe("slate");
      expect(acc1.workerRunning).toBe(true);
      expect(acc1.workerPid).toBeGreaterThan(0);
      expect(acc1.todayOutbound).toBe(18);
      expect(acc1.todayColdOutbound).toBe(5);
      expect(acc1.todayFailed).toBe(1);

      // Filter by channel + includeDisabled over Desktop NDJSON
      const listZaloAll = await d.rpc({
        id: "l1",
        op: "accounts.list",
        args: { channel: "zalo", includeDisabled: true },
      });
      expect(listZaloAll.ok.length).toBe(3);

      // accounts.updateMeta validation (bad color, bad proxy, bad JSON) -> 400
      const badColor = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: 1, colorTag: "#ff0000" },
      });
      expect(badColor.status).toBe(400);

      const badRate = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: 1, ratePolicyJson: "[1,2,3]" },
      });
      expect(badRate.status).toBe(400);

      const badProxy = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: 1, proxyUrl: "ftp://invalid" },
      });
      expect(badProxy.status).toBe(400);

      // accounts.updateMeta valid over HTTP
      const upd = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: {
          id: 1,
          label: "Sales 01",
          colorTag: "emerald",
          proxyUrl: "socks5://127.0.0.1:1080",
          ratePolicyJson: '{"dailyCap":50}',
        },
      });
      expect(upd.status).toBe(200);
      expect(upd.json.result.label).toBe("Sales 01");
      expect(upd.json.result.colorTag).toBe("emerald");
      expect(upd.json.result.proxyUrl).toBe("socks5://127.0.0.1:1080");
      expect(upd.json.result.ratePolicyJson).toBe('{"dailyCap":50}');

      // accounts.setDefault atomic swap within channel (rejects disabled account id=3)
      const defDis = await httpRpc(tokCrm, { target: "daemon", op: "accounts.setDefault", args: { id: 3 } });
      expect(defDis.status).toBe(400);

      const def1 = await httpRpc(tokCrm, { target: "daemon", op: "accounts.setDefault", args: { id: 1 } });
      expect(def1.status).toBe(200);
      expect(def1.json.result.isDefault).toBe(true);

      const def2 = await d.rpc({ id: "def2", op: "accounts.setDefault", args: { id: 2 } });
      expect(def2.ok.isDefault).toBe(true);
      const listAfterDef = await d.rpc({ id: "l2", op: "accounts.list", args: { channel: "zalo" } });
      expect(listAfterDef.ok.find((a: any) => a.id === 1).isDefault).toBe(false);
      expect(listAfterDef.ok.find((a: any) => a.id === 2).isDefault).toBe(true);

      // accounts.health over HTTP + Desktop
      const hHttp = await httpRpc(tokRead, { target: "daemon", op: "accounts.health", args: {} });
      expect(hHttp.status).toBe(200);
      expect(hHttp.json.result.poolMax).toBe(32);
      expect(hHttp.json.result.activeCount).toBe(3); // 2 zalo + 1 wa
      const h1 = hHttp.json.result.accounts.find((a: any) => a.id === 1);
      expect(h1.state).toBe("running");
      expect(h1.pid).toBeGreaterThan(0);
      expect(h1.restartCount).toBe(0);
      expect(h1.todayOutbound).toBe(18);
    } finally {
      await d.stop();
    }
  });

  test("2. Pool boot with 6 concurrent workers (2 Zalo + 2 WA + 2 TG) & Smart RPC Router (channelAccountId / conversationId / messageId / attachmentId / default fallback) + Event Multiplexer", async () => {
    const dir = join(rootTmp, "t2-pool6");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    let convIds: Record<string, number> = {};
    let msgIds: Record<string, number> = {};
    let attIds: Record<string, number> = {};
    let accIds: Record<string, number> = {};

    {
      const db = new Database(dbPath);
      const seedAcc = (ch: string, key: string, name: string) => {
        db.run(
          `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 'connected', ?, ?)`,
          [ch, key, name, nowIso, nowIso],
        );
        return Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      };
      accIds.zl1 = seedAcc("zalo", "zl-a", "Zalo A");
      accIds.zl2 = seedAcc("zalo", "zl-b", "Zalo B");
      accIds.wa1 = seedAcc("whatsapp", "wa-a", "WA A");
      accIds.wa2 = seedAcc("whatsapp", "wa-b", "WA B");
      accIds.tg1 = seedAcc("telegram", "tg-a", "TG A");
      accIds.tg2 = seedAcc("telegram", "tg-b", "TG B");

      for (const [k, aid] of Object.entries(accIds)) {
        db.run(
          `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
           VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?)`,
          [aid, `thread-${k}`, `Chat ${k}`, nowIso, nowIso, nowIso],
        );
        const cid = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
        convIds[k] = cid;

        db.run(
          `INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
           VALUES (?, 'inbound', 'text', ?, ?, ?, 'received')`,
          [cid, `Hello ${k}`, nowIso, nowIso],
        );
        const mid = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
        msgIds[k] = mid;

        db.run(
          `INSERT INTO message_attachments (message_id, attachment_type, mime_type, file_name, size_bytes, created_at)
           VALUES (?, 'image', 'image/png', ?, 64, ?)`,
          [mid, `att-${k}.png`, nowIso],
        );
        attIds[k] = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      }
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
        "--media-worker-bin",
        join(rootTmp, "no-media"),
      ],
      { stderrPath: join(rootTmp, "t2-pool6.err") },
    );

    try {
      const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
      expect(ev0.data.wa).toBe("running");
      expect(ev0.data.zalo).toBe("running");
      expect(ev0.data.tg).toBe("running");

      const list = await d.rpc({ id: "list", op: "accounts.list", args: {} });
      expect(list.ok.length).toBe(6);

      const pidByKey: Record<string, number> = {};
      for (const [k, aid] of Object.entries(accIds)) {
        const row = list.ok.find((a: any) => a.id === aid);
        expect(row.workerRunning).toBe(true);
        expect(row.workerPid).toBeGreaterThan(0);
        pidByKey[k] = row.workerPid;
      }
      // All 6 workers MUST have 6 distinct PIDs!
      expect(new Set(Object.values(pidByKey)).size).toBe(6);

      // Priority 1: channelAccountId -> exact PID for every channel
      const rP1Zl2 = await d.rpc({ id: "p1-zl2", op: "zalo.status", args: { channelAccountId: accIds.zl2 } });
      expect(rP1Zl2.ok.pid).toBe(pidByKey.zl2);
      expect(rP1Zl2.ok.accountId).toBe(accIds.zl2);

      const rP1Wa2 = await d.rpc({ id: "p1-wa2", target: "wa", op: "engine.info", args: { account_id: accIds.wa2 } });
      expect(rP1Wa2.ok.pid).toBe(pidByKey.wa2);

      const rP1Tg2 = await d.rpc({ id: "p1-tg2", target: "tg", op: "telegram.status", args: { channelAccountId: accIds.tg2 } });
      expect(rP1Tg2.ok.pid).toBe(pidByKey.tg2);

      // Priority 2: conversationId -> exact PID (untargeted smart_call!)
      const rP2Zl1 = await d.rpc({ id: "p2-zl1", op: "conversationActions.sendMessage", args: { conversationId: convIds.zl1, text: "hi" } });
      expect(rP2Zl1.ok.pid).toBe(pidByKey.zl1);

      const rP2Zl2 = await d.rpc({ id: "p2-zl2", op: "conversationActions.sendMessage", args: { conversationId: convIds.zl2, text: "hi" } });
      expect(rP2Zl2.ok.pid).toBe(pidByKey.zl2);

      const rP2Wa2 = await d.rpc({ id: "p2-wa2", op: "conversationActions.sendMessage", args: { conversationId: convIds.wa2, text: "hi" } });
      expect(rP2Wa2.ok.pid).toBe(pidByKey.wa2);

      const rP2Tg1 = await d.rpc({ id: "p2-tg1", op: "conversationActions.sendMessage", args: { conversationId: convIds.tg1, text: "hi" } });
      expect(rP2Tg1.ok.pid).toBe(pidByKey.tg1);

      // Priority 3: messageId / sourceMessageId -> exact PID
      const rP3Zl2 = await d.rpc({ id: "p3-zl2", op: "conversationNetwork.recallMessage", args: { messageId: msgIds.zl2 } });
      expect(rP3Zl2.ok.pid).toBe(pidByKey.zl2);

      const rP3Wa1 = await d.rpc({ id: "p3-wa1", target: "wa", op: "conversationNetwork.forwardMessage", args: { sourceMessageId: msgIds.wa1 } });
      expect(rP3Wa1.ok.pid).toBe(pidByKey.wa1);

      // Priority 4: attachmentId -> exact PID
      const rP4Tg2 = await d.rpc({ id: "p4-tg2", op: "conversationNetwork.downloadAttachment", args: { attachmentId: attIds.tg2 } });
      expect(rP4Tg2.ok.pid).toBe(pidByKey.tg2);

      const rP4Wa2 = await d.rpc({ id: "p4-wa2", op: "conversationNetwork.downloadWhatsappMedia", args: { attachmentId: attIds.wa2 } });
      expect(rP4Wa2.ok.pid).toBe(pidByKey.wa2);

      // Priority 5: fallback to default account (set zl2 as default, verify untargeted zalo.status hits zl2!)
      await d.rpc({ id: "setdef-zl2", op: "accounts.setDefault", args: { id: accIds.zl2 } });
      const rP5Def = await d.rpc({ id: "p5-def", op: "zalo.status", args: {} });
      expect(rP5Def.ok.pid).toBe(pidByKey.zl2);

      // Event Multiplexer: worker push event arrives < 1s with channelAccountId injected!
      await d.rpc({ id: "ev-trig", op: "zalo.status", args: { channelAccountId: accIds.zl1, emitEvent: "mock-inbound" } });
      const pushed = await d.waitFor((m) => m.event === "mock-inbound" && m.channelAccountId === accIds.zl1, 2000);
      expect(pushed.data.fromPid).toBe(pidByKey.zl1);
      expect(pushed.channelAccountId).toBe(accIds.zl1);
    } finally {
      await d.stop();
    }
  });

  test("3. Ephemeral --login-only Spawner: add nick #2 with 0 downtime on nick #1, re-auth same accountId restarts cleanly, cancel reaps ephemeral (0 zombies)", async () => {
    const dir = join(rootTmp, "t3-ephemeral");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    let acc1Id = 0;
    let acc2Id = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-orig-1', 'Zalo Primary', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      acc1Id = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t3-ephemeral.err") },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const l0 = await d.rpc({ id: "l0", op: "accounts.list", args: {} });
      const origPid1 = l0.ok.find((a: any) => a.id === acc1Id).workerPid;
      expect(origPid1).toBeGreaterThan(0);

      // Insert acc2 row (simulating --login-only worker persisting the new session before emitting zalo-login-success)
      {
        const db = new Database(dbPath);
        db.run(
          `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
           VALUES ('zalo', 'zl-new-2', 'Zalo Added', 1, 'connected', ?, ?)`,
          [nowIso, nowIso],
        );
        acc2Id = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
        db.close();
      }

      // Start ephemeral QR login for acc2 -> must run in --login-only worker WITHOUT stopping acc1!
      const qrRes = await d.rpc({
        id: "qr-add",
        op: "zalo.startQrLogin",
        args: { attemptId: "att-add-2", completeWithAccountId: acc2Id },
      });
      expect(qrRes.ok.loginOnly).toBe(true);
      expect(qrRes.ok.attemptId).toBe("att-add-2");
      expect(qrRes.ok.pid).not.toBe(origPid1);
      const ephPid1 = qrRes.ok.pid;

      // Immediately verify acc1 is STILL alive with the EXACT same PID (0 downtime!)
      const ping1 = await d.rpc({ id: "ping-acc1", op: "zalo.status", args: { channelAccountId: acc1Id } });
      expect(ping1.ok.pid).toBe(origPid1);

      // Wait for login-success + new pool slot activation for acc2
      await d.waitFor((m) => m.event === "zalo-login-success" && m.data?.channelAccountId === acc2Id, 3000);
      const asc2 = await d.waitFor(
        (m) => m.event === "account-status-changed" && m.data?.channelAccountId === acc2Id && m.data?.status === "running",
        3000,
      );
      expect(asc2.data.workerPid).toBeGreaterThan(0);
      expect(asc2.data.workerPid).not.toBe(origPid1);
      expect(asc2.data.workerPid).not.toBe(ephPid1);

      // Ephemeral worker MUST be reaped (0 zombies!)
      await Bun.sleep(100);
      expect(isPidAlive(ephPid1)).toBe(false);
      expect(listChildren(d.proc.pid).filter((c) => c.state === "Z").length).toBe(0);

      // Both acc1 (unchanged PID) and acc2 (new PID) are running and routable!
      const ping1After = await d.rpc({ id: "ping-acc1-2", op: "zalo.status", args: { channelAccountId: acc1Id } });
      expect(ping1After.ok.pid).toBe(origPid1);
      const ping2After = await d.rpc({ id: "ping-acc2", op: "zalo.status", args: { channelAccountId: acc2Id } });
      expect(ping2After.ok.pid).toBe(asc2.data.workerPid);

      // Re-auth SAME accountId (acc1Id): must restart acc1 with a NEW PID while acc2 stays untouched!
      const reauth = await d.rpc({
        id: "qr-reauth",
        op: "zalo.startQrLogin",
        args: { attemptId: "att-reauth-1", completeWithAccountId: acc1Id },
      });
      expect(reauth.ok.loginOnly).toBe(true);
      const asc1New = await d.waitFor(
        (m) =>
          m.event === "account-status-changed" &&
          m.data?.channelAccountId === acc1Id &&
          m.data?.status === "running" &&
          m.data?.workerPid !== origPid1,
        3000,
      );
      expect(asc1New.data.workerPid).toBeGreaterThan(0);
      expect(isPidAlive(origPid1)).toBe(false);
      // acc2 NEVER dropped!
      const ping2Still = await d.rpc({ id: "ping-acc2-still", op: "zalo.status", args: { channelAccountId: acc2Id } });
      expect(ping2Still.ok.pid).toBe(asc2.data.workerPid);

      // Multi-step Telegram phone -> code -> cancel ephemeral flow (verifies routing by attemptId & clean cancel reap)
      const tgStart = await d.rpc({
        id: "tg-ph",
        op: "conversationNetwork.startTelegramPhone",
        args: { attemptId: "tg-att-99", phone: "+84900000000" },
      });
      expect(tgStart.ok.loginOnly).toBe(true);
      expect(tgStart.ok.attemptId).toBe("tg-att-99");
      const tgEphPid = tgStart.ok.pid;

      const tgCode = await d.rpc({
        id: "tg-code",
        op: "conversationNetwork.submitTelegramCode",
        args: { attemptId: "tg-att-99", code: "12345" },
      });
      expect(tgCode.ok.pid).toBe(tgEphPid);

      const tgCancel = await d.rpc({
        id: "tg-cancel",
        op: "conversationNetwork.cancelTelegramLogin",
        args: { attemptId: "tg-att-99" },
      });
      expect(tgCancel.ok.cancelled).toBe(true);
      await Bun.sleep(100);
      expect(isPidAlive(tgEphPid)).toBe(false);
      expect(listChildren(d.proc.pid).filter((c) => c.state === "Z").length).toBe(0);
    } finally {
      await d.stop();
    }
  });

  test("4. Crash isolation & bounded recovery: SIGKILL acc #2 does not disturb acc #1, recovers with backoff, 0 zombies", async () => {
    const dir = join(rootTmp, "t4-crash");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    let acc1Id = 0;
    let acc2Id = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('whatsapp', 'wa-iso-1', 'WA Stable', 1, 'connected', ?, ?),
                ('whatsapp', 'wa-iso-2', 'WA Crasher', 1, 'connected', ?, ?)`,
        [nowIso, nowIso, nowIso, nowIso],
      );
      const rows = db.query("SELECT id FROM channel_accounts ORDER BY id ASC").all() as any[];
      acc1Id = Number(rows[0].id);
      acc2Id = Number(rows[1].id);
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t4-crash.err") },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const l0 = await d.rpc({ id: "l0", op: "accounts.list", args: {} });
      const pid1 = l0.ok.find((a: any) => a.id === acc1Id).workerPid;
      const pid2 = l0.ok.find((a: any) => a.id === acc2Id).workerPid;
      expect(pid1).toBeGreaterThan(0);
      expect(pid2).toBeGreaterThan(0);
      expect(pid1).not.toBe(pid2);

      // Kill acc #2 with SIGKILL!
      process.kill(pid2, "SIGKILL");

      // Immediately verify acc #1 stays 100% uninterrupted
      const r1 = await d.rpc({ id: "r1", target: "wa", op: "engine.info", args: { channelAccountId: acc1Id } });
      expect(r1.ok.pid).toBe(pid1);

      // Wait for acc #2 recovering -> running event
      await d.waitFor(
        (m) => m.event === "account-status-changed" && m.data?.channelAccountId === acc2Id && m.data?.status === "recovering",
        3000,
      );
      const recUp = await d.waitFor(
        (m) =>
          m.event === "account-status-changed" &&
          m.data?.channelAccountId === acc2Id &&
          m.data?.status === "running" &&
          m.data?.workerPid !== pid2,
        4000,
      );
      const pid2New = recUp.data.workerPid;
      expect(pid2New).toBeGreaterThan(0);
      expect(pid2New).not.toBe(pid2);

      // Verify health reports restartCount >= 1 and 0 zombies
      const h = await d.rpc({ id: "h", op: "accounts.health", args: { id: acc2Id } });
      expect(h.ok.accounts[0].state).toBe("running");
      expect(h.ok.accounts[0].pid).toBe(pid2New);
      expect(h.ok.accounts[0].restartCount).toBeGreaterThanOrEqual(1);
      expect(listChildren(d.proc.pid).filter((c) => c.state === "Z").length).toBe(0);

      // Acc #1 still exact same PID!
      const r1After = await d.rpc({ id: "r1-after", target: "wa", op: "engine.info", args: { channelAccountId: acc1Id } });
      expect(r1After.ok.pid).toBe(pid1);
    } finally {
      await d.stop();
    }
  });

  test("5. accounts.pause / accounts.resume (< 1s) + 0 FD leak (/proc/<pid>/fd) & 0 zombies across churn + clean shutdown", async () => {
    const dir = join(rootTmp, "t5-pause");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    let acc1Id = 0;
    let acc2Id = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-p1', 'Zalo Keep', 1, 'connected', ?, ?),
                ('zalo', 'zl-p2', 'Zalo PauseMe', 1, 'connected', ?, ?)`,
        [nowIso, nowIso, nowIso, nowIso],
      );
      const rows = db.query("SELECT id FROM channel_accounts ORDER BY id ASC").all() as any[];
      acc1Id = Number(rows[0].id);
      acc2Id = Number(rows[1].id);
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t5-pause.err") },
    );

    const daemonPid = d.proc.pid;
    let allPids: number[] = [];

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const l0 = await d.rpc({ id: "l0", op: "accounts.list", args: {} });
      const pid1 = l0.ok.find((a: any) => a.id === acc1Id).workerPid;
      let pid2 = l0.ok.find((a: any) => a.id === acc2Id).workerPid;
      expect(pid1).toBeGreaterThan(0);
      expect(pid2).toBeGreaterThan(0);

      const baseFds = countOpenFds(daemonPid);

      // Churn pause/resume 3 cycles and verify FD count returns to baseline and 0 zombies
      for (let cycle = 1; cycle <= 3; cycle++) {
        const pRes = await d.rpc({ id: `p-${cycle}`, op: "accounts.pause", args: { id: acc2Id } });
        expect(pRes.ok.workerRunning).toBe(false);
        expect(pRes.ok.workerPid).toBe(0);
        expect(typeof pRes.ok.pausedAt).toBe("string");
        expect(isPidAlive(pid2)).toBe(false);

        // Must emit account-status-changed paused
        await d.waitFor(
          (m) => m.event === "account-status-changed" && m.data?.channelAccountId === acc2Id && m.data?.status === "paused",
          2000,
        );

        // Paused account MUST NOT auto-spawn when targeted by an RPC
        const blocked = await d.rpc({ id: `blk-${cycle}`, op: "zalo.status", args: { channelAccountId: acc2Id } });
        expect(blocked.err?.code).toBe(-105);

        // Sibling acc1 MUST stay running untouched
        const keep1 = await d.rpc({ id: `k1-${cycle}`, op: "zalo.status", args: { channelAccountId: acc1Id } });
        expect(keep1.ok.pid).toBe(pid1);

        // Open FDs should drop by 2 (in_w + out_r closed!)
        expect(countOpenFds(daemonPid)).toBeLessThanOrEqual(baseFds - 2);
        expect(listChildren(daemonPid).filter((c) => c.state === "Z").length).toBe(0);

        // Resume < 1s
        const t0 = Date.now();
        const rRes = await d.rpc({ id: `r-${cycle}`, op: "accounts.resume", args: { id: acc2Id } });
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeLessThan(1000);
        expect(rRes.ok.pausedAt).toBeNull();
        expect(rRes.ok.workerRunning).toBe(true);
        expect(rRes.ok.workerPid).toBeGreaterThan(0);
        expect(rRes.ok.workerPid).not.toBe(pid2);
        pid2 = rRes.ok.workerPid;

        // Resumed worker answers RPCs immediately
        const ping2 = await d.rpc({ id: `ok2-${cycle}`, op: "zalo.status", args: { channelAccountId: acc2Id } });
        expect(ping2.ok.pid).toBe(pid2);

        // Zero FD leak!
        expect(countOpenFds(daemonPid)).toBe(baseFds);
        expect(listChildren(daemonPid).filter((c) => c.state === "Z").length).toBe(0);
      }

      allPids = listChildren(daemonPid).map((c) => c.pid);
      expect(allPids.length).toBeGreaterThanOrEqual(3); // worker + 2 zalo
    } finally {
      await d.stop();
    }

    // Clean shutdown: 0 surviving children / 0 zombies
    await Bun.sleep(100);
    for (const p of allPids) {
      expect(isPidAlive(p)).toBe(false);
    }
  });

  test("6. QA B1 regression: invalid attemptId ('../evil', '', non-string, '--flag') rejected with -100/400 BEFORE spawn, never poisons bin_mode into legacy lock", async () => {
    const dir = join(rootTmp, "t6-b1-attempt-id");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();
    const tokWrite = "tok-rs569-b1-write";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([{ name: "b1-bot", sha256: sha256Hex(tokWrite), scopes: ["read", "crm_write"] }]),
      { mode: 0o600 },
    );

    // Seed 2 paused TG accounts so TG starts cold (0 workers spawned at boot -> bin_mode[3] == 0)
    let tg1Id = 0;
    let tg2Id = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('telegram', 'tg-b1-1', 'TG B1 One', 1, 'disconnected', ?, ?),
                ('telegram', 'tg-b1-2', 'TG B1 Two', 1, 'disconnected', ?, ?)`,
        [nowIso, nowIso, nowIso, nowIso],
      );
      const rows = db.query("SELECT id FROM channel_accounts ORDER BY id ASC").all() as any[];
      tg1Id = Number(rows[0].id);
      tg2Id = Number(rows[1].id);
      db.close();
    }

    // Boot once to run migration, pause both accounts, then cold-boot fresh daemon
    {
      const db = new Database(dbPath);
      db.run("ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT");
      db.run("UPDATE channel_accounts SET paused_at = ?", [nowIso]);
      db.close();
    }
    // Remove legacy lock created by initBaseDb's one-shot telegram.migrateDb helper
    rmSync(join(dir, "tg-worker.lock"), { force: true });
    expect(existsSync(join(dir, "tg-worker.lock"))).toBe(false);

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        realTgBin,
      ],
      { stderrPath: join(rootTmp, "t6-b1.err") },
    );

    try {
      const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
      expect(ev0.data.tg).toBe("stopped");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;

      // Invalid attemptIds via Desktop NDJSON (both untargeted smart_call and explicit target:"tg")
      for (const bad of ["../evil", "", "--data-dir", "foo..bar", "a/b", ".hidden", "x".repeat(65), 12345 as any]) {
        const rDesk = await d.rpc({
          id: `b1-d-${String(bad).slice(0, 8)}`,
          target: "tg",
          op: "conversationNetwork.startTelegramQr",
          args: { attemptId: bad },
        });
        expect(rDesk.err?.code).toBe(-100);
      }

      // Invalid attemptId via HTTP POST /v1/rpc -> MUST return HTTP 400 BAD_REQUEST (-100)
      const rHttp = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokWrite}` },
        body: JSON.stringify({
          target: "tg",
          op: "conversationNetwork.startTelegramQr",
          args: { attemptId: "../evil" },
        }),
      });
      expect(rHttp.status).toBe(400);
      const rHttpJson = (await rHttp.json()) as any;
      expect(rHttpJson.ok).toBe(false);
      expect(rHttpJson.error?.rpc_code).toBe(-100);

      // Zero TG worker spawned & zero legacy tg-worker.lock created!
      expect(existsSync(join(dir, "tg-worker.lock"))).toBe(false);
      expect(listChildren(d.proc.pid).filter((c) => c.cmdline.includes("rsale-tg-worker")).length).toBe(0);

      // Now resume BOTH real TG accounts -> MUST run 2 distinct multi-account PIDs (bin_mode was NOT poisoned!)
      const res1 = await d.rpc({ id: "b1-res1", op: "accounts.resume", args: { id: tg1Id } });
      expect(res1.ok.workerRunning).toBe(true);
      expect(res1.ok.workerPid).toBeGreaterThan(0);

      const res2 = await d.rpc({ id: "b1-res2", op: "accounts.resume", args: { id: tg2Id } });
      expect(res2.ok.workerRunning).toBe(true);
      expect(res2.ok.workerPid).toBeGreaterThan(0);
      expect(res2.ok.workerPid).not.toBe(res1.ok.workerPid);

      // Issue a real RPC to each resumed TG worker so startup + lock acquisition completes deterministically
      const tgPing1 = await d.rpc({ id: "b1-tg1", target: "tg", op: "telegram.accounts", args: { channelAccountId: tg1Id } });
      expect(tgPing1.ok).toBeTruthy();
      const tgPing2 = await d.rpc({ id: "b1-tg2", target: "tg", op: "telegram.accounts", args: { channelAccountId: tg2Id } });
      expect(tgPing2.ok).toBeTruthy();

      expect(existsSync(join(dir, "tg-worker.lock"))).toBe(false);
      expect(existsSync(join(dir, `locks/tg-${tg1Id}.lock`))).toBe(true);
      expect(existsSync(join(dir, `locks/tg-${tg2Id}.lock`))).toBe(true);
    } finally {
      await d.stop();
    }
  });

  test("7. QA B2 regression: push event containing nested message.id & '\"id\":10' never hijacks in-flight RPC reply or desyncs pipe (pool + ephemeral)", async () => {
    const dir = join(rootTmp, "t7-b2-nested-id");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    let accId = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-b2', 'Zalo B2', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      accId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t7-b2.err") },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");

      // Pool slot first RPC has seq=10 -> worker emits conversation-message-delta with message.id=10 & textContent='"id":10' right before reply {"id":10,"ok":...}
      const rPool = await d.rpc({
        id: "b2-pool-1",
        op: "zalo.status",
        args: { channelAccountId: accId, emitNestedIdCollision: true },
      });
      expect(rPool.err).toBeUndefined();
      expect(rPool.ok.op).toBe("zalo.status");
      expect(rPool.ok.accountId).toBe(accId);

      // The push event MUST have been forwarded intact with channelAccountId!
      const pushedPool = await d.waitFor(
        (m) =>
          m.event === "conversation-message-delta" &&
          m.channelAccountId === accId &&
          m.data?.message?.id === 10 &&
          m.data?.message?.textContent === '"id":10',
        2000,
      );
      expect(pushedPool.data.conversationId).toBe(5);

      // Follow-up RPC on same pool slot proves zero pipe desync
      const rPool2 = await d.rpc({
        id: "b2-pool-2",
        op: "zalo.info",
        args: { channelAccountId: accId },
      });
      expect(rPool2.ok.op).toBe("zalo.info");

      // Same B2 test on ephemeral login slot (first RPC seq=10)
      const rEph = await d.rpc({
        id: "b2-eph-1",
        op: "zalo.startQrLogin",
        args: { attemptId: "att-b2-eph", emitNestedIdCollision: true },
      });
      expect(rEph.err).toBeUndefined();
      expect(rEph.ok.loginOnly).toBe(true);
      expect(rEph.ok.attemptId).toBe("att-b2-eph");
      const pushedEph = await d.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.id === 10 && m.channelAccountId === undefined,
        2000,
      );
      expect(pushedEph.data.message.textContent).toBe('"id":10');
    } finally {
      await d.stop();
    }
  });

  test("8. QA B3 + N1 regression: proxyUrl userinfo masked as '***@' in accounts.list/health (read/inbox tokens), raw creds preserved for worker; empty-host proxy & control-char label rejected 400", async () => {
    const dir = join(rootTmp, "t8-b3-n1-proxy");
    mkdirSync(dir, { recursive: true });
    const dbPath = initBaseDb(workerBin, realTgBin, dir);
    const nowIso = new Date().toISOString();

    const tokRead = "tok-rs569-b3-read";
    const tokInbox = "tok-rs569-b3-inbox";
    const tokCrm = "tok-rs569-b3-crm";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "b3-read", sha256: sha256Hex(tokRead), scopes: ["read"] },
        { name: "b3-inbox", sha256: sha256Hex(tokInbox), scopes: ["inbox"] },
        { name: "b3-crm", sha256: sha256Hex(tokCrm), scopes: ["read", "crm_write"] },
      ]),
      { mode: 0o600 },
    );

    let accId = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-b3', 'Zalo B3', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      accId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();
    }

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        mockWa,
        "--zalo-worker-bin",
        mockZalo,
        "--tg-worker-bin",
        mockTg,
      ],
      { stderrPath: join(rootTmp, "t8-b3-n1.err") },
    );

    try {
      const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;

      const httpRpc = async (tok: string, body: unknown) => {
        const r = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, json: JSON.parse(text) };
      };

      // N1: empty-host proxyUrls MUST be rejected 400
      for (const badProxy of ["http://", "https://", "socks5://", "socks5h://", "http:///path", "socks5://user:pass@", "http://:8080", "http://[]"]) {
        const res = await httpRpc(tokCrm, {
          target: "daemon",
          op: "accounts.updateMeta",
          args: { id: accId, proxyUrl: badProxy },
        });
        expect(res.status).toBe(400);
      }

      // N1: label containing NUL (\u0000) or control char (\n) MUST be rejected 400
      for (const badLabel of ["Sales\u0000Injected", "Line1\nLine2", "Tab\tBad"]) {
        const res = await httpRpc(tokCrm, {
          target: "daemon",
          op: "accounts.updateMeta",
          args: { id: accId, label: badLabel },
        });
        expect(res.status).toBe(400);
      }

      // B3: set proxyUrl with credentials -> response, accounts.list & accounts.health MUST mask userinfo!
      const secretProxy = "socks5://alice:SuperSecret99@127.0.0.1:1080";
      const maskedProxy = "socks5://***@127.0.0.1:1080";
      const upd = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: accId, proxyUrl: secretProxy, label: "Sales Proxy" },
      });
      expect(upd.status).toBe(200);
      expect(upd.json.result.proxyUrl).toBe(maskedProxy);
      expect(upd.text).not.toContain("SuperSecret99");
      expect(upd.text).not.toContain("alice:");

      // Verify read & inbox tokens see masked proxyUrl in BOTH accounts.list and accounts.health
      for (const tok of [tokRead, tokInbox]) {
        const listRes = await httpRpc(tok, { target: "daemon", op: "accounts.list", args: {} });
        expect(listRes.status).toBe(200);
        expect(listRes.json.result[0].proxyUrl).toBe(maskedProxy);
        expect(listRes.text).not.toContain("SuperSecret99");

        const healthRes = await httpRpc(tok, { target: "daemon", op: "accounts.health", args: {} });
        expect(healthRes.status).toBe(200);
        expect(healthRes.json.result.accounts[0].proxyUrl).toBe(maskedProxy);
        expect(healthRes.text).not.toContain("SuperSecret99");
      }

      // Desktop NDJSON also masks proxyUrl
      const dList = await d.rpc({ id: "b3-dlist", op: "accounts.list", args: {} });
      expect(dList.ok[0].proxyUrl).toBe(maskedProxy);

      // Wave 4 (#572): DB holds ONLY maskedProxy (0 plaintext credential!), vault stores encrypted user:pass,
      // AND changing proxyUrl via accounts.updateMeta automatically restarts the running worker cleanly so
      // the worker immediately receives full RSALE_PROXY_URL === secretProxy without manual pause/resume!
      {
        const db = new Database(dbPath, { readonly: true });
        const row = db.query("SELECT proxy_url FROM channel_accounts WHERE id = ?").get(accId) as any;
        expect(row.proxy_url).toBe(maskedProxy);
        expect(row.proxy_url).not.toContain("SuperSecret99");
        expect(row.proxy_url).not.toContain("alice:");
        db.close();
      }
      const wStatusAuto = await d.rpc({ id: "b3-wstat-auto", op: "zalo.status", args: { channelAccountId: accId } });
      expect(wStatusAuto.ok.proxyUrl).toBe(secretProxy);

      // Pause/resume also decrypts from vault and restores full RSALE_PROXY_URL
      await d.rpc({ id: "b3-pause", op: "accounts.pause", args: { id: accId } });
      await d.rpc({ id: "b3-resume", op: "accounts.resume", args: { id: accId } });
      const wStatus = await d.rpc({ id: "b3-wstat", op: "zalo.status", args: { channelAccountId: accId } });
      expect(wStatus.ok.proxyUrl).toBe(secretProxy);

      // Proxy URL without '@' remains unchanged and clears vaulted auth on restart
      const updNoAuth = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: accId, proxyUrl: "socks5://127.0.0.1:1080" },
      });
      expect(updNoAuth.status).toBe(200);
      expect(updNoAuth.json.result.proxyUrl).toBe("socks5://127.0.0.1:1080");
      const wStatusNoAuth = await d.rpc({ id: "b3-wstat-noauth", op: "zalo.status", args: { channelAccountId: accId } });
      expect(wStatusNoAuth.ok.proxyUrl).toBe("socks5://127.0.0.1:1080");
    } finally {
      await d.stop();
    }
  });
});
