/**
 * RS #424 (Phần 1 + 3): Zalo hai đầu thật. `rsale-zalo-worker` (Rul thật) ingest vào DB tạm, rồi `rsale-rul-worker`
 * (Rul thật) đọc `conversations.inboxTop` + `conversations.timeline`. Bao phủ: 1:1 vào, self_listen `uidFrom="0"`, nhóm,
 * payload lớn (>100 KiB getlg/getmg, >512 KiB getfriends), độ trễ >4s, worker không chết và vẫn trả `ping`,
 * và ca tự chữa (DB có hội thoại 1:1 + tin nhắn nhưng 0 conversation_participants).
 * Chỉ dùng DB tạm trong /tmp. Không log nội dung tin/cookie.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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


// ---------------------------------------------------------------------------------------------
// rsale-rul-worker client (NDJSON {id,op,args} -> {id,ok|err})
const RUL_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
let rulBuildDir = "";
let rulBin = "";
beforeAll(async () => {
  const pre = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN || process.env.RS424_RUL_WORKER_BIN;
  if (pre) {
    rulBin = pre;
    return;
  }
  rulBuildDir = mkdtempSync(join(tmpdir(), "rs424-rulw-"));
  rulBin = (await Bun.$`${RUL_BUILD_SCRIPT} ${rulBuildDir}`.text()).trim().split("\n").pop()!;
}, 600_000);
afterAll(() => {
  if (rulBuildDir) rmSync(rulBuildDir, { recursive: true, force: true });
});

class RulWorker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  private async line(): Promise<string> {
    const dec = new TextDecoder();
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return l;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("rul worker closed stdout");
      this.buf += dec.decode(value);
    }
  }
  async call(op: string, args: Record<string, any> = {}): Promise<any> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    for (;;) {
      const r = JSON.parse(await this.line());
      if (r.id !== id) continue; // events
      if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
      return r.ok;
    }
  }
  close() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    this.proc.kill();
  }
}

/** Opens `dbPath` with the Rul core and returns inboxTop + a timeline reader (the app's two reads). */
async function readerFor(dbPath: string) {
  const rw = new RulWorker(rulBin, dirname(dbPath));
  const h = (await rw.call("db.open", { path: basename(dbPath) })).h;
  return {
    rw,
    top: async (limit = 100) => (await rw.call("conversations.inboxTop", { h, limit })) as { items: any[]; total: number },
    timeline: async (conversationId: number, limit = 200) => (await rw.call("conversations.timeline", { h, conversationId, limit })) as any,
  };
}

const SELF = "90007";
const T0 = 1734220800000;
const PAD = (n: number, ch = "x") => ch.repeat(n);

interface Opts {
  groups: number; // size of gridVerMap (large => >100 KiB)
  groupInfoPad: number; // bytes of padding per group in getmg-v2 (x10 groups per call)
  friends: number; // total friends the mock holds
  friendPad: number; // bytes of padding per friend (500 x pad => >512 KiB first page)
  getlgDelayMs: number; // latency of the first getlg call
  historyDelayMs: number;
  wsHistory: number; // rows the mock returns for cmd 510 (1:1) and 511 (group) catch-up requests
  directLive: boolean; // push 1:1 inbound + self_listen + group via WS on connect
}
const BASE: Opts = { groups: 25, groupInfoPad: 0, friends: 3, friendPad: 0, getlgDelayMs: 0, historyDelayMs: 0, wsHistory: 0, directLive: true };

interface Env {
  dataDir: string;
  dbPath: string;
  calls: { path: string; params: any; at: number }[];
  start: () => Worker;
  stop: () => Promise<void>;
}

