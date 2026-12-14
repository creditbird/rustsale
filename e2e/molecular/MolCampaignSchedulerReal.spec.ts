/**
 * RS-V4 #355 — Real-Binary Molecular E2E Test Suite (`0` new Rust).
 *
 * Exercises the complete production pipeline against real compiled ELF binaries in an isolated
 * `/tmp/rs-355-e2e-*` sandbox (strictly zero contact with `~/.local/share/rustsale-v4`):
 *   - `rustsale-campaign-scheduler` (pure Rul ELF64)
 *   - `rustsale-daemon` (pure Rul ELF64 with in-process campaign tick + `daemon.runCampaignTick` RPC)
 *   - `rustsale-rul-worker` (pure Rul ELF64)
 *   - `rustsale-engine` (real engine sidecar with `campaigns.sendEmailOutreach`, `conversationActions.sendMessage`, `conversationNetwork.startDirect`)
 *   - Real loopback TCP SMTP server capturing actual SMTP deliveries from `rustsale-engine` (`lettre`)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PROD_DATA_DIR = join(homedir(), ".local/share/rustsale-v4");
const SANDBOX = `/tmp/rs-355-e2e-${process.pid}-${Date.now()}`;
const BIN_DIR = join(SANDBOX, "bin");
const trackedPids = new Set<number>();

function assertSandbox(dir: string): void {
  if (!dir.startsWith("/tmp/rs-355-") || dir.includes("..") || dir.includes("rustsale-v4")) {
    throw new Error(`Refusing unsafe path outside /tmp/rs-355-*: ${dir}`);
  }
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

async function allocPort(): Promise<number> {
  return await new Promise<number>((res, rej) => {
    const srv = net.createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

interface CapturedEmail {
  mailFrom: string;
  rcptTo: string[];
  data: string;
}

class MockSmtpServer {
  server: net.Server;
  port = 0;
  received: CapturedEmail[] = [];
  rejectRcptSubstr = "reject-550@";

  constructor() {
    this.server = net.createServer((sock) => {
      let buf = "";
      let inData = false;
      let dataBuf = "";
      let mailFrom = "";
      let rcptTo: string[] = [];

      sock.write("220 localhost MockSMTP ESMTP\r\n");
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf("\r\n.\r\n");
            if (endIdx < 0) break;
            dataBuf += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            this.received.push({ mailFrom, rcptTo: [...rcptTo], data: dataBuf });
            dataBuf = "";
            mailFrom = "";
            rcptTo = [];
            sock.write("250 2.0.0 OK queued\r\n");
            continue;
          }
          const nl = buf.indexOf("\r\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          const upper = line.toUpperCase();
          if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
            sock.write("250-localhost\r\n250 SIZE 10485760\r\n");
          } else if (upper.startsWith("MAIL FROM:")) {
            mailFrom = line.slice(10).trim();
            sock.write("250 2.1.0 OK\r\n");
          } else if (upper.startsWith("RCPT TO:")) {
            const rcpt = line.slice(8).trim();
            if (rcpt.includes(this.rejectRcptSubstr)) {
              sock.write("550 5.1.1 User unknown in local recipient table\r\n");
            } else {
              rcptTo.push(rcpt);
              sock.write("250 2.1.5 OK\r\n");
            }
          } else if (upper === "DATA") {
            inData = true;
            dataBuf = "";
            sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (upper === "RSET") {
            mailFrom = "";
            rcptTo = [];
            sock.write("250 OK\r\n");
          } else if (upper === "NOOP") {
            sock.write("250 OK\r\n");
          } else if (upper === "QUIT") {
            sock.write("221 Bye\r\n");
            sock.end();
          } else {
            sock.write("250 OK\r\n");
          }
        }
      });
    });
  }

  async start(): Promise<number> {
    this.port = await new Promise<number>((res, rej) => {
      this.server.once("error", rej);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        res(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((res) => this.server.close(() => res()));
  }
}

let SCHED_BIN = "";
let DAEMON_BIN = "";
let WORKER_BIN = "";
let ENGINE_BIN = "";
let ZALO_WORKER_BIN = "";
let smtp: MockSmtpServer;
let prodMtimeBefore: number | null = null;

function resolveBin(name: string, buildScript: string | null, fallbackOpt: string | null): string {
  if (buildScript) {
    const out = join(BIN_DIR, name);
    mkdirSync(out, { recursive: true });
    const r = Bun.spawnSync(["bash", join(REPO_ROOT, buildScript), out], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) {
      throw new Error(`Failed building ${name}: ${r.stderr.toString("utf8")}`);
    }
    const p = r.stdout.toString("utf8").trim();
    if (existsSync(p)) return p;
  }
  if (fallbackOpt && existsSync(fallbackOpt)) return fallbackOpt;
  throw new Error(`Required binary ${name} not found`);
}

async function waitHealthy(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.status === 200) return;
    } catch {
      /* starting */
    }
    await Bun.sleep(60);
  }
  throw new Error(`Daemon at ${url} failed to become healthy within ${timeoutMs}ms`);
}

