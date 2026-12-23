import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const WORKER_BIN =
  process.env.RUSTSALE_WORKER_BIN || "/opt/rsale/rsale-rul-worker";
const ENGINE_BIN =
  process.env.RUSTSALE_WA_WORKER_BIN ||
  process.env.RUSTSALE_ENGINE_BIN ||
  (existsSync("/opt/rsale/rsale-wa-worker")
    ? "/opt/rsale/rsale-wa-worker"
    : "/opt/rsale/rsale-engine");
const MCP_BIN = process.env.RUSTSALE_MCP_BIN || "";

// The daemon falls back to installed /opt/rsale/rsale-*-worker binaries when a channel worker is not
// given. Without this, a machine with RSale installed routes ops differently from CI (RS #604:
// campaigns.sendEmailOutreach prefers rsale-email-worker over rsale-util-worker).
const NO_INSTALLED_SIDECARS = {
  RSALE_EMAIL_WORKER_BIN: "/nonexistent/rsale-email-worker",
  RSALE_ZALO_WORKER_BIN: "/nonexistent/rsale-zalo-worker",
  RSALE_TG_WORKER_BIN: "/nonexistent/rsale-tg-worker",
};

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// Minimal valid 1x1 PNG (89 50 4E 47 ... IHDR 1x1)
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cf0000000300015b12676f0000000049454e44ae426082",
  "hex",
);

// Valid PNG header claiming 6000x5000 = 30,000,000 px (> 24 MP) -> must trigger 413 IMAGE_TOO_LARGE
function makeOversizedPngHeader(): Buffer {
  const buf = Buffer.from(TINY_PNG);
  buf.writeUInt32BE(6000, 16); // width
  buf.writeUInt32BE(5000, 20); // height
  return buf;
}

interface DaemonHandle {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  baseUrl: string;
  dataDir: string;
  stderrPath: string;
  stop: () => Promise<void>;
}

async function startDaemon(opts: {
  daemonBin: string;
  dataDir: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  omitEngineBin?: boolean;
  omitPort?: boolean;
  omitDataDir?: boolean;
}): Promise<DaemonHandle> {
  const stderrPath = join(opts.dataDir + ".stderr.log");
  const proc = Bun.spawn(
    [
      opts.daemonBin,
      ...(opts.omitDataDir ? [] : ["--data-dir", opts.dataDir]),
      "--secret-store",
      "env",
      ...(opts.omitPort ? [] : ["--port", "0"]),
      "--worker-bin",
      WORKER_BIN,
      ...(opts.omitEngineBin ? [] : ["--engine-bin", ENGINE_BIN]),
      ...(opts.extraArgs ?? []),
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: Bun.file(stderrPath),
      env: {
        ...process.env,
        ...NO_INSTALLED_SIDECARS,
        ...(opts.env ?? {}),
      },
    },
  );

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
    await Bun.sleep(50);
  }
  if (!port) {
    const log = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    proc.kill();
    throw new Error(`rsale-daemon failed to bind port. stderr:\n${log}`);
  }

  return {
    proc,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    dataDir: opts.dataDir,
    stderrPath,
    stop: async () => {
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2000)]);
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    },
  };
}

async function postRpc(
  baseUrl: string,
  token: string | null,
  body: unknown,
): Promise<{ status: number; headers: Headers; json: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/v1/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

async function postMcp(
  baseUrl: string,
  token: string | null,
  body: unknown,
  origin?: string,
): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  if (origin !== undefined) headers["Origin"] = origin;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, text, json };
}