async function makeEnv(over: Partial<Opts> = {}, seedExtra?: (db: Database) => void, withServers = true): Promise<Env> {
  const o: Opts = { ...BASE, ...over };
  const dataDir = mkdtempSync(join(tmpdir(), "rs424-e2e-"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "rustsale.db");
  const calls: Env["calls"] = [];
  const cipherKey = randomBytes(32);
  let getlgSeen = 0;
  const GIDS = Array.from({ length: o.groups }, (_, i) => String(70001 + i));

  const ws = withServers
    ? Bun.serve<{}>({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return;
          return new Response("ws", { status: 400 });
        },
        websocket: {
          open(sock) {
            sock.send(encodeFrame(1, 1, { key: cipherKey.toString("base64") }));
            if (!o.directLive) return;
            sock.send(
              encodeFrame(501, 0, encryptedPayload(0, cipherKey, {
                data: {
                  msgs: [
                    { msgId: "w_in", cliMsgId: "wc_in", uidFrom: "88001", idTo: SELF, dName: "Khach A", ts: String(T0 + 1000), msgType: "webchat", content: "Xin chao" },
                    { msgId: "w_self0", cliMsgId: "wc_s0", uidFrom: "0", idTo: "88001", ts: String(T0 + 2000), msgType: "webchat", content: "Shop tra loi (self_listen)" },
                    { msgId: "w_out_only", cliMsgId: "wc_oo", uidFrom: "0", idTo: "88002", ts: String(T0 + 3000), msgType: "webchat", content: "Shop nhan truoc" },
                  ],
                },
              })),
            );
            sock.send(
              encodeFrame(521, 0, encryptedPayload(1, cipherKey, {
                data: {
                  groupMsgs: [
                    { msgId: "g_in", cliMsgId: "gc_in", uidFrom: "88003", idTo: "grp_ws1", dName: "Thanh vien", ts: String(T0 + 4000), msgType: "webchat", content: "Chao nhom" },
                    { msgId: "g_self0", uidFrom: "0", idTo: "grp_ws1", ts: String(T0 + 5000), msgType: "webchat", content: "Em trong nhom (self_listen)" },
                  ],
                },
              })),
            );
          },
          message(sock, raw) {
            if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
            const f = decodeFrame(Buffer.from(raw));
            const hist = (kind: "d" | "g") =>
              Array.from({ length: o.wsHistory }, (_, i) => ({
                msgId: `ws${kind}${i}`, cliMsgId: `wc${kind}${i}`, uidFrom: i % 3 === 0 ? "0" : "88001", idTo: kind === "d" ? (i % 3 === 0 ? "88001" : SELF) : "grp_big",
                dName: "Khach A", ts: String(T0 + 100000 + i * 10), msgType: "webchat", content: `noi dung ${kind}${i} ` + PAD(300),
              }));
            if (f.cmd === 510) sock.send(encodeFrame(510, 1, encryptedPayload(2, cipherKey, { data: { msgs: hist("d") } })));
            else if (f.cmd === 511) sock.send(encodeFrame(511, 1, encryptedPayload(2, cipherKey, { data: { groupMsgs: hist("g") } })));
            else if (f.cmd === 610) sock.send(encodeFrame(610, 1, encryptedPayload(2, cipherKey, { data: { reacts: [] } })));
            else if (f.cmd === 611) sock.send(encodeFrame(611, 1, encryptedPayload(2, cipherKey, { data: { reactGroups: [] } })));
          },
        },
      })
    : null;

  const http = withServers
    ? Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        idleTimeout: 60,
        async fetch(req) {
          const url = new URL(req.url);
          const q: Record<string, string> = {};
          url.searchParams.forEach((v, k) => (q[k] = v));
          if (url.pathname === "/api/login/getLoginInfo") {
            const key = deriveZcidKey(q["zcid"] ?? "", q["zcid_ext"] ?? "");
            const base = `http://127.0.0.1:${http!.port}`;
            const inner = {
              uid: SELF,
              zpw_enk: SECRET_KEY_B64,
              zpw_ws: [`ws://127.0.0.1:${ws!.port}/ws1`],
              zpw_service_map_v3: { chat: [base], group: [base], friend: [base], file: [base], profile: [base], group_cloud_message: [base] },
            };
            return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify(inner)) });
          }
          if (url.pathname === "/api/login/getServerInfo") return Response.json({ error_code: 0, data: { settings: {} } });
          let enc = q["params"] ?? "";
          if (!enc && req.method === "POST") enc = new URLSearchParams(await req.text()).get("params") ?? "";
          const params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : {};
          calls.push({ path: url.pathname, params, at: Date.now() });

          if (url.pathname === "/api/group/getlg/v4") {
            if (getlgSeen++ === 0 && o.getlgDelayMs > 0) await sleep(o.getlgDelayMs);
            const gridVerMap: Record<string, string> = {};
            for (const g of GIDS) gridVerMap[g] = "0" + PAD(o.groupInfoPad > 0 ? 24 : 0, "0");
            return encodeZaloResp({ version: "1", gridVerMap });
          }
          if (url.pathname === "/api/group/getmg-v2") {
            let gv = params.gridVerMap ?? params.groupIds ?? params.grids ?? {};
            if (typeof gv === "string") gv = JSON.parse(gv);
            const ids: string[] = Array.isArray(gv) ? gv.map(String) : Object.keys(gv);
            const gridInfoMap: Record<string, unknown> = {};
            for (const id of ids)
              gridInfoMap[id] = { groupId: id, name: `Nhom ${id}`, fullAvt: `https://cdn.test/g/${id}.jpg`, avt: "x", type: 2, desc: PAD(o.groupInfoPad), memVerList: [] };
            return encodeZaloResp({ gridInfoMap });
          }
          if (url.pathname === "/api/cm/getrecentv2" || url.pathname === "/api/cm/getoldv2") {
            if (o.historyDelayMs > 0) await sleep(o.historyDelayMs);
            const gid = String(params.groupId ?? params.grid ?? "");
            const n = Number(gid.slice(-3));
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
            const count = Math.max(1, Math.min(Number(params.count ?? 50), 500));
            const page = Math.max(1, Number(params.page ?? 1));
            const from = (page - 1) * count;
            const out: unknown[] = [];
            for (let i = from; i < Math.min(o.friends, from + count); i++) {
              out.push({ userId: i === 0 ? "88001" : `fr_${i}`, displayName: i === 0 ? "Khach A" : `Ban ${i}`, avatar: `https://cdn.test/a/${i}.jpg`, bio: PAD(o.friendPad) });
            }
            return encodeZaloResp(out);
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
      })
    : null;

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
      VALUES (1, 'zalo', 'IMEI-424', 'Sales 424', 1, 'connected', '{}', '${now}', '${now}', '${SELF}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, zalo_uid, display_name, auth_status, channel_account_id)
      VALUES ('IMEI-424', 'Mozilla/5.0 RS424', '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]', 'vi', '${SELF}', 'Sales 424', 'valid', 1);
  `);
  seedExtra?.(seed);
  seed.close();
  chmodSync(dbPath, 0o600);

  let current: Worker | null = null;
  return {
    dataDir,
    dbPath,
    calls,
    start: () => {
      current = new Worker(binPath, ["--stdio", "--data-dir", dataDir], {
        RUSTSALE_ZALO_BASE_URL: http ? `http://127.0.0.1:${http.port}` : "http://127.0.0.1:1",
        RS_ZALO_BACKFILL_GAP_MS: "60",
      });
      return current;
    },
    stop: async () => {
      await current?.close();
      http?.stop(true);
      ws?.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const count = (e: Env, p: string) => e.calls.filter((c) => c.path === p).length;
const aliveOrThrow = async (w: Worker) => {
  const { reply } = await w.rpc("ping", {}, 5000);
  expect(reply.ok).toBe("pong");
};
const ro = (e: Env) => openReadOnly(e.dbPath);

describe("E2E 1: payload lớn + độ trễ >4s (getlg/getmg >100 KiB, getfriends >512 KiB/trang, getlg trễ 5s)", () => {
  let env: Env;
  let w: Worker;
  let maxPingMs = 0;
  let pings = 0;

  beforeAll(async () => {
    env = await makeEnv({ groups: 500, groupInfoPad: 14000, friends: 700, friendPad: 1100, getlgDelayMs: 5000, historyDelayMs: 150 });
    w = env.start();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const t = Date.now();
      await aliveOrThrow(w);
      maxPingMs = Math.max(maxPingMs, Date.now() - t);
      pings++;
      if (count(env, "/api/social/friend/getfriends") >= 2) break;
      await sleep(50);
    }
  }, 120000);
  afterAll(async () => {
    await env?.stop();
  });

  test("worker sống, ping luôn được trả (<9s, chặn tối đa 1 lần chờ upstream trễ) xuyên suốt getlg trễ 5s + payload lớn", async () => {
    await aliveOrThrow(w);
    expect(pings).toBeGreaterThan(20);
    console.log(`[e2e1] pings=${pings} maxPingMs=${maxPingMs} stderr=${w.stderr.slice(-300).replace(/\s+/g, " ")}`);
    // Rul is single-threaded: a ping can wait for one slow upstream answer, bounded by the 10 s socket timeout, never more.
    expect(maxPingMs).toBeLessThan(9000);
    expect(w.proc.exitCode).toBeNull();
  });

  test("getfriends bị phân trang nhỏ hơn 512 KiB/trang (không bị bỏ lặng lẽ)", () => {
    const pages = env.calls.filter((c) => c.path === "/api/social/friend/getfriends");
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const p of pages) expect(Number(p.params.count)).toBeLessThanOrEqual(100);
    const db = ro(env);
    const n = (db.query("SELECT COUNT(*) c FROM channel_identities WHERE channel_account_id=1 AND external_id LIKE 'fr_%'").get() as any).c;
    db.close();
    expect(n).toBeGreaterThan(150);
  });

  test("inboxTop (rul-worker) thấy 1:1 + nhóm; timeline có đủ tin", async () => {
    const r = await readerFor(env.dbPath);
    try {
      const top = await r.top(500);
      expect(top.total).toBeGreaterThan(0);
      const db = ro(env);
      const direct = db.query("SELECT id, external_thread_id t FROM channel_conversations WHERE kind='direct' ORDER BY id").all() as any[];
      const grp = db.query("SELECT id FROM channel_conversations WHERE external_thread_id='grp_ws1'").get() as any;
      db.close();
      // 1:1 khách 88001 (vào + self_listen) và 88002 (chỉ self_listen) đều hiện trong inbox
      expect(direct.map((d) => d.t).sort()).toEqual(["88001", "88002"]);
      const tl1 = await r.timeline(direct.find((d) => d.t === "88001").id);
      const items1 = (tl1.items ?? tl1.messages ?? tl1) as any[];
      expect(Array.isArray(items1) ? items1.length : 0).toBe(2);
      const tlg = await r.timeline(grp.id);
      expect(((tlg.items ?? tlg.messages ?? tlg) as any[]).length).toBe(2);
      const shown = new Set<number>();
      for (const it of top.items) {
        shown.add(it.conversationId);
        for (const rt of it.replyTargets ?? []) shown.add(rt.conversationId);
      }
      // cả hai hội thoại 1:1 (88001 vào + self_listen, 88002 chỉ self_listen "0") và nhóm WS phải hiện trong inbox
      for (const d of direct) expect(shown.has(d.id)).toBe(true);
      expect(shown.has(grp.id)).toBe(true);
    } finally {
      r.rw.close();
    }
  });
});

