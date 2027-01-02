// RS #732: End-to-end tests for `rsale-webhook-worker` (100% pure Rul, 0 Rust).
// Tests run strictly on isolated temp dirs under /tmp against local loopback mock HTTP servers.
// Run: bun test rul-core/webhooks/tests/webhook_worker.e2e.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const SCHEMA_PATH = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let workerBin = process.env.RSALE_WEBHOOK_WORKER_BIN ?? "";
let dirSeq = 0;

interface CapturedReq {
  method: string;
  path: string;
  headers: Record<string, string>;
  rawBody: string;
  json: any;
  receivedAt: number;
}

function initCrmDb(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  const schema = readFileSync(SCHEMA_PATH, "utf8");
  for (const part of schema.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  return db;
}

function seedChannelData(db: Database) {
  const now = "2026-12-28T10:00:00Z";
  const aZalo = Number(
    db
      .query(
        "INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at) VALUES('zalo','z-acc-1','Zalo Demo',1,'connected',?,?)"
      )
      .run(now, now).lastInsertRowid
  );
  const aWa = Number(
    db
      .query(
        "INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at) VALUES('whatsapp','wa-acc-1','WhatsApp Demo',1,'connected',?,?)"
      )
      .run(now, now).lastInsertRowid
  );

  const cZaloDirect = Number(
    db
      .query(
        "INSERT INTO channel_conversations(channel_account_id,external_thread_id,kind,title,status,created_at,updated_at) VALUES(?,'thread-z-1','direct','Sample Peer A','active',?,?)"
      )
      .run(aZalo, now, now).lastInsertRowid
  );
  const cZaloGroup = Number(
    db
      .query(
        "INSERT INTO channel_conversations(channel_account_id,external_thread_id,kind,title,status,created_at,updated_at) VALUES(?,'group-z-1','group','Sample Group','active',?,?)"
      )
      .run(aZalo, now, now).lastInsertRowid
  );
  const cWaDirect = Number(
    db
      .query(
        "INSERT INTO channel_conversations(channel_account_id,external_thread_id,kind,title,status,created_at,updated_at) VALUES(?,'thread-wa-1','direct','Sample Peer B','active',?,?)"
      )
      .run(aWa, now, now).lastInsertRowid
  );

  const idZaloPeer = Number(
    db
      .query(
        "INSERT INTO channel_identities(channel,channel_account_id,identity_namespace,external_id,display_name,link_source,created_at,updated_at) VALUES('zalo',?,'zalo','uid-demo-1','Sample Peer A','manual',?,?)"
      )
      .run(aZalo, now, now).lastInsertRowid
  );
  const idZaloPeer2 = Number(
    db
      .query(
        "INSERT INTO channel_identities(channel,channel_account_id,identity_namespace,external_id,display_name,link_source,created_at,updated_at) VALUES('zalo',?,'zalo','uid-demo-2','Sample Peer C','manual',?,?)"
      )
      .run(aZalo, now, now).lastInsertRowid
  );
  const idWaPeer = Number(
    db
      .query(
        "INSERT INTO channel_identities(channel,channel_account_id,identity_namespace,external_id,display_name,link_source,created_at,updated_at) VALUES('whatsapp',?,'wa','wa-demo-1','Sample Peer B','manual',?,?)"
      )
      .run(aWa, now, now).lastInsertRowid
  );

  return {
    aZalo,
    aWa,
    cZaloDirect,
    cZaloGroup,
    cWaDirect,
    idZaloPeer,
    idZaloPeer2,
    idWaPeer,
  };
}

function insertMsg(
  db: Database,
  opts: {
    conversationId: number;
    senderIdentityId: number | null;
    direction?: "inbound" | "outbound" | "system";
    contentType?: string;
    text?: string | null;
    ts?: string;
  }
): number {
  const ts = opts.ts ?? "2026-12-28T10:05:00Z";
  return Number(
    db
      .query(
        "INSERT INTO messages(conversation_id,sender_identity_id,direction,content_type,text_content,provider_timestamp,ingested_at,status) VALUES(?,?,?,?,?,?,?,'received')"
      )
      .run(
        opts.conversationId,
        opts.senderIdentityId,
        opts.direction ?? "inbound",
        opts.contentType ?? "text",
        opts.text ?? null,
        ts,
        ts
      ).lastInsertRowid
  );
}

class WebhookWorkerClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private seq = 0;
  public stderrChunks: string[] = [];

  constructor(
    bin: string,
    readonly dataDir: string,
    envExtra: Record<string, string> = {}
  ) {
    this.proc = Bun.spawn([bin, "--data-dir", dataDir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        RSALE_WEBHOOK_POLL_MS: "50",
        RSALE_WEBHOOK_RETRY_DELAYS_MS: "80,160",
        RSALE_WEBHOOK_TIMEOUT_MS: "3000",
        ...envExtra,
      },
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const errReader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    (async () => {
      const dec = new TextDecoder();
      while (true) {
        const { value, done } = await errReader.read();
        if (done) break;
        this.stderrChunks.push(dec.decode(value));
      }
    })().catch(() => {});
  }

  get pid(): number {
    return this.proc.pid;
  }

  async call(op: string, args?: Record<string, unknown>, idOverride?: string | number): Promise<any> {
    const id = idOverride ?? ++this.seq;
    const payload = args !== undefined ? { id, op, args } : { id, op };
    (this.proc.stdin as any).write(JSON.stringify(payload) + "\n");
    (this.proc.stdin as any).flush();
    const dec = new TextDecoder();
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        return JSON.parse(line);
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error(`worker exited prematurely; stderr=${this.stderrChunks.join("")}`);
      this.buf += dec.decode(value);
    }
  }

  vmRssKb(): number {
    const s = readFileSync(`/proc/${this.proc.pid}/status`, "utf8");
    const m = /VmRSS:\s+(\d+)/.exec(s);
    return m ? Number(m[1]) : -1;
  }

  fdCount(): number {
    return readdirSync(`/proc/${this.proc.pid}/fd`).length;
  }

  async stop(): Promise<void> {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await this.proc.exited;
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000, stepMs = 30): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeDataDir(): string {
  const d = join(tmpRoot, `dd-${++dirSeq}`);
  mkdirSync(d, { recursive: true });
  return d;
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs732-wh-e2e-"));
  if (!workerBin) {
    const out = join(tmpRoot, "bin");
    const b = Bun.spawnSync(
      ["bash", join(REPO_ROOT, "scripts/v4/build-rul-webhook-worker.sh"), out],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (b.exitCode !== 0) {
      throw new Error(`build-rul-webhook-worker.sh failed:\n${b.stderr.toString()}\n${b.stdout.toString()}`);
    }
    workerBin = join(out, "rsale-webhook-worker");
  }
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("rsale-webhook-worker E2E", () => {
  test("binary ldd (0 GUI libs), --version, --help, exit codes (2 bad/missing data-dir, 75 lock contention)", async () => {
    const ldd = Bun.spawnSync(["ldd", workerBin], { stdout: "pipe", stderr: "pipe" });
    expect(ldd.exitCode).toBe(0);
    const lddText = ldd.stdout.toString();
    expect(lddText).not.toContain("not found");
    expect(lddText).not.toMatch(/libgtk-4|libwebkit|libX11/i);
    expect(lddText).toContain("libsqlite3.so.0");
    expect(lddText).toContain("libssl.so.3");
    expect(lddText).toContain("libcrypto.so.3");

    const ver = Bun.spawnSync([workerBin, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rsale-webhook-worker 0.1.0");

    const help = Bun.spawnSync([workerBin, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("--data-dir");

    // Missing / invalid --data-dir -> exit 2
    const cleanEnv = { PATH: process.env.PATH ?? "" };
    expect(Bun.spawnSync([workerBin], { stdin: "ignore", env: cleanEnv }).exitCode).toBe(2);
    expect(Bun.spawnSync([workerBin, "--data-dir", "relative/path"], { stdin: "ignore", env: cleanEnv }).exitCode).toBe(2);
    expect(Bun.spawnSync([workerBin, "--data-dir", `${tmpRoot}/../escape`], { stdin: "ignore", env: cleanEnv }).exitCode).toBe(2);
    expect(Bun.spawnSync([workerBin, "--data-dir", `${tmpRoot}/no-such-dir`], { stdin: "ignore", env: cleanEnv }).exitCode).toBe(2);

    // Lock contention on <data_dir>/webhook-worker.lock -> exit 75
    const dd = makeDataDir();
    const w = new WebhookWorkerClient(workerBin, dd);
    try {
      const p = await w.call("ping", undefined, "ping-1");
      expect(p).toEqual({ id: "ping-1", ok: "pong" });
      const info = await w.call("engine.info", undefined, 42);
      expect(info).toEqual({
        id: 42,
        ok: { name: "rsale-webhook-worker", version: "0.1.0" },
      });
      const lockPath = join(dd, "webhook-worker.lock");
      expect(existsSync(lockPath)).toBe(true);
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);

      const dup = Bun.spawnSync([workerBin, "--data-dir", dd], { stdin: "ignore", env: cleanEnv });
      expect(dup.exitCode).toBe(75);
    } finally {
      await w.stop();
    }
  });

  test("CRUD, camelCase & snake_case, urlMasked, secret non-disclosure, validation & 64-webhook cap", async () => {
    const dd = makeDataDir();
    const db = initCrmDb(join(dd, "rsale.db"));
    db.close();

    const w = new WebhookWorkerClient(workerBin, dd);
    try {
      const SECRET_VAL = "whsec_demo_never_disclose_998877";
      const RAW_TOKEN = "tok_super_secret_path_12345";

      const c1 = await w.call("webhooks.create", {
        name: "Primary Hook",
        clientName: "Demo Client",
        url: `http://127.0.0.1:9111/v1/${RAW_TOKEN}?api_key=secret_q`,
        signingSecret: SECRET_VAL,
        channels: ["zalo", "whatsapp"],
        accountIds: [1, 2],
        includeGroups: true,
        conversationIds: [10],
        senderExternalIds: ["uid-demo-1"],
        projectCode: "DEMO1",
        debounceMs: 1500,
        maxWaitMs: 5000,
      });
      const rawJson1 = JSON.stringify(c1);
      expect(rawJson1).not.toContain(SECRET_VAL);
      expect(rawJson1).not.toContain(RAW_TOKEN);
      expect(rawJson1).not.toContain("secret_q");
      expect(c1.ok.webhook.urlMasked).toBe("http://127.0.0.1:9111/v1/…");
      expect(c1.ok.webhook.hasSigningSecret).toBe(true);
      expect(c1.ok.webhook.enabled).toBe(true);
      expect(c1.ok.webhook.channels).toEqual(["zalo", "whatsapp"]);
      expect(c1.ok.webhook.accountIds).toEqual([1, 2]);
      expect(c1.ok.webhook.includeGroups).toBe(true);
      expect(c1.ok.webhook.projectCode).toBe("DEMO1");
      expect(c1.ok.webhook.debounceMs).toBe(1500);
      expect(c1.ok.webhook.maxWaitMs).toBe(5000);

      // Masking variants (snake_case params too)
      const cRoot = await w.call("webhooks.create", {
        name: "Root Slash",
        url: "http://127.0.0.1:9112/",
        client_name: "Snake Client",
        include_groups: false,
        debounce_ms: 0,
        max_wait_ms: 1000,
        project_code: "SNK",
      });
      expect(cRoot.ok.webhook.urlMasked).toBe("http://127.0.0.1:9112/");
      expect(cRoot.ok.webhook.hasSigningSecret).toBe(false);
      expect(cRoot.ok.webhook.clientName).toBe("Snake Client");
      expect(cRoot.ok.webhook.projectCode).toBe("SNK");

      const cQueryOnly = await w.call("webhooks.create", {
        name: "Query Root",
        url: "http://127.0.0.1:9113/?key=hidden_query_token",
      });
      expect(cQueryOnly.ok.webhook.urlMasked).toBe("http://127.0.0.1:9113/…");
      expect(JSON.stringify(cQueryOnly)).not.toContain("hidden_query_token");

      const cLongSeg = await w.call("webhooks.create", {
        name: "Long Token Root",
        url: "https://hooks.example.com/whsec_very_long_secret_token_0123456789",
      });
      expect(cLongSeg.ok.webhook.urlMasked).toBe("https://hooks.example.com/…");
      expect(JSON.stringify(cLongSeg)).not.toContain("very_long_secret");

      // Partial update + clearSigningSecret + B3: clientName/client_name immutable after create
      const wid1 = c1.ok.webhook.id;
      const u1 = await w.call("webhooks.update", {
        id: wid1,
        name: "Primary Hook Renamed",
        clientName: "SPOOFED_CAMEL",
        enabled: false,
        clearSigningSecret: true,
      });
      expect(u1.ok.webhook.name).toBe("Primary Hook Renamed");
      expect(u1.ok.webhook.clientName).toBe("Demo Client");
      expect(u1.ok.webhook.enabled).toBe(false);
      expect(u1.ok.webhook.hasSigningSecret).toBe(false);
      expect(u1.ok.webhook.urlMasked).toBe("http://127.0.0.1:9111/v1/…");
      expect(u1.ok.webhook.projectCode).toBe("DEMO1");

      const u1Snake = await w.call("webhooks.update", {
        id: wid1,
        client_name: "SPOOFED_SNAKE",
      });
      expect(u1Snake.ok.webhook.clientName).toBe("Demo Client");
      const checkDb = new Database(join(dd, "rsale.db"), { readonly: true });
      const dbClientRow = checkDb.query("SELECT client_name FROM agent_webhooks WHERE id = ?").get(wid1) as { client_name: string };
      checkDb.close();
      expect(dbClientRow.client_name).toBe("Demo Client");

      // List filtering
      const listDisabled = await w.call("webhooks.list", { enabled: false });
      expect(listDisabled.ok.webhooks.map((x: any) => x.id)).toEqual([wid1]);
      const listZalo = await w.call("webhooks.list", { channel: "zalo" });
      expect(listZalo.ok.webhooks.length).toBe(4);

      // Update/delete missing ID -> NOT_FOUND
      const uMiss = await w.call("webhooks.update", { id: 99999, name: "X" });
      expect(uMiss.err.errorCode).toBe("NOT_FOUND");
      const dMiss = await w.call("webhooks.delete", { id: 99999 });
      expect(dMiss.err.errorCode).toBe("NOT_FOUND");

      // Validation checks
      expect((await w.call("webhooks.create", { name: "", url: "http://127.0.0.1:9000/" })).err.errorCode).toBe("INVALID_ARGS");
      expect((await w.call("webhooks.create", { name: "x".repeat(121), url: "http://127.0.0.1:9000/" })).err.errorCode).toBe("INVALID_ARGS");
      expect((await w.call("webhooks.create", { name: "BadCh", url: "http://127.0.0.1:9000/", channels: ["sms"] })).err.errorCode).toBe("INVALID_ARGS");
      expect((await w.call("webhooks.create", { name: "BadDeb", url: "http://127.0.0.1:9000/", debounceMs: 120001 })).err.errorCode).toBe("INVALID_ARGS");
      expect((await w.call("webhooks.create", { name: "BadWait", url: "http://127.0.0.1:9000/", maxWaitMs: 180001 })).err.errorCode).toBe("INVALID_ARGS");
      expect((await w.call("webhooks.create", { name: "BadProj", url: "http://127.0.0.1:9000/", projectCode: "A".repeat(33) })).err.errorCode).toBe("INVALID_ARGS");

      // Delete works
      const del1 = await w.call("webhooks.delete", { id: wid1 });
      expect(del1.ok).toEqual({ deleted: true, id: wid1 });

      // 64-webhook limit
      for (let i = 3; i < 64; i++) {
        const r = await w.call("webhooks.create", { name: `Cap-${i}`, url: "http://127.0.0.1:9200/h" });
        expect(r.ok.webhook.id).toBeGreaterThan(0);
      }
      const r65 = await w.call("webhooks.create", { name: "Cap-65", url: "http://127.0.0.1:9200/h" });
      expect(r65.err.errorCode).toBe("LIMIT_EXCEEDED");

      expect(w.stderrChunks.join("")).not.toContain(SECRET_VAL);
      expect(w.stderrChunks.join("")).not.toContain(RAW_TOKEN);
    } finally {
      await w.stop();
    }
  });

  test("SSRF guard blocks private/loopback/link-local/IPv6/scheme/userinfo/obfuscated URLs and 3xx redirects", async () => {
    const dd = makeDataDir();
    const db = initCrmDb(join(dd, "rsale.db"));
    db.close();

    let redirectTargetHits = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/redir") {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${srv.port}/secret-dest` },
          });
        }
        if (u.pathname === "/secret-dest") {
          redirectTargetHits++;
          return new Response("reached", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const w = new WebhookWorkerClient(workerBin, dd);
    try {
      const blockedUrls = [
        "file:///etc/passwd",
        "ftp://example.com/hook",
        "gopher://127.0.0.1:70/",
        "http://example.com/hook",
        "http://10.0.0.1/hook",
        "http://169.254.169.254/latest/meta-data/",
        "https://user:pass@hooks.example.com/v1",
        "https://127.0.0.1/hook",
        "https://127.0.0.2:8443/hook",
        "https://0.0.0.0/hook",
        "https://10.0.0.1/hook",
        "https://100.64.0.1/hook",
        "https://169.254.169.254/hook",
        "https://172.16.0.1/hook",
        "https://192.0.0.1/hook",
        "https://192.168.1.1/hook",
        "https://198.18.0.1/hook",
        "https://224.0.0.1/hook",
        "https://240.0.0.1/hook",
        "https://[::1]/hook",
        "https://[::]/hook",
        "https://[fc00::1]/hook",
        "https://[fe80::1]/hook",
        "https://[ff02::1]/hook",
        "https://[::ffff:127.0.0.1]/hook",
        "https://[::ffff:169.254.169.254]/hook",
        "https://[64:ff9b::169.254.169.254]/hook",
        "https://[::127.0.0.1]/hook",
        "https://[fec0::1]/hook",
        "https://localhost/hook",
        "https://sub.localhost/hook",
        "https://printer.local/hook",
        "https://metadata.internal/hook",
        "https://2130706433/hook",
        "https://0177.0.0.1/hook",
        "https://hooks.example.com/bad\r\nHeader: x",
        "https://hooks.example.com/" + "a".repeat(2050),
      ];
      for (const bad of blockedUrls) {
        const res = await w.call("webhooks.create", { name: "SSRF Test", url: bad });
        expect(res.err, `expected SSRF rejection for ${bad}`).toBeDefined();
        expect(res.err.errorCode, `expected SSRF_BLOCKED for ${bad}`).toBe("SSRF_BLOCKED");
      }

      // Tampered DB URL checked again right before connect()
      const created = await w.call("webhooks.create", {
        name: "Will Tamper",
        url: `http://127.0.0.1:${srv.port}/ok`,
      });
      const wid = created.ok.webhook.id;
      const tdb = new Database(join(dd, "rsale.db"));
      tdb.query("UPDATE agent_webhooks SET url = 'https://127.0.0.1:443/tampered' WHERE id = ?").run(wid);
      tdb.close();
      const testBlocked = await w.call("webhooks.test", { id: wid });
      expect(testBlocked.ok.ok).toBe(false);
      expect(testBlocked.ok.errorCode).toBe("SSRF_BLOCKED");
      expect(testBlocked.ok.httpCode).toBeNull();

      // 3xx redirect must NOT be followed
      const rRedir = await w.call("webhooks.create", {
        name: "No Redirect",
        url: `http://127.0.0.1:${srv.port}/redir`,
      });
      const tr = await w.call("webhooks.test", { id: rRedir.ok.webhook.id });
      expect(tr.ok.ok).toBe(false);
      expect(tr.ok.httpCode).toBe(302);
      expect(tr.ok.errorCode).toBe("HTTP_3XX");
      expect(redirectTargetHits).toBe(0);
    } finally {
      await w.stop();
      srv.stop(true);
    }
  });

  test("cold-start no-replay, outbound/system anti-loop, group & channel/account/conv/sender filters", async () => {
    const dd = makeDataDir();
    const db = initCrmDb(join(dd, "rsale.db"));
    const ids = seedChannelData(db);
    // Seed historical messages BEFORE worker boots (must NEVER be replayed)
    insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "old-1" });
    insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "old-2" });

    const hits: CapturedReq[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const rawBody = await req.text();
        hits.push({
          method: req.method,
          path: new URL(req.url).pathname,
          headers: Object.fromEntries(req.headers.entries()),
          rawBody,
          json: JSON.parse(rawBody),
          receivedAt: Date.now(),
        });
        return new Response("ok", { status: 200 });
      },
    });

    const w = new WebhookWorkerClient(workerBin, dd);
    try {
      // Wait past one poll cycle after cold start
      await Bun.sleep(150);

      // Insert one message BEFORE creating webhook -> must also not be delivered (min_message_id guard)
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "pre-create" });

      // Create 3 webhooks with different filters (debounceMs = 80 for fast deterministic E2E)
      await w.call("webhooks.create", {
        name: "Zalo Direct Only",
        url: `http://127.0.0.1:${srv.port}/zalo-direct`,
        channels: ["zalo"],
        accountIds: [ids.aZalo],
        includeGroups: false,
        senderExternalIds: ["uid-demo-1"],
        debounceMs: 80,
        maxWaitMs: 500,
      });
      await w.call("webhooks.create", {
        name: "Zalo Group Included",
        url: `http://127.0.0.1:${srv.port}/zalo-group`,
        channels: ["zalo"],
        includeGroups: true,
        conversationIds: [ids.cZaloGroup],
        projectCode: "GRP1",
        debounceMs: 80,
        maxWaitMs: 500,
      });
      await w.call("webhooks.create", {
        name: "WhatsApp Only",
        url: `http://127.0.0.1:${srv.port}/wa-only`,
        channels: ["whatsapp"],
        debounceMs: 80,
        maxWaitMs: 500,
      });

      await Bun.sleep(200);
      expect(hits.length).toBe(0); // 0 replay of old-1, old-2, pre-create!

      // Insert outbound & system messages -> MUST be 100% dropped (anti-loop)
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, direction: "outbound", text: "bot-reply-loop" });
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: null, direction: "system", text: "system-notice" });
      // Insert non-matching sender on Zalo direct
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer2, direction: "inbound", text: "wrong-sender" });

      await Bun.sleep(250);
      expect(hits.length).toBe(0);

      // Insert 1 matching Zalo direct, 1 Zalo group, 1 WhatsApp direct
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "hello zalo direct" });
      insertMsg(db, { conversationId: ids.cZaloGroup, senderIdentityId: ids.idZaloPeer, text: "hello zalo group" });
      insertMsg(db, { conversationId: ids.cWaDirect, senderIdentityId: ids.idWaPeer, text: "hello whatsapp" });

      await waitFor(() => hits.length === 3, 3000);
      await Bun.sleep(150);
      expect(hits.length).toBe(3);

      const hZDirect = hits.find((h) => h.path === "/zalo-direct")!;
      expect(hZDirect.json.channel).toBe("zalo");
      expect(hZDirect.json.accountId).toBe(ids.aZalo);
      expect(hZDirect.json.channelAccountId).toBe(ids.aZalo);
      expect(hZDirect.json.conversationId).toBe(ids.cZaloDirect);
      expect(hZDirect.json.senderUid).toBe("uid-demo-1");
      expect(hZDirect.json.isGroup).toBe(false);
      expect(hZDirect.json.text).toBe("hello zalo direct");
      expect("projectCode" in hZDirect.json).toBe(false); // omitted when empty

      const hZGroup = hits.find((h) => h.path === "/zalo-group")!;
      expect(hZGroup.json.isGroup).toBe(true);
      expect(hZGroup.json.projectCode).toBe("GRP1");
      expect(hZGroup.json.text).toBe("hello zalo group");

      const hWa = hits.find((h) => h.path === "/wa-only")!;
      expect(hWa.json.channel).toBe("whatsapp");
      expect(hWa.json.senderUid).toBe("wa-demo-1");
      expect(hWa.json.text).toBe("hello whatsapp");
    } finally {
      await w.stop();
      srv.stop(true);
      db.close();
    }
  });

  test("debounce (3 images + 1 text -> 1 POST with attachments & 0 URLs), maxWaitMs, UTF-8 <= 4000 B, HMAC-SHA256, delete cancels pending batch", async () => {
    const dd = makeDataDir();
    const db = initCrmDb(join(dd, "rsale.db"));
    const ids = seedChannelData(db);

    const HMAC_SECRET = "whsec_hmac_verify_demo_key_123";
    const hits: CapturedReq[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const rawBody = await req.text();
        hits.push({
          method: req.method,
          path: new URL(req.url).pathname,
          headers: Object.fromEntries(req.headers.entries()),
          rawBody,
          json: JSON.parse(rawBody),
          receivedAt: Date.now(),
        });
        return new Response("ok", { status: 200 });
      },
    });

    const w = new WebhookWorkerClient(workerBin, dd);
    try {
      // 1. Debounce 3 images + 1 text + HMAC
      const wh1 = await w.call("webhooks.create", {
        name: "Debounce + HMAC",
        url: `http://127.0.0.1:${srv.port}/deb`,
        signingSecret: HMAC_SECRET,
        channels: ["zalo"],
        debounceMs: 250,
        maxWaitMs: 3000,
      });

      // Verify webhooks.test also signs with HMAC-SHA256 & updates health
      const tRes = await w.call("webhooks.test", { id: wh1.ok.webhook.id });
      expect(tRes.ok.ok).toBe(true);
      expect(tRes.ok.status).toBe("ok");
      expect(tRes.ok.httpCode).toBe(200);
      expect(tRes.ok.errorCode).toBe("OK");
      expect(hits.length).toBe(1);
      expect(hits[0].json.test).toBe(true);
      const expectedTestSig =
        "sha256=" + createHmac("sha256", HMAC_SECRET).update(hits[0].rawBody).digest("hex");
      expect(hits[0].headers["x-rsale-signature-256"]).toBe(expectedTestSig);
      expect(hits[0].headers["x-rsale-event"]).toBe("message.inbound");
      expect(hits[0].headers["x-rsale-delivery"]).toMatch(/^whd-\d+-\d+-\d+$/);
      expect(hits[0].headers["user-agent"]).toBe("RSale-Webhook/0.1.0");
      hits.length = 0;

      // Insert 3 image messages with attachments (containing private remote_url/local_path that MUST NOT leak) + 1 text message
      const now = "2026-12-28T10:10:00Z";
      const imgMids: number[] = [];
      const attIds: number[] = [];
      for (let i = 0; i < 3; i++) {
        const mid = insertMsg(db, {
          conversationId: ids.cZaloDirect,
          senderIdentityId: ids.idZaloPeer,
          contentType: "image",
          text: null,
        });
        imgMids.push(mid);
        const aid = Number(
          db
            .query(
              "INSERT INTO message_attachments(message_id,attachment_type,file_name,mime_type,size_bytes,remote_url,local_path,created_at) VALUES(?,'image','img.jpg','image/jpeg',1024,'https://cdn.example.invalid/private-token','/tmp/secret/local.jpg',?)"
            )
            .run(mid, now).lastInsertRowid
        );
        attIds.push(aid);
      }
      await Bun.sleep(60);
      insertMsg(db, {
        conversationId: ids.cZaloDirect,
        senderIdentityId: ids.idZaloPeer,
        contentType: "text",
        text: "Báo giá 3 ảnh giúp mình",
      });

      await waitFor(() => hits.length === 1, 3000);
      await Bun.sleep(200);
      expect(hits.length).toBe(1);

      const debHit = hits[0];
      expect(debHit.json.test).toBe(false);
      expect(debHit.json.messageCount).toBe(4);
      expect(debHit.json.text).toBe("[image]\n[image]\n[image]\nBáo giá 3 ảnh giúp mình");
      expect(debHit.json.attachments).toEqual([
        { messageId: imgMids[0], attachmentId: attIds[0], kind: "image" },
        { messageId: imgMids[1], attachmentId: attIds[1], kind: "image" },
        { messageId: imgMids[2], attachmentId: attIds[2], kind: "image" },
      ]);
      expect(debHit.rawBody).not.toContain("cdn.example.invalid");
      expect(debHit.rawBody).not.toContain("/tmp/secret/local.jpg");
      const expectedDebSig =
        "sha256=" + createHmac("sha256", HMAC_SECRET).update(debHit.rawBody).digest("hex");
      expect(debHit.headers["x-rsale-signature-256"]).toBe(expectedDebSig);

      // Delete wh1 before next tests
      await w.call("webhooks.delete", { id: wh1.ok.webhook.id });
      hits.length = 0;

      // 2. maxWaitMs forces flush even while messages keep trickling inside debounceMs
      const wh2 = await w.call("webhooks.create", {
        name: "MaxWait",
        url: `http://127.0.0.1:${srv.port}/maxwait`,
        channels: ["zalo"],
        debounceMs: 800,
        maxWaitMs: 350,
      });
      const tStart = Date.now();
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "tick-1" });
      await Bun.sleep(150);
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "tick-2" });
      await Bun.sleep(150);
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "tick-3" });
      await waitFor(() => hits.length >= 1, 2000);
      const elapsed = hits[0].receivedAt - tStart;
      expect(elapsed).toBeLessThan(750); // flushed by maxWaitMs (~350ms), NOT debounceMs (800ms)
      expect(hits[0].headers["x-rsale-signature-256"]).toBeUndefined();
      await w.call("webhooks.delete", { id: wh2.ok.webhook.id });
      hits.length = 0;

      // 3. UTF-8 safe truncation <= 4000 bytes (no split multi-byte char) + B5: signed payload > 4096 B
      const BIG_SECRET = "whsec_signed_4kb_payload_verify_key";
      const wh3 = await w.call("webhooks.create", {
        name: "UTF8 Trunc Signed",
        url: `http://127.0.0.1:${srv.port}/utf8`,
        signingSecret: BIG_SECRET,
        channels: ["zalo"],
        debounceMs: 0,
      });
      const longUtf8 = "ế".repeat(1600); // 4800 bytes of 3-byte UTF-8 chars -> truncated to ~3999 B, full JSON > 4096 B
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: longUtf8 });
      await waitFor(() => hits.length === 1, 2000);
      const gotText: string = hits[0].json.text;
      expect(Buffer.byteLength(gotText, "utf8")).toBeLessThanOrEqual(4000);
      expect(Buffer.byteLength(gotText, "utf8")).toBeGreaterThanOrEqual(3996);
      expect(gotText).not.toContain("\uFFFD");
      expect(Buffer.byteLength(hits[0].rawBody, "utf8")).toBeGreaterThan(4096);
      const expectedBigSig =
        "sha256=" + createHmac("sha256", BIG_SECRET).update(hits[0].rawBody).digest("hex");
      expect(hits[0].headers["x-rsale-signature-256"]).toBe(expectedBigSig);
      await w.call("webhooks.delete", { id: wh3.ok.webhook.id });
      hits.length = 0;

      // 3b. B5: 512-byte signingSecret on webhooks.test -> 200 OK with valid HMAC-SHA256, worker stays alive
      const LONG_SECRET_512 = "s".repeat(512);
      const whLongSec = await w.call("webhooks.create", {
        name: "Long Secret 512B",
        url: `http://127.0.0.1:${srv.port}/long-sec`,
        signingSecret: LONG_SECRET_512,
        channels: ["zalo"],
      });
      const tLongRes = await w.call("webhooks.test", { id: whLongSec.ok.webhook.id });
      expect(tLongRes.ok.ok).toBe(true);
      expect(tLongRes.ok.status).toBe("ok");
      expect(tLongRes.ok.httpCode).toBe(200);
      expect(hits.length).toBe(1);
      const expectedLongSecSig =
        "sha256=" + createHmac("sha256", LONG_SECRET_512).update(hits[0].rawBody).digest("hex");
      expect(hits[0].headers["x-rsale-signature-256"]).toBe(expectedLongSecSig);
      expect((await w.call("ping")).ok).toBe("pong");
      await w.call("webhooks.delete", { id: whLongSec.ok.webhook.id });
      hits.length = 0;

      // 4. webhooks.delete cancels pending debounced batch
      const wh4 = await w.call("webhooks.create", {
        name: "Cancel On Delete",
        url: `http://127.0.0.1:${srv.port}/cancelled`,
        channels: ["zalo"],
        debounceMs: 400,
      });
      insertMsg(db, { conversationId: ids.cZaloDirect, senderIdentityId: ids.idZaloPeer, text: "pending-msg" });
      await Bun.sleep(100);
      await w.call("webhooks.delete", { id: wh4.ok.webhook.id });
      await Bun.sleep(500);
      expect(hits.length).toBe(0);
    } finally {
      await w.stop();
      srv.stop(true);
      db.close();
    }
  });

  test("retry 500/429 vs no-retry 400/404, audit.jsonl hygiene (0600, 0 secret/URL/body), non-blocking RPC, 0 zombie/FD leak & VmRSS < 20 MiB", async () => {
    const dd = makeDataDir();
    const db = initCrmDb(join(dd, "rsale.db"));
    const ids = seedChannelData(db);

    const SECRET_AUDIT = "whsec_audit_must_not_leak_555";
    const SECRET_PATH = "secret_path_segment_must_not_leak";
    const SECRET_BODY = "SENSITIVE_CUSTOMER_BODY_NEVER_IN_AUDIT";

    const counts: Record<string, number> = {
      flaky: 0,
      always500: 0,
      bad400: 0,
      notfound404: 0,
      slow: 0,
    };
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const p = new URL(req.url).pathname;
        await req.text();
        if (p.startsWith("/flaky")) {
          counts.flaky++;
          if (counts.flaky === 1) return new Response("err", { status: 500 });
          if (counts.flaky === 2) return new Response("rate", { status: 429 });
          return new Response("ok", { status: 200 });
        }
        if (p.startsWith("/always500")) {
          counts.always500++;
          return new Response("down", { status: 500 });
        }
        if (p.startsWith("/bad400")) {
          counts.bad400++;
          return new Response("bad", { status: 400 });
        }
        if (p.startsWith("/notfound404")) {
          counts.notfound404++;
          return new Response("nf", { status: 404 });
        }
        if (p.startsWith("/slow")) {
          counts.slow++;
          await Bun.sleep(700);
          return new Response("ok", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const w = new WebhookWorkerClient(workerBin, dd, {
      RSALE_WEBHOOK_POLL_MS: "50",
      RSALE_WEBHOOK_RETRY_DELAYS_MS: "60,120",
      RSALE_WEBHOOK_TIMEOUT_MS: "2500",
    });

    try {
      const wFlaky = (
        await w.call("webhooks.create", {
          name: "Flaky 500-429-200",
          url: `http://127.0.0.1:${srv.port}/flaky`,
          channels: ["zalo"],
          debounceMs: 0,
        })
      ).ok.webhook.id;

      // Baseline FD count after DB + WAL + SHM + lockfile are open
      const fdsStart = w.fdCount();

      const wAlways500 = (
        await w.call("webhooks.create", {
          name: "Always 500",
          url: `http://127.0.0.1:${srv.port}/always500/${SECRET_PATH}?token=audit_secret_q`,
          signingSecret: SECRET_AUDIT,
          channels: ["zalo"],
          debounceMs: 0,
        })
      ).ok.webhook.id;

      const w400 = (
        await w.call("webhooks.create", {
          name: "Bad 400",
          url: `http://127.0.0.1:${srv.port}/bad400`,
          channels: ["zalo"],
          debounceMs: 0,
        })
      ).ok.webhook.id;

      const w404 = (
        await w.call("webhooks.create", {
          name: "NotFound 404",
          url: `http://127.0.0.1:${srv.port}/notfound404`,
          channels: ["zalo"],
          debounceMs: 0,
        })
      ).ok.webhook.id;

      const wSlow = (
        await w.call("webhooks.create", {
          name: "Slow Endpoint",
          url: `http://127.0.0.1:${srv.port}/slow`,
          channels: ["zalo"],
          debounceMs: 0,
        })
      ).ok.webhook.id;

      insertMsg(db, {
        conversationId: ids.cZaloDirect,
        senderIdentityId: ids.idZaloPeer,
        text: SECRET_BODY,
      });

      // Non-blocking RPC check while slow delivery is in flight
      await waitFor(() => counts.slow >= 1, 2000);
      const t0 = Date.now();
      const pong = await w.call("ping");
      const rpcMs = Date.now() - t0;
      expect(pong.ok).toBe("pong");
      expect(rpcMs).toBeLessThan(150);

      // Wait for flaky (3 attempts -> 200) and always500 (3 attempts -> audit)
      await waitFor(() => counts.flaky === 3 && counts.always500 === 3, 4000);
      // Wait for slow delivery to finish too
      await Bun.sleep(900);

      // 400 and 404 MUST have 0 retries (exactly 1 attempt each)
      expect(counts.bad400).toBe(1);
      expect(counts.notfound404).toBe(1);

      // Verify DB health reflects outcomes
      const list = (await w.call("webhooks.list")).ok.webhooks as any[];
      const byId = new Map(list.map((x) => [x.id, x]));
      expect(byId.get(wFlaky).lastStatus).toBe("ok");
      expect(byId.get(wFlaky).lastHttpCode).toBe(200);
      expect(byId.get(wFlaky).failureCount).toBe(0);
      expect(byId.get(wAlways500).lastStatus).toBe("error");
      expect(byId.get(wAlways500).lastErrorCode).toBe("HTTP_5XX");
      expect(byId.get(wAlways500).failureCount).toBe(3);
      expect(byId.get(w400).lastErrorCode).toBe("HTTP_4XX");
      expect(byId.get(w404).lastErrorCode).toBe("HTTP_4XX");
      expect(byId.get(wSlow).lastStatus).toBe("ok");

      // Verify audit.jsonl: mode 0600, has final failures for always500/400/404, 0 URL/secret/body
      const auditPath = join(dd, "audit.jsonl");
      expect(existsSync(auditPath)).toBe(true);
      expect(statSync(auditPath).mode & 0o777).toBe(0o600);
      const auditRaw = readFileSync(auditPath, "utf8");
      expect(auditRaw).not.toContain(SECRET_AUDIT);
      expect(auditRaw).not.toContain(SECRET_PATH);
      expect(auditRaw).not.toContain("audit_secret_q");
      expect(auditRaw).not.toContain(SECRET_BODY);
      expect(auditRaw).not.toContain("127.0.0.1");

      const auditLines = auditRaw
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const targets = auditLines.map((e) => e.target);
      expect(targets).toContain(`webhook:${wAlways500}:HTTP_5XX`);
      expect(targets).toContain(`webhook:${w400}:HTTP_4XX`);
      expect(targets).toContain(`webhook:${w404}:HTTP_4XX`);
      expect(targets).not.toContain(`webhook:${wFlaky}:HTTP_5XX`);
      for (const e of auditLines) {
        expect(e.op).toBe("webhook.deliver");
        expect(e.status).toBe("error");
      }

      // Resource hygiene: VmRSS < 20 MiB, 0 FD leak, 0 zombie child processes
      const rssKb = w.vmRssKb();
      expect(rssKb).toBeGreaterThan(0);
      expect(rssKb).toBeLessThan(20 * 1024);

      const fdsEnd = w.fdCount();
      expect(fdsEnd).toBe(fdsStart);

      const ps = Bun.spawnSync(["ps", "-o", "stat=", "--ppid", String(w.pid)], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const childStats = ps.stdout.toString().trim();
      expect(childStats).not.toContain("Z");
      console.log(`rs732 webhook-worker perf: VmRSS=${(rssKb / 1024).toFixed(2)} MiB, FDs=${fdsStart}->${fdsEnd}, zombies=0`);
    } finally {
      await w.stop();
      srv.stop(true);
      db.close();
    }
  });

  test("RS #740: atomic rustsale.db (+ -wal/-shm) migration, symlink refusal, no-overwrite, and \\..\\ rejection", async () => {
    // 1. Atomic migration of regular rustsale.db + -wal + -shm on worker boot
    const ddMig = makeDataDir();
    const legPath = join(ddMig, "rustsale.db");
    const newPath = join(ddMig, "rsale.db");
    const seedDb = initCrmDb(legPath);
    seedDb.run("INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES ('MigLead', '', 'NEW', 0, '', 'Sys', '', '0909')");
    seedDb.close();
    writeFileSync(`${legPath}-wal`, Buffer.alloc(0));
    writeFileSync(`${legPath}-shm`, Buffer.alloc(0));

    const wMig = new WebhookWorkerClient(workerBin, `${ddMig}/`);
    try {
      expect((await wMig.call("ping")).ok).toBe("pong");
      expect(existsSync(newPath)).toBe(true);
      expect(existsSync(legPath)).toBe(false);
      expect(existsSync(`${legPath}-wal`)).toBe(false);
      expect(existsSync(`${legPath}-shm`)).toBe(false);
      const vdb = new Database(newPath, { readonly: true });
      const row = vdb.query("SELECT name FROM leads WHERE phone = '0909'").get() as { name: string };
      expect(row.name).toBe("MigLead");
      vdb.close();
    } finally {
      await wMig.stop();
    }

    // 2. Refuse migration when rustsale.db is a symlink
    const ddSym = makeDataDir();
    const extTarget = join(tmpRoot, "rs740-ext-target.db");
    const extDb = initCrmDb(extTarget);
    extDb.close();
    symlinkSync(extTarget, join(ddSym, "rustsale.db"));

    const wSym = new WebhookWorkerClient(workerBin, ddSym);
    try {
      expect((await wSym.call("ping")).ok).toBe("pong");
      // Symlink must NOT have been migrated or unlinked; target untouched
      expect(lstatSync(join(ddSym, "rustsale.db")).isSymbolicLink()).toBe(true);
      expect(existsSync(extTarget)).toBe(true);
    } finally {
      await wSym.stop();
    }

    // 3. Never overwrite existing rsale.db when rustsale.db also exists
    const ddNc = makeDataDir();
    const curDb = initCrmDb(join(ddNc, "rsale.db"));
    curDb.run("INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES ('KeepCurrent', '', 'NEW', 0, '', 'Sys', '', '0911')");
    curDb.close();
    const oldDb = initCrmDb(join(ddNc, "rustsale.db"));
    oldDb.run("INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES ('OldLegacy', '', 'NEW', 0, '', 'Sys', '', '0911')");
    oldDb.close();

    const wNc = new WebhookWorkerClient(workerBin, ddNc);
    try {
      expect((await wNc.call("ping")).ok).toBe("pong");
      expect(existsSync(join(ddNc, "rustsale.db"))).toBe(true);
      const vdb2 = new Database(join(ddNc, "rsale.db"), { readonly: true });
      const row2 = vdb2.query("SELECT name FROM leads WHERE phone = '0911'").get() as { name: string };
      expect(row2.name).toBe("KeepCurrent");
      vdb2.close();
    } finally {
      await wNc.stop();
    }

    // 4. Reject backslash traversal `..\` and UNC `\\server\share` in --data-dir
    const bad = Bun.spawnSync([workerBin, "--data-dir", `${ddNc}\\..\\escape`, "--stdio"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bad.exitCode).toBe(2);

    const unc = Bun.spawnSync([workerBin, "--data-dir", "\\\\server\\share", "--stdio"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(unc.exitCode).toBe(2);
  });
});