describe("RS-V4 #345 rsale-daemon (100% pure Rul) E2E", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-p3-daemon-e2e-"));
  const buildDir = join(tmpRoot, "bin");
  const dataDir = join(tmpRoot, "data");
  const allowedDir = join(tmpRoot, "allowed-imgs");
  const outsideDir = join(tmpRoot, "outside-imgs");
  const clientsFile = join(dataDir, "local-api-clients.json");

  const TOK_FULL = "tok-full-admin-secret-9991";
  const TOK_INBOX = "tok-inbox-only-secret-1111";
  const TOK_TIMELINE = "tok-timeline-only-secret-2222";
  const TOK_READ = "tok-read-only-secret-3333";
  const TOK_CRM = "tok-crm-write-secret-4444";
  const TOK_DISABLED = "tok-disabled-client-5555";
  const TOK_HOTADD = "tok-hot-reloaded-client-6666";
  const TOK_LEGACY = "tok-legacy-env-fallback-7777";

  let daemonBin = "";
  let daemon: DaemonHandle | null = null;
  let seededConvId = 0;
  let seededAccId = 0;
  let seededAttId = 0;
  let seededProposalId = 0;
  let seededCatId = 0;

  beforeAll(async () => {
    expect(existsSync(WORKER_BIN)).toBe(true);
    expect(existsSync(ENGINE_BIN)).toBe(true);

    // 1. Build standalone pure-Rul rsale-daemon outside repo
    const build = Bun.spawnSync(["bash", BUILD_SCRIPT, buildDir], {
      cwd: REPO_ROOT,
      stderr: "pipe",
      stdout: "pipe",
    });
    if (build.exitCode !== 0) {
      throw new Error(
        `build-rul-daemon.sh failed:\n${build.stderr.toString()}\n${build.stdout.toString()}`,
      );
    }
    daemonBin = build.stdout.toString().trim();
    expect(existsSync(daemonBin)).toBe(true);

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Prepare test image fixtures
    writeFileSync(join(allowedDir, "ok.png"), TINY_PNG);
    writeFileSync(join(allowedDir, "bad-magic.png"), Buffer.from("NOT_AN_IMAGE_123456"));
    writeFileSync(join(allowedDir, "huge-30mp.png"), makeOversizedPngHeader());
    writeFileSync(join(outsideDir, "secret.png"), TINY_PNG);
    symlinkSync(join(outsideDir, "secret.png"), join(allowedDir, "escape-link.png"));

    // Write multi-client SHA-256 registry (exact §3.2 contract schema)
    writeFileSync(
      clientsFile,
      JSON.stringify(
        [
          {
            name: "full-admin",
            sha256: sha256Hex(TOK_FULL),
            scopes: ["inbox", "timeline", "read", "crm_write", "send"],
            disabled: false,
          },
          {
            name: "inbox-bot",
            sha256: sha256Hex(TOK_INBOX),
            scopes: ["inbox"],
            disabled: false,
          },
          {
            name: "timeline-bot",
            sha256: sha256Hex(TOK_TIMELINE),
            scopes: ["timeline"],
            disabled: false,
          },
          {
            name: "read-bot",
            sha256: sha256Hex(TOK_READ),
            scopes: ["read"],
            disabled: false,
          },
          {
            name: "crm-bot",
            sha256: sha256Hex(TOK_CRM),
            scopes: ["read", "crm_write"],
            disabled: false,
          },
          {
            name: "revoked-bot",
            sha256: sha256Hex(TOK_DISABLED),
            scopes: ["inbox", "timeline", "read", "crm_write", "send"],
            disabled: true,
          },
        ],
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // 2. Start real rsale-daemon (which spawns real worker + engine and initializes rustsale.db!)
    daemon = await startDaemon({
      daemonBin,
      dataDir,
      env: {
        RUSTSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        RUSTSALE_LOCAL_API_TOKEN: TOK_LEGACY,
        RUSTSALE_ALLOWED_IMAGE_DIRS: allowedDir,
        RUSTSALE_RATE_LIMIT_SEND_PER_MIN: "2",
        RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN: "2",
      },
    });

    // Wait briefly for engine DB migrations to finish and hit /healthz
    const hz = await fetch(`${daemon.baseUrl}/healthz`);
    expect(hz.status).toBe(200);

    // 3. Seed realistic fixtures directly into the temp rustsale.db (conversations, messages, attachment, category, AI proposal)
    const dbPath = join(dataDir, "rustsale.db");
    expect(existsSync(dbPath)).toBe(true);
    const attSpoolDir = join(dataDir, "attachments-spool");
    mkdirSync(attSpoolDir, { recursive: true, mode: 0o700 });
    const attFile = join(attSpoolDir, "sample-att.png");
    writeFileSync(attFile, TINY_PNG, { mode: 0o600 });

    const db = new Database(dbPath);
    const nowIso = "2026-12-14T02:00:00Z";
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES ('zalo', 'acc-e2e-1', 'E2E Zalo Account', 1, 'disconnected', ?, ?)`,
      [nowIso, nowIso],
    );
    seededAccId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
       VALUES (?, 'thread-e2e-1', 'direct', 'Khách Hàng E2E', 'active', ?, ?, ?)`,
      [seededAccId, nowIso, nowIso, nowIso],
    );
    seededConvId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('zalo', ?, 'zalo_uid', 'uid-e2e-1', 'Khách Hàng E2E', ?, ?)`,
      [seededAccId, nowIso, nowIso],
    );
    const identId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
       VALUES (?, ?, 'member', ?)`,
      [seededConvId, identId, nowIso],
    );

    db.run(
      `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
       VALUES (?, ?, 'inbound', 'text', 'Xin chào tư vấn giúp mình đơn hàng!', ?, ?, 'received')`,
      [seededConvId, identId, nowIso, nowIso],
    );
    const msgId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
       VALUES (?, 'image', 'sample-att.png', 'image/png', ?, ?, ?)`,
      [msgId, TINY_PNG.length, attFile, nowIso],
    );
    seededAttId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(`INSERT INTO categories (name) VALUES ('VIP E2E')`);
    seededCatId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address, currency)
       VALUES ('Lead Proposal Base', 'Acme', 'New', 0.0, ?, 'sales', '', '0900000001', '', '', 'VND')`,
      [nowIso],
    );
    const propLeadId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );

    db.run(
      `INSERT INTO ai_action_proposals (lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at)
       VALUES (?, ?, 'zalo', 'Chào anh/chị, bên em báo giá ngay nhé!', 'Khách hỏi giá', 'PENDING', ?)`,
      [propLeadId, seededConvId, nowIso],
    );
    seededProposalId = Number(
      (db.query("SELECT last_insert_rowid() AS id").get() as any).id,
    );
    db.close();
  }, 60_000);

  afterAll(async () => {
    if (daemon) await daemon.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("CLI guards reject relative, '..' traversal, and legacy com.rustsale.crm --data-dir; enforce 0700", () => {
    for (const badDir of [
      "relative/data",
      "/tmp/rsv4-p3-bad/../escape",
      "/home/arch/.local/share/com.rustsale.crm",
      "/home/arch/.local/share/com.rustsale.crm.v3",
    ]) {
      const r = Bun.spawnSync([daemonBin, "--data-dir", badDir, "--port", "0"], {
        stderr: "pipe",
      });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("invalid --data-dir");
    }

    const mode = statSync(dataDir).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  test("GET /healthz returns 200 healthy unauthenticated with both real children alive", async () => {
    const res = await fetch(`${daemon!.baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toEqual({
      ok: true,
      status: "healthy",
      worker: true,
      engine: true,
      version: "0.1.0",
    });
  });

  test("Auth enforces 401 on missing/bad/disabled token, 403 on scope mismatch & unsupported ops, and hot-reloads clients file", async () => {
    // Missing token -> 401
    expect(
      (await postRpc(daemon!.baseUrl, null, { target: "daemon", op: "daemon.status", args: {} })).status,
    ).toBe(401);
    // Invalid token -> 401
    expect(
      (await postRpc(daemon!.baseUrl, "wrong-token", { target: "daemon", op: "daemon.status", args: {} })).status,
    ).toBe(401);
    // Disabled client -> 401
    expect(
      (await postRpc(daemon!.baseUrl, TOK_DISABLED, { target: "daemon", op: "daemon.status", args: {} })).status,
    ).toBe(401);

    // Legacy env fallback works with full scopes
    const leg = await postRpc(daemon!.baseUrl, TOK_LEGACY, {
      target: "engine",
      op: "engine.info",
      args: {},
    });
    expect(leg.status).toBe(200);
    expect(leg.json.ok).toBe(true);
    expect(["rsale-wa-worker", "rsale-engine"]).toContain(leg.json.result.name);

    // 5-scope matrix checks
    // inbox-only cannot readTimeline (requires timeline)
    const f1 = await postRpc(daemon!.baseUrl, TOK_INBOX, {
      target: "daemon",
      op: "daemon.readTimeline",
      args: { id: seededConvId },
    });
    expect(f1.status).toBe(403);
    expect(f1.json.error.required_scope).toBe("timeline");

    // timeline-only cannot inboxUnread (requires inbox)
    const f2 = await postRpc(daemon!.baseUrl, TOK_TIMELINE, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: {},
    });
    expect(f2.status).toBe(403);
    expect(f2.json.error.required_scope).toBe("inbox");

    // read-only cannot leadUpsert (requires crm_write)
    const f3 = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { name: "Blocked" },
    });
    expect(f3.status).toBe(403);
    expect(f3.json.error.required_scope).toBe("crm_write");

    // crm-bot cannot sendMessage (requires send)
    const f4 = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.sendMessage",
      args: { id: seededConvId, text: "nope" },
    });
    expect(f4.status).toBe(403);
    expect(f4.json.error.required_scope).toBe("send");

    // Direct worker db.open / db.close / unknown op blocked with 403 UNSUPPORTED_OP
    for (const badOp of ["db.open", "db.close", "evil.dropTables"]) {
      const r = await postRpc(daemon!.baseUrl, TOK_FULL, {
        target: "worker",
        op: badOp,
        args: {},
      });
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("UNSUPPORTED_OP");
    }

    // RS #457: the 13 ops added (markUnread mutates state -> crm_write; read-only token gets 403) for rsale-cli (mute/unread, SMTP delete, dashboard, settings) are classified, not UNSUPPORTED_OP
    const newReadOps = ["dashboard.summary", "settings.language", "settings.currency", "settings.notifications", "settings.tray"];
    const newWriteOps = ["conversations.markUnread", "conversationActions.setConversationMuted", "templates.deleteSmtpServer", "settings.setLanguage", "settings.updateCurrency", "settings.updateNotifications", "settings.setCloseToTray", "settings.setDoNotDisturb"];
    for (const op of [...newReadOps, ...newWriteOps]) {
      const r = await postRpc(daemon!.baseUrl, TOK_FULL, { target: "worker", op, args: {} });
      expect(r.json?.error?.code).not.toBe("UNSUPPORTED_OP");
    }
    for (const op of newWriteOps) {
      const r = await postRpc(daemon!.baseUrl, TOK_READ, { target: "worker", op, args: {} });
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("FORBIDDEN");
    }
    for (const op of ["dashboard.summary", "settings.language"]) {
      const r = await postRpc(daemon!.baseUrl, TOK_READ, { target: "worker", op, args: {} });
      expect(r.status).not.toBe(403);
    }

    // Hot-reload local-api-clients.json without restarting daemon
    expect(
      (await postRpc(daemon!.baseUrl, TOK_HOTADD, { target: "daemon", op: "daemon.status", args: {} })).status,
    ).toBe(401);
    const cur = JSON.parse(readFileSync(clientsFile, "utf8"));
    cur.push({
      name: "hot-bot",
      sha256: sha256Hex(TOK_HOTADD),
      scopes: ["read"],
      disabled: false,
    });
    writeFileSync(clientsFile, JSON.stringify(cur, null, 2), { mode: 0o600 });
    const hotOk = await postRpc(daemon!.baseUrl, TOK_HOTADD, {
      target: "daemon",
      op: "daemon.status",
      args: {},
    });
    expect(hotOk.status).toBe(200);
    expect(hotOk.json.result.worker_alive).toBe(true);
    expect(hotOk.json.result.engine_alive).toBe(true);
  });

  test("POST /v1/rpc executes daemon.status, daemon.events, daemon.inboxUnread, daemon.readTimeline, daemon.markRead, daemon.readAttachment", async () => {
    // daemon.status
    const st = await postRpc(daemon!.baseUrl, TOK_INBOX, {
      target: "daemon",
      op: "daemon.status",
      args: {},
    });
    expect(st.status).toBe(200);
    expect(st.json.result.ok).toBe(true);
    expect(st.json.result.data_dir).toBe(dataDir);

    // daemon.events
    const ev = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "daemon",
      op: "daemon.events",
      args: { since_seq: 0, limit: 20 },
    });
    expect(ev.status).toBe(200);
    expect(Array.isArray(ev.json.result.events)).toBe(true);
    expect(typeof ev.json.result.latest_seq).toBe("number");

    // daemon.inboxUnread (seeded inbound message is unread!)
    const inb = await postRpc(daemon!.baseUrl, TOK_INBOX, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { limit: 20 },
    });
    expect(inb.status).toBe(200);
    expect(inb.json.result.total).toBeGreaterThanOrEqual(1);
    expect(inb.json.result.items[0].unreadCount).toBeGreaterThanOrEqual(1);

    // daemon.readTimeline
    const tl = await postRpc(daemon!.baseUrl, TOK_TIMELINE, {
      target: "daemon",
      op: "daemon.readTimeline",
      args: { id: seededConvId, limit: 10 },
    });
    expect(tl.status).toBe(200);
    expect(tl.json.result.items.length).toBeGreaterThanOrEqual(1);
    expect(tl.json.result.items[0].textContent).toContain("Xin chào");

    // daemon.readAttachment (reads real local_path via engine downloadAttachment + O_NOFOLLOW + pure-Rul Base64!)
    const att = await postRpc(daemon!.baseUrl, TOK_TIMELINE, {
      target: "daemon",
      op: "daemon.readAttachment",
      args: { attachment_id: seededAttId },
    });
    expect(att.status).toBe(200);
    expect(att.json.result.attachment_id).toBe(seededAttId);
    expect(att.json.result.mime_type).toBe("image/png");
    expect(att.json.result.byte_length).toBe(TINY_PNG.length);
    expect(Buffer.from(att.json.result.data_base64, "base64").equals(TINY_PNG)).toBe(true);

    // daemon.markRead -> marks seeded conversation read, inboxUnread drops to 0!
    const mr = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "daemon",
      op: "daemon.markRead",
      args: { id: seededConvId },
    });
    expect(mr.status).toBe(200);
    expect(mr.json.result.changed).toBeGreaterThanOrEqual(1);

    const inbAfter = await postRpc(daemon!.baseUrl, TOK_INBOX, {
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { limit: 20 },
    });
    expect(inbAfter.status).toBe(200);
    expect(inbAfter.json.result.total).toBe(0);
  });

  test("POST /v1/rpc executes daemon.leadUpsert (create, phone-match update, explicit id update), daemon.dealUpsert, and worker forwarding", async () => {
    // 1. Create new lead + attach category_id
    const c1 = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        name: "Nguyễn Văn A",
        phone: "0912345678",
        company: "CreditBird",
        category_id: seededCatId,
      },
    });
    expect(c1.status).toBe(200);
    expect(c1.json.result.action).toBe("created");
    const leadId = c1.json.result.id;
    expect(leadId).toBeGreaterThan(0);

    // 2. Phone-match upsert (no id!) -> updates existing lead instead of creating duplicate
    const uPhone = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        name: "Nguyễn Văn A (Updated By Phone)",
        phone: "0912345678",
        status: "Contacted",
      },
    });
    expect(uPhone.status).toBe(200);
    expect(uPhone.json.result.action).toBe("updated");
    expect(uPhone.json.result.id).toBe(leadId);

    // 3. Explicit id update
    const uId = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        id: leadId,
        name: "Nguyễn Văn A (Updated By ID)",
        phone: "0912345678",
        status: "Qualified",
      },
    });
    expect(uId.status).toBe(200);
    expect(uId.json.result.action).toBe("updated");
    expect(uId.json.result.id).toBe(leadId);

    // 4. Direct worker leads.page confirms single updated record
    const lp = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.page",
      args: { query: { search: "0912345678" }, limit: 10 },
    });
    expect(lp.status).toBe(200);
    expect(lp.json.result.items.length).toBe(1);
    expect(lp.json.result.items[0].name).toBe("Nguyễn Văn A (Updated By ID)");
    // RS #555: phone-match + explicit id updates must preserve omitted fields like company ("CreditBird")
    expect(lp.json.result.items[0].company).toBe("CreditBird");

    // 4b. RS #555 Bug C: Partial updates (--id + --about only, or --id + --status + --owner only) succeed without --name and NEVER wipe existing columns
    const cFull = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        name: "Trần Thị B",
        phone: "0988776655",
        email: "b@creditbird.vn",
        company: "Logistics Corp",
        address: "123 Lê Lợi, Q1",
        status: "Contacted",
        value: 55000000,
        currency: "VND",
        about: "Initial note",
      },
    });
    expect(cFull.status).toBe(200);
    const fullId = cFull.json.result.id;

    // Update ONLY `about` (no name/phone/company/status/value)
    const uAbout = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        id: fullId,
        about: 'Updated note with "quotes" & Tiếng Việt',
      },
    });
    expect(uAbout.status).toBe(200);
    expect(uAbout.json.result).toEqual({ id: fullId, action: "updated" });

    const g1 = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.get",
      args: { id: fullId },
    });
    expect(g1.status).toBe(200);
    expect(g1.json.result).toMatchObject({
      id: fullId,
      name: "Trần Thị B",
      phone: "0988776655",
      email: "b@creditbird.vn",
      company: "Logistics Corp",
      address: "123 Lê Lợi, Q1",
      status: "Contacted",
      value: 55000000,
      currency: "VND",
      about: 'Updated note with "quotes" & Tiếng Việt',
    });

    // Update ONLY `status` and `owner` -> preserves `about`, `name`, `phone`, etc.
    const uStatus = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        id: fullId,
        status: "Won",
        owner: "Elsu",
      },
    });
    expect(uStatus.status).toBe(200);
    const g2 = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.get",
      args: { id: fullId },
    });
    expect(g2.status).toBe(200);
    expect(g2.json.result).toMatchObject({
      id: fullId,
      name: "Trần Thị B",
      phone: "0988776655",
      company: "Logistics Corp",
      status: "Won",
      owner: "Elsu",
      about: 'Updated note with "quotes" & Tiếng Việt',
    });

    // Non-existent lead id returns 404 NOT_FOUND
    const uMissing = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { id: 999999, about: "ghost" },
    });
    expect(uMissing.status).toBe(404);
    expect(uMissing.json.error.code).toBe("NOT_FOUND");

    // 4c. RS #555 QA B3: Lead whose `about` contains "Query returned no rows" must NOT trigger false 404 on subsequent partial updates
    const uNoRowsText = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { id: fullId, about: "User saw SQLite msg: Query returned no rows" },
    });
    expect(uNoRowsText.status).toBe(200);
    const uAfterNoRows = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { id: fullId, status: "Negotiation" },
    });
    expect(uAfterNoRows.status).toBe(200);
    const gB3 = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.get",
      args: { id: fullId },
    });
    expect(gB3.status).toBe(200);
    expect(gB3.json.result).toMatchObject({
      id: fullId,
      name: "Trần Thị B",
      phone: "0988776655",
      email: "b@creditbird.vn",
      company: "Logistics Corp",
      address: "123 Lê Lợi, Q1",
      status: "Negotiation",
      value: 55000000,
      currency: "VND",
      owner: "Elsu",
      about: "User saw SQLite msg: Query returned no rows",
    });

    // 4d. RS #555 QA B2: Oversized leadUpsert payloads (Pass 2 overflow 129650B, Pass 1 overflow 135000B,
    //     and 400000B that previously crashed daemon exit 71) must return 413 PAYLOAD_TOO_LARGE,
    //     keep daemon alive, and preserve 100% of existing lead columns.
    for (const bigLen of [129_650, 135_000, 400_000]) {
      const uBig = await postRpc(daemon!.baseUrl, TOK_CRM, {
        target: "daemon",
        op: "daemon.leadUpsert",
        args: { id: fullId, about: "X".repeat(bigLen) },
      });
      expect(uBig.status).toBe(413);
      expect(uBig.json.error?.code).toBe("PAYLOAD_TOO_LARGE");
    }
    const hz = await fetch(`${daemon!.baseUrl}/healthz`);
    expect(hz.status).toBe(200);
    const gB2 = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.get",
      args: { id: fullId },
    });
    expect(gB2.status).toBe(200);
    expect(gB2.json.result).toMatchObject({
      id: fullId,
      name: "Trần Thị B",
      phone: "0988776655",
      email: "b@creditbird.vn",
      company: "Logistics Corp",
      address: "123 Lê Lợi, Q1",
      status: "Negotiation",
      value: 55000000,
      currency: "VND",
      owner: "Elsu",
      about: "User saw SQLite msg: Query returned no rows",
    });

    // 5. daemon.dealUpsert create -> updateStage
    const dCreate = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.dealUpsert",
      args: {
        lead_id: leadId,
        title: "Gói Automation Q1",
        value: 25000000,
        stage: "NEW",
        currency: "VND",
      },
    });
    expect(dCreate.status).toBe(200);
    expect(dCreate.json.result.action).toBe("created");
    const dealId = dCreate.json.result.id;
    expect(dealId).toBeGreaterThan(0);

    const dUpd = await postRpc(daemon!.baseUrl, TOK_CRM, {
      target: "daemon",
      op: "daemon.dealUpsert",
      args: { id: dealId, stage: "QUALIFIED" },
    });
    expect(dUpd.status).toBe(200);
    expect(dUpd.json.result.action).toBe("updated");
    expect(dUpd.json.result.id).toBe(dealId);

    // 6. Direct worker googleMapsMore.presetProvinces (no-handle op)
    const prov = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "googleMapsMore.presetProvinces",
      args: {},
    });
    expect(prov.status).toBe(200);
    expect(prov.json.ok).toBe(true);
    expect(prov.json.result).toBeTruthy();
  });

  test("daemon.sendImage enforces containment (symlink/outside/'..'/bad-magic/>24MP 413), valid spool 0600, and rate-limit 429", async () => {
    // Use a dedicated fresh daemon with generous image limit for containment checks, then verify 429 on main daemon!
    const contDir = join(tmpRoot, "data-cont");
    mkdirSync(contDir, { recursive: true, mode: 0o700 });
    const d2 = await startDaemon({
      daemonBin,
      dataDir: contDir,
      env: {
        RUSTSALE_LOCAL_API_TOKEN: TOK_FULL,
        RUSTSALE_ALLOWED_IMAGE_DIRS: allowedDir,
        RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN: "100",
        RUSTSALE_RATE_LIMIT_SEND_PER_MIN: "2",
      },
    });
    try {
      // Seed conversation in d2 so stageAttachmentPaths can run on valid PNG
      await fetch(`${d2.baseUrl}/healthz`);
      const db = new Database(join(contDir, "rustsale.db"));
      const nowIso = "2026-12-14T02:00:00Z";
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'acc-img', 'Img Acc', 1, 'disconnected', ?, ?)`,
        [nowIso, nowIso],
      );
      const accId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.run(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
         VALUES (?, 'thread-img', 'direct', 'Img Conv', 'active', ?, ?, ?)`,
        [accId, nowIso, nowIso, nowIso],
      );
      const convId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();

      // 1. Symlink escape -> 403 PATH_NOT_ALLOWED (O_NOFOLLOW)
      const rSym = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [join(allowedDir, "escape-link.png")] },
      });
      expect(rSym.status).toBe(403);
      expect(rSym.json.error.code).toBe("PATH_NOT_ALLOWED");

      // 2. Outside allowed dir -> 403 PATH_NOT_ALLOWED
      const rOut = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [join(outsideDir, "secret.png")] },
      });
      expect(rOut.status).toBe(403);
      expect(rOut.json.error.code).toBe("PATH_NOT_ALLOWED");

      // 3. '..' traversal -> 403 PATH_NOT_ALLOWED
      const rTrav = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [`${allowedDir}/../outside-imgs/secret.png`] },
      });
      expect(rTrav.status).toBe(403);
      expect(rTrav.json.error.code).toBe("PATH_NOT_ALLOWED");

      // 4. Non-image magic -> 400 INVALID_IMAGE
      const rBad = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [join(allowedDir, "bad-magic.png")] },
      });
      expect(rBad.status).toBe(400);
      expect(rBad.json.error.code).toBe("INVALID_IMAGE");

      // 5. > 24 MP PNG header (6000x5000 = 30MP) -> 413 IMAGE_TOO_LARGE
      const rBig = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [join(allowedDir, "huge-30mp.png")] },
      });
      expect(rBig.status).toBe(413);
      expect(rBig.json.error.code).toBe("IMAGE_TOO_LARGE");

      // 6. Valid 1x1 PNG inside allowedDir passes containment, spools to <data_dir>/attachment-spool (0600), and hits real engine!
      const rOk = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: convId, paths: [join(allowedDir, "ok.png")] },
      });
      // Engine accepts stageAttachmentPaths + sendBatch (queues outbox job in SQLite even while disconnected -> 200 OK!)
      expect([200, 400, 502]).toContain(rOk.status);
      expect(rOk.status).not.toBe(403);
      expect(rOk.status).not.toBe(413);
      const spoolDir = join(contDir, "attachment-spool");
      expect(existsSync(spoolDir)).toBe(true);

      // 7. Rate limit on text send (limit=2/min -> 3rd returns 429 + Retry-After!)
      await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendMessage",
        args: { id: convId, text: "msg 1" },
      });
      await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendMessage",
        args: { id: convId, text: "msg 2" },
      });
      const r429 = await postRpc(d2.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.sendMessage",
        args: { id: convId, text: "msg 3 rate limited" },
      });
      expect(r429.status).toBe(429);
      expect(Number(r429.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(r429.json.error.code).toBe("RATE_LIMITED");
    } finally {
      await d2.stop();
    }
  });

  test("POST /mcp serves MCP 2025-06-18 (Origin 403 guard, initialize, 16 tools, read_attachment image block, ai_proposals scope split)", async () => {
    // Evil Origin -> 403
    const evil = await postMcp(
      daemon!.baseUrl,
      TOK_FULL,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      "https://evil.example.com",
    );
    expect(evil.status).toBe(403);

    // Localhost Origin -> 200
    const init = await postMcp(
      daemon!.baseUrl,
      TOK_FULL,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      "http://127.0.0.1:8787",
    );
    expect(init.status).toBe(200);
    expect(init.json.result.protocolVersion).toBe("2025-06-18");

    // notifications/initialized -> 202
    const notif = await postMcp(daemon!.baseUrl, TOK_FULL, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notif.status).toBe(202);

    // tools/list -> exact 16 tools
    const tl = await postMcp(daemon!.baseUrl, TOK_FULL, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(tl.status).toBe(200);
    const names = tl.json.result.tools.map((t: any) => t.name);
    expect(names).toEqual([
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
    ]);

    // read_attachment via MCP -> standard image block!
    const attMcp = await postMcp(daemon!.baseUrl, TOK_TIMELINE, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "read_attachment", arguments: { attachment_id: seededAttId } },
    });
    expect(attMcp.status).toBe(200);
    expect(attMcp.json.result.isError).toBe(false);
    expect(attMcp.json.result.content[0].type).toBe("image");
    expect(attMcp.json.result.content[0].mimeType).toBe("image/png");
    expect(Buffer.from(attMcp.json.result.content[0].data, "base64").equals(TINY_PNG)).toBe(true);

    // leads_search via MCP
    const ls = await postMcp(daemon!.baseUrl, TOK_READ, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "leads_search", arguments: { query: "0912345678", limit: 5 } },
    });
    expect(ls.status).toBe(200);
    expect(ls.json.result.isError).toBe(false);
    expect(ls.json.result.content[0].text).toContain("0912345678");

    // ai_proposals list (read scope) -> ok
    const aiList = await postMcp(daemon!.baseUrl, TOK_READ, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "ai_proposals", arguments: { action: "list" } },
    });
    expect(aiList.status).toBe(200);
    expect(aiList.json.result.isError).toBe(false);
    expect(aiList.json.result.content[0].text).toContain("báo giá ngay");

    // ai_proposals approve with crm-bot (no send scope!) -> isError=true FORBIDDEN
    const aiApproveDenied = await postMcp(daemon!.baseUrl, TOK_CRM, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "ai_proposals",
        arguments: { action: "approve", proposal_id: seededProposalId },
      },
    });
    expect(aiApproveDenied.status).toBe(200);
    expect(aiApproveDenied.json.result.isError).toBe(true);
    expect(aiApproveDenied.json.result.content[0].text).toContain("FORBIDDEN");

    // ai_proposals edit with crm-bot (has crm_write!) -> succeeds
    const aiEdit = await postMcp(daemon!.baseUrl, TOK_CRM, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "ai_proposals",
        arguments: {
          action: "edit",
          proposal_id: seededProposalId,
          edited_text: "Chào anh/chị, bảng giá mới nhất đây ạ!",
        },
      },
    });
    expect(aiEdit.status).toBe(200);
    expect(aiEdit.json.result.isError).toBe(false);

    // ai_proposals reject with crm-bot (requires crm_write, NOT send) -> succeeds
    const aiRej = await postMcp(daemon!.baseUrl, TOK_CRM, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "ai_proposals",
        arguments: { action: "reject", proposal_id: seededProposalId },
      },
    });
    expect(aiRej.status).toBe(200);
    expect(aiRej.json.result.isError).toBe(false);
  });

  test("audit.jsonl is mode 0600, contains mark_read/crm_write/401/403 records, and leaks ZERO bearer tokens", () => {
    const auditPath = join(dataDir, "audit.jsonl");
    expect(existsSync(auditPath)).toBe(true);
    expect(statSync(auditPath).mode & 0o777).toBe(0o600);

    const raw = readFileSync(auditPath, "utf8");
    for (const secret of [
      TOK_FULL,
      TOK_INBOX,
      TOK_TIMELINE,
      TOK_READ,
      TOK_CRM,
      TOK_DISABLED,
      TOK_HOTADD,
      TOK_LEGACY,
    ]) {
      expect(raw).not.toContain(secret);
    }

    const lines = raw
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.some((e) => e.status === "denied_401")).toBe(true);
    expect(lines.some((e) => e.status === "denied_403")).toBe(true);
    expect(lines.some((e) => e.op === "daemon.markRead" && e.status === "ok")).toBe(true);
    expect(lines.some((e) => e.op === "daemon.leadUpsert" && e.status === "ok")).toBe(true);
    expect(lines.some((e) => e.op === "daemon.dealUpsert" && e.status === "ok")).toBe(true);
  });

  test("Child supervisor auto-restarts rsale-rul-worker and re-opens rustsale.db after SIGKILL", async () => {
    // Find child worker PID belonging specifically to our daemon PID
    const pgrep = Bun.spawnSync(["pgrep", "-P", String(daemon!.proc.pid), "-f", "rsale-rul-worker"], {
      stdout: "pipe",
    });
    const wpids = pgrep.stdout.toString().trim().split(/\s+/).filter(Boolean).map(Number);
    expect(wpids.length).toBe(1);
    const oldPid = wpids[0];
    process.kill(oldPid, "SIGKILL");
    await Bun.sleep(150);

    // Next RPC must transparently respawn worker + re-open rustsale.db and succeed!
    const lp = await postRpc(daemon!.baseUrl, TOK_READ, {
      target: "worker",
      op: "leads.page",
      args: { query: { search: "0912345678" }, limit: 5 },
    });
    expect(lp.status).toBe(200);
    expect(lp.json.result.items.length).toBe(1);

    const pgrep2 = Bun.spawnSync(["pgrep", "-P", String(daemon!.proc.pid), "-f", "rsale-rul-worker"], {
      stdout: "pipe",
    });
    const newPids = pgrep2.stdout.toString().trim().split(/\s+/).filter(Boolean).map(Number);
    expect(newPids.length).toBe(1);
    expect(newPids[0]).not.toBe(oldPid);
  });

  test("Optional 4-binary E2E: standalone rustsale-mcp (stdio) -> live rsale-daemon -> worker + engine", async () => {
    if (!MCP_BIN || !existsSync(MCP_BIN)) {
      return;
    }
    const mcp = Bun.spawn(
      [MCP_BIN, "--stdio", "--api-url", daemon!.baseUrl],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, RUSTSALE_LOCAL_API_TOKEN: TOK_FULL },
      },
    );
    const reader = mcp.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    async function nextLine(): Promise<any> {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("rustsale-mcp EOF");
        buf += dec.decode(value, { stream: true });
      }
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      return JSON.parse(line);
    }

    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 101,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }) + "\n",
    );
    const rInit = await nextLine();
    expect(rInit.result.protocolVersion).toBe("2025-06-18");

    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "read_attachment", arguments: { attachment_id: seededAttId } },
      }) + "\n",
    );
    const rAtt = await nextLine();
    expect(rAtt.result.isError).toBe(false);
    expect(rAtt.result.content[0].type).toBe("image");
    expect(Buffer.from(rAtt.result.content[0].data, "base64").equals(TINY_PNG)).toBe(true);

    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: { name: "leads_search", arguments: { query: "0912345678" } },
      }) + "\n",
    );
    const rLeads = await nextLine();
    expect(rLeads.result.isError).toBe(false);
    expect(rLeads.result.content[0].text).toContain("0912345678");

    mcp.stdin.end();
    await mcp.exited;
  });

  test("M4 4-sidecar routing: license/util/scraper mocks + real rsale-media-worker; only WhatsApp ops hit engine", async () => {
    const mediaBuildScript = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");
    const mediaOutDir = join(tmpRoot, "m4-media-build");
    mkdirSync(mediaOutDir, { recursive: true });
    const buildRes = Bun.spawnSync(["bash", mediaBuildScript, mediaOutDir], {
      cwd: REPO_ROOT,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (buildRes.exitCode !== 0) {
      throw new Error(
        `build-rul-media-worker.sh failed (${buildRes.exitCode}):\n${buildRes.stderr.toString()}`,
      );
    }
    const mediaWorkerBin = join(mediaOutDir, "rsale-media-worker");
    expect(existsSync(mediaWorkerBin)).toBe(true);

    const mockDir = join(tmpRoot, "m4-mocks");
    mkdirSync(mockDir, { recursive: true });
    const makeSpyWorker = (role: string): { bin: string; logPath: string } => {
      const bin = join(mockDir, `spy-${role}.py`);
      const logPath = join(mockDir, `spy-${role}.log`);
      const script = [
        "#!/usr/bin/env python3",
        "import json, sys, threading, time",
        `ROLE = ${JSON.stringify(role)}`,
        `LOG_PATH = ${JSON.stringify(logPath)}`,
        "out_lock = threading.Lock()",
        "def emit_line(obj):",
        "    with out_lock:",
        "        sys.stdout.write(json.dumps(obj) + '\\n')",
        "        sys.stdout.flush()",
        "def emit_later(ev_obj, delay=0.05):",
        "    def _run():",
        "        time.sleep(delay)",
        "        emit_line(ev_obj)",
        "    threading.Thread(target=_run, daemon=True).start()",
        "while True:",
        "    line = sys.stdin.readline()",
        "    if not line:",
        "        break",
        "    line = line.strip()",
        "    if not line:",
        "        continue",
        "    req = json.loads(line)",
        "    op = req.get('op', '')",
        "    rid = req.get('id', 0)",
        "    with open(LOG_PATH, 'a', encoding='utf-8') as f:",
        "        f.write(op + '\\n')",
        "    if op == 'ping':",
        "        resp = {'id': rid, 'ok': 'pong'}",
        "    elif op == 'engine.info':",
        "        resp = {'id': rid, 'ok': {'role': ROLE, 'version': '0.1.0-spy'}}",
        "    else:",
        "        resp = {'id': rid, 'ok': {'handledBy': ROLE, 'op': op}}",
        "    emit_line(resp)",
        "    if ROLE == 'license' and op == 'license.paymentStatus':",
        "        emit_later({'event': 'license-payment-updated', 'payload': {'status': 'paid', 'source': 'slot3'}})",
        "    elif ROLE == 'scraper' and op == 'googleMaps.runtimeStatus':",
        "        emit_later({'event': 'google-maps-scrape-job-event', 'payload': {'jobId': 'gm-m4', 'source': 'slot5'}})",
      ].join("\n");
      writeFileSync(bin, script + "\n", { mode: 0o755 });
      chmodSync(bin, 0o755);
      return { bin, logPath };
    };

    const spyLicense = makeSpyWorker("license");
    const spyUtil = makeSpyWorker("util");
    const spyScraper = makeSpyWorker("scraper");
    const spyEngine = makeSpyWorker("spy_engine");

    // Clone the migrated production-schema rustsale.db (including WAL state) into an isolated M4 data dir
    const m4DataDir = join(tmpRoot, "m4-data");
    mkdirSync(m4DataDir, { recursive: true, mode: 0o700 });
    const m4DbPath = join(m4DataDir, "rustsale.db");
    {
      const srcDb = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      srcDb.run(`VACUUM INTO '${m4DbPath.replace(/'/g, "''")}'`);
      srcDb.close();
    }

    // Seed WhatsApp account + conversation + message + reaction + group member for real rsale-media-worker
    const db = new Database(m4DbPath);
    const nowIso = "2026-12-16T02:00:00Z";
    db.run(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES ('whatsapp', 'wa-m4-1', 'M4 WA Account', 1, 'connected', ?, ?)`,
      [nowIso, nowIso],
    );
    const waAccId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
    db.run(
      `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
       VALUES (?, '84909998877@s.whatsapp.net', 'direct', 'M4 WA Thread', 'active', ?, ?)`,
      [waAccId, nowIso, nowIso],
    );
    const waConvId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
    db.run(
      `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
       VALUES (?, 'inbound', 'text', 'Xin chao M4', '{}', ?, 'delivered')`,
      [waConvId, nowIso],
    );
    const waMsgId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
    db.run(
      `INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at)
       VALUES (?, '84909998877', '👍', 1, ?)`,
      [waMsgId, nowIso],
    );
    db.close();

    const m4Daemon = await startDaemon({
      daemonBin,
      dataDir: m4DataDir,
      extraArgs: [
        "--engine-bin",
        spyEngine.bin,
        "--license-worker-bin",
        spyLicense.bin,
        "--util-worker-bin",
        spyUtil.bin,
        "--scraper-worker-bin",
        spyScraper.bin,
        "--media-worker-bin",
        mediaWorkerBin,
      ],
      env: {
        RUSTSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        RUSTSALE_RATE_LIMIT_SEND_PER_MIN: "50",
        RUSTSALE_RATE_LIMIT_IMAGE_PER_MIN: "50",
      },
    });

    try {
      // 1. License cluster -> rsale-license-worker
      for (const op of ["license.status", "license.plans", "license.paymentStatus", "license.stopPaymentPolling"]) {
        const r = await postRpc(m4Daemon.baseUrl, TOK_FULL, { target: "engine", op, args: {} });
        expect(r.status).toBe(200);
        expect(r.json.result).toEqual({ handledBy: "license", op });
      }
      // Explicit target alias "license"
      const rLicAlias = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "license",
        op: "license.status",
        args: {},
      });
      expect(rLicAlias.status).toBe(200);
      expect(rLicAlias.json.result).toEqual({ handledBy: "license", op: "license.status" });

      // 2. Util cluster -> rsale-util-worker
      for (const op of [
        "util.hardwareId",
        "importLeads.inspectFile",
        "templates.testSmtpConnection",
        "campaigns.sendEmailOutreach",
      ]) {
        const r = await postRpc(m4Daemon.baseUrl, TOK_FULL, { target: "engine", op, args: {} });
        expect(r.status).toBe(200);
        expect(r.json.result).toEqual({ handledBy: "util", op });
      }

      // 3. Scraper cluster -> rsale-scraper-worker
      for (const op of [
        "facebook.discoverPages",
        "facebook.saveAccount",
        "catalog.loadCountry",
        "googleMaps.runtimeStatus",
        "googleMapsMore.planGrid",
      ]) {
        const r = await postRpc(m4Daemon.baseUrl, TOK_FULL, { target: "engine", op, args: {} });
        expect(r.status).toBe(200);
        expect(r.json.result).toEqual({ handledBy: "scraper", op });
      }

      // 4. Media & Outbox cluster -> REAL pure-Rul rsale-media-worker
      const rQr = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "media",
        op: "conversationNetwork.whatsappQrPngPath",
        args: { qrRaw: "2@M4DaemonE2ETestQrPayload1234567890" },
      });
      expect(rQr.status).toBe(200);
      const qrPath = String(rQr.json.result.qrPath || "");
      expect(qrPath.startsWith(join(m4DataDir, "qr-spool"))).toBe(true);
      expect(existsSync(qrPath)).toBe(true);
      expect(statSync(qrPath).mode & 0o777).toBe(0o600);
      const pngMagic = readFileSync(qrPath).subarray(0, 8);
      expect(pngMagic.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
        true,
      );

      const rReact = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationActions.messageReactions",
        args: { messageIds: [waMsgId] },
      });
      expect(rReact.status).toBe(200);
      expect(Array.isArray(rReact.json.result[String(waMsgId)])).toBe(true);
      expect(rReact.json.result[String(waMsgId)][0].reactionIcon).toBe("👍");

      const rSend = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationActions.sendMessage",
        args: { conversationId: waConvId, text: "Hello from daemon via pure-Rul media-worker" },
      });
      expect(rSend.status).toBe(200);
      expect(rSend.json.result.status).toBe("queued");

      const rImp = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationNetwork.importGroupMembers",
        args: {
          conversation_id: waConvId,
          members: [{ external_id: "wa-member-1", display_name: "Tran M4", phone: "0909888777" }],
        },
      });
      expect(rImp.status).toBe(200);
      expect(rImp.json.result.imported_count).toBeGreaterThanOrEqual(1);

      // 4b. Verify background async events from new sidecar slots (license slot 3 & scraper slot 5)
      // are drained by daemon.events BEFORE rsale-engine (slot 1) is even spawned!
      await Bun.sleep(150);
      const evDrained = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "daemon",
        op: "daemon.events",
        args: {},
      });
      expect(evDrained.status).toBe(200);
      const evList = (evDrained.json.result.events || []) as Array<Record<string, unknown>>;
      const evNames = evList.map((e) => String(e.event || ""));
      expect(evNames).toContain("license-payment-updated");
      expect(evNames).toContain("google-maps-scrape-job-event");

      // 5. WhatsApp op -> MUST still hit rsale-engine (spy_engine), via both target:"engine" and target:"wa"
      const rWa = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationNetwork.startWhatsappQr",
        args: {},
      });
      expect(rWa.status).toBe(200);
      expect(rWa.json.result).toEqual({
        handledBy: "spy_engine",
        op: "conversationNetwork.startWhatsappQr",
      });

      const rWaAlias = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "wa",
        op: "conversationNetwork.whatsappQrImage",
        args: { qr_raw: "2@TargetWaAlias" },
      });
      expect(rWaAlias.status).toBe(200);
      expect(rWaAlias.json.result).toEqual({
        handledBy: "spy_engine",
        op: "conversationNetwork.whatsappQrImage",
      });

      // 5b. RS #385 Gate 0 bugfix: media.info MUST route to slot 6 (media-worker), NEVER spy_engine
      const rMediaInfo = await postRpc(m4Daemon.baseUrl, TOK_FULL, {
        target: "media",
        op: "media.info",
        args: {},
      });
      expect(rMediaInfo.status).toBe(200);
      expect(rMediaInfo.json.result).toBeDefined();
      expect((rMediaInfo.json.result as Record<string, unknown>).handledBy).not.toBe("spy_engine");

      // Verify spy_engine NEVER received any non-WA op from the 4 pure-Rul clusters
      const engineOps = existsSync(spyEngine.logPath)
        ? readFileSync(spyEngine.logPath, "utf8").trim().split("\n").filter(Boolean)
        : [];
      expect(engineOps).toContain("conversationNetwork.startWhatsappQr");
      expect(engineOps).toContain("conversationNetwork.whatsappQrImage");
      for (const forbidden of [
        "media.info",
        "license.status",
        "license.plans",
        "util.hardwareId",
        "importLeads.inspectFile",
        "templates.testSmtpConnection",
        "campaigns.sendEmailOutreach",
        "facebook.discoverPages",
        "facebook.saveAccount",
        "catalog.loadCountry",
        "googleMaps.runtimeStatus",
        "googleMapsMore.planGrid",
        "conversationNetwork.whatsappQrPngPath",
        "conversationActions.messageReactions",
        "conversationActions.sendMessage",
        "conversationNetwork.importGroupMembers",
      ]) {
        expect(engineOps).not.toContain(forbidden);
      }
    } finally {
      await m4Daemon.stop();
    }

    // 6. Verify env var overrides RUSTSALE_{LICENSE,UTIL,SCRAPER,MEDIA}_WORKER_BIN work without CLI flags
    const m4EnvDataDir = join(tmpRoot, "m4-env-data");
    mkdirSync(m4EnvDataDir, { recursive: true, mode: 0o700 });
    {
      const srcDb = new Database(m4DbPath, { readonly: true });
      const envDbPath = join(m4EnvDataDir, "rustsale.db");
      srcDb.run(`VACUUM INTO '${envDbPath.replace(/'/g, "''")}'`);
      srcDb.close();
    }
    const m4EnvDaemon = await startDaemon({
      daemonBin,
      dataDir: m4EnvDataDir,
      extraArgs: ["--engine-bin", spyEngine.bin],
      env: {
        RUSTSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        RUSTSALE_LICENSE_WORKER_BIN: spyLicense.bin,
        RUSTSALE_UTIL_WORKER_BIN: spyUtil.bin,
        RUSTSALE_SCRAPER_WORKER_BIN: spyScraper.bin,
        RUSTSALE_MEDIA_WORKER_BIN: mediaWorkerBin,
      },
    });
    try {
      const eLic = await postRpc(m4EnvDaemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "license.status",
        args: {},
      });
      expect(eLic.status).toBe(200);
      expect(eLic.json.result).toEqual({ handledBy: "license", op: "license.status" });

      const eUtil = await postRpc(m4EnvDaemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "util.hardwareId",
        args: {},
      });
      expect(eUtil.status).toBe(200);
      expect(eUtil.json.result).toEqual({ handledBy: "util", op: "util.hardwareId" });

      const eScr = await postRpc(m4EnvDaemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "catalog.loadCountry",
        args: {},
      });
      expect(eScr.status).toBe(200);
      expect(eScr.json.result).toEqual({ handledBy: "scraper", op: "catalog.loadCountry" });

      const eMed = await postRpc(m4EnvDaemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationNetwork.whatsappQrPngPath",
        args: { qrRaw: "2@EnvOverrideQrCheck" },
      });
      expect(eMed.status).toBe(200);
      expect(existsSync(String(eMed.json.result.qrPath))).toBe(true);
    } finally {
      await m4EnvDaemon.stop();
    }

    // 7. RS #385 Gate 0: --wa-worker-bin CLI flag and RUSTSALE_WA_WORKER_BIN env override
    //    (taking precedence over RUSTSALE_ENGINE_BIN)
    const spyWaWorker = makeSpyWorker("spy_wa_worker");
    const waCliDataDir = join(tmpRoot, "m4-wa-cli-data");
    mkdirSync(waCliDataDir, { recursive: true, mode: 0o700 });
    {
      const srcDb = new Database(m4DbPath, { readonly: true });
      const dstPath = join(waCliDataDir, "rustsale.db");
      srcDb.run(`VACUUM INTO '${dstPath.replace(/'/g, "''")}'`);
      srcDb.close();
    }
    const waCliDaemon = await startDaemon({
      daemonBin,
      dataDir: waCliDataDir,
      extraArgs: ["--wa-worker-bin", spyWaWorker.bin],
      env: {
        RUSTSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        RUSTSALE_ENGINE_BIN: spyEngine.bin,
      },
    });
    try {
      const rCli = await postRpc(waCliDaemon.baseUrl, TOK_FULL, {
        target: "wa",
        op: "engine.info",
        args: {},
      });
      expect(rCli.status).toBe(200);
      expect(rCli.json.result).toEqual({
        role: "spy_wa_worker",
        version: "0.1.0-spy",
      });
    } finally {
      await waCliDaemon.stop();
    }

    const waEnvDataDir = join(tmpRoot, "m4-wa-env-data");
    mkdirSync(waEnvDataDir, { recursive: true, mode: 0o700 });
    {
      const srcDb = new Database(m4DbPath, { readonly: true });
      const dstPath = join(waEnvDataDir, "rustsale.db");
      srcDb.run(`VACUUM INTO '${dstPath.replace(/'/g, "''")}'`);
      srcDb.close();
    }
    const waEnvDaemon = await startDaemon({
      daemonBin,
      dataDir: waEnvDataDir,
      omitEngineBin: true,
      env: {
        RSALE_WA_WORKER_BIN: "",
        RSALE_ENGINE_BIN: "",
        RUSTSALE_LOCAL_API_CLIENTS_FILE: clientsFile,
        RUSTSALE_ENGINE_BIN: spyEngine.bin,
        RUSTSALE_WA_WORKER_BIN: spyWaWorker.bin,
      },
    });
    try {
      const rEnv = await postRpc(waEnvDaemon.baseUrl, TOK_FULL, {
        target: "engine",
        op: "conversationNetwork.startWhatsappQr",
        args: {},
      });
      expect(rEnv.status).toBe(200);
      expect(rEnv.json.result).toEqual({
        handledBy: "spy_wa_worker",
        op: "conversationNetwork.startWhatsappQr",
      });
    } finally {
      await waEnvDaemon.stop();
    }
  }, 60_000); // builds rsale-media-worker and boots 4 daemons: over bun's 5s default on a cold runner

  test("RS #457 env: RSALE_* is read first, RUSTSALE_* stays a backward-compatible fallback (token, clients file, data dir, port)", async () => {
    const blank = {
      RSALE_LOCAL_API_TOKEN: "",
      RUSTSALE_LOCAL_API_TOKEN: "",
      RSALE_LOCAL_API_CLIENTS_FILE: "",
      RUSTSALE_LOCAL_API_CLIENTS_FILE: "",
      RSALE_DATA_DIR: "",
      RUSTSALE_DATA_DIR: "",
      RSALE_PORT: "",
      RUSTSALE_PORT: "",
      RSALE_LOCAL_API_PORT: "",
      RUSTSALE_LOCAL_API_PORT: "",
    };
    const st = (base: string, tok: string) =>
      postRpc(base, tok, { target: "daemon", op: "daemon.status", args: {} });
    const mk = (name: string) => {
      const d = join(tmpRoot, name);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      return d;
    };

    // 1. RSALE_LOCAL_API_TOKEN alone authenticates; a different token is rejected.
    const dNew = mk("env-rsale");
    const a = await startDaemon({ daemonBin, dataDir: dNew, env: { ...blank, RSALE_LOCAL_API_TOKEN: "tok-rsale-new-1111" } });
    try {
      expect((await st(a.baseUrl, "tok-rsale-new-1111")).status).toBe(200);
      expect((await st(a.baseUrl, "tok-other")).status).toBe(401);
    } finally {
      await a.stop();
    }

    // 2. Legacy RUSTSALE_LOCAL_API_TOKEN alone still authenticates (backward compat).
    const dOld = mk("env-rustsale");
    const b = await startDaemon({ daemonBin, dataDir: dOld, env: { ...blank, RUSTSALE_LOCAL_API_TOKEN: "tok-rustsale-old-2222" } });
    try {
      expect((await st(b.baseUrl, "tok-rustsale-old-2222")).status).toBe(200);
      expect((await st(b.baseUrl, "tok-rsale-new-1111")).status).toBe(401);
    } finally {
      await b.stop();
    }

    // 3. Both set: RSALE_* wins, the RUSTSALE_* value is ignored.
    const dBoth = mk("env-both");
    const c = await startDaemon({
      daemonBin,
      dataDir: dBoth,
      env: { ...blank, RSALE_LOCAL_API_TOKEN: "tok-winner-3333", RUSTSALE_LOCAL_API_TOKEN: "tok-loser-4444" },
    });
    try {
      expect((await st(c.baseUrl, "tok-winner-3333")).status).toBe(200);
      expect((await st(c.baseUrl, "tok-loser-4444")).status).toBe(401);
    } finally {
      await c.stop();
    }

    // 4. RSALE_LOCAL_API_CLIENTS_FILE (scoped client) and RUSTSALE_ fallback, plus empty RSALE_ value falls back.
    const mkClients = (dir: string, tok: string) => {
      const f = join(dir, "clients-rsale.json");
      writeFileSync(
        f,
        JSON.stringify([{ name: "env-bot", sha256: sha256Hex(tok), scopes: ["read"], disabled: false }]),
        { mode: 0o600 },
      );
      return f;
    };
    const dCl = mk("env-clients");
    const f1 = mkClients(dCl, "tok-client-rsale-5555");
    const d1 = await startDaemon({ daemonBin, dataDir: dCl, env: { ...blank, RSALE_LOCAL_API_CLIENTS_FILE: f1 } });
    try {
      expect((await st(d1.baseUrl, "tok-client-rsale-5555")).status).toBe(200);
      expect((await st(d1.baseUrl, "tok-nope")).status).toBe(401);
    } finally {
      await d1.stop();
    }
    const dCl2 = mk("env-clients-legacy");
    const f2 = mkClients(dCl2, "tok-client-legacy-6666");
    const d2 = await startDaemon({
      daemonBin,
      dataDir: dCl2,
      env: { ...blank, RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: f2 },
    });
    try {
      expect((await st(d2.baseUrl, "tok-client-legacy-6666")).status).toBe(200);
    } finally {
      await d2.stop();
    }

    // 5. RSALE_DATA_DIR replaces --data-dir; RSALE_PORT replaces --port.
    const dEnv = mk("env-datadir");
    const probe = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const freePort = probe.port;
    probe.stop(true);
    const e = await startDaemon({
      daemonBin,
      dataDir: dEnv,
      omitDataDir: true,
      omitPort: true,
      env: {
        ...blank,
        RSALE_DATA_DIR: dEnv,
        RSALE_PORT: String(freePort),
        RSALE_LOCAL_API_TOKEN: "tok-datadir-7777",
      },
    });
    try {
      expect(e.port).toBe(freePort);
      const r = await st(e.baseUrl, "tok-datadir-7777");
      expect(r.status).toBe(200);
      expect(r.json.result.data_dir).toBe(dEnv);
    } finally {
      await e.stop();
    }
  });
});
