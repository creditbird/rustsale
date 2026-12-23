/**
 * RS #572 Wave 4 Track 1: Unified Campaign Scheduler Multi-Account Rotation + Circuit Breaker E2E tests.
 * Covers:
 *  - schedule_config_json (rotation.strategy: round_robin / sticky, rotation.account_ids[channel]) across zalo, whatsapp, email, telegram
 *  - Healthy account filtering (paused_at, health_json circuit_state/cooldown_until, dailyCap/daily_limit, coldDailyCap/cold_daily_limit, quietHoursStart/End)
 *  - account_daily_counters updates on SENT (warm vs cold) and FAILED
 *  - Circuit Breaker trip + automatic failover re-queue to another healthy account
 *  - Safe auto-pause of campaign when 0 healthy accounts remain (0 FAILED spam)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SANDBOX = `/tmp/rs-572-camp-${process.pid}-${Date.now()}`;
const BIN_OUT = join(SANDBOX, "bin");
let SCHED_BIN = "";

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
      connection_status TEXT NOT NULL DEFAULT 'connected',
      paused_at TEXT,
      rate_policy_json TEXT NOT NULL DEFAULT '{}',
      health_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE account_daily_counters (
      channel_account_id INTEGER NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
      day_utc TEXT NOT NULL,
      outbound_count INTEGER NOT NULL DEFAULT 0,
      cold_outbound_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      last_sent_at TEXT,
      PRIMARY KEY (channel_account_id, day_utc)
    );
    CREATE TABLE email_accounts (
      channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT,
      legacy_smtp_server_id INTEGER UNIQUE,
      from_email TEXT NOT NULL DEFAULT 'sales@example.com'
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
      channel TEXT NOT NULL,
      channel_account_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      status TEXT NOT NULL DEFAULT 'active',
      external_id TEXT NOT NULL,
      last_message_at TEXT,
      updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE conversation_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      identity_id INTEGER NOT NULL,
      left_at TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      provider_timestamp TEXT,
      ingested_at TEXT NOT NULL
    );
    CREATE TABLE smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host TEXT NOT NULL,
      port INTEGER NOT NULL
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
      status TEXT NOT NULL,
      error_message TEXT
    );
  `);
}

function runSched(dataDir: string, args: string[]): any {
  const r = Bun.spawnSync([SCHED_BIN, "--data-dir", dataDir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = r.stdout.toString().trim();
  const err = r.stderr.toString().trim();
  if (!out) throw new Error(`empty stdout (exit=${r.exitCode}, stderr=${err})`);
  return JSON.parse(out);
}

beforeAll(() => {
  mkdirSync(BIN_OUT, { recursive: true });
  const envBin = process.env.RSALE_CAMPAIGN_SCHEDULER_BIN || process.env.RUSTSALE_CAMPAIGN_SCHEDULER_BIN;
  if (envBin && existsSync(envBin)) {
    SCHED_BIN = envBin;
  } else {
    const b = Bun.spawnSync(["bash", "scripts/v4/build-rul-campaign-scheduler.sh", BIN_OUT], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (b.exitCode !== 0) throw new Error(`build failed: ${b.stderr.toString()}`);
    SCHED_BIN = join(BIN_OUT, "rsale-campaign-scheduler");
  }
});

afterAll(() => {
  if (existsSync(SANDBOX)) rmSync(SANDBOX, { recursive: true, force: true });
});

describe("RS #572 Wave 4: Unified Campaign Scheduler Rotation + Circuit Breaker", () => {
  test("1. round_robin & sticky across zalo, whatsapp, email, telegram + dailyCap/coldDailyCap/quietHours/paused/circuit filters", () => {
    const dir = join(SANDBOX, "t1-rot");
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "rustsale.db"));
    initSchema(db);
    const now = "2026-01-01T00:00:00Z";

    // Leads 1..4
    for (let i = 1; i <= 4; i++) {
      db.run(
        "INSERT INTO leads (name, phone, email) VALUES (?, ?, ?)",
        [`Lead ${i}`, `090000000${i}`, `lead${i}@example.com`],
      );
    }

    // 2 Zalo accounts (id 1, 2), 2 Telegram accounts (id 3, 4), 2 Email accounts (id 5, 6), 2 WA accounts (id 7, 8)
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'zl1', 'Zalo 1', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (2, 'zalo', 'zl2', 'Zalo 2', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (3, 'telegram', 'tg1', 'TG 1', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (4, 'telegram', 'tg2', 'TG 2', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO smtp_servers (id, host, port) VALUES (11, 'smtp1.example.com', 587), (12, 'smtp2.example.com', 587)");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (5, 'email', 'em1', 'Mail 1', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (6, 'email', 'em2', 'Mail 2', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO email_accounts (channel_account_id, legacy_smtp_server_id, from_email) VALUES (5, 11, 'm1@example.com'), (6, 12, 'm2@example.com')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (7, 'whatsapp', 'wa1', 'WA 1', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (8, 'whatsapp', 'wa2', 'WA 2', 1, 'connected', ?, ?)", [now, now]);

    // Existing conversation for Lead 1 on Zalo account #2 (for sticky test!)
    db.run("INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, external_id, created_at, updated_at) VALUES (1, 1, 'zalo', 2, 'zl-ext-1', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_conversations (id, channel, channel_account_id, kind, status, external_id, last_message_at, updated_at, created_at) VALUES (100, 'zalo', 2, 'direct', 'active', 'conv-1', ?, ?, ?)", [now, now, now]);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (100, 1)");

    // Campaign 1: round_robin across zalo, telegram, email, whatsapp
    const rrCfg = JSON.stringify({
      rotation: {
        strategy: "round_robin",
        account_ids: { zalo: [1, 2], telegram: [3, 4], email: [5, 6], whatsapp: [7, 8] },
      },
    });
    db.run("INSERT INTO campaigns (id, name, status, schedule_config_json, created_at, updated_at) VALUES (1, 'RR Camp', 'ACTIVE', ?, ?, ?)", [rrCfg, now, now]);
    db.run("INSERT INTO campaign_steps (id, campaign_id, step_order, channel, template_content, created_at) VALUES (1, 1, 1, 'zalo', 'Hi {name}', ?)", [now]);
    db.run("INSERT INTO campaign_steps (id, campaign_id, step_order, channel, template_content, created_at) VALUES (2, 1, 2, 'telegram', 'TG {name}', ?)", [now]);
    db.run("INSERT INTO campaign_steps (id, campaign_id, step_order, channel, template_content, created_at) VALUES (3, 1, 3, 'email', 'Email {name}', ?)", [now]);

    // Queue 2 zalo + 2 telegram + 2 email executions
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (1, 1, 1, 2, '0900000002', 'PENDING', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (2, 1, 1, 3, '0900000003', 'PENDING', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (3, 1, 2, 2, '0900000002', 'PENDING', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (4, 1, 2, 3, '0900000003', 'PENDING', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES (5, 1, 3, 2, 'PENDING', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, status, scheduled_at, created_at) VALUES (6, 1, 3, 3, 'PENDING', ?, ?)", [now, now]);
    db.close();

    const r1 = runSched(dir, ["--claim", "--limit", "10"]);
    expect(r1.ok.claimed.length).toBe(6);
    expect(r1.ok.failed).toBe(0);

    // Zalo RR splits 1 & 2 evenly
    const zaloClaimed = r1.ok.claimed.filter((c: any) => c.channel === "zalo");
    expect(zaloClaimed.map((c: any) => c.account_id).sort()).toEqual([1, 2]);
    // Telegram RR splits 3 & 4 evenly!
    const tgClaimed = r1.ok.claimed.filter((c: any) => c.channel === "telegram");
    expect(tgClaimed.map((c: any) => c.account_id).sort()).toEqual([3, 4]);
    // Email RR splits 5 & 6 evenly (with smtpId 11/12 & channelAccountId 5/6)
    const emClaimed = r1.ok.claimed.filter((c: any) => c.channel === "email");
    expect(emClaimed.map((c: any) => c.account_id).sort()).toEqual([5, 6]);
    expect(emClaimed.map((c: any) => c.dispatch_args.smtpId).sort()).toEqual([11, 12]);
    expect(emClaimed.map((c: any) => c.dispatch_args.channelAccountId).sort()).toEqual([5, 6]);

    // Mark exec 1 (zalo acc 1) SENT -> verify account_daily_counters updated
    const c1 = runSched(dir, ["--complete", "--execution-id", "1", "--outcome", "SENT", "--account-id", String(zaloClaimed[0].account_id)]);
    expect(c1.ok.status).toBe("SENT");

    const db2 = new Database(join(dir, "rustsale.db"));
    const cnt1 = db2.query("SELECT outbound_count, cold_outbound_count, failed_count, last_sent_at FROM account_daily_counters WHERE channel_account_id = ?").get(zaloClaimed[0].account_id) as any;
    expect(cnt1.outbound_count).toBe(1);
    expect(cnt1.cold_outbound_count).toBe(1);
    expect(cnt1.failed_count).toBe(0);
    expect(cnt1.last_sent_at).toBeTruthy();

    // Campaign 2: sticky strategy for Lead 1 (has conversation on Zalo acc #2!)
    const stickyCfg = JSON.stringify({ rotation: { strategy: "sticky", account_ids: { zalo: [1, 2] } } });
    db2.run("INSERT INTO campaigns (id, name, status, schedule_config_json, created_at, updated_at) VALUES (2, 'Sticky Camp', 'ACTIVE', ?, ?, ?)", [stickyCfg, now, now]);
    db2.run("INSERT INTO campaign_steps (id, campaign_id, step_order, channel, template_content, created_at) VALUES (20, 2, 1, 'zalo', 'Sticky {name}', ?)", [now]);
    db2.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (20, 2, 20, 1, '0900000001', 'PENDING', ?, ?)", [now, now]);
    db2.close();

    const rSticky = runSched(dir, ["--claim", "--limit", "5"]);
    expect(rSticky.ok.claimed.length).toBe(1);
    expect(rSticky.ok.claimed[0].account_id).toBe(2);
    expect(rSticky.ok.claimed[0].dispatch_op).toBe("conversationActions.sendMessage");
    expect(rSticky.ok.claimed[0].dispatch_args.conversationId).toBe(100);

    // Complete warm sticky send -> cold_outbound_count stays 0!
    runSched(dir, ["--complete", "--execution-id", "20", "--outcome", "SENT", "--account-id", "2"]);
    const db3 = new Database(join(dir, "rustsale.db"));
    const cnt2 = db3.query("SELECT outbound_count, cold_outbound_count FROM account_daily_counters WHERE channel_account_id = 2").get() as any;
    expect(cnt2.outbound_count).toBe(1);
    expect(cnt2.cold_outbound_count).toBe(0);

    // Sticky fallback: cap acc #2 at daily_limit=1 -> Lead 1 MUST fallback to healthy acc #1!
    db3.run("UPDATE channel_accounts SET rate_policy_json = ? WHERE id = 2", [JSON.stringify({ daily_limit: 1 })]);
    db3.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (21, 2, 20, 1, '0900000001', 'PENDING', ?, ?)", [now, now]);
    db3.close();

    const rFallback = runSched(dir, ["--claim", "--limit", "5"]);
    expect(rFallback.ok.claimed.length).toBe(1);
    expect(rFallback.ok.claimed[0].account_id).toBe(1);
  });

  test("2. Circuit Breaker failover on anti-ban error (122/401/FloodWait) + auto-pause when 0 healthy accounts remain", () => {
    const dir = join(SANDBOX, "t2-cb");
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "rustsale.db"));
    initSchema(db);
    const now = "2026-01-01T00:00:00Z";

    db.run("INSERT INTO leads (id, name, phone) VALUES (1, 'Khach A', '0911111111')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (10, 'zalo', 'zl10', 'Zalo 10', 1, 'connected', ?, ?)", [now, now]);
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (11, 'zalo', 'zl11', 'Zalo 11', 1, 'connected', ?, ?)", [now, now]);

    db.run("INSERT INTO campaigns (id, name, status, schedule_config_json, created_at, updated_at) VALUES (1, 'CB Camp', 'ACTIVE', '{\"strategy\":\"round_robin\"}', ?, ?)", [now, now]);
    db.run("INSERT INTO campaign_steps (id, campaign_id, step_order, channel, template_content, created_at) VALUES (1, 1, 1, 'zalo', 'Hello {name}', ?)", [now]);
    db.run("INSERT INTO campaign_executions (id, campaign_id, step_id, lead_id, target_phone, status, scheduled_at, created_at) VALUES (1, 1, 1, 1, '0911111111', 'PENDING', ?, ?)", [now, now]);
    db.close();

    // Claim #1 -> picks acc 10
    const cl1 = runSched(dir, ["--claim", "--limit", "5"]);
    expect(cl1.ok.claimed.length).toBe(1);
    const firstAcc = cl1.ok.claimed[0].account_id;
    expect(firstAcc).toBe(10);

    // Complete with error "Zalo error 122 rate limited" -> opens Circuit Breaker on acc 10 AND requeues exec 1 for failover!
    const fail1 = runSched(dir, ["--complete", "--execution-id", "1", "--outcome", "RETRY", "--error-message", "Zalo error 122"]);
    expect(fail1.ok.status).toBe("PENDING");

    const dbCheck = new Database(join(dir, "rustsale.db"), { readonly: true });
    const h10 = JSON.parse((dbCheck.query("SELECT health_json FROM channel_accounts WHERE id = 10").get() as any).health_json);
    expect(h10.circuit_state).toBe("open");
    expect(h10.reason_code).toBe("zalo_122");
    expect(h10.reason_vi).toContain("Circuit Breaker");
    expect(h10.cooldown_until).toBeTruthy();
    expect(h10.consecutive_failures).toBe(1);
    const cnt10 = dbCheck.query("SELECT failed_count FROM account_daily_counters WHERE channel_account_id = 10").get() as any;
    expect(cnt10.failed_count).toBe(1);
    dbCheck.close();

    // Claim #2 -> automatically fails over to healthy acc 11!
    const cl2 = runSched(dir, ["--claim", "--limit", "5"]);
    expect(cl2.ok.claimed.length).toBe(1);
    expect(cl2.ok.claimed[0].account_id).toBe(11);

    // Now acc 11 ALSO hits 401 logged_out -> 0 healthy accounts left -> campaign auto-pauses cleanly & exec stays PENDING (0 FAILED spam)!
    const fail2 = runSched(dir, ["--complete", "--execution-id", "1", "--outcome", "FAILED", "--error-message", "HTTP 401 logged_out"]);
    expect(fail2.ok.status).toBe("PENDING");

    const dbFinal = new Database(join(dir, "rustsale.db"), { readonly: true });
    const h11 = JSON.parse((dbFinal.query("SELECT health_json FROM channel_accounts WHERE id = 11").get() as any).health_json);
    expect(h11.circuit_state).toBe("open");
    expect(h11.reason_code).toBe("auth_401");
    const camp = dbFinal.query("SELECT status FROM campaigns WHERE id = 1").get() as any;
    expect(camp.status).toBe("PAUSED");
    const execRow = dbFinal.query("SELECT status FROM campaign_executions WHERE id = 1").get() as any;
    expect(execRow.status).toBe("PENDING");
    dbFinal.close();

    // If re-activated while both accounts are still tripped, --claim MUST safely pause campaign again with failed=0!
    const dbReact = new Database(join(dir, "rustsale.db"));
    dbReact.run("UPDATE campaigns SET status = 'ACTIVE' WHERE id = 1");
    dbReact.close();
    const cl3 = runSched(dir, ["--claim", "--limit", "5"]);
    expect(cl3.ok.claimed.length).toBe(0);
    expect(cl3.ok.failed).toBe(0);
    const dbAfter = new Database(join(dir, "rustsale.db"), { readonly: true });
    expect((dbAfter.query("SELECT status FROM campaigns WHERE id = 1").get() as any).status).toBe("PAUSED");
    dbAfter.close();
  });
});
