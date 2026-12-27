/**
 * RS #555 (Bug A): Pure-Rul `outbox_ops.rul` (`conversationNetwork.startDirect`) regression tests
 * against the real `rsale-media-worker` ELF64 binary + production `legacy_schema.sql` (temp DB only).
 *
 * Verifies:
 *  1. WhatsApp phone normalization (`+971500000900`, `+84900000668`, `0900000668`, `+84 900-000.668`,
 *     `00971500000900`, `@s.whatsapp.net`, `@c.us`, `@lid`, `@g.us`) -> canonical `external_thread_id`.
 *  2. Deduplication across equivalent phone formats (reuses the same conversation row).
 *  3. Upsert of `channel_identities` (`identity_namespace='phone'`, `external_id=<digits>`) +
 *     `conversation_participants` + automatic `leads` phone_match linking.
 *  4. Auto-resolution of connected `channelAccountId` when only `channel: "whatsapp"` is supplied,
 *     and explicit `-301` (disconnected) / `-312` (missing) errors.
 *  5. Invalid phone / JID rejection with `-311`, and optional `initialMessage` support.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-media-worker.sh");
const SCHEMA_SQL = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

function applySchema(db: Database): void {
  for (const stmt of readFileSync(SCHEMA_SQL, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) db.exec(sql);
  }
}

class MediaWorkerClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private lines: string[] = [];
  private waiters: Array<() => void> = [];
  private buf = "";
  private nextId = 1;

  constructor(binPath: string, dataDir: string) {
    this.proc = Bun.spawn([binPath, "--stdio", "--data-dir", dataDir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.pump();
  }

  private async pump() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let idx = this.buf.indexOf("\n");
        while (idx !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (line) {
            this.lines.push(line);
            for (const w of this.waiters.splice(0)) w();
          }
          idx = this.buf.indexOf("\n");
        }
      }
    } catch {}
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<{ ok?: any; err?: { code: number; message: string } }> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      while (this.lines.length > 0) {
        const parsed = JSON.parse(this.lines.shift()!);
        if (parsed.id === id) return parsed;
      }
      await new Promise<void>((res) => {
        const t = setTimeout(res, 50);
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
    throw new Error(`Timed out waiting for media-worker reply to ${op}`);
  }

  async close() {
    try {
      this.proc.kill();
    } catch {}
    await this.proc.exited.catch(() => {});
  }
}

let tmpDir = "";
let binPath = "";
let db: Database;
let worker: MediaWorkerClient;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "rs555-media-sd-"));
  const dataDir = join(tmpDir, "data");
  const outDir = join(tmpDir, "bin");
  const prebuiltMedia = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
  if (prebuiltMedia && existsSync(prebuiltMedia)) {
    binPath = prebuiltMedia;
  } else {
    const b = Bun.spawnSync(["bash", BUILD_SCRIPT, outDir], { stdout: "pipe", stderr: "pipe" });
    if (b.exitCode !== 0) throw new Error(`build-rul-media-worker failed: ${b.stderr.toString()}`);
    binPath = join(outDir, "rsale-media-worker");
  }
  const dbPath = join(dataDir, "rustsale.db");
  Bun.spawnSync(["mkdir", "-p", dataDir]);
  db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  applySchema(db);

  const now = "2026-12-22T00:00:00Z";
  db.exec(`
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
    VALUES
      (1, 'whatsapp', 'wa-acct-1', 'WA Main', 1, 'connected', '${now}', '${now}'),
      (2, 'messenger', 'fb-acct-2', 'FB Disconnected', 1, 'disconnected', '${now}', '${now}');
    INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
    VALUES (42, 'Khach VN Test', 'Demo Co', 'NEW', 0, '${now}', '', '', '0900000668', 'VND');
  `);

  worker = new MediaWorkerClient(binPath, dataDir);
}, 60_000);

afterAll(async () => {
  await worker?.close();
  db?.close();
  if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

describe("RS #555 Bug A: outbox_ops startDirect WhatsApp JID normalization & channel auto-resolution", () => {
  test("normalizes international +971500000900 -> 971500000900@s.whatsapp.net and upserts identity + participant", async () => {
    const res = await worker.call("conversationNetwork.startDirect", {
      channel: "whatsapp",
      phoneOrExternalId: "+971500000900",
      initialMessage: "Hello UAE test",
    });
    expect(res.err).toBeUndefined();
    expect(res.ok.channelAccountId).toBe(1);
    expect(res.ok.channel).toBe("whatsapp");
    expect(res.ok.status).toBe("queued");
    expect(res.ok.conversationId).toBeGreaterThan(0);

    const conv = db
      .query("SELECT external_thread_id, kind, title FROM channel_conversations WHERE id = ?")
      .get(res.ok.conversationId) as { external_thread_id: string; kind: string; title: string };
    expect(conv).toEqual({
      external_thread_id: "971500000900@s.whatsapp.net",
      kind: "direct",
      title: "+971500000900",
    });

    const ident = db
      .query(
        "SELECT id, identity_namespace, external_id, normalized_address, display_name, link_source FROM channel_identities WHERE channel='whatsapp' AND channel_account_id=1 AND external_id='971500000900'",
      )
      .get() as any;
    expect(ident).toMatchObject({
      identity_namespace: "phone",
      external_id: "971500000900",
      normalized_address: "971500000900",
      display_name: "+971500000900",
      link_source: "unlinked",
    });

    const part = db
      .query("SELECT 1 AS ok FROM conversation_participants WHERE conversation_id = ? AND identity_id = ?")
      .get(res.ok.conversationId, ident.id) as { ok: number } | null;
    expect(part?.ok).toBe(1);
  });

  test("normalizes +84900000668, 0900000668, and formatted +84 900-000.668 to the SAME 84900000668@s.whatsapp.net & links matching lead", async () => {
    const r1 = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "+84900000668",
      initialMessage: "Msg 1",
    });
    expect(r1.err).toBeUndefined();

    const r2 = await worker.call("conversationNetwork.startDirect", {
      channel: "whatsapp",
      phoneOrExternalId: "0900000668",
      initialMessage: "Msg 2",
    });
    expect(r2.err).toBeUndefined();
    expect(r2.ok.conversationId).toBe(r1.ok.conversationId);

    const r3 = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "+84 (900)-000.668",
    });
    expect(r3.err).toBeUndefined();
    expect(r3.ok.conversationId).toBe(r1.ok.conversationId);
    expect(r3.ok.externalThreadId).toBe("84900000668@s.whatsapp.net");
    expect(r3.ok.status).toBe("created");

    const ident = db
      .query(
        "SELECT lead_id, link_source FROM channel_identities WHERE channel='whatsapp' AND channel_account_id=1 AND external_id='84900000668'",
      )
      .get() as { lead_id: number | null; link_source: string };
    expect(ident.lead_id).toBe(42);
    expect(ident.link_source).toBe("phone_match");
  });

  test("preserves valid @s.whatsapp.net, @lid, @g.us and rejects invalid WhatsApp phone/JID with -311", async () => {
    const lid = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "5550001112@lid",
      displayName: "LID Contact",
      initialMessage: "Hi LID",
    });
    expect(lid.err).toBeUndefined();
    const lidRow = db
      .query("SELECT external_thread_id FROM channel_conversations WHERE id = ?")
      .get(lid.ok.conversationId) as { external_thread_id: string };
    expect(lidRow.external_thread_id).toBe("5550001112@lid");

    const swa = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "+84912345678@s.whatsapp.net",
    });
    expect(swa.err).toBeUndefined();
    expect(swa.ok.externalThreadId).toBe("84912345678@s.whatsapp.net");

    // RS #555 QA N2: valid @lid (with ':') and @g.us (with '-') accepted; junk/CRLF local parts rejected with -311
    const lidColon = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "555000:1@lid",
    });
    expect(lidColon.err).toBeUndefined();
    expect(lidColon.ok.externalThreadId).toBe("555000:1@lid");

    const gusValid = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "120363000-123@g.us",
    });
    expect(gusValid.err).toBeUndefined();
    expect(gusValid.ok.externalThreadId).toBe("120363000-123@g.us");

    for (const bad of ["abc", "123", "+12345678901234567890", "user@example.com", "   ", "bad\r\n@lid", "abc@g.us", "123 456@lid"]) {
      const res = await worker.call("conversationNetwork.startDirect", {
        channelAccountId: 1,
        phoneOrExternalId: bad,
        initialMessage: "nope",
      });
      expect(res.err?.code).toBe(-311);
    }
  });

  test("RS #555 QA N1: duplicate leads sharing a phone keep lead_id=NULL and link_source='unlinked'", async () => {
    const now = "2026-12-22T00:00:00Z";
    db.exec(`
      INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
      VALUES
        (101, 'Dup Lead A', 'Co A', 'NEW', 0, '${now}', '', '', '0933222111', 'VND'),
        (102, 'Dup Lead B', 'Co B', 'NEW', 0, '${now}', '', '', '+84933222111', 'VND');
    `);
    const res = await worker.call("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "+84933222111",
    });
    expect(res.err).toBeUndefined();
    const ident = db
      .query(
        "SELECT lead_id, link_source FROM channel_identities WHERE channel='whatsapp' AND channel_account_id=1 AND external_id='84933222111'",
      )
      .get() as { lead_id: number | null; link_source: string };
    expect(ident.lead_id).toBeNull();
    expect(ident.link_source).toBe("unlinked");
  });

  test("channel auto-resolution returns -301 for disconnected channel and -312 for unconfigured channel", async () => {
    const disc = await worker.call("conversationNetwork.startDirect", {
      channel: "messenger",
      phoneOrExternalId: "psid-1",
      initialMessage: "hi",
    });
    expect(disc.err?.code).toBe(-301);

    const missing = await worker.call("conversationNetwork.startDirect", {
      channel: "email",
      phoneOrExternalId: "test@example.com",
      initialMessage: "hi",
    });
    expect(missing.err?.code).toBe(-312);
  });
});