describe("E2E 2: ca tự chữa — DB có hội thoại 1:1 + tin nhắn nhưng 0 conversation_participants", () => {
  test("mở zalo worker => inboxTop total>0 ngay", async () => {
    const env = await makeEnv({}, (db) => {
      const now = "2026-12-14T00:00:00Z";
      db.exec(`
        INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at, last_message_at)
          VALUES (200, 1, '88777', 'direct', 'Khach Cu', '${now}', '${now}', '${now}'),
                 (201, 1, 'grp_old', 'group', 'Nhom Cu', '${now}', '${now}', '${now}');
        INSERT INTO messages (conversation_id, direction, content_type, text_content, provider_message_id, provider_timestamp, ingested_at)
          VALUES (200, 'inbound', 'text', 'tin cu 1', 'old1', '${now}', '${now}'), (200, 'outbound', 'text', 'tin cu 2', 'old2', '${now}', '${now}'),
                 (201, 'inbound', 'text', 'tin nhom', 'oldg1', '${now}', '${now}');
      `);
    }, true);
    try {
      expect((openReadOnly(env.dbPath).query("SELECT COUNT(*) c FROM conversation_participants").get() as any).c).toBe(0);
      const w = env.start();
      await aliveOrThrow(w);
      const r = await readerFor(env.dbPath);
      try {
        const top = await r.top(50);
        expect(top.total).toBeGreaterThan(0);
        const db = ro(env);
        const cp = (db.query("SELECT COUNT(*) c FROM conversation_participants WHERE conversation_id=200").get() as any).c;
        db.close();
        expect(cp).toBe(1);
        const tl = await r.timeline(200);
        expect(((tl.items ?? tl.messages ?? tl) as any[]).length).toBe(2);
      } finally {
        r.rw.close();
      }
    } finally {
      await env.stop();
    }
  }, 60000);
});

