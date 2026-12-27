/**
 * RS #422 (Mũi 1, phần 3+4): `zalo.sync_group_history` (cursor / hasMore / nextCursor, inbound/outbound,
 * idempotency, lead inheritance) + audit WS ingest (cmd 501/521, self_listen, 510/511 history arrays).
 *
 * Chạy trên binary Rul thật (`scripts/v4/build-rul-zalo-worker.sh`), mock Zalo qua loopback,
 * DB tạm dưới /tmp (không bao giờ chạm DB thật của chủ sở hữu). Không log nội dung tin/cookie.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const SELF_UID = "84900001111";

function applySchema(target: Database): void {
  for (const stmt of readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) target.exec(sql);
  }
}
const md5Hex = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
function deriveZcidKey(zcid: string, zcidExt: string): Buffer {
  const n = md5Hex(zcidExt).toUpperCase();
  const even = [...n].filter((_, i) => i % 2 === 0);
  const zEven = [...zcid].filter((_, i) => i % 2 === 0);
  const zOdd = [...zcid].filter((_, i) => i % 2 === 1).reverse();
  return Buffer.from(even.slice(0, 8).join("") + zEven.slice(0, 12).join("") + zOdd.slice(0, 12).join(""), "utf8");
}
function aesCbcEncrypt(key: Buffer, plain: string): string {
  const c = createCipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, ZERO_IV);
  return Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()]).toString("base64");
}
function aesCbcDecrypt(key: Buffer, b64: string): string {
  const d = createDecipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, ZERO_IV);
  return Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]).toString("utf8");
}
const encodeZaloResp = (obj: unknown) =>
  Response.json({ error_code: 0, error_message: "Successful.", data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify(obj)) });

const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitUntil timeout");
    await sleep(40);
  }
}

// ---------------------------------------------------------------------------------------------
// Worker stdio client (line-delimited JSON; events + replies)
// ---------------------------------------------------------------------------------------------
class Worker {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  stderr = "";
  private reqId = 100;
  private buf = "";
  constructor(bin: string, args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn({ cmd: [bin, ...args], stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    (async () => {
      const dec = new TextDecoder();
      const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.buf += dec.decode(value, { stream: true });
          let i = this.buf.indexOf("\n");
          while (i !== -1) {
            const l = this.buf.slice(0, i).trim();
            this.buf = this.buf.slice(i + 1);
            if (l) {
              try {
                this.lines.push(JSON.parse(l));
              } catch {
                this.lines.push({ _raw: l });
              }
            }
            i = this.buf.indexOf("\n");
          }
        }
      } catch {}
    })();
    (async () => {
      const dec = new TextDecoder();
      const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.stderr += dec.decode(value, { stream: true });
        }
      } catch {}
    })();
  }
  /** Sends a request and returns its reply plus the events the worker emitted before that reply. */
  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 15000): Promise<{ reply: any; events: any[] }> {
    const id = ++this.reqId;
    const stdin = this.proc.stdin as import("bun").FileSink;
    const mark = this.lines.length;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    await waitUntil(() => this.lines.slice(mark).some((m) => m.id === id), timeoutMs);
    const slice = this.lines.slice(mark);
    const idx = slice.findIndex((m) => m.id === id);
    return { reply: slice[idx], events: slice.slice(0, idx).filter((m) => m.event) };
  }
  async close() {
    try {
      (this.proc.stdin as import("bun").FileSink).end();
    } catch {}
    try {
      this.proc.kill();
    } catch {}
    await this.proc.exited.catch(() => {});
  }
}