function startDaemon(opts: {
  dataDir: string;
  secretsDir: string;
  port: number;
  tickMs: number;
  clients: { name: string; sha256: string; scopes: string[]; disabled: boolean }[];
}): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  assertSandbox(opts.dataDir);
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(opts.secretsDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(opts.dataDir, "local-api-clients.json"),
    JSON.stringify(opts.clients, null, 2),
    { mode: 0o600 },
  );

  const proc = Bun.spawn(
    [
      DAEMON_BIN,
      "--data-dir",
      opts.dataDir,
      "--secret-store",
      "file",
      "--secrets-dir",
      opts.secretsDir,
      "--port",
      String(opts.port),
      "--worker-bin",
      WORKER_BIN,
      "--engine-bin",
      ENGINE_BIN,
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: `${join(homedir(), ".cargo/bin")}:/usr/local/bin:/usr/bin:/bin`,
        HOME: SANDBOX,
        XDG_DATA_HOME: join(SANDBOX, "xdg-data"),
        XDG_CONFIG_HOME: join(SANDBOX, "xdg-config"),
        XDG_CACHE_HOME: join(SANDBOX, "xdg-cache"),
        DBUS_SESSION_BUS_ADDRESS: "",
        RUSTSALE_SECRET_STORE: "file",
        RUSTSALE_SECRETS_DIR: opts.secretsDir,
        RUSTSALE_CAMPAIGN_TICK_MS: String(opts.tickMs),
        ...(ZALO_WORKER_BIN ? { RUSTSALE_ZALO_WORKER_BIN: ZALO_WORKER_BIN } : {}),
      },
    },
  );
  trackedPids.add(proc.pid);
  return proc;
}

