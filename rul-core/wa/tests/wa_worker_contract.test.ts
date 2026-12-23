/**
 * RS #385 (M4a): Black-box Contract Test Suite for `rsale-wa-worker`.
 *
 * Covers:
 *  1. NDJSON transport contract (`ping`, `engine.info`, CRLF, blank lines, clean stdin EOF -> exit 0).
 *  2. Gate 0 B1: Legacy `whatsapp-sessions/session_<account_key>.db` (`user_version = 0` and `1`
 *     + `-wal`/`-shm`) migration on startup, `channel_accounts` (`disconnected`, `enabled = 1`,
 *     exact Vietnamese `last_error`), `whatsapp_sessions.is_valid = 0`, NDJSON
 *     `conversation-invalidated` event, and 100% preservation of all 58 CRM tables & rows.
 *  3. Gate 0 B3 & B8: `channel_accounts.capabilities_json` boot patch (for empty/`{}` WA rows only)
 *     without creating extra tables, and concurrent SQLite `WAL` + `busy_timeout` interoperability.
 *  4. 5 WhatsApp ops (`campaigns.startWhatsappCampaign`, `conversationNetwork.startWhatsappQr`,
 *     `conversationNetwork.cancelWhatsappQr`, `conversationNetwork.whatsappQrImage`,
 *     `conversationNetwork.disconnectWhatsappAccount`) + protocol/domain error boundaries
 *     (`-100..-109`, `-300..-327`), including `sendMessage`/`sendBatch`/`startDirect` boundary probes.
 *  5. Exclusive `engine.lock` & BSD sysexits exit codes (`0`, `64`, `74`, `75`, `78`).
 *
 * Execution modes:
 *  - Set `RUSTSALE_WA_WORKER_BIN=/abs/path/to/rsale-wa-worker` to test a prebuilt binary directly.
 *  - Otherwise, if `scripts/v4/build-rul-wa-worker.sh` exists, `beforeAll` builds it into `/tmp`.
 *  - If neither is present yet (e.g. before Toro's M4a branch is merged), offline fixture/schema
 *    self-checks run and live-binary tests are skipped cleanly with an explicit reason so
 *    `bun test rul-core/wa/tests/wa_worker_contract.test.ts` exits `0`.
 *
 * All temporary files live under `/tmp` and are removed in `afterEach`/`afterAll`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openSqlite } from "./mock_wa_edge";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-wa-worker.sh");
const LEGACY_SCHEMA_SQL = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const EXPECTED_WORKER_NAME = "rsale-wa-worker";
const GATE0_B1_LAST_ERROR =
  "Cần quét lại mã QR 1 lần sau khi nâng cấp hệ thống (toàn bộ tin nhắn & khách hàng được giữ nguyên).";
const GATE0_B1_SESSION_ERROR = "legacy_store_v1_reauth_required";

const MAX_QR_BYTES = 2_331;
const MAX_ATTEMPT_ID_BYTES = 128;
const MAX_PARSE_BYTES = 524_288;

const EXIT = {
  OK: 0,
  USAGE: 64,
  IO: 74,
  LOCK_BUSY: 75,
  CONFIG: 78,
} as const;

const ERR = {
  INVALID_REQUEST: -100,
  REPLY_TOO_LARGE: -102,
  UNSUPPORTED_OP: -104,
  LINE_TOO_LONG: -106,
  BAD_ID: -107,
  BUSY: -108,
  INTERNAL: -109,
  ACCOUNT_DISCONNECTED: -301,
  INVALID_REQUEST_DOMAIN: -311,
  NOT_FOUND: -312,
} as const;

const ENV_WA_WORKER_BIN = (process.env.RUSTSALE_WA_WORKER_BIN ?? "").trim();
const HAS_BUILD_SCRIPT = existsSync(BUILD_SCRIPT);
const HAS_WA_WORKER_TARGET = ENV_WA_WORKER_BIN.length > 0 || HAS_BUILD_SCRIPT;

const LIVE_TEST_TIMEOUT_MS = 15_000;

function liveTest(name: string, fn: () => Promise<void> | void, timeoutMs = LIVE_TEST_TIMEOUT_MS) {
  if (HAS_WA_WORKER_TARGET) {
    test(name, fn, timeoutMs);
  } else {
    test.skip(name, fn);
  }
}

interface RpcErrorObj {
  code: number;
  message: string;
}

interface RpcReply {
  id: number | string | null;
  ok?: unknown;
  err?: RpcErrorObj | string;
}

interface WorkerEvent {
  event: string;
  data: Record<string, unknown>;
}

interface SpawnedExitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// ---------------------------------------------------------------------------
// Temp workspace & process cleanup registry
// ---------------------------------------------------------------------------

const perTestTempDirs: string[] = [];
const perTestRestoreModes: Array<{ path: string; mode: number }> = [];
const activeClients: WaWorkerClient[] = [];
let sharedBuildDir = "";
let resolvedWorkerBin = "";

function makeTempDir(prefix = "rsv4-wa-contract-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  perTestTempDirs.push(dir);
  return dir;
}

function trackModeRestore(path: string, mode = 0o700): void {
  perTestRestoreModes.push({ path, mode });
}

function cleanEnvWithoutDataDir(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "RUSTSALE_DATA_DIR" && k !== "RUSTSALE_ZALO_WEBHOOK_URL") {
      env[k] = v;
    }
  }
  return { ...env, ...extra };
}

// ---------------------------------------------------------------------------
// SQLite schema & fixture helpers (`rul-core/db/legacy_schema.sql`)
// ---------------------------------------------------------------------------

let cachedLegacyStatements: string[] | null = null;

function loadLegacySchemaStatements(): string[] {
  if (cachedLegacyStatements) return cachedLegacyStatements;
  const raw = readFileSync(LEGACY_SCHEMA_SQL, "utf8");
  cachedLegacyStatements = raw
    .split("-- @@")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return cachedLegacyStatements;
}

function initFullCrmDb(dbPath: string): Database {
  const db = openSqlite(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  for (const stmt of loadLegacySchemaStatements()) {
    db.exec(stmt);
  }
  return db;
}

function listUserTables(db: Database): string[] {
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function listExplicitIndexes(db: Database): string[] {
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function listTriggers(db: Database): string[] {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

interface LegacyFixture {
  dataDir: string;
  dbPath: string;
  sessionsDir: string;
  sessionDbPath: string;
  sessionWalPath: string;
  sessionShmPath: string;
  accountId: number;
  accountKey: string;
  conversationId: number;
  identityId: number;
  leadIds: number[];
  messageIds: number[];
  tablesBefore: string[];
}

function createFakeSessionDb(
  sessionDbPath: string,
  userVersion: 0 | 1 | 2,
  ensureSidecars: boolean,
): { walPath: string; shmPath: string } {
  const sdb = openSqlite(sessionDbPath);
  sdb.exec("PRAGMA journal_mode = WAL;");
  sdb.exec(`PRAGMA user_version = ${userVersion};`);
  if (userVersion === 2) {
    sdb.exec("CREATE TABLE IF NOT EXISTS wa_rl_meta (schema_version INTEGER NOT NULL);");
    sdb.exec("INSERT INTO wa_rl_meta (schema_version) VALUES (2);");
  } else {
    sdb.exec("CREATE TABLE IF NOT EXISTS device (id INTEGER PRIMARY KEY, lid TEXT);");
    sdb.exec("INSERT INTO device (id, lid) VALUES (1, 'legacy-whatsapp-rust-lid');");
  }
  sdb.close();
  chmodSync(sessionDbPath, 0o600);

  const walPath = `${sessionDbPath}-wal`;
  const shmPath = `${sessionDbPath}-shm`;
  if (ensureSidecars) {
    if (!existsSync(walPath)) {
      writeFileSync(walPath, Buffer.from("DUMMY_WAL_LEGACY_SIDECAR"), { mode: 0o600 });
    }
    if (!existsSync(shmPath)) {
      writeFileSync(shmPath, Buffer.from("DUMMY_SHM_LEGACY_SIDECAR"), { mode: 0o600 });
    }
  }
  return { walPath, shmPath };
}

function seedLegacyWhatsappFixture(opts: {
  userVersion: 0 | 1 | 2;
  accountKey?: string;
  connectionStatus?: string;
  enabled?: 0 | 1;
  capabilitiesJson?: string;
  ensureSidecars?: boolean;
}): LegacyFixture {
  const dataDir = makeTempDir("rsv4-wa-b1-");
  const dbPath = join(dataDir, "rustsale.db");
  const sessionsDir = join(dataDir, "whatsapp-sessions");
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  const accountKey = opts.accountKey ?? "wa_84901234567";
  const sessionFilename = `session_${accountKey}.db`;
  const sessionDbPath = join(sessionsDir, sessionFilename);
  const now = "2026-12-16T10:00:00Z";

  const db = initFullCrmDb(dbPath);
  const tablesBefore = listUserTables(db);

  // Seed CRM leads (VND + USD)
  const lead1 = db
    .query(
      `INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, currency)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      "Nguyễn Minh Anh",
      "Công ty Minh Anh",
      "Qualified",
      15000000,
      now,
      "sales-a",
      "anh@minhanh.vn",
      "+84901234567",
      "VND",
    ) as { id: number };

  const lead2 = db
    .query(
      `INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, currency)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      "Trần Quốc Bảo",
      "Bao Logistics",
      "Negotiation",
      2400,
      now,
      "sales-b",
      "bao@baolog.com",
      "+84908887777",
      "USD",
    ) as { id: number };

  // Seed WhatsApp channel account + session
  const acc = db
    .query(
      `INSERT INTO channel_accounts (
         channel, provider_account_key, display_name, enabled, connection_status,
         last_connected_at, last_error, capabilities_json, created_at, updated_at
       ) VALUES ('whatsapp', ?, ?, ?, ?, ?, NULL, ?, ?, ?) RETURNING id`,
    )
    .get(
      accountKey,
      "WA Legacy Shop",
      opts.enabled ?? 1,
      opts.connectionStatus ?? "connected",
      now,
      opts.capabilitiesJson ?? "{}",
      now,
      now,
    ) as { id: number };

  db.query(
    `INSERT INTO whatsapp_sessions (
       channel_account_id, account_key, phone_number, lid, push_name,
       session_db_filename, is_valid, last_connected_at, last_error, created_at, updated_at
     ) VALUES (?, ?, '84901234567', '84901234567@lid', 'Shop Owner', ?, 1, ?, NULL, ?, ?)`,
  ).run(acc.id, accountKey, sessionFilename, now, now, now);

  // Seed identity, conversation, participant, and messages to prove 0% CRM data loss
  const ident = db
    .query(
      `INSERT INTO channel_identities (
         lead_id, channel, channel_account_id, identity_namespace, external_id,
         normalized_address, display_name, link_source, created_at, updated_at
       ) VALUES (?, 'whatsapp', ?, 'jid', '84908887777@s.whatsapp.net', '+84908887777', 'Trần Quốc Bảo', 'phone_match', ?, ?) RETURNING id`,
    )
    .get(lead2.id, acc.id, now, now) as { id: number };

  const conv = db
    .query(
      `INSERT INTO channel_conversations (
         channel_account_id, external_thread_id, kind, title, status,
         last_message_at, created_at, updated_at
       ) VALUES (?, '84908887777@s.whatsapp.net', 'direct', 'Trần Quốc Bảo', 'active', ?, ?, ?) RETURNING id`,
    )
    .get(acc.id, now, now, now) as { id: number };

  db.query(
    `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
     VALUES (?, ?, 'member', ?)`,
  ).run(conv.id, ident.id, now);

  const msg1 = db
    .query(
      `INSERT INTO messages (
         conversation_id, sender_identity_id, direction, provider_message_id,
         content_type, text_content, content_json, provider_timestamp, ingested_at, status
       ) VALUES (?, ?, 'inbound', 'wamid-legacy-001', 'text', ?, '{}', ?, ?, 'received') RETURNING id`,
    )
    .get(conv.id, ident.id, "Chào shop, báo giá lô hàng tháng 12 giúp mình nhé!", now, now) as {
    id: number;
  };

  const msg2 = db
    .query(
      `INSERT INTO messages (
         conversation_id, sender_identity_id, direction, provider_message_id,
         content_type, text_content, content_json, provider_timestamp, ingested_at, sent_at, status
       ) VALUES (?, NULL, 'outbound', 'wamid-legacy-002', 'text', ?, '{}', ?, ?, ?, 'sent') RETURNING id`,
    )
    .get(conv.id, "Dạ bên em gửi anh bảng giá chi tiết ngay ạ.", now, now, now) as {
    id: number;
  };

  db.close();

  const { walPath, shmPath } = createFakeSessionDb(
    sessionDbPath,
    opts.userVersion,
    opts.ensureSidecars ?? true,
  );

  return {
    dataDir,
    dbPath,
    sessionsDir,
    sessionDbPath,
    sessionWalPath: walPath,
    sessionShmPath: shmPath,
    accountId: acc.id,
    accountKey,
    conversationId: conv.id,
    identityId: ident.id,
    leadIds: [lead1.id, lead2.id],
    messageIds: [msg1.id, msg2.id],
    tablesBefore,
  };
}

// ---------------------------------------------------------------------------
// Black-box NDJSON Worker Harness
// ---------------------------------------------------------------------------

class WaWorkerClient {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly rawStdoutLines: string[] = [];
  readonly events: WorkerEvent[] = [];
  replyCount = 0;
  private replies: RpcReply[] = [];
  private waiters: Array<() => void> = [];
  private stdoutBuf = "";
  private stderrBuf = "";
  private nextReqId = 1;
  private stdoutDone = false;

  constructor(
    binPath: string,
    args: string[],
    env: Record<string, string> = cleanEnvWithoutDataDir(),
  ) {
    this.proc = Bun.spawn([binPath, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    activeClients.push(this);
    void this.pumpStdout();
    void this.pumpStderr();
  }

  get stderr(): string {
    return this.stderrBuf;
  }

  private notifyWaiters(): void {
    const ws = this.waiters.splice(0, this.waiters.length);
    for (const w of ws) w();
  }

  private async pumpStdout(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stdoutBuf += dec.decode(value, { stream: true });
        let nl = this.stdoutBuf.indexOf("\n");
        while (nl !== -1) {
          const rawLine = this.stdoutBuf.slice(0, nl).replace(/\r$/, "");
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (rawLine.length > 0) {
            this.rawStdoutLines.push(rawLine);
            const parsed = JSON.parse(rawLine) as Record<string, unknown>;
            if (typeof parsed.event === "string") {
              this.events.push({
                event: parsed.event,
                data: (parsed.data ?? {}) as Record<string, unknown>,
              });
            } else {
              this.replyCount++;
              this.replies.push(parsed as unknown as RpcReply);
            }
            this.notifyWaiters();
          }
          nl = this.stdoutBuf.indexOf("\n");
        }
      }
    } finally {
      this.stdoutDone = true;
      this.notifyWaiters();
    }
  }

  private async pumpStderr(): Promise<void> {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrBuf += dec.decode(value, { stream: true });
      }
    } catch {
      // ignore closed pipe
    }
  }

  private async waitTick(maxMs: number): Promise<void> {
    await new Promise<void>((res) => {
      const timer = setTimeout(res, Math.min(maxMs, 100));
      this.waiters.push(() => {
        clearTimeout(timer);
        res();
      });
    });
  }

  async sendRaw(payload: string): Promise<void> {
    const sink = this.proc.stdin as import("bun").FileSink;
    sink.write(payload);
    await sink.flush();
  }

  async waitForReply(
    predicate: (r: RpcReply) => boolean,
    timeoutMs = 10_000,
    label = "reply",
  ): Promise<RpcReply> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = this.replies.findIndex(predicate);
      if (idx !== -1) {
        return this.replies.splice(idx, 1)[0]!;
      }
      if (this.stdoutDone) {
        throw new Error(
          `Worker stdout closed before receiving ${label}. stderr=${this.stderrBuf}`,
        );
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${label}. stderr=${this.stderrBuf}`,
        );
      }
      await this.waitTick(rem);
    }
  }

  async waitForEvent(
    predicate: (ev: WorkerEvent) => boolean,
    timeoutMs = 5_000,
    label = "event",
  ): Promise<WorkerEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.events.find(predicate);
      if (found) return found;
      if (this.stdoutDone) {
        throw new Error(
          `Worker stdout closed before receiving ${label}. seenEvents=${JSON.stringify(this.events)} stderr=${this.stderrBuf}`,
        );
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${label}. seenEvents=${JSON.stringify(this.events)} stderr=${this.stderrBuf}`,
        );
      }
      await this.waitTick(rem);
    }
  }

  async rpc(
    op: string,
    args?: Record<string, unknown>,
    opts: { id?: number | string | null; timeoutMs?: number; lineEnding?: "\n" | "\r\n" } = {},
  ): Promise<{ reply: RpcReply; elapsedMs: number }> {
    const id = opts.id !== undefined ? opts.id : this.nextReqId++;
    const req: Record<string, unknown> = { id, op };
    if (args !== undefined) req.args = args;
    const t0 = performance.now();
    await this.sendRaw(JSON.stringify(req) + (opts.lineEnding ?? "\n"));
    const reply = await this.waitForReply(
      (r) => r.id === id,
      opts.timeoutMs ?? 10_000,
      `reply id=${JSON.stringify(id)} op=${op}`,
    );
    return { reply, elapsedMs: performance.now() - t0 };
  }

  async closeStdinAndWait(timeoutMs = 5_000): Promise<number> {
    try {
      const sink = this.proc.stdin as import("bun").FileSink;
      sink.end();
    } catch {
      // ignore if already ended
    }
    const exitCode = await Promise.race([
      this.proc.exited,
      Bun.sleep(timeoutMs).then(() => -1),
    ]);
    if (exitCode === -1) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      throw new Error(
        `Worker did not exit within ${timeoutMs}ms after stdin EOF. stderr=${this.stderrBuf}`,
      );
    }
    return exitCode;
  }

  async forceClose(): Promise<void> {
    try {
      const sink = this.proc.stdin as import("bun").FileSink;
      sink.end();
    } catch {
      // ignore
    }
    const code = await Promise.race([this.proc.exited, Bun.sleep(1_000).then(() => null)]);
    if (code === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await this.proc.exited.catch(() => {});
    }
  }
}

async function runOneShot(
  binPath: string,
  args: string[],
  env: Record<string, string> = cleanEnvWithoutDataDir(),
  timeoutMs = 10_000,
): Promise<SpawnedExitResult> {
  const proc = Bun.spawn([binPath, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const exited = await Promise.race([
    proc.exited,
    Bun.sleep(timeoutMs).then(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      return -1;
    }),
  ]);
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  if (exited === -1) {
    throw new Error(
      `One-shot invocation timed out after ${timeoutMs}ms: ${binPath} ${args.join(" ")}\nstderr=${stderr}`,
    );
  }
  return { exitCode: exited, stdout, stderr };
}

function getErrCode(reply: RpcReply): number | undefined {
  if (reply.err && typeof reply.err === "object" && typeof reply.err.code === "number") {
    return reply.err.code;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Build / resolve binary before live tests & global cleanup
// ---------------------------------------------------------------------------

beforeAll(() => {
  if (!HAS_WA_WORKER_TARGET) {
    console.info(
      `[wa_worker_contract] Skipping live rsale-wa-worker tests: RUSTSALE_WA_WORKER_BIN is unset and ${BUILD_SCRIPT} is not present on this branch.`,
    );
    return;
  }

  if (ENV_WA_WORKER_BIN.length > 0) {
    if (!existsSync(ENV_WA_WORKER_BIN)) {
      throw new Error(
        `RUSTSALE_WA_WORKER_BIN points to a missing file: ${ENV_WA_WORKER_BIN}`,
      );
    }
    resolvedWorkerBin = ENV_WA_WORKER_BIN;
    return;
  }

  sharedBuildDir = mkdtempSync(join(tmpdir(), "rsv4-wa-contract-bin-"));
  const built = Bun.spawnSync(["bash", BUILD_SCRIPT, sharedBuildDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (built.exitCode !== 0) {
    throw new Error(
      `build-rul-wa-worker.sh failed (${built.exitCode}):\n${built.stdout.toString()}\n${built.stderr.toString()}`,
    );
  }
  const stdoutCandidate = built.stdout.toString().trim().split("\n").pop()?.trim() ?? "";
  const defaultCandidate = join(sharedBuildDir, EXPECTED_WORKER_NAME);
  if (existsSync(defaultCandidate)) {
    resolvedWorkerBin = defaultCandidate;
  } else if (stdoutCandidate.length > 0 && existsSync(stdoutCandidate)) {
    resolvedWorkerBin = stdoutCandidate;
  } else {
    throw new Error(
      `Built binary not found at ${defaultCandidate} (script stdout: ${built.stdout.toString()})`,
    );
  }
});

afterEach(async () => {
  while (activeClients.length > 0) {
    const client = activeClients.pop()!;
    await client.forceClose();
  }
  while (perTestRestoreModes.length > 0) {
    const { path, mode } = perTestRestoreModes.pop()!;
    try {
      if (existsSync(path)) chmodSync(path, mode);
    } catch {
      // ignore
    }
  }
  while (perTestTempDirs.length > 0) {
    const dir = perTestTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (sharedBuildDir) {
    rmSync(sharedBuildDir, { recursive: true, force: true });
    sharedBuildDir = "";
  }
});

// ===========================================================================
// 0. Offline Contract Harness & Schema Fixture Self-Checks (always active)
// ===========================================================================

describe("wa_worker_contract: offline schema & Gate 0 B1 fixture self-checks", () => {
  test("legacy_schema.sql initializes exact 58 CRM tables, 69 indexes, and 4 triggers in /tmp", () => {
    const dir = makeTempDir("rsv4-wa-schema-self-");
    const db = initFullCrmDb(join(dir, "rustsale.db"));
    try {
      const tables = listUserTables(db);
      const indexes = listExplicitIndexes(db);
      const triggers = listTriggers(db);

      expect(tables.length).toBe(58);
      expect(indexes.length).toBe(69);
      expect(triggers.length).toBe(4);
      expect(tables).toContain("channel_accounts");
      expect(tables).toContain("whatsapp_sessions");
      expect(tables).toContain("channel_conversations");
      expect(tables).toContain("messages");
      expect(tables).toContain("leads");
      expect(tables).toContain("message_outbox_jobs");
      expect(tables).toContain("whatsapp_outreach_campaigns");
      expect(tables).toContain("whatsapp_campaign_recipients");
    } finally {
      db.close();
    }
  });

  test("Gate 0 B1 fixture seeds legacy user_version=0/1 session DBs (+ -wal/-shm) and CRM rows cleanly", () => {
    for (const ver of [0, 1] as const) {
      const fx = seedLegacyWhatsappFixture({ userVersion: ver });
      expect(existsSync(fx.dbPath)).toBe(true);
      expect(existsSync(fx.sessionDbPath)).toBe(true);
      expect(existsSync(fx.sessionWalPath)).toBe(true);
      expect(existsSync(fx.sessionShmPath)).toBe(true);
      expect(fx.tablesBefore.length).toBe(58);

      const sdb = openSqlite(fx.sessionDbPath, { readonly: true });
      try {
        const uv = sdb.query("PRAGMA user_version").get() as { user_version: number };
        expect(uv.user_version).toBe(ver);
      } finally {
        sdb.close();
      }

      const db = openSqlite(fx.dbPath, { readonly: true });
      try {
        const leadCnt = db.query("SELECT COUNT(*) AS c FROM leads").get() as { c: number };
        const msgCnt = db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number };
        expect(leadCnt.c).toBe(2);
        expect(msgCnt.c).toBe(2);
      } finally {
        db.close();
      }
    }
  });

  test("Gate 0 B1 constants & protocol bounds match spec", () => {
    expect(GATE0_B1_LAST_ERROR).toBe(
      "Cần quét lại mã QR 1 lần sau khi nâng cấp hệ thống (toàn bộ tin nhắn & khách hàng được giữ nguyên).",
    );
    expect(EXPECTED_WORKER_NAME).toBe("rsale-wa-worker");
    expect(MAX_QR_BYTES).toBe(2_331);
    expect(MAX_ATTEMPT_ID_BYTES).toBe(128);
    expect(MAX_PARSE_BYTES).toBe(524_288);
  });
});

// ===========================================================================
// 1. NDJSON Transport Contract: ping, engine.info, blank lines, stdin EOF
// ===========================================================================

describe("1. NDJSON transport: ping, engine.info, blank lines & clean EOF", () => {
  liveTest("ping responds fast with pong for int/string/null ids, CRLF, and blank lines", async () => {
    const dataDir = makeTempDir("rsv4-wa-ping-");
    initFullCrmDb(join(dataDir, "rustsale.db")).close();

    const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);

    const r1 = await w.rpc("ping", undefined, { id: 1 });
    expect(r1.reply).toEqual({ id: 1, ok: "pong" });

    // Warm ping must be fast (protocol budget is < 50ms; allow generous 500ms CI margin)
    const r2 = await w.rpc("ping", undefined, { id: "sup-1", lineEnding: "\r\n" });
    expect(r2.reply).toEqual({ id: "sup-1", ok: "pong" });
    expect(r2.elapsedMs).toBeLessThan(500);

    // Blank/whitespace lines must be ignored with no stray replies
    const repliesBeforeBlank = w.replyCount;
    await w.sendRaw("\n\r\n   \n\t\r\n");

    const r3 = await w.rpc("ping", undefined, { id: null });
    expect(r3.reply).toEqual({ id: null, ok: "pong" });
    expect(w.replyCount).toBe(repliesBeforeBlank + 1);

    const exitCode = await w.closeStdinAndWait();
    expect(exitCode).toBe(EXIT.OK);
  });

  liveTest("engine.info returns name=rsale-wa-worker, version string, protocol=1 as single-line NDJSON", async () => {
    const dataDir = makeTempDir("rsv4-wa-info-");
    initFullCrmDb(join(dataDir, "rustsale.db")).close();

    const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);

    const { reply } = await w.rpc("engine.info", {}, { id: "info-1" });
    expect(reply.err).toBeUndefined();
    expect(reply.id).toBe("info-1");
    const ok = reply.ok as { name: string; version: string; protocol: number };
    expect(ok.name).toBe(EXPECTED_WORKER_NAME);
    expect(typeof ok.version).toBe("string");
    expect(ok.version.length).toBeGreaterThan(0);
    expect(ok.protocol).toBe(1);

    // Verify every stdout line is valid single-line JSON (no stray debug prints on stdout)
    for (const line of w.rawStdoutLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
  });

  liveTest("accepts RUSTSALE_DATA_DIR environment fallback when --data-dir is omitted", async () => {
    const dataDir = makeTempDir("rsv4-wa-envdir-");
    initFullCrmDb(join(dataDir, "rustsale.db")).close();

    const w = new WaWorkerClient(
      resolvedWorkerBin,
      [],
      cleanEnvWithoutDataDir({ RUSTSALE_DATA_DIR: dataDir }),
    );
    const { reply } = await w.rpc("ping", undefined, { id: "env-1" });
    expect(reply).toEqual({ id: "env-1", ok: "pong" });
    expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
  });
});

// ===========================================================================
// 2. Gate 0 B1: Legacy session_<account_key>.db v0/v1 migration & 58-table CRM preservation
// ===========================================================================

describe("2. Gate 0 B1: legacy session DB v0/v1 migration & 58-table CRM preservation", () => {
  for (const legacyVersion of [0, 1] as const) {
    liveTest(
      `migrates legacy session_<account_key>.db (PRAGMA user_version = ${legacyVersion}) + -wal/-shm, preserves 58 tables & CRM rows, and emits conversation-invalidated`,
      async () => {
        const fx = seedLegacyWhatsappFixture({
          userVersion: legacyVersion,
          accountKey: `wa_8490123456${legacyVersion}`,
          ensureSidecars: true,
        });

        expect(existsSync(fx.sessionDbPath)).toBe(true);
        expect(existsSync(fx.sessionWalPath)).toBe(true);
        expect(existsSync(fx.sessionShmPath)).toBe(true);

        const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", fx.dataDir]);

        // Wait for startup readiness and Gate 0 B1 event
        const { reply: pong } = await w.rpc("ping", undefined, { id: "b1-ping" });
        expect(pong).toEqual({ id: "b1-ping", ok: "pong" });

        const invEvent = await w.waitForEvent(
          (ev) =>
            ev.event === "conversation-invalidated" &&
            ev.data.channel === "whatsapp" &&
            ev.data.reason === "account_status",
          5_000,
          `conversation-invalidated(channel=whatsapp, reason=account_status) for v${legacyVersion}`,
        );
        expect(invEvent.data.channel).toBe("whatsapp");
        expect(invEvent.data.reason).toBe("account_status");
        expect(invEvent.data.conversationId).toBe(0);

        expect(await w.closeStdinAndWait()).toBe(EXIT.OK);

        // 1. Legacy session DB + sidecars MUST be completely deleted from disk
        expect(existsSync(fx.sessionDbPath)).toBe(false);
        expect(existsSync(fx.sessionWalPath)).toBe(false);
        expect(existsSync(fx.sessionShmPath)).toBe(false);

        // 2. Inspect rustsale.db state
        const db = openSqlite(fx.dbPath, { readonly: true });
        try {
          // channel_accounts: disconnected, enabled=1 preserved, exact Vietnamese last_error
          const acc = db
            .query(
              "SELECT connection_status, enabled, last_error FROM channel_accounts WHERE id = ?",
            )
            .get(fx.accountId) as {
            connection_status: string;
            enabled: number;
            last_error: string | null;
          };
          expect(acc.connection_status).toBe("disconnected");
          expect(acc.enabled).toBe(1);
          expect(acc.last_error).toBe(GATE0_B1_LAST_ERROR);

          // whatsapp_sessions: is_valid=0 and legacy_store_v1_reauth_required
          const sess = db
            .query("SELECT is_valid, last_error FROM whatsapp_sessions WHERE channel_account_id = ?")
            .get(fx.accountId) as { is_valid: number; last_error: string | null };
          expect(sess.is_valid).toBe(0);
          expect(sess.last_error).toBe(GATE0_B1_SESSION_ERROR);

          // 3. Exact 58 CRM tables preserved (0 dropped, 0 extra tables added)
          const tablesAfter = listUserTables(db);
          expect(tablesAfter).toEqual(fx.tablesBefore);
          expect(tablesAfter.length).toBe(58);

          // 4. All seeded leads, conversations, and messages remain 100% intact
          const leads = db
            .query("SELECT id, name, phone, currency FROM leads ORDER BY id")
            .all() as Array<{ id: number; name: string; phone: string; currency: string }>;
          expect(leads).toEqual([
            { id: fx.leadIds[0]!, name: "Nguyễn Minh Anh", phone: "+84901234567", currency: "VND" },
            { id: fx.leadIds[1]!, name: "Trần Quốc Bảo", phone: "+84908887777", currency: "USD" },
          ]);

          const msgs = db
            .query(
              "SELECT id, conversation_id, direction, text_content, status FROM messages ORDER BY id",
            )
            .all() as Array<{
            id: number;
            conversation_id: number;
            direction: string;
            text_content: string;
            status: string;
          }>;
          expect(msgs).toEqual([
            {
              id: fx.messageIds[0]!,
              conversation_id: fx.conversationId,
              direction: "inbound",
              text_content: "Chào shop, báo giá lô hàng tháng 12 giúp mình nhé!",
              status: "received",
            },
            {
              id: fx.messageIds[1]!,
              conversation_id: fx.conversationId,
              direction: "outbound",
              text_content: "Dạ bên em gửi anh bảng giá chi tiết ngay ạ.",
              status: "sent",
            },
          ]);
        } finally {
          db.close();
        }
      },
    );
  }

  liveTest("preserves native wa-rl v2 session DB (PRAGMA user_version = 2 + wa_rl_meta)", async () => {
    const fx = seedLegacyWhatsappFixture({
      userVersion: 2,
      accountKey: "wa_84901234562",
      ensureSidecars: false,
    });

    const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", fx.dataDir]);
    const { reply } = await w.rpc("ping", undefined, { id: "v2-ping" });
    expect(reply).toEqual({ id: "v2-ping", ok: "pong" });
    expect(await w.closeStdinAndWait()).toBe(EXIT.OK);

    // v2 session store must NOT be deleted as legacy
    expect(existsSync(fx.sessionDbPath)).toBe(true);

    const db = openSqlite(fx.dbPath, { readonly: true });
    try {
      const acc = db
        .query("SELECT last_error FROM channel_accounts WHERE id = ?")
        .get(fx.accountId) as { last_error: string | null };
      expect(acc.last_error).not.toBe(GATE0_B1_LAST_ERROR);
    } finally {
      db.close();
    }
  });
});

// ===========================================================================
// 3. Gate 0 B3 & B8: capabilities_json boot patch & WAL/busy_timeout concurrency
// ===========================================================================

describe("3. Gate 0 B3 & B8: capabilities_json boot patch & concurrent SQLite WAL/busy_timeout", () => {
  liveTest(
    "patches empty/'{}' WA capabilities_json without creating extra tables while a second SQLite connection holds WAL/write lock",
    async () => {
      const dataDir = makeTempDir("rsv4-wa-b3-b8-");
      const dbPath = join(dataDir, "rustsale.db");
      const now = "2026-12-16T10:30:00Z";

      const seedDb = initFullCrmDb(dbPath);
      const tablesBefore = listUserTables(seedDb);

      const waEmpty = seedDb
        .query(
          `INSERT INTO channel_accounts (
             channel, provider_account_key, display_name, enabled, connection_status,
             capabilities_json, created_at, updated_at
           ) VALUES ('whatsapp', 'wa_cap_empty', 'WA Empty Caps', 1, 'disconnected', '', ?, ?) RETURNING id`,
        )
        .get(now, now) as { id: number };

      const waBraces = seedDb
        .query(
          `INSERT INTO channel_accounts (
             channel, provider_account_key, display_name, enabled, connection_status,
             capabilities_json, created_at, updated_at
           ) VALUES ('whatsapp', 'wa_cap_braces', 'WA Braces Caps', 1, 'disconnected', '{}', ?, ?) RETURNING id`,
        )
        .get(now, now) as { id: number };

      const zaloBraces = seedDb
        .query(
          `INSERT INTO channel_accounts (
             channel, provider_account_key, display_name, enabled, connection_status,
             capabilities_json, created_at, updated_at
           ) VALUES ('zalo', 'zalo_untouched', 'Zalo Account', 1, 'disconnected', '{}', ?, ?) RETURNING id`,
        )
        .get(now, now) as { id: number };

      seedDb.close();

      // Open concurrent second SQLite connection in WAL mode and hold a brief write lock
      // during worker boot to verify Gate 0 B8 (`busy_timeout = 5000 ms`, no SQLITE_BUSY crash).
      const concurrentDb = openSqlite(dbPath);
      concurrentDb.exec("PRAGMA journal_mode = WAL;");
      concurrentDb.exec("PRAGMA busy_timeout = 5000;");
      concurrentDb.exec("BEGIN IMMEDIATE;");
      concurrentDb
        .query(
          `INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, currency)
           VALUES ('Concurrent Lead', 'WAL Co', 'New', 1000000, ?, 'ops', 'wal@test.vn', '+84909998888', 'VND')`,
        )
        .run(now);

      const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);

      // Hold the write transaction for 250ms while worker boots, then commit cleanly
      await Bun.sleep(250);
      concurrentDb.exec("COMMIT;");

      try {
        const { reply } = await w.rpc("ping", undefined, { id: "b8-ping" });
        expect(reply).toEqual({ id: "b8-ping", ok: "pong" });

        // Give startup patch a brief window if it runs asynchronously on boot
        const deadline = Date.now() + 3_000;
        let wa1Caps = "";
        let wa2Caps = "";
        while (Date.now() < deadline) {
          const r1 = concurrentDb
            .query("SELECT capabilities_json FROM channel_accounts WHERE id = ?")
            .get(waEmpty.id) as { capabilities_json: string };
          const r2 = concurrentDb
            .query("SELECT capabilities_json FROM channel_accounts WHERE id = ?")
            .get(waBraces.id) as { capabilities_json: string };
          wa1Caps = r1.capabilities_json;
          wa2Caps = r2.capabilities_json;
          if (wa1Caps !== "" && wa1Caps !== "{}" && wa2Caps !== "" && wa2Caps !== "{}") {
            break;
          }
          await Bun.sleep(50);
        }

        // Verify both WA accounts were patched with valid non-empty JSON capabilities
        expect(wa1Caps).not.toBe("");
        expect(wa1Caps).not.toBe("{}");
        expect(wa2Caps).not.toBe("");
        expect(wa2Caps).not.toBe("{}");
        const parsed1 = JSON.parse(wa1Caps) as Record<string, unknown>;
        const parsed2 = JSON.parse(wa2Caps) as Record<string, unknown>;
        expect(Object.keys(parsed1).length).toBeGreaterThan(0);
        expect(Object.keys(parsed2).length).toBeGreaterThan(0);

        // Non-WhatsApp account MUST remain untouched
        const zaloRow = concurrentDb
          .query("SELECT capabilities_json FROM channel_accounts WHERE id = ?")
          .get(zaloBraces.id) as { capabilities_json: string };
        expect(zaloRow.capabilities_json).toBe("{}");

        // WAL mode active and exact 58 tables preserved (0 extra tables)
        const jm = concurrentDb.query("PRAGMA journal_mode").get() as { journal_mode: string };
        expect(jm.journal_mode.toLowerCase()).toBe("wal");
        expect(listUserTables(concurrentDb)).toEqual(tablesBefore);

        // Concurrent connection can still write cleanly while worker is alive
        concurrentDb.exec("BEGIN IMMEDIATE;");
        concurrentDb
          .query(
            `INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES ('Post-Boot Lead', 'WAL Co', 'New', 2000000, ?, 'ops', 'wal2@test.vn', '+84909997777', 'VND')`,
          )
          .run(now);
        concurrentDb.exec("COMMIT;");

        const { reply: ping2 } = await w.rpc("ping", undefined, { id: "b8-ping-2" });
        expect(ping2).toEqual({ id: "b8-ping-2", ok: "pong" });
      } finally {
        concurrentDb.close();
      }

      expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
    },
  );
});

// ===========================================================================
// 4. 5 WhatsApp Ops & Protocol/Domain Error Boundaries (-100..-109, -300..-327)
// ===========================================================================

describe("4. 5 WhatsApp ops & protocol/domain error boundaries (-100..-109, -300..-327)", () => {
  liveTest("handles invalid JSON (-100), bad id (-107), unknown op (-104), and oversized line (-100) without crashing", async () => {
    const dataDir = makeTempDir("rsv4-wa-proto-err-");
    initFullCrmDb(join(dataDir, "rustsale.db")).close();

    const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);

    // Malformed JSON / non-object requests -> -100 with id: null
    for (const badLine of ["{not-json", "nope", "[1,2,3]", "42"]) {
      await w.sendRaw(`${badLine}\n`);
      const r = await w.waitForReply((m) => m.id === null, 5_000, `malformed ${badLine}`);
      expect(getErrCode(r)).toBe(ERR.INVALID_REQUEST);
    }

    // Missing/non-string op or non-object args -> -100 preserving id
    await w.sendRaw('{"id":101}\n');
    expect(getErrCode(await w.waitForReply((m) => m.id === 101))).toBe(ERR.INVALID_REQUEST);

    await w.sendRaw('{"id":102,"op":123}\n');
    expect(getErrCode(await w.waitForReply((m) => m.id === 102))).toBe(ERR.INVALID_REQUEST);

    await w.sendRaw('{"id":103,"op":"ping","args":null}\n');
    expect(getErrCode(await w.waitForReply((m) => m.id === 103))).toBe(ERR.INVALID_REQUEST);

    await w.sendRaw('{"id":104,"op":"ping","args":[1]}\n');
    expect(getErrCode(await w.waitForReply((m) => m.id === 104))).toBe(ERR.INVALID_REQUEST);

    // Bad id types / >128B id -> -107 with id: null
    const longId = "a".repeat(129);
    for (const badIdLine of [
      '{"id":true,"op":"ping"}',
      '{"id":[1],"op":"ping"}',
      '{"id":{"a":1},"op":"ping"}',
      `{"id":"${longId}","op":"ping"}`,
    ]) {
      await w.sendRaw(`${badIdLine}\n`);
      const r = await w.waitForReply((m) => m.id === null, 5_000, `bad-id ${badIdLine.slice(0, 32)}`);
      expect(getErrCode(r)).toBe(ERR.BAD_ID);
    }

    // Unknown op -> -104 (unsupported op / method not found)
    const { reply: unknown } = await w.rpc("no.such.whatsapp.op", {}, { id: 105 });
    expect(getErrCode(unknown)).toBe(ERR.UNSUPPORTED_OP);

    // Line over MAX_PARSE_BYTES (524,288 B) -> -100 (or -106 if line buffer caps earlier) with id: null
    const oversized = `{"id":106,"op":"ping","args":{"pad":"${"x".repeat(MAX_PARSE_BYTES + 256)}"}}\n`;
    await w.sendRaw(oversized);
    const overReply = await w.waitForReply((m) => m.id === null, 5_000, "oversized parse line");
    expect([ERR.INVALID_REQUEST, ERR.LINE_TOO_LONG]).toContain(getErrCode(overReply));

    // Worker must still be healthy and responsive after all boundary errors
    const { reply: alive } = await w.rpc("ping", undefined, { id: "still-alive" });
    expect(alive).toEqual({ id: "still-alive", ok: "pong" });

    expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
  });

  liveTest("validates all 5 WhatsApp ops args (-100), whatsappQrImage raw contract, cancelWhatsappQr cleanup, disconnectWhatsappAccount DB+file mutation, and startWhatsappCampaign error handling", async () => {
    const fx = seedLegacyWhatsappFixture({
      userVersion: 2,
      accountKey: "wa_84905556666",
      ensureSidecars: true,
    });
    const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", fx.dataDir]);

    // --- 4a. conversationNetwork.whatsappQrImage (Read/Fast, raw only, <= 2331 B) ---
    const sampleQr = "2@AbCdEfGhIjKlMnOpQrStUvWxYz+/=,1234567890";
    const qr1 = await w.rpc("conversationNetwork.whatsappQrImage", { qr_raw: sampleQr });
    expect(qr1.reply.err).toBeUndefined();
    expect(qr1.reply.ok).toEqual({ qr_code: sampleQr, format: "raw" });
    expect(JSON.stringify(qr1.reply)).not.toContain("data:image/png;base64,");

    // Exact 2331 B cap via camelCase alias `qrRaw`, plus `qr_code` and `qrCode` aliases
    const maxQr = "q".repeat(MAX_QR_BYTES);
    const qrMax = await w.rpc("conversationNetwork.whatsappQrImage", { qrRaw: maxQr });
    expect(qrMax.reply.ok).toEqual({ qr_code: maxQr, format: "raw" });

    const qrAlias1 = await w.rpc("conversationNetwork.whatsappQrImage", { qr_code: sampleQr });
    expect(qrAlias1.reply.ok).toEqual({ qr_code: sampleQr, format: "raw" });

    const qrAlias2 = await w.rpc("conversationNetwork.whatsappQrImage", { qrCode: sampleQr });
    expect(qrAlias2.reply.ok).toEqual({ qr_code: sampleQr, format: "raw" });

    // Invalid whatsappQrImage args -> -100
    for (const badArgs of [
      {},
      { qr_raw: "" },
      { qrRaw: "   \t\n" },
      { qr_raw: "x".repeat(MAX_QR_BYTES + 1) },
      { qr_raw: "ok", extra: 1 },
    ]) {
      const r = await w.rpc("conversationNetwork.whatsappQrImage", badArgs);
      expect(getErrCode(r.reply)).toBe(ERR.INVALID_REQUEST);
    }

    // --- 4b. conversationNetwork.startWhatsappQr & cancelWhatsappQr validation (-100) ---
    for (const op of [
      "conversationNetwork.startWhatsappQr",
      "conversationNetwork.cancelWhatsappQr",
    ]) {
      for (const badArgs of [
        {},
        { attempt_id: "   " },
        { attempt_id: "../escape" },
        { attempt_id: "a/b" },
        { attemptId: "..\\win" },
        { attempt_id: "bad\nline" },
        { attempt_id: "a".repeat(MAX_ATTEMPT_ID_BYTES + 1) },
        { attempt_id: "valid-id", extra: true },
      ]) {
        const r = await w.rpc(op, badArgs);
        expect(getErrCode(r.reply)).toBe(ERR.INVALID_REQUEST);
      }
    }

    // cancelWhatsappQr is idempotent on non-existent attempt AND cleans temp_<attempt>.db (+wal/shm)
    const cancelNone = await w.rpc("conversationNetwork.cancelWhatsappQr", {
      attemptId: "non-existent-attempt-1",
    });
    expect(cancelNone.reply.err).toBeUndefined();
    expect(cancelNone.reply.ok).toBeNull();

    const tempAttemptId = "attempt-cleanup-42";
    const tempDb = join(fx.sessionsDir, `temp_${tempAttemptId}.db`);
    const { walPath: tempWal, shmPath: tempShm } = createFakeSessionDb(tempDb, 2, true);
    expect(existsSync(tempDb)).toBe(true);
    expect(existsSync(tempWal)).toBe(true);
    expect(existsSync(tempShm)).toBe(true);

    const cancelTemp = await w.rpc("conversationNetwork.cancelWhatsappQr", {
      attempt_id: tempAttemptId,
    });
    expect(cancelTemp.reply.err).toBeUndefined();
    expect(cancelTemp.reply.ok).toBeNull();
    expect(existsSync(tempDb)).toBe(false);
    expect(existsSync(tempWal)).toBe(false);
    expect(existsSync(tempShm)).toBe(false);

    // --- 4c. conversationNetwork.disconnectWhatsappAccount ---
    for (const badArgs of [
      {},
      { channel_account_id: 0 },
      { channelAccountId: -5 },
      { channel_account_id: 1, extra: true },
    ]) {
      const r = await w.rpc("conversationNetwork.disconnectWhatsappAccount", badArgs);
      expect(getErrCode(r.reply)).toBe(ERR.INVALID_REQUEST);
    }

    expect(existsSync(fx.sessionDbPath)).toBe(true);
    const disc = await w.rpc("conversationNetwork.disconnectWhatsappAccount", {
      channel_account_id: fx.accountId,
    });
    expect(disc.reply.err).toBeUndefined();
    expect(disc.reply.ok).toBeNull();

    // Verify DB state: enabled=0, connection_status='disconnected', whatsapp_sessions.is_valid=0
    const db = openSqlite(fx.dbPath);
    try {
      const acc = db
        .query("SELECT enabled, connection_status FROM channel_accounts WHERE id = ?")
        .get(fx.accountId) as { enabled: number; connection_status: string };
      expect(acc.enabled).toBe(0);
      expect(acc.connection_status).toBe("disconnected");

      const sess = db
        .query("SELECT is_valid FROM whatsapp_sessions WHERE channel_account_id = ?")
        .get(fx.accountId) as { is_valid: number };
      expect(sess.is_valid).toBe(0);

      // Session DB + sidecars must be deleted on disconnect
      expect(existsSync(fx.sessionDbPath)).toBe(false);
      expect(existsSync(fx.sessionWalPath)).toBe(false);
      expect(existsSync(fx.sessionShmPath)).toBe(false);

      // Seed a draft campaign with empty assigned_account_ids_json (must be rejected)
      db.query(
        `INSERT INTO whatsapp_outreach_campaigns (
           id, name, status, assigned_account_ids_json, created_at, updated_at
         ) VALUES (501, 'Empty Accounts Campaign', 'draft', '[]', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z')`,
      ).run();
    } finally {
      db.close();
    }

    // --- 4d. campaigns.startWhatsappCampaign ---
    for (const badArgs of [
      {},
      { campaign_id: 0 },
      { campaignId: -7 },
      { campaign_id: 1, extra: true },
    ]) {
      const r = await w.rpc("campaigns.startWhatsappCampaign", badArgs);
      expect(getErrCode(r.reply)).toBe(ERR.INVALID_REQUEST);
    }

    // Missing campaign -> structured error (v3 domain string or coded -312/-311), never crash
    const missingCamp = await w.rpc("campaigns.startWhatsappCampaign", { campaignId: 999_999 });
    expect(missingCamp.reply.ok).toBeUndefined();
    expect(missingCamp.reply.err).toBeDefined();
    if (typeof missingCamp.reply.err === "object") {
      expect([ERR.NOT_FOUND, ERR.INVALID_REQUEST_DOMAIN]).toContain(missingCamp.reply.err.code);
    } else {
      expect(typeof missingCamp.reply.err).toBe("string");
      expect(missingCamp.reply.err.length).toBeGreaterThan(0);
    }

    // Campaign with no assigned accounts (`[]`) -> structured error (domain string or -301/-311), never crash
    const emptyAccCamp = await w.rpc("campaigns.startWhatsappCampaign", { campaign_id: 501 });
    expect(emptyAccCamp.reply.ok).toBeUndefined();
    expect(emptyAccCamp.reply.err).toBeDefined();
    if (typeof emptyAccCamp.reply.err === "object") {
      expect([ERR.ACCOUNT_DISCONNECTED, ERR.INVALID_REQUEST_DOMAIN]).toContain(
        emptyAccCamp.reply.err.code,
      );
    } else {
      expect(typeof emptyAccCamp.reply.err).toBe("string");
      expect(emptyAccCamp.reply.err.length).toBeGreaterThan(0);
    }

    const { reply: stillUp } = await w.rpc("ping", undefined, { id: "ops-alive" });
    expect(stillUp).toEqual({ id: "ops-alive", ok: "pong" });
    expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
  });

  liveTest(
    "sendMessage / sendBatch / startDirect with disconnected account or missing args return standard error codes without crashing",
    async () => {
      const fx = seedLegacyWhatsappFixture({
        userVersion: 2,
        accountKey: "wa_84907778888",
        connectionStatus: "disconnected",
        enabled: 1,
        ensureSidecars: false,
      });

      const w = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", fx.dataDir]);

      // Probe 1: missing required parameters
      const smMissing = await w.rpc("conversationActions.sendMessage", {});
      const sbMissing = await w.rpc("conversationActions.sendBatch", {});
      const sdMissing = await w.rpc("conversationNetwork.startDirect", {});

      // Probe 2: valid shape targeting a disconnected WhatsApp account
      const smDisc = await w.rpc("conversationActions.sendMessage", {
        conversationId: fx.conversationId,
        channelAccountId: fx.accountId,
        text: "Should fail because account is disconnected",
      });
      const sbDisc = await w.rpc("conversationActions.sendBatch", {
        conversationId: fx.conversationId,
        clientBatchId: "batch-disc-1",
        parts: [{ type: "text", text: "Should fail disconnected" }],
      });
      const sdDisc = await w.rpc("conversationNetwork.startDirect", {
        channelAccountId: fx.accountId,
        phoneOrExternalId: "84908887777",
        initialMessage: "Should fail disconnected",
      });

      // Under Gate 0 B6, rsale-wa-worker owns the 5 WA ops while rsale-media-worker owns
      // outbox queueing (`sendMessage`/`sendBatch`/`startDirect`).
      // Therefore either:
      //  - All 3 ops are intentionally unregistered on wa-worker -> every call MUST return -104, OR
      //  - The worker implements them directly -> missing args MUST return -100/-311 and
      //    disconnected account MUST return -301 (`account_disconnected`).
      // In neither case may any call return `ok`, `-109`, or crash the worker.
      const missingCodes = [
        getErrCode(smMissing.reply),
        getErrCode(sbMissing.reply),
        getErrCode(sdMissing.reply),
      ];
      const discCodes = [
        getErrCode(smDisc.reply),
        getErrCode(sbDisc.reply),
        getErrCode(sdDisc.reply),
      ];

      const allUnsupported =
        missingCodes.every((c) => c === ERR.UNSUPPORTED_OP) &&
        discCodes.every((c) => c === ERR.UNSUPPORTED_OP);

      if (!allUnsupported) {
        for (const c of missingCodes) {
          expect([ERR.INVALID_REQUEST, ERR.INVALID_REQUEST_DOMAIN]).toContain(c);
        }
        for (const c of discCodes) {
          expect(c).toBe(ERR.ACCOUNT_DISCONNECTED);
        }
      }

      // Worker must remain alive and responsive
      const { reply: pong } = await w.rpc("ping", undefined, { id: "outbox-boundary-alive" });
      expect(pong).toEqual({ id: "outbox-boundary-alive", ok: "pong" });
      expect(await w.closeStdinAndWait()).toBe(EXIT.OK);
    },
  );
});

// ===========================================================================
// 5. Exclusive Lockfile (`engine.lock`) & Exit Codes (0, 64, 74, 75, 78)
// ===========================================================================

describe("5. Exclusive lockfile & exit codes (0, 64, 74, 75, 78)", () => {
  liveTest("CLI usage errors exit 64 (missing --data-dir, unknown flag, relative path, missing value)", async () => {
    const baseEnv = cleanEnvWithoutDataDir();

    const rMissing = await runOneShot(resolvedWorkerBin, [], baseEnv);
    expect(rMissing.exitCode).toBe(EXIT.USAGE);

    const rUnknown = await runOneShot(resolvedWorkerBin, ["--unknown-flag"], baseEnv);
    expect(rUnknown.exitCode).toBe(EXIT.USAGE);

    const rRelative = await runOneShot(resolvedWorkerBin, ["--data-dir", "relative/data-dir"], baseEnv);
    expect(rRelative.exitCode).toBe(EXIT.USAGE);

    const rNoVal = await runOneShot(resolvedWorkerBin, ["--data-dir"], baseEnv);
    expect(rNoVal.exitCode).toBe(EXIT.USAGE);
  });

  liveTest("exclusive engine.lock contention exits 75 and releases cleanly on exit 0", async () => {
    const dataDir = makeTempDir("rsv4-wa-lock-");
    initFullCrmDb(join(dataDir, "rustsale.db")).close();

    // Process 1 acquires lock and serves ping
    const w1 = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);
    const { reply: pong1 } = await w1.rpc("ping", undefined, { id: "lock-1" });
    expect(pong1).toEqual({ id: "lock-1", ok: "pong" });

    // Lockfile exists with owner-only permissions (no group/other access)
    const lockPath = join(dataDir, "engine.lock");
    expect(existsSync(lockPath)).toBe(true);
    expect(statSync(lockPath).mode & 0o077).toBe(0);

    // Process 2 targeting the same dataDir MUST exit 75 (LOCK_BUSY) immediately
    const contender = await runOneShot(resolvedWorkerBin, ["--data-dir", dataDir]);
    expect(contender.exitCode).toBe(EXIT.LOCK_BUSY);

    // Process 1 closes stdin cleanly -> exit 0 releases the exclusive lock
    expect(await w1.closeStdinAndWait()).toBe(EXIT.OK);

    // Process 3 can now acquire the same dataDir cleanly
    const w3 = new WaWorkerClient(resolvedWorkerBin, ["--data-dir", dataDir]);
    const { reply: pong3 } = await w3.rpc("ping", undefined, { id: "lock-3" });
    expect(pong3).toEqual({ id: "lock-3", ok: "pong" });
    expect(await w3.closeStdinAndWait()).toBe(EXIT.OK);
  });

  liveTest("unusable data dir exits 78 (non-existent dir, file instead of dir, parent '..' traversal, legacy com.rustsale.crm)", async () => {
    const parent = makeTempDir("rsv4-wa-cfg-");

    // Non-existent directory -> 78
    const rMissingDir = await runOneShot(resolvedWorkerBin, [
      "--data-dir",
      join(parent, "does-not-exist"),
    ]);
    expect(rMissingDir.exitCode).toBe(EXIT.CONFIG);

    // Regular file passed as --data-dir -> 78
    const filePath = join(parent, "not-a-directory");
    writeFileSync(filePath, "plain file", { mode: 0o600 });
    const rFile = await runOneShot(resolvedWorkerBin, ["--data-dir", filePath]);
    expect(rFile.exitCode).toBe(EXIT.CONFIG);

    // Directory containing literal `..` traversal (avoid path.join normalizing it away) -> 78 or 64
    const realSub = join(parent, "sub");
    mkdirSync(realSub, { mode: 0o700 });
    const dotdotPath = `${realSub}/../sub`;
    const rDotDot = await runOneShot(resolvedWorkerBin, ["--data-dir", dotdotPath]);
    expect([EXIT.CONFIG, EXIT.USAGE]).toContain(rDotDot.exitCode);

    // Legacy v2/v3 data folder `com.rustsale.crm` -> 78
    const legacyDir = join(parent, "com.rustsale.crm");
    mkdirSync(legacyDir, { mode: 0o700 });
    const rLegacy = await runOneShot(resolvedWorkerBin, ["--data-dir", legacyDir]);
    expect(rLegacy.exitCode).toBe(EXIT.CONFIG);
  });

  liveTest("I/O failure acquiring lockfile (engine.lock is a directory / unwritable dir) exits 74 or 78", async () => {
    // Placing a directory at `<dataDir>/engine.lock` triggers EISDIR on open() even under root
    const dirWithDirLock = makeTempDir("rsv4-wa-io-eisdir-");
    mkdirSync(join(dirWithDirLock, "engine.lock"), { mode: 0o700 });
    const rEisdir = await runOneShot(resolvedWorkerBin, ["--data-dir", dirWithDirLock]);
    expect(rEisdir.exitCode).toBe(EXIT.IO);

    // Non-root read-only data directory cannot create lockfile -> 74 (IO) or 78 (CONFIG)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const roDir = makeTempDir("rsv4-wa-io-ro-");
      trackModeRestore(roDir, 0o700);
      chmodSync(roDir, 0o500);
      const rRo = await runOneShot(resolvedWorkerBin, ["--data-dir", roDir]);
      expect([EXIT.IO, EXIT.CONFIG]).toContain(rRo.exitCode);
    }
  });
});