let rootDir = "";
let binPath = "";

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), "rs422-gsync-"));
  // Optional: test an already-built worker (e.g. a shadow build) instead of building from this checkout.
  const prebuilt = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS422_ZALO_WORKER_BIN;
  if (prebuilt) {
    binPath = prebuilt;
    expect(existsSync(binPath)).toBe(true);
    return;
  }
  const built = Bun.spawnSync({ cmd: ["bash", BUILD_SCRIPT, join(rootDir, "bin")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`build failed: ${built.stdout.toString()}\n${built.stderr.toString()}`);
  binPath = join(rootDir, "bin", "rsale-zalo-worker");
  expect(existsSync(binPath)).toBe(true);
});
afterAll(() => {
  if (rootDir && existsSync(rootDir)) rmSync(rootDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Part A: zalo.sync_group_history + conversationNetwork.syncZaloGroupHistory
// ---------------------------------------------------------------------------------------------
describe("zalo.sync_group_history (shared group-history ingester)", () => {
  let dataDir = "";
  let db: Database;
  let server: ReturnType<typeof Bun.serve>;
  let worker: Worker;
  const histCalls: any[] = [];
  /** Each test installs the page it wants the mock to serve for /api/cm/getrecentv2|getoldv2. */
  let pageFor: (p: any) => unknown = () => ({ groupMsgs: [] });

  const T0 = 1734220800000; // 2024-12-15T00:00:00.000Z

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "rs422-gsync-a-"));
    const dbPath = join(dataDir, "rustsale.db");
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const q: Record<string, string> = {};
        url.searchParams.forEach((v, k) => (q[k] = v));
        if (url.pathname === "/api/login/getLoginInfo") {
          const key = deriveZcidKey(q["zcid"] ?? "", q["zcid_ext"] ?? "");
          const base = `http://127.0.0.1:${server.port}`;
          const inner = {
            uid: SELF_UID,
            zpw_enk: SECRET_KEY_B64,
            zpw_service_map_v3: { chat: [base], group: [base], friend: [base], file: [base], profile: [base], group_cloud_message: [base] },
            zpw_ws: [],
          };
          return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify({ error_code: 0, data: inner })) });
        }
        if (url.pathname === "/api/login/getServerInfo") {
          return Response.json({ error_code: 0, data: { settings: { features: {} } } });
        }
        let enc = q["params"] ?? "";
        if (!enc && req.method === "POST") enc = new URLSearchParams(await req.text()).get("params") ?? "";
        const params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : {};
        if (url.pathname === "/api/cm/getrecentv2" || url.pathname === "/api/cm/getoldv2") {
          params.__path = url.pathname;
          histCalls.push(params);
          return encodeZaloResp(pageFor(params));
        }
        return Response.json({ error_code: -1, error_message: `unexpected ${url.pathname}` }, { status: 404 });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    db = openDb(dbPath);
    applySchema(db);
    db.exec("DROP TABLE IF EXISTS zalo_sessions;");
    db.exec(`CREATE TABLE zalo_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, imei TEXT NOT NULL UNIQUE, user_agent TEXT NOT NULL,
      cookies_json TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'vi', zalo_uid TEXT, display_name TEXT, avatar TEXT,
      auth_status TEXT NOT NULL DEFAULT 'valid', last_verified_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`);
    const now = "2026-12-15T00:00:00Z";
    const cookies = '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]';
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at, self_external_id)
        VALUES (1, 'zalo', 'IMEI-001', 'Sales 1', 'connected', '${now}', '${now}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, zalo_uid, display_name, auth_status)
        VALUES ('IMEI-001', 'Mozilla/5.0 RS422', '${cookies}', 'vi', '${SELF_UID}', 'Sales 1', 'valid');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
        VALUES (10, 1, 'uid_alice', 'direct', 'Alice', '${now}', '${now}'),
               (21, 1, 'grp_pg', 'group', 'Group paging', '${now}', '${now}'),
               (22, 1, 'grp_odd', 'group', 'Group odd shapes', '${now}', '${now}'),
               (23, 1, 'grp_loop', 'group', 'Group loop', '${now}', '${now}'),
               (24, 1, 'grp_clamp', 'group', 'Group clamp', '${now}', '${now}'),
               (25, 1, 'grp_snake', 'group', 'Group snake', '${now}', '${now}');
    `);
    // legacy (channel_account_id IS NULL) identity bound to a lead -> must be inherited by the per-account identity
    const leadCols = db.query("PRAGMA table_info(leads)").all() as any[];
    expect(leadCols.length).toBeGreaterThan(0);
    db.exec(`INSERT INTO leads (id, name, company, status, last_activity, owner, email, phone) VALUES (1, 'Khach M1', '', 'new', '', '', '', '0900000001')`);
    db.exec(`INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (1, 'zalo', NULL, 'zalo_uid', 'uid_m1', 'Legacy M1', '${now}', '${now}')`);
    db.close();
    chmodSync(dbPath, 0o600);
    db = openDb(dbPath);

    worker = new Worker(binPath, ["--stdio", "--data-dir", dataDir, "--zalo-base-url", baseUrl]);
    const { reply } = await worker.rpc("ping");
    expect(reply.ok).toBe("pong");
  });
  afterAll(async () => {
    await worker?.close();
    try {
      server?.stop(true);
    } catch {}
    try {
      db?.close();
    } catch {}
    if (dataDir && existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  });

  const msgs = (conv: number) =>
    db
      .query(
        `SELECT m.provider_message_id AS id, m.direction, m.text_content AS text, m.content_type AS ct, m.provider_timestamp AS ts,
                m.status, i.external_id AS sender, m.reply_to_message_id AS reply
           FROM messages m LEFT JOIN channel_identities i ON i.id = m.sender_identity_id
          WHERE m.conversation_id = ?1 ORDER BY m.provider_message_id`,
      )
      .all(conv) as any[];

  test("1. page 1: no cursor, count clamped, inbound/outbound, ISO ts, identity + lead inheritance, event, nextCursor/hasMore", async () => {
    pageFor = () => ({
      groupMsgs: [
        { msgId: "p1_a", cliMsgId: "c_a", uidFrom: "uid_m1", dName: "Minh", content: "Chao nhom", ts: String(T0), msgType: "webchat" },
        { msgId: "p1_b", cliMsgId: "c_b", uidFrom: "0", content: "Em tra loi", ts: T0 + 1000 },
        { msgId: "p1_c", cliMsgId: "c_c", uidFrom: SELF_UID, dName: "Sales 1", content: { title: "Anh san pham" }, ts: T0 + 2000, msgType: "chat.photo" },
        { msgId: "p1_d", uidFrom: "uid_m2", dName: "Lan", content: "Co quote", ts: T0 + 3000, quote: { globalMsgId: "p1_a" } },
      ],
      hasMore: 1,
      lastMsgId: "cur_2",
    });
    histCalls.length = 0;
    const { reply, events } = await worker.rpc("zalo.sync_group_history", { conversationId: 21, count: 500 });
    expect(reply.ok).toEqual({ added: 4, ingested: 4, nextCursor: "cur_2", hasMore: true, isOld: false });
    expect(histCalls[0].groupId).toBe("rp_pg"); // leading 'g' of the thread id is stripped (zca-js getCloudMessage)
    expect(histCalls[0].count).toBe(50);
    expect(String(histCalls[0].globalMsgId ?? "")).toMatch(/^(0|)$/);
    expect(histCalls[0].__path).toBe("/api/cm/getrecentv2");

    const rows = msgs(21);
    expect(rows.map((r) => [r.id, r.direction, r.sender])).toEqual([
      ["p1_a", "inbound", "uid_m1"],
      ["p1_b", "outbound", null],
      ["p1_c", "outbound", SELF_UID],
      ["p1_d", "inbound", "uid_m2"],
    ]);
    expect(rows[0].ts).toBe(iso(T0));
    expect(rows[0].text).toBe("Chao nhom");
    expect(rows[2].ct).toBe("image");
    expect(rows[2].text).toBe("Anh san pham"); // content object -> title
    expect(rows[3].reply).toBe(rows[0].id === "p1_a" ? (db.query("SELECT id FROM messages WHERE provider_message_id='p1_a' AND conversation_id=21").get() as any).id : -1);

    const ident = db.query("SELECT lead_id, display_name FROM channel_identities WHERE channel_account_id=1 AND external_id='uid_m1'").get() as any;
    expect(ident.lead_id).toBe(1); // inherited from the legacy row
    expect(ident.display_name).toBe("Minh");
    expect(db.query("SELECT COUNT(*) c FROM channel_identities WHERE channel_account_id=1 AND external_id='0'").get()).toEqual({ c: 0 });
    expect((db.query("SELECT last_message_at FROM channel_conversations WHERE id=21").get() as any).last_message_at).toBe(iso(T0 + 3000));

    const inv = events.filter((e) => e.event === "conversation-invalidated" && e.data?.conversationId === 21);
    expect(inv.length).toBe(1);
    expect(inv[0].data.channel).toBe("zalo");
  });

  test("2. page 2 via cursor: dup skipped (idempotent), terminal page => nextCursor null, hasMore false", async () => {
    pageFor = (p) =>
      p.globalMsgId === "cur_2"
        ? {
            groupMsgs: [
              { msgId: "p1_d", uidFrom: "uid_m2", content: "Co quote", ts: T0 + 3000 }, // dup of page 1
              { msgId: "p2_a", cliMsgId: "c_p2a", uidFrom: "uid_m3", dName: "Nam", content: "Tin cu hon", ts: T0 - 5000 },
            ],
            hasMore: 0,
            lastMsgId: "",
          }
        : { groupMsgs: [] };
    histCalls.length = 0;
    const r = await worker.rpc("zalo.sync_group_history", { conversationId: 21, cursor: "cur_2" });
    expect(r.reply.ok).toEqual({ added: 1, ingested: 2, nextCursor: null, hasMore: false, isOld: false });
    expect(histCalls[0].globalMsgId).toBe("cur_2");
    expect(histCalls[0].__path).toBe("/api/cm/getrecentv2");
    expect(histCalls[0].count).toBe(50);
    // monotonic: an older message must not pull last_message_at backwards
    expect((db.query("SELECT last_message_at FROM channel_conversations WHERE id=21").get() as any).last_message_at).toBe(iso(T0 + 3000));
    expect(msgs(21).length).toBe(5);

    // rerun everything => 0 added, no invalidation event
    const again = await worker.rpc("zalo.sync_group_history", { conversationId: 21, cursor: "cur_2" });
    expect(again.reply.ok).toEqual({ added: 0, ingested: 2, nextCursor: null, hasMore: false, isOld: false });
    expect(again.events.filter((e) => e.event === "conversation-invalidated").length).toBe(0);
    expect(msgs(21).length).toBe(5);
  });

  test("3. weird shapes: content null/object without text, quote {} / missing fields, no cliMsgId, number ts/msgId, item without msgId skipped", async () => {
    pageFor = () => ({
      groupMsgs: [
        { msgId: "w_1", uidFrom: "uid_x", content: null, ts: T0, quote: {} },
        { msgId: 7777, uidFrom: "uid_x", content: { href: "https://x.test/f" }, ts: T0 + 10, quote: { cliMsgId: "zz" } },
        { msgId: "w_3", uidFrom: "uid_x", content: { description: "mo ta" }, ts: "not-a-number" },
        { cliMsgId: "no_msg_id", uidFrom: "uid_x", content: "bi bo qua", ts: T0 },
        "garbage",
        42,
        { msgId: "w_5", content: "khong uidFrom", ts: T0 + 20 },
      ],
    });
    const r = await worker.rpc("zalo.sync_group_history", { conversationId: 22 });
    expect(r.reply.ok.added).toBe(4);
    expect(r.reply.ok.hasMore).toBe(false);
    expect(r.reply.ok.nextCursor).toBeNull();
    const rows = msgs(22);
    expect(rows.map((x) => x.id)).toEqual(["7777", "w_1", "w_3", "w_5"]);
    expect(rows.find((x) => x.id === "w_3")?.text).toBe("mo ta");
    expect(rows.find((x) => x.id === "w_1")?.text).toBeNull();
    expect(rows.find((x) => x.id === "w_3")?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/); // bad ts -> now
    expect(rows.find((x) => x.id === "w_5")?.direction).toBe("inbound");
    // worker still alive and responsive
    expect((await worker.rpc("ping")).reply.ok).toBe("pong");
  });

  test("4. hasMore is false when the provider repeats the input cursor (loop guard) or lastActionId is empty", async () => {
    pageFor = () => ({ groupMsgs: [{ msgId: "l_1", uidFrom: "uid_m1", content: "x", ts: T0 }], hasMore: 1, lastMsgId: "same_cur" });
    const a = await worker.rpc("zalo.sync_group_history", { conversationId: 23, cursor: "same_cur" });
    expect(a.reply.ok).toEqual({ added: 1, ingested: 1, nextCursor: "same_cur", hasMore: false, isOld: false });
    pageFor = () => ({ groupMsgs: [], hasMore: 1, lastMsgId: "" });
    const b = await worker.rpc("zalo.sync_group_history", { conversationId: 23 });
    expect(b.reply.ok).toEqual({ added: 0, ingested: 0, nextCursor: null, hasMore: false, isOld: false });
    pageFor = () => ({ groupMsgs: [{ msgId: "l_2", uidFrom: "uid_m1", content: "y", ts: T0 }], hasMore: 1, lastMsgId: "next_cur" });
    const c = await worker.rpc("zalo.sync_group_history", { conversationId: 23 });
    expect(c.reply.ok).toEqual({ added: 1, ingested: 1, nextCursor: "next_cur", hasMore: true, isOld: false });
  });

  test("5. count clamp 1..50 (default 50) and snake_case aliases conversation_id / last_action_id", async () => {
    pageFor = () => ({ groupMsgs: [] });
    histCalls.length = 0;
    await worker.rpc("zalo.sync_group_history", { conversationId: 24, count: 0 });
    await worker.rpc("zalo.sync_group_history", { conversationId: 24, count: -7 });
    await worker.rpc("zalo.sync_group_history", { conversationId: 24, count: 12 });
    await worker.rpc("zalo.sync_group_history", { conversationId: 24 });
    expect(histCalls.map((p) => Number(p.count))).toEqual([1, 1, 12, 50]);
    histCalls.length = 0;
    pageFor = () => ({ groupMsgs: [{ msgId: "s_1", uidFrom: "u", content: "z", ts: T0 }] });
    const r = await worker.rpc("zalo.sync_group_history", { conversation_id: 25, last_action_id: "snake_cur" });
    expect(r.reply.ok.added).toBe(1);
    expect(histCalls[0].globalMsgId).toBe("snake_cur");
    expect(histCalls[0].groupId).toBe("rp_snake"); // leading 'g' stripped
  });

  test("6. invalid input: missing/zero/unknown conversation, direct conversation, oversized cursor => error, nothing written", async () => {
    const before = (db.query("SELECT COUNT(*) c FROM messages").get() as any).c;
    for (const args of [{}, { conversationId: 0 }, { conversationId: 99999 }, { conversationId: 10 }, { conversationId: 21, cursor: "x".repeat(600) }]) {
      const r = await worker.rpc("zalo.sync_group_history", args);
      expect(r.reply.ok).toBeUndefined();
      expect(r.reply.error ?? r.reply.err).toBeTruthy();
    }
    expect((db.query("SELECT COUNT(*) c FROM messages").get() as any).c).toBe(before);
    expect((await worker.rpc("ping")).reply.ok).toBe("pong");
  });

  test("7. conversationNetwork.syncZaloGroupHistory keeps returning the integer `added`", async () => {
    pageFor = () => ({ groupMsgs: [{ msgId: "legacy_1", uidFrom: "uid_m1", content: "n", ts: T0 }, { msgId: "legacy_2", uidFrom: "uid_m2", content: "m", ts: T0 }] });
    const a = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 25, count: 50 });
    expect(a.reply.ok).toBe(2);
    const b = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 25, count: 50 });
    expect(b.reply.ok).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Part B: WS ingest audit — cmd 501 / 521 / self_listen / 510 / 511
// ---------------------------------------------------------------------------------------------
function encodeFrame(cmd: number, sub: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(4);
  hdr[0] = 1;
  hdr[1] = cmd & 0xff;
  hdr[2] = (cmd >> 8) & 0xff;
  hdr[3] = sub & 0xff;
  return Buffer.concat([hdr, body]);
}
function decodeFrame(buf: Buffer): { cmd: number; json: any } {
  let json: any = {};
  try {
    json = JSON.parse(buf.subarray(4).toString("utf8"));
  } catch {}
  return { cmd: buf[1]! | (buf[2]! << 8), json };
}
function encryptedPayload(type: number, key: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  if (type === 0) return { encrypt: 0, data: plain.toString("utf8") };
  const deflated = zlib.deflateSync(plain);
  if (type === 1) return { encrypt: 1, data: deflated.toString("base64") };
  const iv = randomBytes(16);
  const aad = randomBytes(16);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(type === 2 ? deflated : plain), c.final()]);
  return { encrypt: type, data: encodeURIComponent(Buffer.concat([iv, aad, ct, c.getAuthTag()]).toString("base64")) };
}

describe("WS ingest audit (501/521/self_listen/510/511)", () => {
  const WS_SELF = "90005";
  const T1 = 1734300000000;

  test("self_listen + 501 + 521 + 510/511 history arrays are fully ingested (direction, thread, identity, last_message_at, deltas)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rs422-gsync-b-"));
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = join(dataDir, "rustsale.db");
    const seed = openDb(dbPath);
    applySchema(seed);
    seed.exec(
      "CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));",
    );
    seed
      .query(
        "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES ('zalo', ?1, 'WS Owner', 1, 'connected', '{}', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', ?1)",
      )
      .run(WS_SELF);
    seed
      .query(
        "INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-422', 'zca-rl-test/1.0', ?1, 'vi', 'WS Owner', 'valid', ?2, 1)",
      )
      .run('[{"name":"zpw_sek","value":"ws_tok","domain":"chat.zalo.me","path":"/"}]', WS_SELF);
    seed.close();
    chmodSync(dbPath, 0o600);

    const cipherKey = randomBytes(32);
    const secretKeyB64 = Buffer.from("fedcba9876543210fedcba9876543210", "utf8").toString("base64");
    const lastIdsSeen: Record<string, unknown[]> = { "510": [], "511": [] };

    const ws = Bun.serve<{}>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response("ws", { status: 400 });
      },
      websocket: {
        open(sock) {
          sock.send(encodeFrame(1, 1, { key: cipherKey.toString("base64") }));
          // live pushes: 1:1 inbound, 1:1 self_listen ("0"), 1:1 self_listen (own uid), group w/ object content + empty quote
          sock.send(
            encodeFrame(501, 0, encryptedPayload(0, cipherKey, {
              data: {
                msgs: [
                  { msgId: "w_in", cliMsgId: "wc_in", uidFrom: "88001", idTo: WS_SELF, dName: "Khach A", ts: String(T1), msgType: "webchat", content: "Xin chao" },
                  { msgId: "w_self0", cliMsgId: "wc_s0", uidFrom: "0", idTo: "88001", ts: String(T1 + 1000), msgType: "webchat", content: "Shop tra loi (self_listen)" },
                  { msgId: "w_selfu", cliMsgId: "wc_su", uidFrom: WS_SELF, idTo: "88002", dName: "WS Owner", ts: String(T1 + 2000), msgType: "webchat", content: { title: "Tieu de object" } },
                ],
              },
            })),
          );
          sock.send(
            encodeFrame(521, 0, encryptedPayload(1, cipherKey, {
              data: {
                groupMsgs: [
                  { msgId: "g_in", cliMsgId: "gc_in", uidFrom: "88003", idTo: "grp_ws1", dName: "Thanh vien", ts: String(T1 + 3000), msgType: "chat.photo", content: { title: "Anh", href: "https://cdn.test/p.jpg" }, quote: {} },
                  { msgId: "g_self0", uidFrom: "0", idTo: "grp_ws1", ts: String(T1 + 4000), msgType: "webchat", content: "Em trong nhom (self_listen)" },
                ],
              },
            })),
          );
        },
        message(sock, raw) {
          if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
          const f = decodeFrame(Buffer.from(raw));
          if (f.cmd === 510) {
            lastIdsSeen["510"]!.push(f.json.lastId);
            // first request (lastId null) -> history page with a 1:1 inbound + an outbound; later -> empty
            const msgs =
              f.json.lastId == null
                ? [
                    { msgId: "h_510_in", cliMsgId: "hc1", uidFrom: "88004", idTo: WS_SELF, dName: "Khach Cu", ts: String(T1 - 60000), msgType: "webchat", content: "Tin lich su den" },
                    { msgId: "h_510_out", cliMsgId: "hc2", uidFrom: "0", idTo: "88004", ts: String(T1 - 30000), msgType: "webchat", content: "Tin lich su di" },
                  ]
                : [];
            sock.send(encodeFrame(510, 1, encryptedPayload(2, cipherKey, { data: { msgs } })));
          } else if (f.cmd === 511) {
            lastIdsSeen["511"]!.push(f.json.lastId);
            const groupMsgs =
              f.json.lastId == null
                ? [
                    { msgId: "h_511_in", cliMsgId: "hg1", uidFrom: "88005", idTo: "grp_ws2", dName: "TV Cu", ts: String(T1 - 20000), msgType: "webchat", content: "Lich su nhom" },
                    { msgId: "h_511_out", uidFrom: WS_SELF, idTo: "grp_ws2", ts: String(T1 - 10000), msgType: "webchat", content: { description: "Tu nhom (own uid)" }, quote: { globalMsgId: "h_511_in" } },
                  ]
                : [];
            sock.send(encodeFrame(511, 1, encryptedPayload(2, cipherKey, { data: { groupMsgs } })));
          } else if (f.cmd === 610) {
            sock.send(encodeFrame(610, 1, encryptedPayload(2, cipherKey, { data: { reacts: [] } })));
          } else if (f.cmd === 611) {
            sock.send(encodeFrame(611, 1, encryptedPayload(2, cipherKey, { data: { reactGroups: [] } })));
          }
        },
      },
    });
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("getLoginInfo")) {
          const key = deriveZcidKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = { uid: WS_SELF, zpw_enk: secretKeyB64, zpw_ws: [`ws://127.0.0.1:${ws.port}/ws1`], zpw_service_map_v3: {} };
          return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = new Worker(binPath, ["--stdio", "--data-dir", dataDir], { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${http.port}` });
    try {
      const wanted = ["w_in", "w_self0", "w_selfu", "g_in", "g_self0", "h_510_in", "h_510_out", "h_511_in", "h_511_out"];
      const deltaIds = () => w.lines.filter((e) => e.event === "conversation-message-delta").map((e) => e.data?.message?.providerMessageId);
      await waitUntil(() => wanted.every((id) => deltaIds().includes(id)), 15000);

      const rdb = openReadOnly(dbPath);
      const row = (id: string) =>
        rdb
          .query(
            `SELECT m.direction, m.text_content AS text, m.content_type AS ct, c.external_thread_id AS thread, c.kind, c.last_message_at AS lma, i.external_id AS sender
               FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id
               LEFT JOIN channel_identities i ON i.id = m.sender_identity_id WHERE m.provider_message_id = ?1`,
          )
          .get(id) as any;

      // 501 (1:1)
      expect(row("w_in")).toMatchObject({ direction: "inbound", thread: "88001", text: "Xin chao", sender: "88001" });
      // self_listen: uidFrom "0" -> outbound, thread = idTo
      expect(row("w_self0")).toMatchObject({ direction: "outbound", thread: "88001" });
      // own uid -> outbound, thread = idTo, content object -> title
      expect(row("w_selfu")).toMatchObject({ direction: "outbound", thread: "88002", text: "Tieu de object" });
      // 521 (group)
      expect(row("g_in")).toMatchObject({ direction: "inbound", thread: "grp_ws1", kind: "group", ct: "image", sender: "88003" });
      expect(row("g_self0")).toMatchObject({ direction: "outbound", thread: "grp_ws1", kind: "group" });
      // 510 / 511 history arrays
      expect(row("h_510_in")).toMatchObject({ direction: "inbound", thread: "88004", text: "Tin lich su den" });
      expect(row("h_510_out")).toMatchObject({ direction: "outbound", thread: "88004" });
      expect(row("h_511_in")).toMatchObject({ direction: "inbound", thread: "grp_ws2", kind: "group" });
      expect(row("h_511_out")).toMatchObject({ direction: "outbound", thread: "grp_ws2", text: "Tu nhom (own uid)" });

      // identities per account + last_message_at set on every touched conversation
      for (const uid of ["88001", "88003", "88004", "88005"]) {
        expect(rdb.query("SELECT COUNT(*) c FROM channel_identities WHERE channel_account_id=1 AND external_id=?1").get(uid)).toEqual({ c: 1 });
      }
      expect(rdb.query("SELECT COUNT(*) c FROM channel_identities WHERE external_id='0'").get()).toEqual({ c: 0 });
      const nullLma = rdb.query("SELECT COUNT(*) c FROM channel_conversations WHERE last_message_at IS NULL").get() as any;
      expect(nullLma.c).toBe(0);

      // events: every message produced a delta (carrying the right direction) and a conversation-invalidated
      const delta = (id: string) => w.lines.find((e) => e.event === "conversation-message-delta" && e.data?.message?.providerMessageId === id);
      expect(delta("w_self0")?.data.message.direction).toBe("outbound");
      expect(delta("w_in")?.data.message.direction).toBe("inbound");
      expect(w.lines.filter((e) => e.event === "conversation-invalidated").length).toBeGreaterThanOrEqual(1);

      // 510/511 are asked with lastId null first, then paged by the worker (no ingestion duplicates)
      expect(lastIdsSeen["510"]![0]).toBeNull();
      expect(lastIdsSeen["511"]![0]).toBeNull();
      expect((rdb.query("SELECT COUNT(*) c FROM messages").get() as any).c).toBe(wanted.length);
      rdb.close();
    } finally {
      await w.close();
      http.stop(true);
      ws.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