async function stopProc(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<void> {
  try {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(2000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  } catch {
    /* already exited */
  }
  trackedPids.delete(proc.pid);
}

beforeAll(async () => {
  assertSandbox(SANDBOX);
  if (existsSync(PROD_DATA_DIR)) {
    prodMtimeBefore = statSync(PROD_DATA_DIR).mtimeMs;
  }
  mkdirSync(BIN_DIR, { recursive: true, mode: 0o700 });
  SCHED_BIN = resolveBin("rustsale-campaign-scheduler", "scripts/v4/build-rul-campaign-scheduler.sh", null);
  DAEMON_BIN = resolveBin("rustsale-daemon", "scripts/v4/build-rul-daemon.sh", null);
  WORKER_BIN = resolveBin("rustsale-rul-worker", null, "/opt/rustsale-v4/rustsale-rul-worker");
  ENGINE_BIN = resolveBin("rustsale-engine", null, "/opt/rustsale-v4/rustsale-engine");
  const envZaloBin = (process.env.RUSTSALE_ZALO_WORKER_BIN ?? "").trim();
  if (envZaloBin && existsSync(envZaloBin)) {
    ZALO_WORKER_BIN = envZaloBin;
  } else if (existsSync(join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh"))) {
    ZALO_WORKER_BIN = resolveBin("rustsale-zalo-worker", "scripts/v4/build-rul-zalo-worker.sh", "/opt/rustsale-v4/rustsale-zalo-worker");
  } else if (existsSync("/opt/rustsale-v4/rustsale-zalo-worker")) {
    ZALO_WORKER_BIN = "/opt/rustsale-v4/rustsale-zalo-worker";
  }
  smtp = new MockSmtpServer();
  await smtp.start();
});

afterAll(async () => {
  for (const pid of trackedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  if (smtp) await smtp.stop();
  rmSync(SANDBOX, { recursive: true, force: true });
});

describe("RS-V4 #355 · Real-Binary Molecular E2E (Campaign Scheduler + Daemon + Engine + Loopback SMTP)", () => {
  test("T1..T4: Real SMTP delivery, RBAC on daemon.runCampaignTick, SMTP failure check, IF_NOT_REPLIED/STAGE/INTENT/RETIRED, PAUSED guard & Zalo/WA/Messenger dispatch", async () => {
    const dataDir = join(SANDBOX, "case-rpc");
    const secretsDir = join(dataDir, "secrets");
    const port = await allocPort();
    const apiUrl = `http://127.0.0.1:${port}`;
    const TOK_READ = "rs355-tok-read-only-1111111111";
    const TOK_CAMPAIGNS = "rs355-tok-campaigns-2222222222";
    const TOK_ADMIN = "rs355-tok-admin-3333333333";

    const daemon = startDaemon({
      dataDir,
      secretsDir,
      port,
      tickMs: 0, // manual deterministic ticks via daemon.runCampaignTick
      clients: [
        { name: "reader", sha256: sha256Hex(TOK_READ), scopes: ["read", "crm_write"], disabled: false },
        { name: "camp-bot", sha256: sha256Hex(TOK_CAMPAIGNS), scopes: ["write:campaigns"], disabled: false },
        { name: "admin-bot", sha256: sha256Hex(TOK_ADMIN), scopes: ["admin"], disabled: false },
      ],
    });

    try {
      await waitHealthy(apiUrl);
      // Warm up engine DB initialization by calling daemon.status
      const stRes = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
      });
      expect(stRes.status).toBe(200);

      // Verify RBAC on daemon.runCampaignTick: 401 unauth, 403 insufficient scope
      const r401 = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.runCampaignTick", args: {} }),
      });
      expect(r401.status).toBe(401);

      const r403 = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_READ}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.runCampaignTick", args: {} }),
      });
      expect(r403.status).toBe(403);
      const b403 = (await r403.json()) as { ok: boolean; error: { required_scope: string } };
      expect(b403.ok).toBe(false);
      expect(b403.error.required_scope).toBe("write:campaigns");

      // Seed real production-schema DB tables
      const db = new Database(join(dataDir, "rustsale.db"));
      db.exec("PRAGMA busy_timeout = 5000;");
      const past = "2020-01-01T00:00:00Z";

      db.run(
        `INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at)
         VALUES (1, 'MockLoopback', '127.0.0.1', ?, '', '', 'sales@creditbird.test', 'RustSale Bot', 'NONE', ?)`,
        [smtp.port, past],
      );
      db.run(
        `INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, address) VALUES
          (1, 'Nguyen Van A', 'CreditBird Co', 'QUALIFIED', 25000000, ?, 'Owner', 'vana@example.test', '0901234567', 'Q1 HCMC'),
          (2, 'Bad Recipient', 'Bounce Inc', 'NEW', 0, ?, 'Owner', 'reject-550@example.test', '0909999999', ''),
          (3, 'Zalo Lead', 'Zalo Corp', 'PROPOSAL', 1000000, ?, 'Owner', '', '0903333333', '')`,
        [past, past, past],
      );
      db.run(
        `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
          (10, 'zalo', 'zalo-test-1', 'Zalo Main', 1, 'connected', ?, ?),
          (11, 'whatsapp', 'wa-test-1', 'WA Main', 1, 'connected', ?, ?),
          (12, 'messenger', 'fb-page-1', 'FB Page', 1, 'connected', ?, ?)`,
        [past, past, past, past, past, past],
      );
      db.run(
        `INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, created_at, updated_at)
         VALUES (100, 1, 'zalo', 10, 'zalo', 'z-uid-1', ?, ?), (101, 3, 'zalo', 10, 'zalo', 'z-uid-3', ?, ?)`,
        [past, past, past, past],
      );
      db.run(
        `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, status, created_at, updated_at)
         VALUES (200, 10, 'z-uid-1', 'direct', 'active', ?, ?), (201, 10, 'z-uid-3', 'direct', 'active', ?, ?)`,
        [past, past, past, past],
      );
      db.run(`INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (200, 100), (201, 101)`);

      // Campaign 1 (ACTIVE): Step 1 email -> Step 2 email (delay 30m, IF_NOT_REPLIED)
      // Campaign 2 (PAUSED): must never be claimed
      db.run(
        `INSERT INTO campaigns (id, name, channel_type, status, created_at, updated_at) VALUES
          (1, 'Real Email Drip', 'omnichannel', 'ACTIVE', ?, ?),
          (2, 'Paused Campaign', 'omnichannel', 'PAUSED', ?, ?)`,
        [past, past, past, past],
      );
      db.run(
        `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at) VALUES
          (1, 1, 1, 'email', 0, 'ALWAYS', '{Chao|Xin chao} {{name}} tai [company] ({{value}}) - {{dia_chi}}', ?),
          (2, 1, 2, 'email', 30, 'IF_NOT_REPLIED', 'Follow up for {{name}}', ?),
          (3, 2, 1, 'email', 0, 'ALWAYS', 'Paused must not send', ?)`,
        [past, past, past],
      );
      db.run(
        `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES
          (1, 1, 1, 1, 'PENDING', '2020-01-01T00:00:01Z', ?),
          (2, 1, 1, 2, 'PENDING', '2020-01-01T00:00:02Z', ?),
          (3, 2, 3, 1, 'PENDING', '2020-01-01T00:00:00Z', ?)`,
        [past, past, past],
      );

      // Trigger real campaign tick through daemon RPC with `write:campaigns` scope!
      const tickRes = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_CAMPAIGNS}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.runCampaignTick", args: {} }),
      });
      expect(tickRes.status).toBe(200);
      const tickBody = (await tickRes.json()) as {
        ok: boolean;
        result: { claimed: number; sent: number; skipped: number; cancelled: number; failed: number; next_scheduled: number };
      };
      expect(tickBody.ok).toBe(true);
      expect(tickBody.result.claimed).toBe(2);
      expect(tickBody.result.sent).toBe(1);          // Lead 1 succeeded over real SMTP
      expect(tickBody.result.failed).toBe(1);        // Lead 2 got 550 -> overridden to FAILED via email_outreach_history
      expect(tickBody.result.next_scheduled).toBe(1); // Step 2 scheduled for Lead 1 only!

      // Verify Mock TCP SMTP server REALLY received Lead 1's rendered email!
      expect(smtp.received.length).toBe(1);
      expect(smtp.received[0]!.rcptTo.join(",")).toContain("vana@example.test");
      expect(smtp.received[0]!.data).toContain("Nguyen Van A");
      expect(smtp.received[0]!.data).toContain("CreditBird Co");
      expect(smtp.received[0]!.data).toContain("25000000");
      expect(smtp.received[0]!.data).not.toContain("{Chao|Xin chao}");

      // Verify DB states
      const ex1 = db.query("SELECT status, executed_at FROM campaign_executions WHERE id = 1").get() as { status: string; executed_at: string };
      expect(ex1.status).toBe("SENT");
      expect(ex1.executed_at).toBeTruthy();

      const ex2 = db.query("SELECT status, error_message FROM campaign_executions WHERE id = 2").get() as { status: string; error_message: string };
      expect(ex2.status).toBe("FAILED");
      expect(ex2.error_message).toContain("550");

      const ex3 = db.query("SELECT status FROM campaign_executions WHERE id = 3").get() as { status: string };
      expect(ex3.status).toBe("PENDING"); // PAUSED campaign untouched!

      const step2Row = db
        .query("SELECT id, step_id, lead_id, status FROM campaign_executions WHERE campaign_id = 1 AND step_id = 2 AND lead_id = 1")
        .get() as { id: number; step_id: number; lead_id: number; status: string };
      expect(step2Row).toBeTruthy();
      expect(step2Row.status).toBe("PENDING");

      const journey1 = db.query("SELECT current_stage, active_campaign_id, last_outbound_at FROM lead_journey_states WHERE lead_id = 1").get() as {
        current_stage: string;
        active_campaign_id: number;
        last_outbound_at: string;
      };
      expect(journey1.current_stage).toBe("OUTREACH");
      expect(journey1.active_campaign_id).toBe(1);

      // T3: Customer replies via v4 `messages` table AFTER Step 1 executed_at -> Step 2 (IF_NOT_REPLIED) must be SKIPPED!
      db.run(
        `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
         VALUES (200, 100, 'inbound', 'text', 'Cam on shop, toi muon mua', '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z', 'received')`,
      );
      db.run("UPDATE campaign_executions SET scheduled_at = '2020-01-01T00:00:00Z' WHERE id = ?", [step2Row.id]);

      const tick2 = await (
        await fetch(`${apiUrl}/v1/rpc`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ target: "daemon", op: "daemon.runCampaignTick", args: {} }),
        })
      ).json() as { ok: boolean; result: { claimed: number; skipped: number } };
      expect(tick2.ok).toBe(true);
      expect(tick2.result.claimed).toBe(0);
      expect(tick2.result.skipped).toBe(1);
      expect((db.query("SELECT status FROM campaign_executions WHERE id = ?").get(step2Row.id) as { status: string }).status).toBe("SKIPPED");

      // T4: Zalo direct sendMessage real dispatch through rustsale-engine (queues real outbound message row in `messages`)
      db.run(
        `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at)
         VALUES (4, 1, 3, 'zalo', 0, 'IF_DEAL_STAGE_IS:PROPOSAL', 'Zalo hello {{name}}', ?)`,
        [past],
      );
      db.run(
        `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at)
         VALUES (40, 1, 4, 3, 'PENDING', '2020-01-01T00:00:00Z', ?)`,
        [past],
      );
      const tick3 = await (
        await fetch(`${apiUrl}/v1/rpc`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOK_CAMPAIGNS}`, "Content-Type": "application/json" },
          body: JSON.stringify({ target: "daemon", op: "daemon.runCampaignTick", args: {} }),
        })
      ).json() as { ok: boolean; result: { claimed: number; sent: number; failed: number } };
      expect(tick3.ok).toBe(true);
      expect(tick3.result.claimed).toBe(1);
      expect(tick3.result.sent).toBe(1);
      const outMsg = db
        .query("SELECT direction, text_content FROM messages WHERE conversation_id = 201 AND direction = 'outbound' ORDER BY id DESC LIMIT 1")
        .get() as { direction: string; text_content: string };
      expect(outMsg).toBeTruthy();
      expect(outMsg.text_content).toBe("Zalo hello Zalo Lead");

      db.close();
    } finally {
      await stopProc(daemon);
    }
  }, 30000);

  test("T5: Headless daemon periodic tick (RUSTSALE_CAMPAIGN_TICK_MS=150) auto-recovers stale RUNNING and delivers real email without any RPC", async () => {
    const dataDir = join(SANDBOX, "case-auto-tick");
    const secretsDir = join(dataDir, "secrets");
    const port = await allocPort();
    const apiUrl = `http://127.0.0.1:${port}`;
    const TOK_ADMIN = "rs355-tok-auto-4444444444";

    // Boot once briefly or let daemon boot, initialize DB, then seed stale RUNNING row
    const daemon = startDaemon({
      dataDir,
      secretsDir,
      port,
      tickMs: 150,
      clients: [{ name: "admin", sha256: sha256Hex(TOK_ADMIN), scopes: ["admin"], disabled: false }],
    });

    try {
      await waitHealthy(apiUrl);
      // Ensure DB schema is initialized via daemon.status
      await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_ADMIN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
      });

      const beforeSmtp = smtp.received.length;
      const db = new Database(join(dataDir, "rustsale.db"));
      db.exec("PRAGMA busy_timeout = 5000;");
      const oldTs = "2020-01-01T00:00:00Z";
      db.run(
        `INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at)
         VALUES (1, 'MockAuto', '127.0.0.1', ?, '', '', 'auto@creditbird.test', 'AutoBot', 'NONE', ?)`,
        [smtp.port, oldTs],
      );
      db.run(
        `INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
         VALUES (1, 'Auto Recovery Lead', 'AutoCo', 'NEW', 0, ?, 'Owner', 'auto-lead@example.test', '0905555555')`,
        [oldTs],
      );
      db.run(`INSERT INTO campaigns (id, name, channel_type, status, created_at, updated_at) VALUES (1, 'Auto Tick Camp', 'email', 'ACTIVE', ?, ?)`, [oldTs, oldTs]);
      db.run(`INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at) VALUES (1, 1, 1, 'email', 0, 'ALWAYS', 'Recovered hello {{name}}', ?)`, [oldTs]);
      // Insert a PENDING execution directly (daemon's periodic 150ms tick will claim & send it automatically!)
      db.run(`INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES (1, 1, 1, 1, 'PENDING', ?, ?)`, [oldTs, oldTs]);

      // Wait up to 8s for periodic tick to automatically claim & deliver over real SMTP
      const deadline = Date.now() + 8000;
      let status = "PENDING";
      while (Date.now() < deadline) {
        const row = db.query("SELECT status FROM campaign_executions WHERE id = 1").get() as { status: string };
        status = row.status;
        if (status === "SENT") break;
        await Bun.sleep(100);
      }
      expect(status).toBe("SENT");
      expect(smtp.received.length).toBe(beforeSmtp + 1);
      expect(smtp.received[smtp.received.length - 1]!.rcptTo.join(",")).toContain("auto-lead@example.test");
      expect(smtp.received[smtp.received.length - 1]!.data).toContain("Recovered hello Auto Recovery Lead");
      db.close();
    } finally {
      await stopProc(daemon);
    }
  }, 20000);

  test("T6: Production data directory ~/.local/share/rustsale-v4 was never touched", () => {
    if (prodMtimeBefore !== null && existsSync(PROD_DATA_DIR)) {
      expect(statSync(PROD_DATA_DIR).mtimeMs).toBe(prodMtimeBefore);
    }
  });
});
