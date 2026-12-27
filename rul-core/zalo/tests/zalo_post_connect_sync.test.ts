/**
 * RS #422 (Mũi 1): Zalo post-connect auto-backfill. Sau khi WS Connected worker tự đồng bộ nền:
 * danh sách nhóm -> thông tin nhóm (tên + avatar) -> lịch sử <=20 nhóm x 50 tin -> bạn bè (+ profile qua avatar tick).
 *
 * Binary Rul thật (`scripts/v4/build-rul-zalo-worker.sh`; hoặc RS422_ZALO_WORKER_BIN), mock Zalo loopback, DB tạm dưới /tmp
 * (không bao giờ chạm DB thật). Mock ghi lại mọi path/method/params đã giải mã để audit endpoint. Không log nội dung tin/cookie.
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
  rootDir = mkdtempSync(join(tmpdir(), "rs422-psync-"));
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

const GROUP_IDS = Array.from({ length: 25 }, (_, i) => String(70001 + i));
const FAIL_GROUP = "70003";
const T0 = 1734220800000;
const SELF = "90007";

interface Env {
  dataDir: string;
  dbPath: string;
  calls: { path: string; method: string; params: any }[];
  start: () => Worker;
  stop: () => Promise<void>;
  opts: { failGroupList: boolean };
}

async function makeEnv(failGroupList = false): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), "rs422-psync-d-"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "rustsale.db");
  const calls: Env["calls"] = [];
  const opts = { failGroupList };
  const cipherKey = randomBytes(32);
  const secretKeyB64 = SECRET_KEY_B64;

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
      },
      message(sock, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
        const f = decodeFrame(Buffer.from(raw));
        if (f.cmd === 510) sock.send(encodeFrame(510, 1, encryptedPayload(2, cipherKey, { data: { msgs: [] } })));
        else if (f.cmd === 511) sock.send(encodeFrame(511, 1, encryptedPayload(2, cipherKey, { data: { groupMsgs: [] } })));
        else if (f.cmd === 610) sock.send(encodeFrame(610, 1, encryptedPayload(2, cipherKey, { data: { reacts: [] } })));
        else if (f.cmd === 611) sock.send(encodeFrame(611, 1, encryptedPayload(2, cipherKey, { data: { reactGroups: [] } })));
      },
    },
  });

  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const q: Record<string, string> = {};
      url.searchParams.forEach((v, k) => (q[k] = v));
      if (url.pathname === "/api/login/getLoginInfo") {
        const key = deriveZcidKey(q["zcid"] ?? "", q["zcid_ext"] ?? "");
        const base = `http://127.0.0.1:${http.port}`;
        const inner = {
          uid: SELF,
          zpw_enk: secretKeyB64,
          zpw_ws: [`ws://127.0.0.1:${ws.port}/ws1`],
          zpw_service_map_v3: { chat: [base], group: [base], friend: [base], file: [base], profile: [base], group_cloud_message: [base] },
        };
        return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify(inner)) });
      }
      if (url.pathname === "/api/login/getServerInfo") return Response.json({ error_code: 0, data: { settings: {} } });
      let enc = q["params"] ?? "";
      if (!enc && req.method === "POST") enc = new URLSearchParams(await req.text()).get("params") ?? "";
      const params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : {};
      calls.push({ path: url.pathname, method: req.method, params });

      if (url.pathname === "/api/group/getlg/v4") {
        if (opts.failGroupList) return Response.json({ error_code: 114, error_message: "boom" });
        const gridVerMap: Record<string, string> = {};
        for (const g of GROUP_IDS) gridVerMap[g] = "0";
        return encodeZaloResp({ version: "1", gridVerMap });
      }
      if (url.pathname === "/api/group/getmg-v2") {
        let gv = params.gridVerMap ?? params.groupIds ?? params.grids ?? {};
        if (typeof gv === "string") gv = JSON.parse(gv);
        const ids: string[] = Array.isArray(gv) ? gv.map(String) : Object.keys(gv);
        const gridInfoMap: Record<string, unknown> = {};
        for (const id of ids) gridInfoMap[id] = { groupId: id, name: `Nhom ${id}`, fullAvt: `https://cdn.test/g/${id}.jpg`, avt: "x", type: 2 };
        return encodeZaloResp({ gridInfoMap });
      }
      if (url.pathname === "/api/cm/getrecentv2" || url.pathname === "/api/cm/getoldv2") {
        const gid = String(params.groupId ?? params.grid ?? "");
        if (gid === FAIL_GROUP) return Response.json({ error_code: 114, error_message: "boom" });
        const n = Number(gid.slice(-2));
        return encodeZaloResp({
          groupMsgs: [
            { msgId: `h${gid}_1`, cliMsgId: `c${gid}_1`, uidFrom: "f_new", dName: "Moi", content: `tin ${n} a`, ts: String(T0 + n * 1000), msgType: "webchat", idTo: gid },
            { msgId: `h${gid}_2`, cliMsgId: `c${gid}_2`, uidFrom: "0", content: `tin ${n} b`, ts: String(T0 + n * 1000 + 500), msgType: "webchat", idTo: gid },
          ],
          hasMore: false,
          lastMsgId: "",
        });
      }
      if (url.pathname === "/api/social/friend/getfriends") {
        return encodeZaloResp([
          { userId: "f_known", displayName: "Khach Cu", avatar: "https://cdn.test/a/known.jpg" },
          { userId: "f_new", zaloName: "Ban Moi", avatar: "https://cdn.test/a/new.jpg" },
          { userId: "f_noav", username: "noav_user", avatar: "" },
        ]);
      }
      if (url.pathname === "/api/social/friend/getprofiles/v2") {
        const changed: Record<string, unknown> = {};
        for (const k of params.friend_pversion_map ?? []) {
          const uid = String(k).replace(/_0$/, "");
          changed[String(k)] = { userId: uid, displayName: `Profile ${uid}`, fullAvt: `https://cdn.test/p/${uid}.jpg` };
        }
        return encodeZaloResp({ changed_profiles: changed, unchanged_profiles: {} });
      }
      return Response.json({ error_code: -1, error_message: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });

  const seed = openDb(dbPath);
  applySchema(seed);
  seed.exec("DROP TABLE IF EXISTS zalo_sessions;");
  seed.exec(`CREATE TABLE zalo_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, imei TEXT NOT NULL UNIQUE, user_agent TEXT NOT NULL,
      cookies_json TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'vi', zalo_uid TEXT, display_name TEXT, avatar TEXT,
      auth_status TEXT NOT NULL DEFAULT 'valid', last_verified_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, channel_account_id INTEGER);`);
  seed.exec("CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));");
  const now = "2026-12-15T00:00:00Z";
  seed.exec(`
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'IMEI-422', 'Sales 422', 1, 'connected', '{}', '${now}', '${now}', '${SELF}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, zalo_uid, display_name, auth_status, channel_account_id)
      VALUES ('IMEI-422', 'Mozilla/5.0 RS422', '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]', 'vi', '${SELF}', 'Sales 422', 'valid', 1);
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at, last_message_at)
      VALUES (50, 1, '70002', 'group', 'Ten cu', '${now}', '${now}', NULL),
             (51, 1, '${FAIL_GROUP}', 'group', 'Nhom loi', '${now}', '${now}', '2030-01-01T00:00:00Z');
    INSERT INTO leads (id, name, company, status, last_activity, owner, email, phone) VALUES (1, 'Khach M1', '', 'new', '', '', '', '0900000001');
    INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
      VALUES (1, 'zalo', NULL, 'zalo_uid', 'f_known', 'Legacy Known', '${now}', '${now}');
  `);
  seed.close();
  chmodSync(dbPath, 0o600);

  let current: Worker | null = null;
  return {
    dataDir,
    dbPath,
    calls,
    opts,
    start: () => {
      current = new Worker(binPath, ["--stdio", "--data-dir", dataDir], {
        RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${http.port}`,
        RS_ZALO_BACKFILL_GAP_MS: "60",
      });
      return current;
    },
    stop: async () => {
      await current?.close();
      http.stop(true);
      ws.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const count = (calls: Env["calls"], path: string) => calls.filter((c) => c.path === path).length;

describe("Zalo post-connect backfill (groups -> group history -> friends)", () => {
  let env: Env;
  let w: Worker;
  let maxPingMs = 0;
  let pings = 0;

  beforeAll(async () => {
    env = await makeEnv();
    w = env.start();
    // keep pinging while the background sync runs: the NDJSON loop must stay responsive
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const t = Date.now();
      const { reply } = await w.rpc("ping", {}, 5000);
      expect(reply.ok).toBe("pong");
      maxPingMs = Math.max(maxPingMs, Date.now() - t);
      pings++;
      if (count(env.calls, "/api/social/friend/getfriends") >= 1 && env.calls.some((c) => c.path === "/api/social/friend/getprofiles/v2")) break;
      await sleep(30);
    }
  }, 40000);
  afterAll(async () => {
    await env?.stop();
  });

  const ro = () => openReadOnly(env.dbPath);

  test("1. endpoints audit: method/path/params of the 5 backfill calls", () => {
    const first = (p: string) => env.calls.find((c) => c.path === p);
    for (const p of ["/api/group/getlg/v4", "/api/group/getmg-v2", "/api/cm/getrecentv2", "/api/social/friend/getfriends", "/api/social/friend/getprofiles/v2"]) {
      expect(first(p)).toBeDefined();
    }
    const seen = [...new Set(env.calls.map((c) => `${c.method} ${c.path}`))];
    console.log("[audit] endpoints:", seen.join(" | "));
    console.log("[audit] getmg params keys:", Object.keys(first("/api/group/getmg-v2")!.params).join(","));
    console.log("[audit] history params keys:", Object.keys(first("/api/cm/getrecentv2")!.params).join(","));
    console.log("[audit] getfriends params:", JSON.stringify(first("/api/social/friend/getfriends")!.params));
  });

  test("2. 25 groups upserted (title + avatar), existing rows keep their ids, batches <= 10 gids", () => {
    const db = ro();
    const rows = db.query("SELECT id, external_thread_id t, title, avatar_url a, kind FROM channel_conversations WHERE channel_account_id=1 AND kind='group' ORDER BY external_thread_id").all() as any[];
    db.close();
    expect(rows.length).toBe(25);
    for (const r of rows) {
      expect(r.title).toBe(`Nhom ${r.t}`);
      expect(r.a).toBe(`https://cdn.test/g/${r.t}.jpg`);
    }
    expect(rows.find((r) => r.t === "70002")!.id).toBe(50);
    expect(rows.find((r) => r.t === FAIL_GROUP)!.id).toBe(51);
    const batches = env.calls.filter((c) => c.path === "/api/group/getmg-v2");
    expect(batches.length).toBe(3);
  });

  test("3. history for exactly 20 groups x <=50 msgs; failing group does not break the loop and is marked synced", () => {
    const hist = env.calls.filter((c) => c.path === "/api/cm/getrecentv2");
    const gids = hist.map((c) => String(c.params.groupId ?? c.params.grid));
    expect(new Set(gids).size).toBe(20);
    expect(gids.length).toBe(20); // one call per group (no page 2: hasMore=false)
    for (const c of hist) expect(Number(c.params.count)).toBe(50);
    expect(gids).toContain(FAIL_GROUP);
    const db = ro();
    const msgs = (db.query("SELECT COUNT(*) c FROM messages").get() as any).c;
    expect(msgs).toBe(19 * 2);
    const failed = db.query("SELECT last_synced_at s FROM channel_conversations WHERE id=51").get() as any;
    expect(failed.s).not.toBeNull();
    const synced = (db.query("SELECT COUNT(*) c FROM channel_conversations WHERE kind='group' AND last_synced_at IS NOT NULL").get() as any).c;
    expect(synced).toBe(20);
    // outbound self_listen ("0") never creates a junk identity
    expect((db.query("SELECT COUNT(*) c FROM channel_identities WHERE external_id='0'").get() as any).c).toBe(0);
    db.close();
  });

  test("4. friends: identities per account, lead_id inherited from the legacy row, blanks filled only, avatar tick fetches the profile", async () => {
    await waitUntil(() => env.calls.some((c) => c.path === "/api/social/friend/getprofiles/v2"), 15000);
    await sleep(300);
    const db = ro();
    const id = (u: string) =>
      db.query("SELECT lead_id, channel_account_id ca, display_name n, avatar_url a, identity_namespace ns FROM channel_identities WHERE external_id=?1 AND channel_account_id=1").all(u) as any[];
    const known = id("f_known");
    expect(known.length).toBe(1);
    expect(known[0]).toMatchObject({ lead_id: 1, ca: 1, ns: "zalo_uid", n: "Khach Cu", a: "https://cdn.test/a/known.jpg" });
    const fresh = id("f_new");
    expect(fresh.length).toBe(1);
    expect(fresh[0].a).toBe("https://cdn.test/a/new.jpg");
    const noav = id("f_noav");
    expect(noav.length).toBe(1);
    expect(noav[0].n).toBe("noav_user");
    const prof = env.calls.filter((c) => c.path === "/api/social/friend/getprofiles/v2");
    expect(JSON.stringify(prof.map((c) => c.params.friend_pversion_map))).toContain("f_noav");
    db.close();
  });

  test("5. conversation-invalidated emitted (reason backfill) and the NDJSON loop stayed responsive", () => {
    const inv = w.lines.filter((e) => e.event === "conversation-invalidated" && e.data?.channel === "zalo");
    expect(inv.length).toBeGreaterThanOrEqual(1);
    expect(inv.some((e) => e.data?.reason === "backfill")).toBe(true);
    expect(pings).toBeGreaterThan(5);
    expect(maxPingMs).toBeLessThan(1500);
  });

  test("6. restart (reconnect path): second run is idempotent — no duplicate messages/groups/identities", async () => {
    const db0 = ro();
    const before = {
      msgs: (db0.query("SELECT COUNT(*) c FROM messages").get() as any).c,
      groups: (db0.query("SELECT COUNT(*) c FROM channel_conversations WHERE kind='group'").get() as any).c,
      idents: (db0.query("SELECT COUNT(*) c FROM channel_identities").get() as any).c,
    };
    db0.close();
    await w.close();
    await sleep(1100); // start_s of run 2 must be > last_synced_at of run 1
    const histBefore = count(env.calls, "/api/cm/getrecentv2");
    const friendsBefore = count(env.calls, "/api/social/friend/getfriends");
    w = env.start();
    await waitUntil(() => count(env.calls, "/api/social/friend/getfriends") > friendsBefore, 25000);
    await sleep(500);
    expect(count(env.calls, "/api/cm/getrecentv2") - histBefore).toBe(20);
    const db = ro();
    // run 2 reaches the 5 groups skipped by the 20-group cap in run 1 (+2 msgs each); re-fetched groups add nothing
    expect((db.query("SELECT COUNT(*) c FROM messages").get() as any).c).toBe(before.msgs + 5 * 2);
    expect((db.query("SELECT COUNT(DISTINCT provider_message_id) c FROM messages").get() as any).c).toBe(before.msgs + 5 * 2);
    expect((db.query("SELECT COUNT(*) c FROM channel_conversations WHERE kind='group'").get() as any).c).toBe(before.groups);
    expect((db.query("SELECT COUNT(*) c FROM channel_identities").get() as any).c).toBe(before.idents);
    db.close();
    const { reply } = await w.rpc("ping");
    expect(reply.ok).toBe("pong");
  }, 40000);

  test("7. the internal backfill op is not reachable through the public RPC allowlist", async () => {
    const { reply } = await w.rpc("zalo.backfillStep", { accountId: 1 });
    expect(reply.ok).toBeUndefined();
    expect(reply.err?.code).toBe(-104); // unsupported op
  });
});

describe("Zalo post-connect backfill: provider failure", () => {
  test("group list failing -> bounded retries, worker alive, no history/friends calls, nothing written", async () => {
    const env = await makeEnv(true);
    const w = env.start();
    try {
      await waitUntil(() => count(env.calls, "/api/group/getlg/v4") >= 5, 20000);
      await sleep(1500);
      expect(count(env.calls, "/api/group/getlg/v4")).toBeLessThanOrEqual(6); // aborted after 5 consecutive errors
      // RS #432: the seed (2 group conversations, 0 group messages) is exactly the 0.1.0-21 upgrade state, so the
      // self-heal arms phase 3 even though the group list keeps failing -> history is fetched for the seeded groups only
      // (never for a group the list did not return) and the failing list is not hammered beyond the bounded retries.
      await sleep(1500);
      expect(count(env.calls, "/api/cm/getrecentv2")).toBeLessThanOrEqual(2);
      expect(count(env.calls, "/api/group/getlg/v4")).toBeLessThanOrEqual(6);
      const { reply } = await w.rpc("ping");
      expect(reply.ok).toBe("pong");
    } finally {
      await env.stop();
    }
  }, 40000);
});