describe("E2E 3: khung WS catch-up 510/511 lớn — worker không chết (exit 71), không báo lỗi mạng giả", () => {
  const settle = async (env: Env, w: Worker) => {
    await waitUntil(() => count(env, "/api/social/friend/getfriends") >= 1, 40000);
    for (let i = 0; i < 20; i++) {
      await aliveOrThrow(w);
      await sleep(100);
    }
    expect(w.proc.exitCode).toBeNull();
    const db = ro(env);
    const acc = db.query("SELECT connection_status cs, last_error le FROM channel_accounts WHERE id=1").get() as any;
    const n = (db.query("SELECT COUNT(*) c FROM messages").get() as any).c;
    db.close();
    return { acc, n };
  };

  test("khung > 4 KiB (vùng json.src mặc định 4096) và ~280 KB: ingest đủ, worker sống, last_error rỗng", async () => {
    // 600 dòng/khung x2 khung (510 + 511) ~ 280 KB JSON/khung: trước RS #424 worker thoát mã 71 ngay sau khi nối.
    const env = await makeEnv({ groups: 3, wsHistory: 600 });
    const w = env.start();
    try {
      const { acc, n } = await settle(env, w);
      expect(acc.cs).toBe("connected");
      expect(acc.le).toBeNull();
      expect(n).toBeGreaterThan(1200);
    } finally {
      await env.stop();
    }
  }, 90000);

  test("khung vượt trần 512 KiB: bỏ qua an toàn (không trap), có dòng chẩn đoán stderr, vẫn connected, backfill HTTP vẫn chạy", async () => {
    const env = await makeEnv({ groups: 3, wsHistory: 1500 });
    const w = env.start();
    try {
      const { acc, n } = await settle(env, w);
      expect(acc.cs).toBe("connected");
      expect(acc.le).toBeNull();
      expect(n).toBeGreaterThan(5); // 5 tin live + lịch sử HTTP
      expect(w.stderr).toMatch(/zw diag [12] \d+/);
      expect(w.stderr).not.toMatch(/cookie|token|secret/i);
    } finally {
      await env.stop();
    }
  }, 90000);
});
