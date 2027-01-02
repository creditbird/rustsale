/**
 * RS-V4 #355: Real-binary molecular unit & integration tests for pure-Rul `rsale-campaign-scheduler`.
 * Runs strictly inside an isolated `/tmp/rs-355-unit-*` sandbox; never touches `~/.local/share/rsale`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SANDBOX = `/tmp/rs-355-unit-${process.pid}-${Date.now()}`;
const BIN_OUT = join(SANDBOX, "bin");
let SCHED_BIN = "";

function assertSandbox(p: string) {
  if (!p.startsWith("/tmp/rs-355-") || p.includes("..")) {
    throw new Error(`Unsafe test path rejected: ${p}`);
  }
}

function initSchema(db: Database) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'NEW',
      value REAL NOT NULL DEFAULT 0.0,
      last_activity TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT 'System',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      address TEXT DEFAULT ''
    );
    CREATE TABLE deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0.0,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      activity_type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      performed_by TEXT NOT NULL
    );
    CREATE TABLE campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      channel_type TEXT NOT NULL DEFAULT 'omnichannel',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      audience_filter_json TEXT,
      schedule_config_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE campaign_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      step_order INTEGER NOT NULL,
      channel TEXT NOT NULL,
      delay_minutes INTEGER NOT NULL DEFAULT 0,
      condition_type TEXT NOT NULL DEFAULT 'ALWAYS',
      template_content TEXT NOT NULL,
      ai_prompt_override TEXT,
      created_at TEXT NOT NULL,
      template_id INTEGER,
      retired_at TEXT
    );
    CREATE TABLE campaign_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      step_id INTEGER NOT NULL REFERENCES campaign_steps(id) ON DELETE CASCADE,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      target_phone TEXT,
      target_account_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error_message TEXT,
      scheduled_at TEXT NOT NULL,
      executed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE lead_journey_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
      current_stage TEXT NOT NULL DEFAULT 'DISCOVERY',
      active_campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
      last_inbound_at TEXT,
      last_outbound_at TEXT,
      ai_intent_tag TEXT,
      ai_qualification_score REAL,
      notes TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'disconnected',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      channel TEXT NOT NULL,
      channel_account_id INTEGER,
      identity_namespace TEXT NOT NULL DEFAULT 'default',
      external_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      external_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_message_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE conversation_participants (
      conversation_id INTEGER NOT NULL,
      identity_id INTEGER NOT NULL,
      participant_role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT,
      left_at TEXT,
      PRIMARY KEY (conversation_id, identity_id)
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      sender_identity_id INTEGER,
      direction TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'text',
      text_content TEXT,
      provider_timestamp TEXT,
      ingested_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received'
    );
    CREATE TABLE smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      password TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL,
      from_name TEXT NOT NULL DEFAULT '',
      security TEXT NOT NULL DEFAULT 'NONE',
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_outreach_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      template_id INTEGER NOT NULL,
      smtp_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      sent_at TEXT NOT NULL
    );
  `);
}

function makeCaseDir(name: string): { dir: string; db: Database } {
  const dir = join(SANDBOX, name);
  assertSandbox(dir);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "rsale.db"));
  initSchema(db);
  return { dir, db };
}

function runSched(args: string[]): { code: number; stdout: string; stderr: string } {
  const res = Bun.spawnSync([SCHED_BIN, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: SANDBOX,
      DBUS_SESSION_BUS_ADDRESS: "",
    },
  });
  return {
    code: res.exitCode,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
  };
}

beforeAll(() => {
  assertSandbox(SANDBOX);
  const prebuilt = process.env.RSALE_CAMPAIGN_SCHEDULER_BIN || process.env.RUSTSALE_CAMPAIGN_SCHEDULER_BIN;
  if (prebuilt && existsSync(prebuilt)) {
    SCHED_BIN = prebuilt;
    return;
  }
  mkdirSync(BIN_OUT, { recursive: true });
  const build = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-campaign-scheduler.sh"), BIN_OUT], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(`Build failed: ${build.stderr.toString("utf8")}`);
  }
  SCHED_BIN = build.stdout.toString("utf8").trim();
  if (!existsSync(SCHED_BIN)) {
    throw new Error(`Missing built binary at ${SCHED_BIN}`);
  }
});

afterAll(() => {
  rmSync(SANDBOX, { recursive: true, force: true });
});

describe("RS-V4 #355 · Pure-Rul rsale-campaign-scheduler", () => {
  test("ELF links only libc.so.6 + libsqlite3.so.0 (0 GTK4/WebKit/X11) and validates CLI args", () => {
    const r = Bun.spawnSync(["readelf", "-d", SCHED_BIN], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    const needed = [...r.stdout.toString("utf8").matchAll(/\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/g)].map((m) => m[1]);
    expect(needed.sort()).toEqual(["libc.so.6", "libsqlite3.so.0"]);

    expect(runSched(["--version"]).code).toBe(0);
    expect(runSched(["--help"]).code).toBe(0);
    expect(runSched(["--data-dir", "/tmp/../etc", "--claim"]).code).toBe(2);
    expect(runSched(["--data-dir", "relative/path", "--claim"]).code).toBe(2);
  });

  test("FIFO claim respects ACTIVE-only, scheduled_at, limit, template rendering + recursive spintax, and channel routing", () => {
    const { dir, db } = makeCaseDir("fifo-routing");
    const now = "2020-01-01T00:00:00Z";
    const future = "2099-01-01T00:00:00Z";

    db.run(
      `INSERT INTO leads (id, name, company, status, value, email, phone, address) VALUES
        (1, 'Nguyen An', 'Acme VN', 'QUALIFIED', 15000000, 'an@acme.vn', '0901111111', 'HCMC'),
        (2, 'Tran Binh', 'Beta Co', 'NEW', 5000000, 'binh@beta.vn', '0902222222', 'Hanoi'),
        (3, 'Le Chi', 'Gamma', 'NEW', 0, 'invalid-email', '', '')`,
    );
    db.run(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, enabled, connection_status, created_at, updated_at) VALUES
        (10, 'zalo', 'zalo-acc-1', 1, 'connected', ?, ?),
        (11, 'whatsapp', 'wa-acc-1', 1, 'connected', ?, ?),
        (12, 'messenger', 'fb-page-1', 1, 'connected', ?, ?)`,
      [now, now, now, now, now, now],
    );
    // Existing direct Zalo conversation for lead 1
    db.run(`INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, external_id, created_at, updated_at) VALUES (100, 1, 'zalo', 10, 'z-u1', ?, ?)`, [now, now]);
    db.run(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, status, created_at, updated_at) VALUES (200, 10, 'z-u1', 'direct', 'active', ?, ?)`, [now, now]);
    db.run(`INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (200, 100)`);
    db.run(`INSERT INTO smtp_servers (id, name, host, port, from_email, from_name, security, created_at) VALUES (5, 'LocalSMTP', '127.0.0.1', 2525, 'sales@acme.vn', 'Sales', 'NONE', ?)`, [now]);

    // Campaigns: 1=ACTIVE, 2=PAUSED, 3=DRAFT
    db.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'Promo Q4', 'ACTIVE', ?, ?), (2, 'Paused C', 'PAUSED', ?, ?), (3, 'Draft C', 'DRAFT', ?, ?)`, [now, now, now, now, now, now]);
    db.run(
      `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at) VALUES
        (1, 1, 1, 'zalo', 0, 'ALWAYS', '{Chao|Xin chao} {{name}} ({{ten}}) tai {{company}} - [phone] - {{value}} - {{dia_chi}} {nha|{nhe|ban}}', ?),
        (2, 1, 2, 'facebook', 15, 'ALWAYS', 'Hi [name] from [company]!', ?),
        (3, 1, 3, 'email', 30, 'ALWAYS', 'Dear {{lead_name}}, email {{email}}', ?),
        (4, 2, 1, 'zalo', 0, 'ALWAYS', 'Should not run (paused)', ?),
        (5, 3, 1, 'zalo', 0, 'ALWAYS', 'Should not run (draft)', ?)`,
      [now, now, now, now, now],
    );
    db.run(
      `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES
        (1, 1, 1, 1, 'PENDING', '2020-01-01T00:00:01Z', ?),
        (2, 1, 2, 2, 'PENDING', '2020-01-01T00:00:02Z', ?),
        (3, 1, 3, 1, 'PENDING', '2020-01-01T00:00:03Z', ?),
        (4, 1, 3, 3, 'PENDING', '2020-01-01T00:00:04Z', ?),
        (5, 1, 1, 2, 'PENDING', ?, ?),
        (6, 2, 4, 1, 'PENDING', '2020-01-01T00:00:00Z', ?),
        (7, 3, 5, 1, 'PENDING', '2020-01-01T00:00:00Z', ?)`,
      [now, now, now, now, future, now, now, now],
    );

    const out = runSched(["--data-dir", dir, "--claim", "--limit", "10"]);
    expect(out.code).toBe(0);
    const parsed = JSON.parse(out.stdout);
    expect(parsed.ok.claimed.length).toBe(3);
    expect(parsed.ok.failed).toBe(1); // exec 4 (invalid email)
    expect(parsed.ok.skipped).toBe(0);
    expect(parsed.ok.cancelled).toBe(0);

    // Exec 1: existing direct Zalo conv -> conversationActions.sendMessage
    const it1 = parsed.ok.claimed[0];
    expect(it1.execution_id).toBe(1);
    expect(it1.dispatch_op).toBe("conversationActions.sendMessage");
    expect(it1.dispatch_args.conversationId).toBe(200);
    expect(it1.dispatch_args.channelAccountId).toBe(10);
    expect(it1.rendered_text).toContain("Nguyen An (Nguyen An) tai Acme VN - 0901111111 - 15000000 - HCMC");
    expect(it1.rendered_text).not.toContain("{");
    expect(it1.rendered_text).not.toContain("}");

    // Exec 2: facebook -> mapped to messenger connected account 12 -> startDirect
    const it2 = parsed.ok.claimed[1];
    expect(it2.execution_id).toBe(2);
    expect(it2.dispatch_op).toBe("conversationNetwork.startDirect");
    expect(it2.dispatch_args.channelAccountId).toBe(12);
    expect(it2.dispatch_args.phoneOrExternalId).toBe("0902222222");
    expect(it2.dispatch_args.displayName).toBe("Tran Binh");
    expect(it2.dispatch_args.initialMessage).toBe("Hi Tran Binh from Beta Co!");

    // Exec 3: email -> upserted __uc_exec_3 template -> campaigns.sendEmailOutreach
    const it3 = parsed.ok.claimed[2];
    expect(it3.execution_id).toBe(3);
    expect(it3.dispatch_op).toBe("campaigns.sendEmailOutreach");
    expect(it3.dispatch_args.smtpId).toBe(5);
    expect(it3.dispatch_args.leadIds).toEqual([1]);
    expect(it3.dispatch_args.templateId).toBeGreaterThan(0);
    const tplRow = db.query("SELECT name, subject, content FROM email_templates WHERE id = ?").get(it3.dispatch_args.templateId) as { name: string; subject: string; content: string };
    expect(tplRow.name).toBe("__uc_exec_3");
    expect(tplRow.subject).toBe("Promo Q4");
    expect(tplRow.content).toBe("Dear Nguyen An, email an@acme.vn");

    // Exec 4 failed immediately; Exec 5/6/7 remain PENDING
    const statuses = db.query("SELECT id, status FROM campaign_executions ORDER BY id ASC").all() as { id: number; status: string }[];
    expect(statuses).toEqual([
      { id: 1, status: "RUNNING" },
      { id: 2, status: "RUNNING" },
      { id: 3, status: "RUNNING" },
      { id: 4, status: "FAILED" },
      { id: 5, status: "PENDING" },
      { id: 6, status: "PENDING" },
      { id: 7, status: "PENDING" },
    ]);

    // Second immediate claim gets 0 items (atomic guard)
    const out2 = runSched(["--data-dir", dir, "--claim"]);
    expect(out2.code).toBe(0);
    expect(JSON.parse(out2.stdout).ok.claimed.length).toBe(0);
    db.close();
  });

  test("RS #479 PR B: a direct conversation with status 'archived' is still the routing target (scheduler accepts 'active' and 'archived')", () => {
    const { dir, db } = makeCaseDir("archived-routing");
    const now = "2020-01-01T00:00:00Z";
    db.run(`INSERT INTO leads (id, name, company, status, value, email, phone, address) VALUES (1, 'Nguyen An', 'Acme VN', 'NEW', 0, 'an@acme.vn', '0901111111', 'HCMC')`);
    db.run(`INSERT INTO channel_accounts (id, channel, provider_account_key, enabled, connection_status, created_at, updated_at) VALUES (10, 'zalo', 'zalo-acc-1', 1, 'connected', ?, ?)`, [now, now]);
    db.run(`INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, external_id, created_at, updated_at) VALUES (100, 1, 'zalo', 10, 'z-u1', ?, ?)`, [now, now]);
    db.run(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, status, created_at, updated_at) VALUES (200, 10, 'z-u1', 'direct', 'archived', ?, ?)`, [now, now]);
    db.run(`INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (200, 100)`);
    db.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'Promo', 'ACTIVE', ?, ?)`, [now, now]);
    db.run(`INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at) VALUES (1, 1, 1, 'zalo', 0, 'ALWAYS', 'Chao {{name}}', ?)`, [now]);
    db.run(`INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES (1, 1, 1, 1, 'PENDING', '2020-01-01T00:00:01Z', ?)`, [now]);
    const out = runSched(["--data-dir", dir, "--claim", "--limit", "10"]);
    expect(out.code).toBe(0);
    const it = JSON.parse(out.stdout).ok.claimed[0];
    expect(it.dispatch_op).toBe("conversationActions.sendMessage");
    expect(it.dispatch_args.conversationId).toBe(200); // the archived conversation, not a new startDirect
    db.close();
  });

  test("Condition evaluator: IF_NOT_REPLIED (journey + v4 messages), IF_DEAL_STAGE_IS, IF_INTENT_IS, retired step CANCELLED", () => {
    const { dir, db } = makeCaseDir("conditions");
    const now = "2020-01-01T00:00:00Z";
    db.run(
      `INSERT INTO leads (id, name, status, phone, email) VALUES
        (1, 'Lead Replied Journey', 'NEW', '0901', 'a@a.com'),
        (2, 'Lead Replied V4Msg', 'NEW', '0902', 'b@b.com'),
        (3, 'Lead Not Replied', 'QUALIFIED', '0903', 'c@c.com'),
        (4, 'Lead Stage Match', 'NEW', '0904', 'd@d.com'),
        (5, 'Lead Intent Match', 'NEW', '0905', 'e@e.com')`,
    );
    db.run(`INSERT INTO channel_accounts (id, channel, provider_account_key, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'zk', 1, 'connected', ?, ?)`, [now, now]);
    // Lead 1 replied in lead_journey_states
    db.run(`INSERT INTO lead_journey_states (lead_id, current_stage, last_inbound_at, last_outbound_at, updated_at) VALUES (1, 'OUTREACH', '2025-02-01T10:00:00Z', '2025-01-01T10:00:00Z', ?)`, [now]);
    // Lead 2 replied via v4 messages after step 1 executed_at
    db.run(`INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, external_id, created_at, updated_at) VALUES (20, 2, 'zalo', 1, 'ext2', ?, ?)`, [now, now]);
    db.run(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, status, created_at, updated_at) VALUES (20, 1, 'ext2', 'direct', 'active', ?, ?)`, [now, now]);
    db.run(`INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (20, 20)`);
    db.run(`INSERT INTO messages (conversation_id, sender_identity_id, direction, text_content, provider_timestamp, ingested_at) VALUES (20, 20, 'inbound', 'I am interested', '2025-03-01T12:00:00Z', '2025-03-01T12:00:00Z')`);
    // Lead 4 has deal in stage PROPOSAL
    db.run(`INSERT INTO deals (lead_id, title, value, stage, created_at) VALUES (4, 'Big Deal', 100, 'proposal', ?)`, [now]);
    // Lead 5 has ai_intent_tag = 'Purchase_Intent'
    db.run(`INSERT INTO lead_journey_states (lead_id, current_stage, ai_intent_tag, updated_at) VALUES (5, 'QUALIFIED', 'Purchase_Intent', ?)`, [now]);

    db.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'CondTest', 'ACTIVE', ?, ?)`, [now, now]);
    db.run(
      `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at, retired_at) VALUES
        (1, 1, 1, 'zalo', 0, 'ALWAYS', 'Step 1', ?, NULL),
        (2, 1, 2, 'zalo', 0, 'IF_NOT_REPLIED', 'Step 2 follow up', ?, NULL),
        (3, 1, 3, 'zalo', 0, 'IF_DEAL_STAGE_IS:PROPOSAL', 'Step 3 proposal', ?, NULL),
        (4, 1, 4, 'zalo', 0, 'IF_INTENT_IS:PURCHASE INTENT', 'Step 4 intent', ?, NULL),
        (5, 1, 5, 'zalo', 0, 'ALWAYS', 'Retired step', ?, '2025-01-01T00:00:00Z')`,
      [now, now, now, now, now],
    );
    // Lead 2 had step 1 SENT at 2025-02-01 (before inbound message at 2025-03-01)
    db.run(
      `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, executed_at, created_at) VALUES
        (10, 1, 1, 2, 'SENT', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z', ?),
        (11, 1, 2, 1, 'PENDING', '2020-01-01T00:00:01Z', NULL, ?),
        (12, 1, 2, 2, 'PENDING', '2020-01-01T00:00:02Z', NULL, ?),
        (13, 1, 2, 3, 'PENDING', '2020-01-01T00:00:03Z', NULL, ?),
        (14, 1, 3, 3, 'PENDING', '2020-01-01T00:00:04Z', NULL, ?),
        (15, 1, 3, 4, 'PENDING', '2020-01-01T00:00:05Z', NULL, ?),
        (16, 1, 4, 4, 'PENDING', '2020-01-01T00:00:06Z', NULL, ?),
        (17, 1, 4, 5, 'PENDING', '2020-01-01T00:00:07Z', NULL, ?),
        (18, 1, 5, 3, 'PENDING', '2020-01-01T00:00:08Z', NULL, ?)`,
      [now, now, now, now, now, now, now, now, now],
    );

    const out = runSched(["--data-dir", dir, "--claim"]);
    expect(out.code).toBe(0);
    const parsed = JSON.parse(out.stdout).ok;
    expect(parsed.skipped).toBe(4); // 11 (journey replied), 12 (v4 msg replied), 14 (stage mismatch), 16 (intent mismatch)
    expect(parsed.cancelled).toBe(1); // 18 (retired step)
    expect(parsed.claimed.map((x: { execution_id: number }) => x.execution_id)).toEqual([13, 15, 17]);
    db.close();
  });

  test("--complete handles SENT (+next live step skip retired + dedup + journey/activity), email history check, RETRY 1..3->FAILED, and conflict guard", () => {
    const { dir, db } = makeCaseDir("complete");
    const now = "2020-01-01T00:00:00Z";
    db.run(`INSERT INTO leads (id, name, phone, email) VALUES (1, 'Alice', '0909', 'alice@test.vn')`);
    db.run(`INSERT INTO smtp_servers (id, name, host, port, from_email, created_at) VALUES (1, 'S', '127.0.0.1', 2525, 's@t.vn', ?)`, [now]);
    db.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'MultiStep', 'ACTIVE', ?, ?)`, [now, now]);
    db.run(
      `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at, retired_at) VALUES
        (1, 1, 1, 'zalo', 0, 'ALWAYS', 'Step 1', ?, NULL),
        (2, 1, 2, 'zalo', 10, 'ALWAYS', 'Retired Step 2', ?, '2025-01-01T00:00:00Z'),
        (3, 1, 3, 'email', 60, 'IF_NOT_REPLIED', 'Step 3 Email', ?, NULL)`,
      [now, now, now],
    );
    db.run(
      `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, executed_at, created_at) VALUES
        (1, 1, 1, 1, 'RUNNING', ?, ?, ?),
        (2, 1, 1, 1, 'PENDING', ?, NULL, ?)`,
      [now, now, now, now, now],
    );

    // Conflict on PENDING row
    const conflict = runSched(["--data-dir", dir, "--complete", "--execution-id", "2", "--outcome", "SENT"]);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("RUNNING");

    // Complete exec 1 as SENT -> skips retired step 2 and schedules step 3!
    const ok1 = runSched(["--data-dir", dir, "--complete", "--execution-id", "1", "--outcome", "SENT", "--account-id", "acc-99"]);
    expect(ok1.code).toBe(0);
    const c1 = JSON.parse(ok1.stdout).ok;
    expect(c1.status).toBe("SENT");
    expect(c1.next_step_scheduled).toBe(true);
    expect(c1.next_execution_id).toBeGreaterThan(2);

    const nextRow = db.query("SELECT step_id, status, target_account_id FROM campaign_executions WHERE id = ?").get(c1.next_execution_id) as { step_id: number; status: string; target_account_id: string };
    expect(nextRow.step_id).toBe(3);
    expect(nextRow.status).toBe("PENDING");
    expect(nextRow.target_account_id).toBe("acc-99");

    const jRow = db.query("SELECT current_stage, active_campaign_id, last_outbound_at FROM lead_journey_states WHERE lead_id = 1").get() as { current_stage: string; active_campaign_id: number; last_outbound_at: string };
    expect(jRow.current_stage).toBe("OUTREACH");
    expect(jRow.active_campaign_id).toBe(1);
    expect(jRow.last_outbound_at).toBeTruthy();

    const actRow = db.query("SELECT activity_type, performed_by FROM activities WHERE lead_id = 1").get() as { activity_type: string; performed_by: string };
    expect(actRow.activity_type).toBe("Campaign Step Sent");

    // Verify RETRY 1/3 -> 2/3 -> 3/3 -> FAILED on exec 2
    for (let attempt = 1; attempt <= 4; attempt++) {
      db.run("UPDATE campaign_executions SET status = 'RUNNING', scheduled_at = ? WHERE id = 2", [now]);
      const rr = runSched(["--data-dir", dir, "--complete", "--execution-id", "2", "--outcome", "RETRY", "--error-message", "timeout"]);
      expect(rr.code).toBe(0);
      const body = JSON.parse(rr.stdout).ok;
      if (attempt <= 3) {
        expect(body.status).toBe("PENDING");
        const row = db.query("SELECT error_message FROM campaign_executions WHERE id = 2").get() as { error_message: string };
        expect(row.error_message).toContain(`[Retry ${attempt}/3]`);
      } else {
        expect(body.status).toBe("FAILED");
      }
    }

    // Verify email history check overrides SENT -> FAILED when email_outreach_history recorded FAILED
    db.run("UPDATE campaign_executions SET status = 'RUNNING' WHERE id = ?", [c1.next_execution_id]);
    db.run("INSERT INTO email_templates (id, name, subject, content, created_at) VALUES (50, ?, 'Sub', 'Body', ?)", [`__uc_exec_${c1.next_execution_id}`, now]);
    db.run("INSERT INTO email_outreach_history (lead_id, template_id, smtp_id, status, error_message, sent_at) VALUES (1, 50, 1, 'FAILED', '550 mailbox unavailable', ?)", [now]);
    const ef = runSched(["--data-dir", dir, "--complete", "--execution-id", String(c1.next_execution_id), "--outcome", "SENT"]);
    expect(ef.code).toBe(0);
    expect(JSON.parse(ef.stdout).ok.status).toBe("FAILED");
    const eRow = db.query("SELECT status, error_message FROM campaign_executions WHERE id = ?").get(c1.next_execution_id) as { status: string; error_message: string };
    expect(eRow.status).toBe("FAILED");
    expect(eRow.error_message).toContain("550 mailbox unavailable");
    db.close();
  });

  test("Crash recovery (--recover-stale-seconds) resets stale RUNNING up to 3 times, fails 4th, cancels retired", () => {
    const { dir, db } = makeCaseDir("recovery");
    const oldTs = "2020-01-01T00:00:00Z";
    const futureTs = "2099-01-01T00:00:00Z";
    db.run(`INSERT INTO leads (id, name, phone) VALUES (1, 'Rec', '0900')`);
    // Campaign PAUSED so recovered PENDING rows stay PENDING and are not immediately re-claimed
    db.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'RecCamp', 'PAUSED', ?, ?)`, [oldTs, oldTs]);
    db.run(
      `INSERT INTO campaign_steps (id, campaign_id, step_order, channel, delay_minutes, condition_type, template_content, created_at, retired_at) VALUES
        (1, 1, 1, 'zalo', 0, 'ALWAYS', 'Live', ?, NULL),
        (2, 1, 2, 'zalo', 0, 'ALWAYS', 'Retired', ?, '2024-01-01T00:00:00Z')`,
      [oldTs, oldTs],
    );
    db.run(
      `INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, executed_at, created_at) VALUES
        (1, 1, 1, 1, 'RUNNING', ?, ?, ?),
        (2, 1, 2, 1, 'RUNNING', ?, ?, ?),
        (3, 1, 1, 1, 'RUNNING', ?, ?, ?)`,
      [oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, futureTs, futureTs, futureTs],
    );

    // Recovery 1: exec 1 -> PENDING [Recovered] (1/3), exec 2 -> CANCELLED, exec 3 untouched (fresh)
    const r1 = JSON.parse(runSched(["--data-dir", dir, "--claim", "--recover-stale-seconds", "60"]).stdout).ok;
    expect(r1.recovered).toBe(1);
    expect(r1.cancelled).toBe(1);
    expect(r1.failed).toBe(0);
    expect((db.query("SELECT status FROM campaign_executions WHERE id = 3").get() as { status: string }).status).toBe("RUNNING");

    // Simulate 2 more crashes -> (2/3), (3/3), then 4th crash -> FAILED
    for (let k = 2; k <= 4; k++) {
      db.run("UPDATE campaign_executions SET status = 'RUNNING', executed_at = ? WHERE id = 1", [oldTs]);
      const rk = JSON.parse(runSched(["--data-dir", dir, "--claim", "--recover-stale-seconds", "60"]).stdout).ok;
      const row = db.query("SELECT status, error_message FROM campaign_executions WHERE id = 1").get() as { status: string; error_message: string };
      if (k <= 3) {
        expect(rk.recovered).toBe(1);
        expect(row.status).toBe("PENDING");
        expect(row.error_message).toContain("[Recovered]");
        expect(row.error_message).toContain(`(${k}/3)`);
      } else {
        expect(rk.failed).toBe(1);
        expect(row.status).toBe("FAILED");
      }
    }
    db.close();
  });

  test("RS #740: atomic legacy rustsale.db (+ -wal/-shm) migration, symlink refusal, no-overwrite, and path hardening", () => {
    // 1. Atomic legacy migration of regular rustsale.db + -wal + -shm
    const dirMig = join(SANDBOX, "rs740-legacy-mig");
    mkdirSync(dirMig, { recursive: true });
    const legacyDbPath = join(dirMig, "rustsale.db");
    const newDbPath = join(dirMig, "rsale.db");
    const legacyDb = new Database(legacyDbPath);
    initSchema(legacyDb);
    const oldTs = "2020-01-01T00:00:00Z";
    legacyDb.run(`INSERT INTO leads (id, name, phone) VALUES (1, 'LegacyLead', '0901')`);
    legacyDb.run(`INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES (1, 'LegacyCamp', 'PAUSED', ?, ?)`, [oldTs, oldTs]);
    legacyDb.close();
    // Create synthetic regular -wal and -shm companions alongside rustsale.db
    writeFileSync(`${legacyDbPath}-wal`, Buffer.alloc(0));
    writeFileSync(`${legacyDbPath}-shm`, Buffer.alloc(0));

    // Pass trailing slash to also verify cross-platform trailing separator stripping
    const rMig = runSched(["--data-dir", `${dirMig}/`, "--claim"]);
    expect(rMig.code).toBe(0);
    expect(JSON.parse(rMig.stdout).ok.claimed).toEqual([]);
    expect(existsSync(newDbPath)).toBe(true);
    expect(existsSync(legacyDbPath)).toBe(false);
    expect(existsSync(`${legacyDbPath}-wal`)).toBe(false);
    expect(existsSync(`${legacyDbPath}-shm`)).toBe(false);
    const migratedDb = new Database(newDbPath, { readonly: true });
    const lead = migratedDb.query("SELECT name FROM leads WHERE id = 1").get() as { name: string };
    expect(lead.name).toBe("LegacyLead");
    migratedDb.close();

    // 2. Refuse migration when rustsale.db is a symlink
    const dirSym = join(SANDBOX, "rs740-symlink-refuse");
    mkdirSync(dirSym, { recursive: true });
    const outsideTarget = join(SANDBOX, "rs740-outside-target.db");
    const outDb = new Database(outsideTarget);
    initSchema(outDb);
    outDb.close();
    symlinkSync(outsideTarget, join(dirSym, "rustsale.db"));

    const rSym = runSched(["--data-dir", dirSym, "--claim"]);
    expect(rSym.code).toBe(1); // fails because rsale.db does not exist and symlink was refused
    expect(existsSync(join(dirSym, "rsale.db"))).toBe(false);
    expect(lstatSync(join(dirSym, "rustsale.db")).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);

    // 3. Never overwrite an existing rsale.db even when rustsale.db also exists
    const dirNoClobber = join(SANDBOX, "rs740-no-clobber");
    mkdirSync(dirNoClobber, { recursive: true });
    const curDb = new Database(join(dirNoClobber, "rsale.db"));
    initSchema(curDb);
    curDb.run(`INSERT INTO leads (id, name, phone) VALUES (1, 'CurrentRsaleLead', '0902')`);
    curDb.close();
    const staleLegacy = new Database(join(dirNoClobber, "rustsale.db"));
    initSchema(staleLegacy);
    staleLegacy.run(`INSERT INTO leads (id, name, phone) VALUES (1, 'StaleLegacyLead', '0903')`);
    staleLegacy.close();

    const rNoClob = runSched(["--data-dir", dirNoClobber, "--claim"]);
    expect(rNoClob.code).toBe(0);
    expect(existsSync(join(dirNoClobber, "rustsale.db"))).toBe(true);
    const checkCur = new Database(join(dirNoClobber, "rsale.db"), { readonly: true });
    expect((checkCur.query("SELECT name FROM leads WHERE id = 1").get() as { name: string }).name).toBe("CurrentRsaleLead");
    checkCur.close();

    // 4. Reject backslash traversal `..\` and UNC `\\server\share` in --data-dir
    const rTrav = runSched(["--data-dir", `${dirNoClobber}\\..\\escape`, "--claim"]);
    expect(rTrav.code).toBe(2);

    const rUnc = runSched(["--data-dir", "\\\\server\\share", "--claim"]);
    expect(rUnc.code).toBe(2);
  });
});
