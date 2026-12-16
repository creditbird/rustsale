/**
 * RS #385 (M4a + M4b): End-to-End Integration Test Suite for `rustsale-daemon` + `rustsale-wa-worker`.
 *
 * Verifies:
 *  1. Starting `rustsale-daemon` with `--wa-worker-bin <bin>` routes `target: "wa"` AND backward-compat
 *     alias `target: "engine"` to `rustsale-wa-worker` (`ping`, `engine.info`, `whatsappQrImage`).
 *  2. Starting `rustsale-daemon` with `RUSTSALE_WA_WORKER_BIN` env override (taking precedence over
 *     `RUSTSALE_ENGINE_BIN`) routes both `target: "wa"` and `target: "engine"` to `rustsale-wa-worker`.
 *  3. Gate 0 B1 legacy v1 `session_<account_key>.db` migration on `rustsale-wa-worker` boot emits
 *     `conversation-invalidated`, which `rustsale-daemon` collects into its `daemon.events` ring buffer
 *     and serves via `prefix` and `since_seq` filters.
 *  4. `media.info` routes directly to slot 6 (`rustsale-media-worker`) without spawning or falling
 *     through to `rustsale-wa-worker`.
 *
 * Binary resolution:
 *  - `RUSTSALE_DAEMON_BIN` / `RUSTSALE_WA_WORKER_BIN` (and optional `RUSTSALE_WORKER_BIN`,
 *    `RUSTSALE_MEDIA_WORKER_BIN`) from environment; or auto-built when both
 *    `scripts/v4/build-rul-daemon.sh` and `scripts/v4/build-rul-wa-worker.sh` are present.
 *  - When `rustsale-wa-worker` is not available on an isolated branch, offline self-checks run and
 *    live integration tests skip cleanly so `bun test` exits `0`.
 *
 * All temporary data lives under `/tmp` and is removed in `afterEach`/`afterAll`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const DAEMON_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-daemon.sh");
const WA_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-wa-worker.sh");
const WORKER_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const MEDIA_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-media-worker.sh");
const LEGACY_SCHEMA_SQL = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const EXPECTED_WA_WORKER_NAME = "rustsale-wa-worker";
const EXPECTED_MEDIA_WORKER_NAME = "rustsale-media-worker";
const GATE0_B1_LAST_ERROR =
  "Cần quét lại mã QR 1 lần sau khi nâng cấp hệ thống (toàn bộ tin nhắn & khách hàng được giữ nguyên).";

const ENV_DAEMON_BIN = (process.env.RUSTSALE_DAEMON_BIN ?? "").trim();
const ENV_WA_WORKER_BIN = (process.env.RUSTSALE_WA_WORKER_BIN ?? "").trim();
const ENV_WORKER_BIN = (process.env.RUSTSALE_WORKER_BIN ?? "").trim();
const ENV_MEDIA_WORKER_BIN = (process.env.RUSTSALE_MEDIA_WORKER_BIN ?? "").trim();

const HAS_DAEMON_SOURCE = ENV_DAEMON_BIN.length > 0 || existsSync(DAEMON_BUILD_SCRIPT);
const HAS_WA_SOURCE = ENV_WA_WORKER_BIN.length > 0 || existsSync(WA_BUILD_SCRIPT);
const HAS_INTEGRATION_TARGETS = HAS_DAEMON_SOURCE && HAS_WA_SOURCE;

const LIVE_TEST_TIMEOUT_MS = 20_000;

function liveTest(name: string, fn: () => Promise<void> | void, timeoutMs = LIVE_TEST_TIMEOUT_MS) {
  if (HAS_INTEGRATION_TARGETS) {
    test(name, fn, timeoutMs);
  } else {
    test.skip(name, fn);
  }
}

const TOK_FULL = "tok-wa-daemon-int-full-9901";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      k !== "RUSTSALE_DATA_DIR" &&
      k !== "RUSTSALE_ENGINE_BIN" &&
      k !== "RUSTSALE_WA_WORKER_BIN" &&
      k !== "RUSTSALE_ZALO_WEBHOOK_URL"
    ) {
      env[k] = v;
    }
  }
  return { ...env, ...extra };
}

// ---------------------------------------------------------------------------
// Temp workspace & daemon lifecycle tracking
// ---------------------------------------------------------------------------

interface DaemonHandle {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  baseUrl: string;
  dataDir: string;
  stderrPath: string;
  stop: () => Promise<void>;
}

const perTestTempDirs: string[] = [];
const activeDaemons: DaemonHandle[] = [];
let sharedBuildDir = "";
let daemonBin = "";
let waWorkerBin = "";
let rulWorkerBin = "";
let mediaWorkerBin = "";

function makeTempDir(prefix = "rsv4-wa-daemon-int-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  perTestTempDirs.push(dir);
  return dir;
}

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
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  for (const stmt of loadLegacySchemaStatements()) {
    db.exec(stmt);
  }
  return db;
}

interface SeededDaemonWorkspace {
  rootDir: string;
  dataDir: string;
  dbPath: string;
  clientsFile: string;
  accountId?: number;
  sessionDbPath?: string;
  sessionWalPath?: string;
  sessionShmPath?: string;
}

function seedDaemonWorkspace(opts: { withLegacyV1WaAccount?: boolean } = {}): SeededDaemonWorkspace {
  const rootDir = makeTempDir("rsv4-wa-dint-ws-");
  const dataDir = join(rootDir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const dbPath = join(dataDir, "rustsale.db");
  const db = initFullCrmDb(dbPath);

  const clientsFile = join(dataDir, "local-api-clients.json");
  writeFileSync(
    clientsFile,
    JSON.stringify([
      {
        name: "wa-int-admin",
        sha256: sha256Hex(TOK_FULL),
        scopes: ["inbox", "timeline", "read", "crm_write", "send"],
        disabled: false,
      },
    ]),
    { mode: 0o600 },
  );

  let accountId: number | undefined;
  let sessionDbPath: string | undefined;
  let sessionWalPath: string | undefined;
  let sessionShmPath: string | undefined;

  if (opts.withLegacyV1WaAccount) {
    const now = "2026-12-16T11:00:00Z";
    const accountKey = "wa_84909112233";
    const sessionFilename = `session_${accountKey}.db`;

    const acc = db
      .query(
        `INSERT INTO channel_accounts (
           channel, provider_account_key, display_name, enabled, connection_status,
           last_connected_at, last_error, capabilities_json, created_at, updated_at
         ) VALUES ('whatsapp', ?, 'WA Legacy Daemon Test', 1, 'connected', ?, NULL, '{}', ?, ?) RETURNING id`,
      )
      .get(accountKey, now, now, now) as { id: number };
    accountId = acc.id;

    db.query(
      `INSERT INTO whatsapp_sessions (
         channel_account_id, account_key, phone_number, lid, push_name,
         session_db_filename, is_valid, last_connected_at, last_error, created_at, updated_at
       ) VALUES (?, ?, '84909112233', '84909112233@lid', 'Daemon Legacy', ?, 1, ?, NULL, ?, ?)`,
    ).run(acc.id, accountKey, sessionFilename, now, now, now);

    const sessionsDir = join(dataDir, "whatsapp-sessions");
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    sessionDbPath = join(sessionsDir, sessionFilename);
    const sdb = new Database(sessionDbPath);
    sdb.exec("PRAGMA journal_mode = WAL;");
    sdb.exec("PRAGMA user_version = 1;");
    sdb.exec("CREATE TABLE IF NOT EXISTS device (id INTEGER PRIMARY KEY);");
    sdb.exec("INSERT INTO device (id) VALUES (1);");
    sdb.close();
    chmodSync(sessionDbPath, 0o600);

    sessionWalPath = `${sessionDbPath}-wal`;
    sessionShmPath = `${sessionDbPath}-shm`;
    if (!existsSync(sessionWalPath)) {
      writeFileSync(sessionWalPath, Buffer.from("DUMMY_WAL_V1"), { mode: 0o600 });
    }
    if (!existsSync(sessionShmPath)) {
      writeFileSync(sessionShmPath, Buffer.from("DUMMY_SHM_V1"), { mode: 0o600 });
    }
  }

  db.close();
  return {
    rootDir,
    dataDir,
    dbPath,
    clientsFile,
    accountId,
    sessionDbPath,
    sessionWalPath,
    sessionShmPath,
  };
}

function buildBinaryIfNeeded(
  envVal: string,
  optDefault: string | null,
  buildScript: string,
  expectedName: string,
): string {
  if (envVal.length > 0) {
    if (!existsSync(envVal)) {
      throw new Error(`Configured binary for ${expectedName} does not exist: ${envVal}`);
    }
    return envVal;
  }
  if (optDefault && existsSync(optDefault)) {
    return optDefault;
  }
  if (!existsSync(buildScript)) {
    throw new Error(`Cannot locate or build ${expectedName}: missing ${buildScript}`);
  }
  if (!sharedBuildDir) {
    sharedBuildDir = mkdtempSync(join(tmpdir(), "rsv4-wa-dint-bin-"));
  }
  const built = Bun.spawnSync(["bash", buildScript, sharedBuildDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (built.exitCode !== 0) {
    throw new Error(
      `${buildScript} failed (${built.exitCode}):\n${built.stdout.toString()}\n${built.stderr.toString()}`,
    );
  }
  const byName = join(sharedBuildDir, expectedName);
  if (existsSync(byName)) return byName;
  const fromStdout = built.stdout.toString().trim().split("\n").pop()?.trim() ?? "";
  if (fromStdout.length > 0 && existsSync(fromStdout)) return fromStdout;
  throw new Error(`Built ${expectedName} not found at ${byName}`);
}

async function startDaemon(opts: {
  dataDir: string;
  clientsFile: string;
  extraArgs?: string[];
  env?: Record<string, string>;
}): Promise<DaemonHandle> {
  const stderrPath = `${opts.dataDir}.stderr.log`;
  const argv = [
    daemonBin,
    "--data-dir",
    opts.dataDir,
    "--secret-store",
    "env",
    "--port",
    "0",
    "--worker-bin",
    rulWorkerBin,
    "--media-worker-bin",
    mediaWorkerBin,
    ...(opts.extraArgs ?? []),
  ];

  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: Bun.file(stderrPath),
    env: cleanEnv({
      RUSTSALE_LOCAL_API_CLIENTS_FILE: opts.clientsFile,
      ...(opts.env ?? {}),
    }),
  });

  let port = 0;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(stderrPath)) {
      const txt = readFileSync(stderrPath, "utf8");
      const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        port = Number(m[1]);
        break;
      }
    }
    if (proc.exitCode !== null) break;
    await Bun.sleep(40);
  }

  if (!port) {
    const log = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    throw new Error(`rustsale-daemon failed to bind port (exit=${proc.exitCode}). stderr:\n${log}`);
  }

  const handle: DaemonHandle = {
    proc,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    dataDir: opts.dataDir,
    stderrPath,
    stop: async () => {
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2_000)]);
        if (proc.exitCode === null) proc.kill("SIGKILL");
        await proc.exited.catch(() => {});
      } catch {
        // ignore
      }
    },
  };
  activeDaemons.push(handle);
  return handle;
}

async function postRpc(
  baseUrl: string,
  body: { target: string; op: string; args?: Record<string, unknown> },
  token = TOK_FULL,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/v1/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function extractEventPayload(ev: Record<string, unknown>): Record<string, unknown> {
  if (ev.data && typeof ev.data === "object") return ev.data as Record<string, unknown>;
  if (ev.payload && typeof ev.payload === "object") return ev.payload as Record<string, unknown>;
  return {};
}

// ---------------------------------------------------------------------------
// Setup & Cleanup
// ---------------------------------------------------------------------------

beforeAll(() => {
  if (!HAS_INTEGRATION_TARGETS) {
    console.info(
      `[wa_daemon_integration] Skipping live daemon+wa-worker tests: set RUSTSALE_DAEMON_BIN & RUSTSALE_WA_WORKER_BIN (or merge build scripts) to execute.`,
    );
    return;
  }

  daemonBin = buildBinaryIfNeeded(ENV_DAEMON_BIN, null, DAEMON_BUILD_SCRIPT, "rustsale-daemon");
  waWorkerBin = buildBinaryIfNeeded(
    ENV_WA_WORKER_BIN,
    null,
    WA_BUILD_SCRIPT,
    EXPECTED_WA_WORKER_NAME,
  );
  rulWorkerBin = buildBinaryIfNeeded(
    ENV_WORKER_BIN,
    "/opt/rustsale-v4/rustsale-rul-worker",
    WORKER_BUILD_SCRIPT,
    "rustsale-rul-worker",
  );
  mediaWorkerBin = buildBinaryIfNeeded(
    ENV_MEDIA_WORKER_BIN,
    "/opt/rustsale-v4/rustsale-media-worker",
    MEDIA_BUILD_SCRIPT,
    EXPECTED_MEDIA_WORKER_NAME,
  );
});

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop();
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
// 0. Offline Fixture Self-Checks (always runs)
// ===========================================================================

describe("wa_daemon_integration: offline workspace & legacy v1 fixture self-checks", () => {
  test("seeds 58-table rustsale.db, SHA-256 local-api-clients.json, and legacy v1 WA session DB in /tmp", () => {
    const ws = seedDaemonWorkspace({ withLegacyV1WaAccount: true });
    expect(existsSync(ws.dbPath)).toBe(true);
    expect(existsSync(ws.clientsFile)).toBe(true);
    expect(ws.sessionDbPath && existsSync(ws.sessionDbPath)).toBe(true);
    expect(ws.sessionWalPath && existsSync(ws.sessionWalPath)).toBe(true);
    expect(ws.sessionShmPath && existsSync(ws.sessionShmPath)).toBe(true);

    const db = new Database(ws.dbPath, { readonly: true });
    try {
      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all();
      expect(tables.length).toBe(58);
    } finally {
      db.close();
    }
  });
});

// ===========================================================================
// 1. CLI --wa-worker-bin: target='wa' & compat alias target='engine'
// ===========================================================================

describe("1. rustsale-daemon --wa-worker-bin: target='wa' and alias target='engine' routing", () => {
  liveTest("routes ping, engine.info, and whatsappQrImage to rustsale-wa-worker via both target='wa' and target='engine'", async () => {
    const ws = seedDaemonWorkspace();
    const daemon = await startDaemon({
      dataDir: ws.dataDir,
      clientsFile: ws.clientsFile,
      extraArgs: ["--wa-worker-bin", waWorkerBin],
    });

    // --- target: "wa" ---
    const waPing = await postRpc(daemon.baseUrl, { target: "wa", op: "ping", args: {} });
    expect(waPing.status).toBe(200);
    expect(waPing.json.ok).toBe(true);
    expect(waPing.json.result).toBe("pong");

    const waInfo = await postRpc(daemon.baseUrl, { target: "wa", op: "engine.info", args: {} });
    expect(waInfo.status).toBe(200);
    expect(waInfo.json.ok).toBe(true);
    expect(waInfo.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);
    expect(waInfo.json.result.protocol).toBe(1);

    const waQr = await postRpc(daemon.baseUrl, {
      target: "wa",
      op: "conversationNetwork.whatsappQrImage",
      args: { qr_raw: "2@DaemonTargetWaIntegration" },
    });
    expect(waQr.status).toBe(200);
    expect(waQr.json.ok).toBe(true);
    expect(waQr.json.result).toEqual({
      qr_code: "2@DaemonTargetWaIntegration",
      format: "raw",
    });

    // --- backward-compatible alias target: "engine" ---
    const engPing = await postRpc(daemon.baseUrl, { target: "engine", op: "ping", args: {} });
    expect(engPing.status).toBe(200);
    expect(engPing.json.ok).toBe(true);
    expect(engPing.json.result).toBe("pong");

    const engInfo = await postRpc(daemon.baseUrl, {
      target: "engine",
      op: "engine.info",
      args: {},
    });
    expect(engInfo.status).toBe(200);
    expect(engInfo.json.ok).toBe(true);
    expect(engInfo.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);
    expect(engInfo.json.result.protocol).toBe(1);

    const engQr = await postRpc(daemon.baseUrl, {
      target: "engine",
      op: "conversationNetwork.whatsappQrImage",
      args: { qrRaw: "2@DaemonTargetEngineCompat" },
    });
    expect(engQr.status).toBe(200);
    expect(engQr.json.ok).toBe(true);
    expect(engQr.json.result).toEqual({
      qr_code: "2@DaemonTargetEngineCompat",
      format: "raw",
    });

    // daemon.status reports live engine/wa child
    const st = await postRpc(daemon.baseUrl, { target: "daemon", op: "daemon.status", args: {} });
    expect(st.status).toBe(200);
    expect(st.json.result.engine_alive).toBe(true);
  });
});

// ===========================================================================
// 2. Env RUSTSALE_WA_WORKER_BIN override & precedence over RUSTSALE_ENGINE_BIN
// ===========================================================================

describe("2. rustsale-daemon RUSTSALE_WA_WORKER_BIN env override", () => {
  liveTest("spawns rustsale-wa-worker from RUSTSALE_WA_WORKER_BIN (taking precedence over RUSTSALE_ENGINE_BIN)", async () => {
    const ws = seedDaemonWorkspace();
    const daemon = await startDaemon({
      dataDir: ws.dataDir,
      clientsFile: ws.clientsFile,
      env: {
        RUSTSALE_WA_WORKER_BIN: waWorkerBin,
        RUSTSALE_ENGINE_BIN: "/nonexistent/should-not-be-used-rustsale-engine",
      },
    });

    const infoWa = await postRpc(daemon.baseUrl, { target: "wa", op: "engine.info", args: {} });
    expect(infoWa.status).toBe(200);
    expect(infoWa.json.ok).toBe(true);
    expect(infoWa.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);

    const infoEng = await postRpc(daemon.baseUrl, {
      target: "engine",
      op: "engine.info",
      args: {},
    });
    expect(infoEng.status).toBe(200);
    expect(infoEng.json.ok).toBe(true);
    expect(infoEng.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);

    const qr = await postRpc(daemon.baseUrl, {
      target: "wa",
      op: "conversationNetwork.whatsappQrImage",
      args: { qr_raw: "2@EnvWaWorkerBinOk" },
    });
    expect(qr.status).toBe(200);
    expect(qr.json.result).toEqual({
      qr_code: "2@EnvWaWorkerBinOk",
      format: "raw",
    });
  });
});

// ===========================================================================
// 3. Gate 0 B1 boot event drained into daemon.events ring buffer (prefix & since_seq)
// ===========================================================================

describe("3. Gate 0 B1 legacy v1 boot event collected in daemon.events", () => {
  liveTest("drains conversation-invalidated emitted by rustsale-wa-worker on legacy v1 migration and filters by prefix & since_seq", async () => {
    const ws = seedDaemonWorkspace({ withLegacyV1WaAccount: true });
    expect(existsSync(ws.sessionDbPath!)).toBe(true);

    const daemon = await startDaemon({
      dataDir: ws.dataDir,
      clientsFile: ws.clientsFile,
      extraArgs: ["--wa-worker-bin", waWorkerBin],
    });

    // Trigger lazy spawn of rustsale-wa-worker so Gate 0 B1 runs on startup
    const bootInfo = await postRpc(daemon.baseUrl, { target: "wa", op: "engine.info", args: {} });
    expect(bootInfo.status).toBe(200);
    expect(bootInfo.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);

    // Poll daemon.events with prefix="conversation-" until Gate 0 B1 event is visible
    let matchedEvent: Record<string, unknown> | null = null;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const evResp = await postRpc(daemon.baseUrl, {
        target: "daemon",
        op: "daemon.events",
        args: { since_seq: 0, prefix: "conversation-", limit: 50 },
      });
      expect(evResp.status).toBe(200);
      expect(evResp.json.ok).toBe(true);
      const events = (evResp.json.result.events ?? []) as Array<Record<string, unknown>>;
      const found = events.find((e) => {
        if (e.event !== "conversation-invalidated") return false;
        const payload = extractEventPayload(e);
        return payload.channel === "whatsapp" && payload.reason === "account_status";
      });
      if (found) {
        matchedEvent = found;
        break;
      }
      await Bun.sleep(60);
    }

    expect(matchedEvent).not.toBeNull();
    const evSeq = Number(matchedEvent!.seq);
    expect(Number.isInteger(evSeq) && evSeq > 0).toBe(true);
    const payload = extractEventPayload(matchedEvent!);
    expect(payload.channel).toBe("whatsapp");
    expect(payload.reason).toBe("account_status");

    // Prefix filter mismatch must exclude conversation-invalidated
    const nonMatching = await postRpc(daemon.baseUrl, {
      target: "daemon",
      op: "daemon.events",
      args: { since_seq: 0, prefix: "whatsapp-qr-", limit: 50 },
    });
    expect(nonMatching.status).toBe(200);
    const nonMatchEvents = (nonMatching.json.result.events ?? []) as Array<Record<string, unknown>>;
    expect(nonMatchEvents.some((e) => e.event === "conversation-invalidated")).toBe(false);

    // since_seq pagination must advance past matchedEvent.seq
    const afterSeq = await postRpc(daemon.baseUrl, {
      target: "daemon",
      op: "daemon.events",
      args: { since_seq: evSeq, prefix: "conversation-", limit: 50 },
    });
    expect(afterSeq.status).toBe(200);
    const afterEvents = (afterSeq.json.result.events ?? []) as Array<Record<string, unknown>>;
    expect(afterEvents.some((e) => Number(e.seq) <= evSeq)).toBe(false);

    // Confirm Gate 0 B1 file cleanup & DB mutation actually took effect
    expect(existsSync(ws.sessionDbPath!)).toBe(false);
    expect(existsSync(ws.sessionWalPath!)).toBe(false);
    expect(existsSync(ws.sessionShmPath!)).toBe(false);

    const db = new Database(ws.dbPath, { readonly: true });
    try {
      const acc = db
        .query("SELECT enabled, connection_status, last_error FROM channel_accounts WHERE id = ?")
        .get(ws.accountId!) as {
        enabled: number;
        connection_status: string;
        last_error: string | null;
      };
      expect(acc.enabled).toBe(1);
      expect(acc.connection_status).toBe("disconnected");
      expect(acc.last_error).toBe(GATE0_B1_LAST_ERROR);

      const sess = db
        .query("SELECT is_valid FROM whatsapp_sessions WHERE channel_account_id = ?")
        .get(ws.accountId!) as { is_valid: number };
      expect(sess.is_valid).toBe(0);
    } finally {
      db.close();
    }
  });
});

// ===========================================================================
// 4. media.info routes to slot 6 (rustsale-media-worker), NEVER rustsale-wa-worker
// ===========================================================================

describe("4. media.info routes to slot 6 (media-worker) and does not fall through to rustsale-wa-worker", () => {
  liveTest("routes media.info directly to rustsale-media-worker (slot 6) across targets, isolated from rustsale-wa-worker", async () => {
    const ws = seedDaemonWorkspace();
    const daemon = await startDaemon({
      dataDir: ws.dataDir,
      clientsFile: ws.clientsFile,
      extraArgs: ["--wa-worker-bin", waWorkerBin],
    });

    // Call media.info via target='media', target='engine', and target='wa':
    // all must route to slot 6 (rustsale-media-worker), NOT rustsale-wa-worker.
    for (const target of ["media", "engine", "wa"] as const) {
      const resp = await postRpc(daemon.baseUrl, { target, op: "media.info", args: {} });
      expect(resp.status).toBe(200);
      expect(resp.json.ok).toBe(true);
      expect(resp.json.result.name).toBe(EXPECTED_MEDIA_WORKER_NAME);
      expect(resp.json.result.name).not.toBe(EXPECTED_WA_WORKER_NAME);
      expect(resp.json.result.pureRul).toBe(true);
    }

    // Contrasting WA op on the same daemon reaches rustsale-wa-worker cleanly
    const waInfo = await postRpc(daemon.baseUrl, { target: "wa", op: "engine.info", args: {} });
    expect(waInfo.status).toBe(200);
    expect(waInfo.json.ok).toBe(true);
    expect(waInfo.json.result.name).toBe(EXPECTED_WA_WORKER_NAME);

    // Proof of strict slot-6 isolation: even when --wa-worker-bin is unavailable,
    // media.info still succeeds on slot 6 while WA ops fail.
    const wsIso = seedDaemonWorkspace();
    const isoDaemon = await startDaemon({
      dataDir: wsIso.dataDir,
      clientsFile: wsIso.clientsFile,
      extraArgs: ["--wa-worker-bin", "/nonexistent/unavailable-rustsale-wa-worker"],
    });

    const isoMedia = await postRpc(isoDaemon.baseUrl, {
      target: "media",
      op: "media.info",
      args: {},
    });
    expect(isoMedia.status).toBe(200);
    expect(isoMedia.json.ok).toBe(true);
    expect(isoMedia.json.result.name).toBe(EXPECTED_MEDIA_WORKER_NAME);

    const isoWa = await postRpc(isoDaemon.baseUrl, {
      target: "wa",
      op: "engine.info",
      args: {},
    });
    expect(isoWa.json.ok).not.toBe(true);
  });
});
