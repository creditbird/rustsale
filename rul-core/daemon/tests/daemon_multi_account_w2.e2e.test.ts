/**
 * RS #570 Wave 2 E2E: Real `rsale-daemon` + Real `rsale-mcp` (stdio & HTTP) + Real `rsale-rul-worker` + Real SQLite DB.
 *
 * Covers:
 *   1. `daemon.inboxUnread` with >= 2 accounts across Zalo, WhatsApp, Telegram:
 *      - filters by `channel` and `account_id` (plus aliases `accountId`/`channelAccountId`/`channel_account_id`) BEFORE `limit`
 *      - attaches `account_id` and `account_label` (`COALESCE(NULLIF(label,''), NULLIF(display_name,''), provider_account_key)`)
 *      - preserves backward-compatible fields (`id`, `title`, `unreadCount`, `channel`, etc.) & excludes read/archived rows
 *      - rejects invalid `account_id` / `channel` / `limit` with HTTP 400 `BAD_REQUEST` (`rpc_code: -100`)
 *   2. `conversations.inboxTop`:
 *      - when `channel` or `account_id`/`accountId`/`channelAccountId` is supplied, filters via daemon SQLite BEFORE `limit`,
 *        includes read + unread conversations (excludes archived), and attaches `account_id` & `account_label`
 *      - when unfiltered, preserves 100% backward-compatible forwarding to `rsale-rul-worker`
 *   3. `accounts.list --status active|paused|disconnected`:
 *      - accurately partitions accounts by `paused_at`, `enabled`, `workerRunning`, and `connectionStatus`
 *      - rejects invalid `status` with HTTP 400 `BAD_REQUEST` (`rpc_code: -100`)
 *      - omitted `status` preserves 100% Wave 1 behavior
 *   4. Thin 10-tool MCP (`rsale-mcp` stdio + HTTP AND embedded `rsale-daemon` `POST /mcp`):
 *      - exact 16 tools (`<= 8000 B`), `inbox_unread` schema exposes `account_id` & `channel` with `additionalProperties: false`
 *      - real end-to-end `inbox_unread` filtering before `limit`, returning `account_id` & `account_label`
 *      - strict validation rejecting invalid `account_id` / `channel` with `INVALID_ARGUMENT` (`isError: true`)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_MCP = join(REPO_ROOT, "scripts/v4/build-rul-mcp.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const BUILD_TG = join(REPO_ROOT, "scripts/v4/build-rul-tg-worker.sh");

const EXPECTED_TOOLS = [
  "inbox_unread",
  "read_timeline",
  "read_attachment",
  "mark_read",
  "send_message",
  "send_image",
  "leads_search",
  "lead_upsert",
  "deal_upsert",
  "ai_proposals",
  "accounts_list",
  "inbox_list",
  "chat_start",
  "templates_list",
  "campaigns_list",
  "dashboard_summary",
];

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function createMockChannelWorker(path: string, ch: string) {
  const src = `#!/usr/bin/env bun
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
      process.stdout.write(JSON.stringify({ id: req.id ?? null, ok: { channel: ${JSON.stringify(ch)}, pid: process.pid } }) + "\\n");
    }
    nl = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(path, src, { mode: 0o755 });
  chmodSync(path, 0o755);
}

class McpStdioClient {
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";

  constructor(bin: string, args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([bin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.reader = this.proc.stdout.getReader();
  }

  async request(payload: unknown): Promise<any> {
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
    await this.proc.stdin.flush();
    const deadline = Date.now() + 8000;
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const raw = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        return JSON.parse(raw);
      }
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`stdio MCP timeout: ${this.buf.slice(0, 200)}`);
      const res = await Promise.race([
        this.reader.read(),
        new Promise<{ value: undefined; done: boolean; timedOut: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: false, timedOut: true }), rem),
        ),
      ]);
      if ((res as any).timedOut) throw new Error(`stdio MCP timeout: ${this.buf.slice(0, 200)}`);
      if (res.done) throw new Error("rsale-mcp stdio closed unexpectedly");
      this.buf += new TextDecoder().decode(res.value);
    }
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
      await this.proc.exited;
    } catch {
      this.proc.kill();
    }
  }
}

async function waitForMatch(filePath: string, re: RegExp, timeoutMs = 10_000): Promise<RegExpMatchArray> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const txt = readFileSync(filePath, "utf8");
      const m = txt.match(re);
      if (m) return m;
    }
    await Bun.sleep(40);
  }
  const txt = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  throw new Error(`timeout waiting for ${re} in ${filePath}:\n${txt}`);
}

describe("RS #570 Wave 2: daemon.inboxUnread, filtered inboxTop, accounts.list --status & rsale-mcp Multi-Account E2E", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-rs570-w2-e2e-"));
  const binDir = join(tmpRoot, "bin");
  const dataDir = join(tmpRoot, "data");
  const clientsFile = join(dataDir, "local-api-clients.json");
  const tokenFile = join(tmpRoot, "full.token");
  const daemonStderr = join(tmpRoot, "daemon.stderr.log");
  const mcpStderr = join(tmpRoot, "mcp.stderr.log");

  const TOK_FULL = "rs570-full-token-0001";
  const TOK_INBOX = "rs570-inbox-token-0002";

  let daemonBin = "";
  let mcpBin = "";
  let workerBin = "";
  let tgBin = "";
  let daemonProc: ReturnType<typeof Bun.spawn> | null = null;
  let mcpHttpProc: ReturnType<typeof Bun.spawn> | null = null;
  let daemonUrl = "";
  let mcpHttpUrl = "";

  // Seeded account IDs
  let accZalo1 = 0; // label="Sales 01", connected -> active
  let accZalo2 = 0; // label="", display_name="Zalo CSKH", disconnected (will pause later) -> fallback label="Zalo CSKH"
  let accWa1 = 0;   // label=null, display_name="", provider_account_key="wa:84901112222", paused_at set -> fallback key
  let accTg1 = 0;   // label="TG Ops", disconnected -> disconnected
  let accZaloDisabled = 0; // enabled=0 -> excluded unless includeDisabled

  // Seeded conversation IDs
  let zalo2UnreadIds: number[] = [];
  let zalo2ReadConvId = 0;
  let zalo2ArchivedConvId = 0;
  let wa1UnreadIds: number[] = [];
  let tg1UnreadConvId = 0;

  async function postRpc(token: string, body: unknown) {
    const res = await fetch(`${daemonUrl}/v1/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  async function postMcpUrl(url: string, token: string, body: unknown) {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  beforeAll(async () => {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    // 1. Build real pure-Rul binaries outside repo
    const bDaemon = Bun.spawnSync(["bash", BUILD_DAEMON, join(binDir, "daemon")], { cwd: REPO_ROOT, stderr: "pipe", stdout: "pipe" });
    if (bDaemon.exitCode !== 0) throw new Error(`build-rul-daemon failed:\n${bDaemon.stderr.toString()}`);
    daemonBin = bDaemon.stdout.toString().trim();

    const bMcp = Bun.spawnSync(["bash", BUILD_MCP, join(binDir, "mcp")], { cwd: REPO_ROOT, stderr: "pipe", stdout: "pipe" });
    if (bMcp.exitCode !== 0) throw new Error(`build-rul-mcp failed:\n${bMcp.stderr.toString()}`);
    mcpBin = bMcp.stdout.toString().trim();

    const envWorkerBin = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
    workerBin = envWorkerBin && existsSync(envWorkerBin)
      ? envWorkerBin
      : existsSync("/opt/rsale/rsale-rul-worker")
        ? "/opt/rsale/rsale-rul-worker"
        : (await Bun.$`${BUILD_WORKER} ${join(binDir, "worker")}`.text()).trim();

    const envTgBin = process.env.RSALE_TG_WORKER_BIN || process.env.RUSTSALE_TG_WORKER_BIN;
    tgBin = envTgBin && existsSync(envTgBin)
      ? envTgBin
      : existsSync("/opt/rsale/rsale-tg-worker")
        ? "/opt/rsale/rsale-tg-worker"
        : (await Bun.$`${BUILD_TG} ${join(binDir, "tg")}`.text()).trim();

    const mockWa = join(binDir, "mock-wa-worker");
    const mockZalo = join(binDir, "mock-zalo-worker");
    const mockTg = join(binDir, "mock-tg-worker");
    createMockChannelWorker(mockWa, "whatsapp");
    createMockChannelWorker(mockZalo, "zalo");
    createMockChannelWorker(mockTg, "telegram");

    // 2. Initialize base SQLite DB + telegram CHECK migration
    const initW = Bun.spawnSync([workerBin], {
      cwd: dataDir,
      stdin: new TextEncoder().encode(JSON.stringify({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } }) + "\n"),
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(existsSync(join(dataDir, "rustsale.db"))).toBe(true);
    if (initW.exitCode !== 0 && !initW.stdout.toString().includes('"ok"')) {
      throw new Error(`worker db.open failed: ${initW.stderr.toString()}`);
    }
    const migTg = Bun.spawnSync([tgBin, `--data-dir=${dataDir}`], {
      cwd: dataDir,
      stdin: new TextEncoder().encode(JSON.stringify({ id: 1, op: "telegram.migrateDb", args: {} }) + "\n"),
      stderr: "pipe",
      stdout: "pipe",
    });
    if (migTg.exitCode !== 0 && !migTg.stdout.toString().includes('"ok"')) {
      throw new Error(`telegram.migrateDb failed: ${migTg.stdout.toString()} ${migTg.stderr.toString()}`);
    }

    // 3. Write auth clients & token file
    writeFileSync(
      clientsFile,
      JSON.stringify([
        { name: "full", sha256: sha256Hex(TOK_FULL), scopes: ["inbox", "timeline", "read", "crm_write", "send"], disabled: false },
        { name: "inbox", sha256: sha256Hex(TOK_INBOX), scopes: ["inbox"], disabled: false },
      ]),
      { mode: 0o600 },
    );
    writeFileSync(tokenFile, TOK_FULL + "\n", { mode: 0o600 });

    // 4. Start real rsale-daemon (HTTP mode on ephemeral port)
    daemonProc = Bun.spawn(
      [
        daemonBin,
        "--data-dir", dataDir,
        "--secret-store", "env",
        "--port", "0",
        "--worker-bin", workerBin,
        "--engine-bin", mockWa,
        "--zalo-worker-bin", mockZalo,
        "--tg-worker-bin", mockTg,
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: Bun.file(daemonStderr),
        env: {
          ...process.env,
          RSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        },
      },
    );
    const dm = await waitForMatch(daemonStderr, /listening on http:\/\/127\.0\.0\.1:(\d+)/);
    daemonUrl = `http://127.0.0.1:${dm[1]}`;
    const hz = await fetch(`${daemonUrl}/healthz`);
    expect(hz.status).toBe(200);

    // Trigger lazy Wave 1 migration via accounts.list so label/paused_at columns exist before seeding
    const preList = await postRpc(TOK_FULL, { target: "daemon", op: "accounts.list", args: {} });
    expect(preList.status).toBe(200);

    // 5. Seed multi-account fixtures into rustsale.db
    const db = new Database(join(dataDir, "rustsale.db"));
    const tsBase = "2026-12-22T10:00:00Z";

    // Accounts:
    //  accZalo1: active (connected, label="Sales 01")
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, created_at, updated_at)
       VALUES ('zalo', 'zalo:acc1', 'Zalo One Raw', 'Sales 01', 'blue', 1, 1, 'connected', ?, ?)`,
      [tsBase, tsBase],
    );
    accZalo1 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

    //  accZalo2: disconnected (empty label -> fallback to display_name "Zalo CSKH")
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, created_at, updated_at)
       VALUES ('zalo', 'zalo:acc2', 'Zalo CSKH', '', 'emerald', 0, 1, 'disconnected', ?, ?)`,
      [tsBase, tsBase],
    );
    accZalo2 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

    //  accWa1: paused (null label + empty display_name -> fallback to provider_account_key "wa:84901112222")
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, paused_at, created_at, updated_at)
       VALUES ('whatsapp', 'wa:84901112222', '', NULL, 'amber', 1, 1, 'connected', ?, ?, ?)`,
      [tsBase, tsBase, tsBase],
    );
    accWa1 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

    //  accTg1: disconnected (label="TG Ops")
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, created_at, updated_at)
       VALUES ('telegram', 'tg:7001', 'TG Raw', 'TG Ops', 'cyan', 1, 1, 'disconnected', ?, ?)`,
      [tsBase, tsBase],
    );
    accTg1 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

    //  accZaloDisabled: disabled account
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, created_at, updated_at)
       VALUES ('zalo', 'zalo:old', 'Old Nick', 'Disabled Nick', 'slate', 0, 0, 'disconnected', ?, ?)`,
      [tsBase, tsBase],
    );
    accZaloDisabled = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

    // Helper to seed a conversation + participant + messages
    const seedConv = (opts: {
      accId: number;
      ch: string;
      extId: string;
      title: string;
      ts: string;
      unreadCount: number;
      status?: string;
      text?: string;
    }): number => {
      db.run(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
         VALUES (?, ?, 'direct', ?, ?, ?, ?, ?)`,
        [opts.accId, opts.extId, opts.title, opts.status ?? "active", opts.ts, opts.ts, opts.ts],
      );
      const cid = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.run(
        `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
         VALUES (?, ?, 'uid', ?, ?, ?, ?)`,
        [opts.ch, opts.accId, "u-" + opts.extId, opts.title, opts.ts, opts.ts],
      );
      const iid = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.run(
        `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
         VALUES (?, ?, 'member', ?)`,
        [cid, iid, opts.ts],
      );
      if (opts.unreadCount > 0) {
        for (let k = 0; k < opts.unreadCount; k++) {
          db.run(
            `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
             VALUES (?, ?, 'inbound', 'text', ?, ?, ?, 'received')`,
            [cid, iid, opts.text ?? `Unread #${k + 1} for ${opts.title}`, opts.ts, opts.ts],
          );
        }
      } else {
        db.run(
          `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
           VALUES (?, ?, 'inbound', 'text', ?, ?, ?, 'read')`,
          [cid, iid, opts.text ?? `Read msg for ${opts.title}`, opts.ts, opts.ts],
        );
      }
      return cid;
    };

    // Seed 60 NEWER unread conversations on accZalo1 (timestamps 2026-12-22T12:00:01Z .. 12:01:00Z)
    // This guarantees that naive "slice 50 then filter" would return 0 rows for accZalo2 / accWa1 / accTg1!
    for (let i = 1; i <= 60; i++) {
      const mm = String(Math.floor(i / 60)).padStart(2, "0");
      const ss = String(i % 60).padStart(2, "0");
      seedConv({
        accId: accZalo1,
        ch: "zalo",
        extId: `z1-flood-${i}`,
        title: `Zalo1 Flood Customer ${i}`,
        ts: `2026-12-22T12:${mm}:${ss}Z`,
        unreadCount: 1,
      });
    }

    // Seed 3 OLDER unread conversations on accZalo2 (timestamps 11:00:01 .. 11:00:03)
    for (let i = 1; i <= 3; i++) {
      const cid = seedConv({
        accId: accZalo2,
        ch: "zalo",
        extId: `z2-unread-${i}`,
        title: `Zalo2 VIP ${i}`,
        ts: `2026-12-22T11:00:0${i}Z`,
        unreadCount: i,
      });
      zalo2UnreadIds.push(cid);
    }
    // Seed 1 READ conversation on accZalo2 (must appear in filtered inboxTop, NOT in inboxUnread)
    zalo2ReadConvId = seedConv({
      accId: accZalo2,
      ch: "zalo",
      extId: "z2-read-1",
      title: "Zalo2 Already Read",
      ts: "2026-12-22T11:30:00Z",
      unreadCount: 0,
    });
    // Seed 1 ARCHIVED unread conversation on accZalo2 (must NOT appear in either inboxUnread or inboxTop)
    zalo2ArchivedConvId = seedConv({
      accId: accZalo2,
      ch: "zalo",
      extId: "z2-archived-1",
      title: "Zalo2 Archived",
      ts: "2026-12-22T11:45:00Z",
      unreadCount: 5,
      status: "archived",
    });

    // Seed 2 OLDER unread conversations on accWa1
    for (let i = 1; i <= 2; i++) {
      const cid = seedConv({
        accId: accWa1,
        ch: "whatsapp",
        extId: `wa1-unread-${i}`,
        title: `WA Client ${i}`,
        ts: `2026-12-22T10:30:0${i}Z`,
        unreadCount: 2,
      });
      wa1UnreadIds.push(cid);
    }

    // Seed 1 OLDER unread conversation on accTg1
    tg1UnreadConvId = seedConv({
      accId: accTg1,
      ch: "telegram",
      extId: "tg1-unread-1",
      title: "TG Partner",
      ts: "2026-12-22T10:15:00Z",
      unreadCount: 4,
    });

    db.close();

    // 6. Start real standalone rsale-mcp --http pointing at our real rsale-daemon
    mcpHttpProc = Bun.spawn(
      [mcpBin, "--http", "--listen", "127.0.0.1", "--port", "0", "--api-url", daemonUrl],
      { stdin: "pipe", stdout: "pipe", stderr: Bun.file(mcpStderr) },
    );
    const mm = await waitForMatch(mcpStderr, /rsale-mcp listening on (http:\/\/[^\s]+)\/mcp/);
    mcpHttpUrl = mm[1];
  }, 60_000);

  afterAll(async () => {
    try {
      mcpHttpProc?.kill("SIGTERM");
      await Promise.race([mcpHttpProc?.exited, Bun.sleep(1500)]);
    } catch {}
    try {
      daemonProc?.kill("SIGTERM");
      await Promise.race([daemonProc?.exited, Bun.sleep(2000)]);
      if (daemonProc && daemonProc.exitCode === null) daemonProc.kill("SIGKILL");
    } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("1. daemon.inboxUnread filters by account_id (all aliases) & channel BEFORE limit and attaches account_id + account_label", async () => {
    // 60 newer Zalo1 rows exist -> filtering for accZalo2 with limit=5 MUST still return all 3 accZalo2 unread rows!
    for (const key of ["account_id", "accountId", "channelAccountId", "channel_account_id"] as const) {
      const res = await postRpc(TOK_INBOX, {
        target: "daemon",
        op: "daemon.inboxUnread",
        args: { [key]: accZalo2, limit: 5 },
      });
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
      const items = res.json.result.items as any[];
      expect(items.length).toBe(3);
      expect(res.json.result.total).toBe(3);
      // Ordered newest first (z2-unread-3, z2-unread-2, z2-unread-1)
      expect(items.map((x) => x.id)).toEqual([...zalo2UnreadIds].reverse());
      for (const it of items) {
        expect(it.account_id).toBe(accZalo2);
        expect(it.account_label).toBe("Zalo CSKH"); // fallback from empty label -> display_name
        expect(it.channel).toBe("zalo");
        expect(it.unreadCount).toBeGreaterThanOrEqual(1);
        expect(it.title).toContain("Zalo2 VIP");
      }
      // Read & archived rows must NOT appear
      expect(items.some((x) => x.id === zalo2ReadConvId)).toBe(false);
      expect(items.some((x) => x.id === zalo2ArchivedConvId)).toBe(false);
    }

    // Channel filter: whatsapp -> fallback account_label to provider_account_key
    const waRes = await postRpc(TOK_INBOX, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { channel: "whatsapp", limit: 10 },
    });
    expect(waRes.status).toBe(200);
    expect(waRes.json.result.items.length).toBe(2);
    for (const it of waRes.json.result.items) {
      expect(it.channel).toBe("whatsapp");
      expect(it.account_id).toBe(accWa1);
      expect(it.account_label).toBe("wa:84901112222");
      expect(it.unreadCount).toBe(2);
    }

    // Channel filter: telegram -> explicit label "TG Ops"
    const tgRes = await postRpc(TOK_INBOX, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { channel: "telegram" },
    });
    expect(tgRes.status).toBe(200);
    expect(tgRes.json.result.items.length).toBe(1);
    expect(tgRes.json.result.items[0]).toMatchObject({
      id: tg1UnreadConvId,
      channel: "telegram",
      account_id: accTg1,
      account_label: "TG Ops",
      unreadCount: 4,
    });

    // Unfiltered -> top items are accZalo1 with label="Sales 01"
    const allRes = await postRpc(TOK_INBOX, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { limit: 10 },
    });
    expect(allRes.status).toBe(200);
    expect(allRes.json.result.items.length).toBe(10);
    expect(allRes.json.result.items[0]).toMatchObject({
      channel: "zalo",
      account_id: accZalo1,
      account_label: "Sales 01",
    });

    // Strict validation -> 400 BAD_REQUEST (-100)
    for (const badArgs of [
      { account_id: 0 },
      { account_id: -1 },
      { account_id: "1" },
      { account_id: 1.5 },
      { accountId: 0 },
      { channelAccountId: "bad" },
      { channel_account_id: -9 },
      { channel: "sms" },
      { channel: "" },
      { channel: "ZALO" },
      { channel: 42 },
      { limit: 0 },
      { limit: 201 },
      { limit: "10" },
    ]) {
      const r = await postRpc(TOK_INBOX, {
        target: "daemon",
        op: "daemon.inboxUnread",
        args: badArgs,
      });
      expect(r.status).toBe(400);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("BAD_REQUEST");
      expect(r.json.error.rpc_code).toBe(-100);
    }
  });

  test("2. conversations.inboxTop filters when channel/account_id present (includes read, excludes archived) and forwards to worker when unfiltered", async () => {
    // Filtered by account_id=accZalo2 -> includes 1 read + 3 unread = 4 rows (excludes archived!), filtered BEFORE limit
    const fAcc = await postRpc(TOK_FULL, {
      target: "worker",
      op: "conversations.inboxTop",
      args: { account_id: accZalo2, limit: 10 },
    });
    expect(fAcc.status).toBe(200);
    const fItems = fAcc.json.result.items as any[];
    expect(fItems.length).toBe(4);
    expect(fItems[0].id).toBe(zalo2ReadConvId); // newest (11:30:00Z), unreadCount=0
    expect(fItems[0].unreadCount).toBe(0);
    expect(fItems[0].account_id).toBe(accZalo2);
    expect(fItems[0].account_label).toBe("Zalo CSKH");
    expect(fItems.some((x) => x.id === zalo2ArchivedConvId)).toBe(false);

    // Filtered by channel="whatsapp"
    const fWa = await postRpc(TOK_FULL, {
      target: "worker",
      op: "conversations.inboxTop",
      args: { channel: "whatsapp", limit: 10 },
    });
    expect(fWa.status).toBe(200);
    expect(fWa.json.result.items.length).toBe(2);
    expect(fWa.json.result.items[0].account_id).toBe(accWa1);
    expect(fWa.json.result.items[0].account_label).toBe("wa:84901112222");

    // Invalid filter on conversations.inboxTop -> 400 BAD_REQUEST (-100)
    const fBad = await postRpc(TOK_FULL, {
      target: "worker",
      op: "conversations.inboxTop",
      args: { channel: "invalid_ch", limit: 10 },
    });
    expect(fBad.status).toBe(400);
    expect(fBad.json.error.code).toBe("BAD_REQUEST");
    expect(fBad.json.error.rpc_code).toBe(-100);

    // Unfiltered conversations.inboxTop -> forwards straight to rsale-rul-worker (100% backward compat)
    const unflt = await postRpc(TOK_FULL, {
      target: "worker",
      op: "conversations.inboxTop",
      args: { limit: 5 },
    });
    expect(unflt.status).toBe(200);
    expect(unflt.json.ok).toBe(true);
    expect(Array.isArray(unflt.json.result.items)).toBe(true);
    expect(unflt.json.result.items.length).toBe(5);
    // Worker inboxTop items use identity:/lead:/conversation: keys and have no top-level account_id
    expect(typeof unflt.json.result.items[0].key).toBe("string");
  });

  test("3. accounts.list --status active|paused|disconnected filters accurately and rejects invalid status with 400 BAD_REQUEST (-100)", async () => {
    // Omitted status -> all 4 enabled accounts (Wave 1 compat)
    const all = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: {} });
    expect(all.status).toBe(200);
    expect(all.json.result.map((a: any) => a.id).sort((a: number, b: number) => a - b)).toEqual(
      [accZalo1, accZalo2, accWa1, accTg1].sort((a, b) => a - b),
    );

    // status=active -> only accZalo1 (connectionStatus='connected', paused_at IS NULL, enabled=1)
    const act = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: { status: "active" } });
    expect(act.status).toBe(200);
    expect(act.json.result.map((a: any) => a.id)).toEqual([accZalo1]);

    // status=paused -> only accWa1 (paused_at IS NOT NULL)
    const pau = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: { status: "paused" } });
    expect(pau.status).toBe(200);
    expect(pau.json.result.map((a: any) => a.id)).toEqual([accWa1]);

    // status=disconnected -> accZalo2 & accTg1 (paused_at IS NULL, not active)
    const dis = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: { status: "disconnected" } });
    expect(dis.status).toBe(200);
    expect(dis.json.result.map((a: any) => a.id).sort((a: number, b: number) => a - b)).toEqual(
      [accZalo2, accTg1].sort((a, b) => a - b),
    );

    // Combined channel + status filter
    const disZalo = await postRpc(TOK_INBOX, {
      target: "daemon",
      op: "accounts.list",
      args: { channel: "zalo", status: "disconnected" },
    });
    expect(disZalo.status).toBe(200);
    expect(disZalo.json.result.map((a: any) => a.id)).toEqual([accZalo2]);

    // Pause accZalo2 via accounts.pause -> moves from disconnected -> paused!
    const pZ2 = await postRpc(TOK_FULL, { target: "daemon", op: "accounts.pause", args: { id: accZalo2 } });
    expect(pZ2.status).toBe(200);
    const pau2 = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: { status: "paused" } });
    expect(pau2.status).toBe(200);
    expect(pau2.json.result.map((a: any) => a.id).sort((a: number, b: number) => a - b)).toEqual(
      [accZalo2, accWa1].sort((a, b) => a - b),
    );

    // Resume accZalo2 -> spawns mock worker (workerRunning=true) -> moves to active!
    const rZ2 = await postRpc(TOK_FULL, { target: "daemon", op: "accounts.resume", args: { id: accZalo2 } });
    expect(rZ2.status).toBe(200);
    expect(rZ2.json.result.workerRunning).toBe(true);
    const act2 = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.list", args: { status: "active" } });
    expect(act2.status).toBe(200);
    expect(act2.json.result.map((a: any) => a.id).sort((a: number, b: number) => a - b)).toEqual(
      [accZalo1, accZalo2].sort((a, b) => a - b),
    );

    // Include disabled with status=disconnected -> disabled account is disconnected (paused_at IS NULL && enabled == 0)
    const disInc = await postRpc(TOK_INBOX, {
      target: "daemon",
      op: "accounts.list",
      args: { status: "disconnected", includeDisabled: true },
    });
    expect(disInc.status).toBe(200);
    expect(disInc.json.result.map((a: any) => a.id)).toContain(accZaloDisabled);

    // Invalid status values -> 400 BAD_REQUEST (-100)
    for (const badStatus of ["running", "stopped", "", "ACTIVE", 123, true]) {
      const r = await postRpc(TOK_INBOX, {
        target: "daemon",
        op: "accounts.list",
        args: { status: badStatus },
      });
      expect(r.status).toBe(400);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("BAD_REQUEST");
      expect(r.json.error.rpc_code).toBe(-100);
    }

    // QA R1 N1 regression: accounts.list with invalid channel (unknown / empty / non-string) -> 400 BAD_REQUEST (-100)
    for (const badChannel of ["sms", "", "ZALO", "discord", 123, true, []]) {
      const r = await postRpc(TOK_INBOX, {
        target: "daemon",
        op: "accounts.list",
        args: { channel: badChannel },
      });
      expect(r.status).toBe(400);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("BAD_REQUEST");
      expect(r.json.error.rpc_code).toBe(-100);
    }

    // QA R1 N1 regression: accounts.health without id returns all accounts; with id <= 0 or non-integer -> 400 BAD_REQUEST (-100)
    const hAll = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.health", args: {} });
    expect(hAll.status).toBe(200);
    expect(hAll.json.result.accounts.length).toBeGreaterThanOrEqual(4);

    const hOne = await postRpc(TOK_INBOX, { target: "daemon", op: "accounts.health", args: { id: accZalo1 } });
    expect(hOne.status).toBe(200);
    expect(hOne.json.result.accounts.map((a: any) => a.id)).toEqual([accZalo1]);

    for (const badHealthArgs of [
      { id: 0 },
      { id: -5 },
      { id: "1" },
      { id: 1.5 },
      { id: true },
      { id: null },
      { accountId: 0 },
      { account_id: -1 },
      { channelAccountId: "bad" },
      { channel_account_id: 0 },
      { channel: "sms" },
      { channel: 42 },
    ]) {
      const r = await postRpc(TOK_INBOX, {
        target: "daemon",
        op: "accounts.health",
        args: badHealthArgs,
      });
      expect(r.status).toBe(400);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("BAD_REQUEST");
      expect(r.json.error.rpc_code).toBe(-100);
    }
  });

  test("4. Real rsale-mcp (stdio + HTTP) AND embedded rsale-daemon /mcp keep exact 16 tools & execute multi-account inbox_unread E2E", async () => {
    // A. Embedded rsale-daemon POST /mcp
    const dList = await postMcpUrl(daemonUrl, TOK_FULL, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(dList.status).toBe(200);
    expect(dList.json.result.tools.map((t: any) => t.name)).toEqual(EXPECTED_TOOLS);
    expect(JSON.stringify(dList.json.result).length).toBeLessThanOrEqual(8000); // RS #599: 16 tools, budget 2200 tokens
    const dInboxTool = dList.json.result.tools[0];
    expect(dInboxTool.inputSchema.properties.account_id).toEqual({ type: "integer", minimum: 1 });
    expect(dInboxTool.inputSchema.properties.channel).toEqual({
      type: "string",
      enum: ["zalo", "whatsapp", "telegram", "email", "messenger"],
    });
    expect(dInboxTool.inputSchema.additionalProperties).toBe(false);

    // Embedded /mcp inbox_unread filter BEFORE limit
    const dCall = await postMcpUrl(daemonUrl, TOK_INBOX, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { account_id: accZalo2, limit: 5 } },
    });
    expect(dCall.status).toBe(200);
    expect(dCall.json.result.isError).toBe(false);
    const dBody = JSON.parse(dCall.json.result.content[0].text);
    expect(dBody.items.length).toBe(3);
    expect(dBody.items[0]).toMatchObject({ account_id: accZalo2, account_label: "Zalo CSKH", channel: "zalo" });

    // Embedded /mcp invalid args -> INVALID_ARGUMENT (isError: true)
    for (const bad of [{ account_id: 0 }, { account_id: "2" }, { channel: "sms" }, { limit: 999 }]) {
      const r = await postMcpUrl(daemonUrl, TOK_INBOX, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: bad },
      });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(JSON.parse(r.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    }

    // B. Standalone rsale-mcp --http against real rsale-daemon
    const mList = await postMcpUrl(mcpHttpUrl, TOK_FULL, { jsonrpc: "2.0", id: 10, method: "tools/list", params: {} });
    expect(mList.status).toBe(200);
    expect(mList.json.result.tools).toEqual(dList.json.result.tools); // 100% parity with embedded /mcp!

    const mCallWa = await postMcpUrl(mcpHttpUrl, TOK_INBOX, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { channel: "whatsapp", limit: 5 } },
    });
    expect(mCallWa.status).toBe(200);
    expect(mCallWa.json.result.isError).toBe(false);
    const mWaBody = JSON.parse(mCallWa.json.result.content[0].text);
    expect(mWaBody.items.length).toBe(2);
    expect(mWaBody.items[0]).toMatchObject({ account_id: accWa1, account_label: "wa:84901112222", channel: "whatsapp" });

    // C. Standalone rsale-mcp --stdio against real rsale-daemon
    const stdio = new McpStdioClient(mcpBin, ["--stdio", "--api-url", daemonUrl, "--token-file", tokenFile]);
    try {
      const sList = await stdio.request({ jsonrpc: "2.0", id: 20, method: "tools/list" });
      expect(sList.result.tools.length).toBe(16);
      expect(sList.result.tools).toEqual(dList.json.result.tools);

      const sCall = await stdio.request({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { channel: "telegram", account_id: accTg1, limit: 5 } },
      });
      expect(sCall.result.isError).toBe(false);
      const sBody = JSON.parse(sCall.result.content[0].text);
      expect(sBody.items.length).toBe(1);
      expect(sBody.items[0]).toMatchObject({
        id: tg1UnreadConvId,
        channel: "telegram",
        account_id: accTg1,
        account_label: "TG Ops",
        unreadCount: 4,
      });

      const sBad = await stdio.request({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { account_id: -5 } },
      });
      expect(sBad.result.isError).toBe(true);
      expect(JSON.parse(sBad.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    } finally {
      await stdio.close();
    }
  });
});
