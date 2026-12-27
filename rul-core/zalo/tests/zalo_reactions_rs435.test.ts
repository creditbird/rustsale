/**
 * RS #435 (Track 1) — Zalo reactions R8/R6/R5 + backfill C4: real 2-binary E2E on a TEMP SQLite DB.
 *
 *  R8  a reaction that arrives BEFORE its message is staged in `pending_message_reactions` and drained into
 *      `message_reactions` when the message is ingested (live WS 1:1 + group, catch-up 510/511 after 610/611,
 *      group history via /api/cm/getrecentv2); the staged row is deleted and `conversation-invalidated`
 *      (reason "reaction") is emitted; stale (>30 days) staged rows are purged (bounded TTL).
 *  R6  a 1:1 reaction staged from the PEER (uidFrom=peer, idTo=self) stores `external_thread_id` = peer uid,
 *      never the account's own uid; an own reaction (uidFrom "0", idTo=peer) also maps to the peer.
 *  R5  the reaction target lookup is scoped to the thread: the same provider message id in two groups
 *      resolves to the message of the group named in the event.
 *  C4  backfill phase 3 skips a group on a permanent application error (118 outer / inner), and keeps the
 *      group retryable on session/rate-limit (221) / transport errors.
 *
 * Temp dirs/DBs only: never touches the owner's real databases.
 */
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const ZALO_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const RUL_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const SELF_UID = "84900435001";
const IMEI = "imei-435";
const T1 = 1734300000000;

// ---------------------------------------------------------------------------------------------
// crypto / framing helpers
// ---------------------------------------------------------------------------------------------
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
/** Genuine Zalo double-wrapped AES response: outer {error_code:0,data:AES({error_code:0,data:payload})}. */
function zaloResp(payload: unknown): Response {
  const inner = JSON.stringify({ error_code: 0, error_message: "Successful.", data: payload });
  return Response.json({ error_code: 0, error_message: "Successful.", data: aesCbcEncrypt(SECRET_KEY_RAW, inner) });
}
function encodeFrame(cmd: number, sub: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(4);
  hdr[0] = 1;
  hdr[1] = cmd & 0xff;
  hdr[2] = (cmd >> 8) & 0xff;
  hdr[3] = sub & 0xff;
  return Buffer.concat([hdr, body]);
}
function decodeFrame(buf: Buffer): { cmd: number; sub: number; json: any } {
  let json: any = {};
  try {
    json = JSON.parse(buf.subarray(4).toString("utf8"));
  } catch {}
  return { cmd: buf[1]! | (buf[2]! << 8), sub: buf[3]!, json };
}
/** encrypt: 0 plain, 1 deflate+b64, 2 deflate+AES-GCM, 3 AES-GCM. */
function encPayload(type: number, key: Buffer, obj: unknown): { encrypt: number; data: string } {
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 15000, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitUntil timeout (${label})`);
    await sleep(30);
  }
}

// ---------------------------------------------------------------------------------------------
// Raw RFC 6455 server (so tests can send FIN=0 fragments + control frames in between)
// ---------------------------------------------------------------------------------------------
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const b0 = (fin ? 0x80 : 0) | opcode;
  let hdr: Buffer;
  if (payload.length < 126) hdr = Buffer.from([b0, payload.length]);
  else if (payload.length < 65536) hdr = Buffer.from([b0, 126, payload.length >> 8, payload.length & 0xff]);
  else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([hdr, payload]);
}

interface ClientFrame {
  cmd: number;
  sub: number;
  json: any;
}
class WsConn {
  closed = false;
  constructor(
    private sock: { write(d: Buffer | string): number; end(): void },
    readonly key: Buffer,
  ) {}
  raw(b: Buffer) {
    if (!this.closed) this.sock.write(b);
  }
  /** One complete binary frame (FIN=1). */
  bin(payload: Buffer) {
    this.raw(wsFrame(2, payload, true));
  }
  ping(data = "hb") {
    this.raw(wsFrame(9, Buffer.from(data)));
  }
  /** A binary message fragmented at `cuts`; a PING is injected after the fragments listed in `pingAfter`. */
  fragmented(payload: Buffer, cuts: number[], pingAfter: number[] = []) {
    const pieces: Buffer[] = [];
    let prev = 0;
    for (const c of [...cuts, payload.length]) {
      pieces.push(payload.subarray(prev, c));
      prev = c;
    }
    pieces.forEach((p, i) => {
      const last = i === pieces.length - 1;
      this.raw(wsFrame(i === 0 ? 2 : 0, p, last));
      if (pingAfter.includes(i) && !last) this.ping(`p${i}`);
    });
  }
  /** A ZCA frame {cmd, sub, {encrypt,data}} sent as one message. */
  zca(cmd: number, sub: number, type: number, obj: unknown) {
    this.bin(encodeFrame(cmd, sub, encPayload(type, this.key, obj)));
  }
  close() {
    this.closed = true;
    try {
      this.sock.end();
    } catch {}
  }
}

class RawWsServer {
  readonly key = randomBytes(32);
  readonly clientFrames: ClientFrame[] = [];
  pongs = 0;
  conns: WsConn[] = [];
  /** Optional override: return true when the client frame was answered by the scenario. */
  respond: (c: WsConn, f: ClientFrame) => boolean = () => false;
  private server: ReturnType<typeof Bun.listen>;
  constructor(onOpen: (c: WsConn) => void) {
    const self = this;
    this.server = Bun.listen<{ buf: Buffer; shaken: boolean; conn?: WsConn }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(s) {
          s.data = { buf: Buffer.alloc(0), shaken: false };
        },
        data(s, chunk) {
          const st = s.data;
          st.buf = Buffer.concat([st.buf, Buffer.from(chunk)]);
          if (!st.shaken) {
            const end = st.buf.indexOf("\r\n\r\n");
            if (end < 0) return;
            const head = st.buf.subarray(0, end).toString("latin1");
            st.buf = st.buf.subarray(end + 4);
            const m = /sec-websocket-key:\s*(\S+)/i.exec(head);
            if (!m) {
              s.end();
              return;
            }
            const acc = createHash("sha1").update(m[1]! + WS_GUID).digest("base64");
            s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
            st.shaken = true;
            const conn = new WsConn(s, self.key);
            st.conn = conn;
            self.conns.push(conn);
            conn.bin(encodeFrame(1, 1, { key: self.key.toString("base64") }));
            onOpen(conn);
          }
          // client -> server frames (always masked)
          for (;;) {
            const b = st.buf;
            if (b.length < 2) return;
            const opcode = b[0]! & 0x0f;
            const masked = (b[1]! & 0x80) !== 0;
            let len = b[1]! & 0x7f;
            let off = 2;
            if (len === 126) {
              if (b.length < 4) return;
              len = b.readUInt16BE(2);
              off = 4;
            } else if (len === 127) {
              if (b.length < 10) return;
              len = Number(b.readBigUInt64BE(2));
              off = 10;
            }
            const total = off + (masked ? 4 : 0) + len;
            if (b.length < total) return;
            const payload = Buffer.from(b.subarray(off + (masked ? 4 : 0), total));
            if (masked) {
              const mask = b.subarray(off, off + 4);
              for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
            }
            st.buf = b.subarray(total);
            if (opcode === 9) st.conn?.raw(wsFrame(10, payload));
            else if (opcode === 10) self.pongs++;
            else if (opcode === 8) st.conn?.close();
            else if (opcode === 1 || opcode === 2) {
              const f = decodeFrame(payload);
              self.clientFrames.push(f);
              if (st.conn && !self.respond(st.conn, f)) self.defaultRespond(st.conn, f);
            }
          }
        },
        close(s) {
          if (s.data?.conn) s.data.conn.closed = true;
        },
        error() {},
      },
    });
  }
  get port() {
    return this.server.port;
  }
  /** Empty catch-up pages so the worker's startup sync terminates. */
  defaultRespond(c: WsConn, f: ClientFrame) {
    if (f.cmd === 510) c.zca(510, 1, 2, { data: { msgs: [] } });
    else if (f.cmd === 511) c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [] } });
    else if (f.cmd === 610) c.zca(610, 1, 2, { data: { reacts: [] } });
    else if (f.cmd === 611) c.zca(611, 1, 2, { data: { reactGroups: [] } });
  }
  stop() {
    for (const c of this.conns) c.close();
    this.server.stop(true);
  }
}

// ---------------------------------------------------------------------------------------------
// worker stdio clients
// ---------------------------------------------------------------------------------------------
class ZaloWorker {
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
        for (;;) {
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
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          this.stderr += dec.decode(value, { stream: true });
        }
      } catch {}
    })();
  }
  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 20000): Promise<{ reply: any; events: any[] }> {
    const id = ++this.reqId;
    const stdin = this.proc.stdin as import("bun").FileSink;
    const mark = this.lines.length;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    await waitUntil(() => this.lines.slice(mark).some((m) => m.id === id), timeoutMs, `rpc ${op}`);
    const slice = this.lines.slice(mark);
    const idx = slice.findIndex((m) => m.id === id);
    return { reply: slice[idx], events: slice.slice(0, idx).filter((m) => m.event) };
  }
  deltaIds(): string[] {
    return this.lines.filter((e) => e.event === "conversation-message-delta").map((e) => e.data?.message?.providerMessageId);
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
      if (r.id !== id) continue;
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
async function readerFor(rulBin: string, dbPath: string) {
  const rw = new RulWorker(rulBin, dirname(dbPath));
  const h = (await rw.call("db.open", { path: basename(dbPath) })).h;
  return {
    rw,
    top: async (limit = 100) => (await rw.call("conversations.inboxTop", { h, limit })) as { items: any[]; total: number },
    timeline: async (conversationId: number, limit = 200) => (await rw.call("conversations.timeline", { h, conversationId, limit })) as any,
  };
}

// ---------------------------------------------------------------------------------------------
// build + per-scenario environment
// ---------------------------------------------------------------------------------------------
let buildDir = "";
let zaloBin = "";
let rulBin = "";
const cleanup: string[] = [];

beforeAll(() => {
  buildDir = mkdtempSync(join(tmpdir(), "rs435-build-"));
  const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS435_ZALO_WORKER_BIN;
  if (preZalo && existsSync(preZalo)) zaloBin = preZalo;
  else {
    const b = Bun.spawnSync({ cmd: ["bash", ZALO_BUILD_SCRIPT, join(buildDir, "zalo")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (b.exitCode !== 0) throw new Error(`zalo build failed: ${b.stdout.toString()}\n${b.stderr.toString()}`);
    zaloBin = join(buildDir, "zalo", "rsale-zalo-worker");
  }
  const preRul = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN || process.env.RS435_RUL_WORKER_BIN;
  if (preRul && existsSync(preRul)) rulBin = preRul;
  else {
    const b = Bun.spawnSync({ cmd: ["bash", RUL_BUILD_SCRIPT, join(buildDir, "worker")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (b.exitCode !== 0) throw new Error(`rul worker build failed: ${b.stdout.toString()}\n${b.stderr.toString()}`);
    rulBin = join(buildDir, "worker", "rsale-rul-worker");
  }
  expect(existsSync(zaloBin)).toBe(true);
  expect(existsSync(rulBin)).toBe(true);
}, 240_000);
afterAll(() => {
  for (const d of [buildDir, ...cleanup]) if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
});

interface HttpCall {
  path: string;
  search: string;
  params: any;
}
interface EnvOpts {
  tag: string;
  withWs?: boolean; // default true
  checkpoints?: Record<string, string>;
  seed?: (db: Database) => void;
  onWsOpen?: (c: WsConn) => void;
  /** Return a Response to answer an API call; undefined => default `{}` payload. */
  http?: (url: URL, params: any, calls: HttpCall[]) => Response | undefined | Promise<Response | undefined>;
  serviceMap?: Record<string, string[]>;
}
interface Env {
  dataDir: string;
  dbPath: string;
  ws?: RawWsServer;
  worker: ZaloWorker;
  calls: HttpCall[];
  ro(): Database;
  cp(stream: string): string | null;
  close(): Promise<void>;
}

async function startEnv(o: EnvOpts): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), `rs435-${o.tag}-`));
  cleanup.push(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const dbPath = join(dataDir, "rustsale.db");
  const nowIso = "2026-12-17T10:00:00.000Z";
  const db = openDb(dbPath);
  applySchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', '${IMEI}', 'Shop RS435', 1, 'connected', '{}', '${nowIso}', '${nowIso}', '${SELF_UID}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('${IMEI}', 'Mozilla/5.0 RS435', '[{"name":"zpw_sek","value":"tok_435","domain":".zalo.me","path":"/"}]', 'vi', 'Shop RS435', '', 'valid', '${SELF_UID}', 1);
  `);
  for (const [stream, id] of Object.entries(o.checkpoints ?? {})) {
    db.query("INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, ?1, ?2, ?3)").run(stream, id, nowIso);
  }
  o.seed?.(db);
  db.close();
  chmodSync(dbPath, 0o600);

  const withWs = o.withWs ?? true;
  const ws = withWs ? new RawWsServer((c) => o.onWsOpen?.(c)) : undefined;
  const calls: HttpCall[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${http.port}`;
      if (url.pathname === "/api/login/getLoginInfo") {
        const k = deriveZcidKey(url.searchParams.get("zcid") ?? "", url.searchParams.get("zcid_ext") ?? "");
        const inner = JSON.stringify({
          error_code: 0,
          error_message: "Successful.",
          data: {
            uid: SELF_UID,
            zpw_enk: SECRET_KEY_B64,
            zpw_ws: ws ? [`ws://127.0.0.1:${ws.port}/ws`] : [],
            zpw_service_map_v3: { chat: [base], group: [base], friend: [base], profile: [base], file: [base], sticker: [base], group_cloud_message: [base], ...(o.serviceMap ?? {}) },
          },
        });
        return Response.json({ error_code: 0, data: aesCbcEncrypt(k, inner) });
      }
      if (url.pathname === "/api/login/getServerInfo") return Response.json({ error_code: 0, data: { settings: { features: {} } } });
      let enc = url.searchParams.get("params") ?? "";
      if (!enc && req.method === "POST") enc = new URLSearchParams(await req.text()).get("params") ?? "";
      let params: any = null;
      try {
        params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : null;
      } catch {}
      calls.push({ path: url.pathname, search: url.search, params });
      const r = await o.http?.(url, params, calls);
      if (r) return r;
      if (url.pathname === "/api/group/getlg/v4") return zaloResp({ gridVerMap: {} });
      if (url.pathname === "/api/social/friend/getfriends") return zaloResp([]);
      return zaloResp({});
    },
  });

  const worker = new ZaloWorker(zaloBin, ["--stdio", "--data-dir", dataDir], {
    RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${http.port}`,
    RS_ZALO_BACKFILL_GAP_MS: "60",
  });
  const ro = () => openReadOnly(dbPath);
  return {
    dataDir,
    dbPath,
    ws,
    worker,
    calls,
    ro,
    cp(stream: string) {
      const d = ro();
      try {
        const r = d.query("SELECT last_action_id v FROM zalo_sync_checkpoints WHERE channel_account_id=1 AND stream=?1").get(stream) as any;
        return r ? (r.v as string) : null;
      } finally {
        d.close();
      }
    },
    async close() {
      await worker.close();
      http.stop(true);
      ws?.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// seed helpers --------------------------------------------------------------------------------
const NOW = "2026-12-17T10:00:00.000Z";
function seedGroup(db: Database, id: number, thread: string, title: string, extra = ""): void {
  db.exec(
    `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, ${extra ? "last_synced_at, " : ""}created_at, updated_at)
     VALUES (${id}, 1, '${thread}', 'group', '${title}', 'active', ${extra ? `'${extra}', ` : ""}'${NOW}', '${NOW}')`,
  );
}
function seedMsg(db: Database, id: number, conv: number, pmid: string, cmid: string, text: string, dir = "inbound"): void {
  db.exec(
    `INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id, provider_client_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
     VALUES (${id}, ${conv}, NULL, '${dir}', '${pmid}', '${cmid}', 'text', '${text}', '{}', '${new Date(T1 - 100000 + id).toISOString()}', '${NOW}', 'received')`,
  );
}
const gm = (msgId: string, o: Record<string, unknown> = {}) => ({
  msgId,
  cliMsgId: `c_${msgId}`,
  uidFrom: "88003",
  idTo: "grp_alpha",
  dName: "Sender X",
  ts: String(T1),
  msgType: "webchat",
  content: `noi dung ${msgId}`,
  ...o,
});
const msgStatus = (d: Database, pmid: string) => d.query("SELECT status, removed_at FROM messages WHERE provider_message_id=?1").get(pmid) as any;

// ---------------------------------------------------------------------------------------------
// RS #435 helpers
// ---------------------------------------------------------------------------------------------
const rcontent = (gid: number | string, cid: number | string, icon: string, rType: number) =>
  JSON.stringify({ rMsg: [{ gMsgID: gid, cMsgID: cid, msgType: 1 }], rIcon: icon, rType, source: 6 });
const pendingRows = (env: Env) => {
  const d = env.ro();
  try {
    return d
      .query("SELECT external_thread_id t, conversation_kind k, provider_message_id p, actor_external_id a, reaction r, created_at c FROM pending_message_reactions ORDER BY id")
      .all() as any[];
  } finally {
    d.close();
  }
};
const activeReactions = (env: Env) => {
  const d = env.ro();
  try {
    return (d
      .query("SELECT m.provider_message_id p, m.conversation_id cv, r.actor_external_id a, r.reaction x FROM message_reactions r JOIN messages m ON m.id=r.message_id WHERE r.removed_at IS NULL ORDER BY m.provider_message_id, r.actor_external_id, r.reaction")
      .all() as any[]).map((x) => `${x.p}|${x.cv}|${x.a}|${x.x}`);
  } finally {
    d.close();
  }
};
const invalidatedReaction = (env: Env, convId: number) => env.worker.lines.filter((e) => e.event === "conversation-invalidated" && e.data?.reason === "reaction" && e.data?.conversationId === convId);
const insertPending = (db: Database, o: { thread: string; kind: string; pmid: string; actor: string; reaction: string; createdAt: string }) =>
  db
    .query(
      `INSERT INTO pending_message_reactions (channel_account_id, external_thread_id, conversation_kind, provider_event_id, provider_message_id, provider_client_message_id, actor_external_id, reaction, removed, occurred_at, raw_payload_json, created_at, updated_at)
       VALUES (1, ?1, ?2, 'seed', ?3, '', ?4, ?5, 0, ?6, '{}', ?6, ?6)`,
    )
    .run(o.thread, o.kind, o.pmid, o.actor, o.reaction, o.createdAt);

describe("RS #435 Track 1 — reactions R8/R6/R5 + backfill C4", () => {
  // =========================================================================================
  // R8 + R6 (live WS): reaction first, message later
  // =========================================================================================
  test("R8/R6 live: reactions arriving BEFORE the message (group + 1:1 peer + 1:1 own) are staged with the right thread, then the messages arrive => drained, pending empty, invalidated(reaction)", async () => {
    const env = await startEnv({
      tag: "r8live",
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`);
      },
      onWsOpen(c) {
        // group: member 88003 strongs a message that is not ingested yet
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "90001", msgId: "ev1", uidFrom: "88003", idTo: "grp_alpha", content: rcontent("8700000000001", "1700000000001", "/-strong", 3) }] } });
        // 1:1 from the PEER: uidFrom=peer, idTo=self  (R6: thread must be the peer, not self)
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "90002", msgId: "ev2", uidFrom: "88001", idTo: SELF_UID, content: rcontent("9700000000001", "1700000000011", "/-heart", 5) }] } });
        // 1:1 OWN reaction (uidFrom "0", idTo=peer) on another message
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "90003", msgId: "ev3", uidFrom: "0", idTo: "88001", content: rcontent("9700000000002", "1700000000012", ":>", 0) }] } });
        // a different peer, so the thread key is not constant
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "90004", msgId: "ev4", uidFrom: "88002", idTo: SELF_UID, content: rcontent("9700000000003", "1700000000013", "/-heart", 5) }] } });
      },
    });
    try {
      await waitUntil(() => pendingRows(env).length === 4, 20000, "4 staged reactions");
      const rows = pendingRows(env);
      const by = (p: string) => rows.find((r) => r.p === p)!;
      expect(by("8700000000001")).toMatchObject({ t: "grp_alpha", k: "group", a: "88003", r: "like" });
      expect(by("9700000000001")).toMatchObject({ t: "88001", k: "direct", a: "88001", r: "heart" });
      expect(by("9700000000002")).toMatchObject({ t: "88001", k: "direct" });
      expect(by("9700000000003")).toMatchObject({ t: "88002", k: "direct", a: "88002" });
      expect(rows.some((r) => r.t === SELF_UID)).toBe(false); // R6: never self's uid as the 1:1 thread

      // now the messages arrive (live): group 521 + 1:1 501
      const c = env.ws!.conns[0]!;
      c.zca(521, 0, 2, { data: { msgs: [], groupMsgs: [gm("8700000000001", { cliMsgId: "1700000000001", actionId: "90011" })] } });
      const dm = (id: string, cli: string, from: string, to: string, aid: string) => ({ msgId: id, cliMsgId: cli, uidFrom: from, idTo: to, dName: "Khach", ts: String(T1), msgType: "webchat", content: `dm ${id}`, actionId: aid });
      c.zca(501, 0, 0, {
        data: {
          msgs: [
            dm("9700000000001", "1700000000011", "88001", SELF_UID, "90012"),
            dm("9700000000002", "1700000000012", "0", "88001", "90013"),
          ],
        },
      });
      await waitUntil(() => activeReactions(env).length >= 3, 20000, "drained reactions");
      await waitUntil(() => pendingRows(env).length === 1, 10000, "only the 88002 row (message never arrived) remains");
      expect(activeReactions(env)).toEqual([
        "8700000000001|10|88003|like",
        `9700000000001|11|88001|heart`,
        `9700000000002|11|${SELF_UID}|haha`,
      ]);
      expect(pendingRows(env)[0]!.p).toBe("9700000000003");
      // the drain tells the UI: invalidated(reaction) with the message id, for the group and for the 1:1
      expect(invalidatedReaction(env, 10).some((e) => typeof e.data.messageId === "number" && e.data.messageId > 0)).toBe(true);
      expect(invalidatedReaction(env, 11).length).toBeGreaterThanOrEqual(2);
    } finally {
      await env.close();
    }
  }, 60_000);

  // =========================================================================================
  // R8 catch-up: 610/611 (reactions) answered first, 510/511 (messages) answered later
  // =========================================================================================
  test("R8 catch-up: cmd 610/611 reactions arrive before cmd 510/511 messages => staged, then drained by the catch-up message pages", async () => {
    const env = await startEnv({
      tag: "r8cu",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`);
      },
    });
    const served = { c510: false, c511: false, c610: false, c611: false };
    const gated: Array<() => void> = [];
    let released = false;
    const serve = (c: WsConn, fn: () => void) => {
      if (released) fn();
      else gated.push(fn);
    };
    env.ws!.respond = (c, f) => {
      if (f.cmd === 610 && !served.c610) {
        served.c610 = true;
        c.zca(610, 1, 2, { data: { reacts: [{ actionId: "90102", msgId: "cu1", uidFrom: "88001", idTo: SELF_UID, content: rcontent("9800000000001", "1800000000011", "/-heart", 5) }] } });
        return true;
      }
      if (f.cmd === 611 && !served.c611) {
        served.c611 = true;
        c.zca(611, 1, 2, { data: { reactGroups: [{ actionId: "90103", msgId: "cu2", uidFrom: "88003", idTo: "grp_alpha", content: rcontent("8800000000001", "1800000000001", "/-strong", 3) }] } });
        return true;
      }
      if (f.cmd === 510 && !served.c510) {
        served.c510 = true;
        serve(c, () => c.zca(510, 1, 2, { data: { msgs: [{ msgId: "9800000000001", cliMsgId: "1800000000011", uidFrom: "88001", idTo: SELF_UID, dName: "Khach A", ts: String(T1), msgType: "webchat", content: "dm cu", actionId: "90201" }], lastActionId: "90209" } }));
        return true;
      }
      if (f.cmd === 511 && !served.c511) {
        served.c511 = true;
        serve(c, () => c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [gm("8800000000001", { cliMsgId: "1800000000001", actionId: "90202" })], lastActionId: "90219" } }));
        return true;
      }
      return false;
    };
    try {
      await waitUntil(() => served.c610 && served.c611, 30000, "610/611 requested");
      await waitUntil(() => pendingRows(env).length === 2, 20000, "2 reactions staged before any message");
      expect(activeReactions(env)).toEqual([]);
      released = true;
      for (const fn of gated.splice(0)) fn();
      await waitUntil(() => activeReactions(env).length === 2, 30000, "drained via catch-up");
      expect(activeReactions(env)).toEqual(["8800000000001|10|88003|like", "9800000000001|11|88001|heart"]);
      await waitUntil(() => pendingRows(env).length === 0, 10000, "pending emptied");
    } finally {
      await env.close();
    }
  }, 90_000);

  // =========================================================================================
  // R8 group history: staged reaction drained by zalo.sync_group_history (/api/cm/getrecentv2)
  // =========================================================================================
  test("R8 group history: a staged group reaction is drained when /api/cm/getrecentv2 backfills its message", async () => {
    const env = await startEnv({
      tag: "r8hist",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "9001", "N1", "2999-01-01T00:00:00Z");
        insertPending(db, { thread: "9001", kind: "group", pmid: "h_9001_a", actor: "99777", reaction: "heart", createdAt: new Date().toISOString() });
        insertPending(db, { thread: "9001", kind: "group", pmid: "h_never", actor: "99777", reaction: "like", createdAt: new Date().toISOString() });
      },
      http(url, params) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        return cmOkR(String(params?.groupId ?? ""));
      },
    });
    try {
      await waitUntil(() => activeReactions(env).length === 1, 30000, "history drain");
      expect(activeReactions(env)).toEqual(["h_9001_a|41|99777|heart"]);
      const left = pendingRows(env);
      expect(left.map((r) => r.p)).toEqual(["h_never"]); // only the drained row is deleted
    } finally {
      await env.close();
    }
  }, 60_000);

  // =========================================================================================
  // B1 (QA): last-write-wins per (account, target message, actor) while the target message is still missing
  // =========================================================================================
  const pendingFull = (env: Env) => {
    const d = env.ro();
    try {
      return d.query("SELECT provider_message_id p, actor_external_id a, reaction r, removed x FROM pending_message_reactions ORDER BY id").all() as any[];
    } finally {
      d.close();
    }
  };
  const B1_SEED = (db: Database) => {
    seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
    db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`);
  };
  const b1Messages = (env: Env, gid: string, did: string, base: string) => {
    const c = env.ws!.conns[0]!;
    c.zca(521, 0, 2, { data: { msgs: [], groupMsgs: [gm(gid, { cliMsgId: `c_${gid}`, actionId: `${base}1` })] } });
    c.zca(501, 0, 0, { data: { msgs: [{ msgId: did, cliMsgId: `c_${did}`, uidFrom: "88001", idTo: SELF_UID, dName: "Khach A", ts: String(T1), msgType: "webchat", content: `dm ${did}`, actionId: `${base}2` }] } });
  };

  test("B1 live: react -> UNDO -> message arrives (group + 1:1) => 0 active reactions and 0 pending rows (a removed reaction never resurrects)", async () => {
    const G = "8710000000001";
    const D = "9710000000001";
    const env = await startEnv({
      tag: "b1rm",
      seed: B1_SEED,
      onWsOpen(c) {
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "91001", msgId: "b1e1", uidFrom: "88003", idTo: "grp_alpha", content: rcontent(G, `c_${G}`, "/-strong", 3) }] } });
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "91002", msgId: "b1e2", uidFrom: "88001", idTo: SELF_UID, content: rcontent(D, `c_${D}`, "/-heart", 5) }] } });
        // UNDO both (rType -1, empty icon) BEFORE the messages exist
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "91003", msgId: "b1e3", uidFrom: "88003", idTo: "grp_alpha", content: rcontent(G, `c_${G}`, "", -1) }] } });
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "91004", msgId: "b1e4", uidFrom: "88001", idTo: SELF_UID, content: rcontent(D, `c_${D}`, "", -1) }] } });
      },
    });
    try {
      // only the final state (removed=1) is left staged per (message, actor): the older add rows were superseded
      await waitUntil(() => pendingFull(env).length === 2 && pendingFull(env).every((r) => r.x === 1), 20000, "2 staged removals (adds superseded)");
      expect(pendingFull(env).map((r) => `${r.p}|${r.a}|${r.x}`).sort()).toEqual([`${D}|88001|1`, `${G}|88003|1`].sort());
      b1Messages(env, G, D, "9101");
      await waitUntil(() => pendingRows(env).length === 0, 20000, "pending drained after the messages arrived");
      await waitUntil(() => env.worker.deltaIds().includes(G) && env.worker.deltaIds().includes(D), 20000, "both messages ingested");
      await sleep(500);
      expect(activeReactions(env)).toEqual([]);
      const d = env.ro();
      try {
        expect((d.query("SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NULL").get() as any).c).toBe(0);
        expect((d.query("SELECT COUNT(*) c FROM pending_message_reactions").get() as any).c).toBe(0);
        expect((d.query("SELECT COUNT(*) c FROM messages WHERE provider_message_id IN (?1, ?2)").get(G, D) as any).c).toBe(2);
      } finally {
        d.close();
      }
    } finally {
      await env.close();
    }
  }, 60_000);

  test("B1 live: react -> UNDO -> react again (new emoji) -> message arrives (group + 1:1) => exactly ONE active reaction with the newest emoji", async () => {
    const G = "8720000000001";
    const D = "9720000000001";
    const env = await startEnv({
      tag: "b1re",
      seed: B1_SEED,
      onWsOpen(c) {
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "92001", msgId: "b2e1", uidFrom: "88003", idTo: "grp_alpha", content: rcontent(G, `c_${G}`, "/-strong", 3) }] } });
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "92002", msgId: "b2e2", uidFrom: "88001", idTo: SELF_UID, content: rcontent(D, `c_${D}`, "/-strong", 3) }] } });
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "92003", msgId: "b2e3", uidFrom: "88003", idTo: "grp_alpha", content: rcontent(G, `c_${G}`, "", -1) }] } });
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "92004", msgId: "b2e4", uidFrom: "88001", idTo: SELF_UID, content: rcontent(D, `c_${D}`, "", -1) }] } });
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "92005", msgId: "b2e5", uidFrom: "88003", idTo: "grp_alpha", content: rcontent(G, `c_${G}`, "/-heart", 5) }] } });
        c.zca(612, 0, 2, { data: { reacts: [{ actionId: "92006", msgId: "b2e6", uidFrom: "88001", idTo: SELF_UID, content: rcontent(D, `c_${D}`, "/-heart", 5) }] } });
      },
    });
    try {
      await waitUntil(() => pendingFull(env).length === 2 && pendingFull(env).every((r) => r.x === 0 && r.r === "heart"), 20000, "2 staged rows = the final add only");
      b1Messages(env, G, D, "9201");
      await waitUntil(() => activeReactions(env).length === 2, 20000, "final reaction applied on both");
      expect(activeReactions(env)).toEqual([`${G}|10|88003|heart`, `${D}|11|88001|heart`].sort());
      await waitUntil(() => pendingRows(env).length === 0, 10000, "pending emptied");
      const d = env.ro();
      try {
        expect((d.query("SELECT COUNT(*) c FROM message_reactions").get() as any).c).toBe(2); // no stale "like" row at all
      } finally {
        d.close();
      }
    } finally {
      await env.close();
    }
  }, 60_000);

  test("B1 history: a staged add + a later staged removal seeded for the same (message, actor) => the group-history drain applies NOTHING and clears both", async () => {
    const env = await startEnv({
      tag: "b1hist",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "9001", "N1", "2999-01-01T00:00:00Z");
        const ins = (removed: number, reaction: string) =>
          db
            .query(
              `INSERT INTO pending_message_reactions (channel_account_id, external_thread_id, conversation_kind, provider_event_id, provider_message_id, provider_client_message_id, actor_external_id, reaction, removed, occurred_at, raw_payload_json, created_at, updated_at)
               VALUES (1, '9001', 'group', 'seed', '', 'c_h_9001_a', '99777', ?1, ?2, ?3, '{}', ?3, ?3)`,
            )
            .run(reaction, removed, new Date().toISOString());
        ins(0, "heart"); // older: by CLIENT id only
        ins(1, ""); // newer removal
        db.query(
          `INSERT INTO pending_message_reactions (channel_account_id, external_thread_id, conversation_kind, provider_event_id, provider_message_id, provider_client_message_id, actor_external_id, reaction, removed, occurred_at, raw_payload_json, created_at, updated_at)
           VALUES (1, '9001', 'group', 'seed', 'h_9001_a', '', '99888', 'like', 0, ?1, '{}', ?1, ?1)`,
        ).run(new Date().toISOString()); // another actor, no removal => still applied (by PROVIDER id)
      },
      http(url, params) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        return cmOkR(String(params?.groupId ?? ""));
      },
    });
    try {
      await waitUntil(() => activeReactions(env).length === 1, 30000, "history drain");
      await waitUntil(() => pendingRows(env).length === 0, 10000, "pending emptied");
      expect(activeReactions(env)).toEqual(["h_9001_a|41|99888|like"]); // 99777 was removed last => nothing
    } finally {
      await env.close();
    }
  }, 60_000);

  // =========================================================================================
  // R8 TTL: bounded purge of stale staged rows
  // =========================================================================================
  test("R8 TTL: staged rows older than 30 days are purged on the next staging, fresh ones are kept", async () => {
    const fresh = new Date().toISOString();
    const env = await startEnv({
      tag: "r8ttl",
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        insertPending(db, { thread: "grp_alpha", kind: "group", pmid: "old_1", actor: "88009", reaction: "like", createdAt: "2020-01-01T00:00:00.000Z" });
        insertPending(db, { thread: "grp_alpha", kind: "group", pmid: "old_2", actor: "88009", reaction: "like", createdAt: "2020-02-01T00:00:00.000Z" });
        insertPending(db, { thread: "grp_alpha", kind: "group", pmid: "fresh_1", actor: "88009", reaction: "like", createdAt: fresh });
      },
      onWsOpen(c) {
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "90301", msgId: "ttl1", uidFrom: "88003", idTo: "grp_alpha", content: rcontent("8900000000001", "1900000000001", "/-heart", 5) }] } });
      },
    });
    try {
      await waitUntil(() => pendingRows(env).some((r) => r.p === "8900000000001"), 20000, "new staging");
      await waitUntil(() => !pendingRows(env).some((r) => r.p.startsWith("old_")), 10000, "stale rows purged");
      expect(pendingRows(env).map((r) => r.p).sort()).toEqual(["8900000000001", "fresh_1"]);
    } finally {
      await env.close();
    }
  }, 60_000);

  // =========================================================================================
  // R5: thread-scoped target lookup
  // =========================================================================================
  test("R5: the same provider message id in two groups => the reaction lands on the message of the thread named in the event", async () => {
    const env = await startEnv({
      tag: "r5",
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        seedGroup(db, 12, "grp_beta", "Nhom Beta");
        seedMsg(db, 501, 10, "dup_1", "cdup_a", "trong alpha");
        seedMsg(db, 502, 12, "dup_1", "cdup_b", "trong beta");
      },
      onWsOpen(c) {
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "90401", msgId: "r5a", uidFrom: "88003", idTo: "grp_beta", content: rcontent("dup_1", "cdup_b", "/-heart", 5) }] } });
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "90402", msgId: "r5b", uidFrom: "88004", idTo: "grp_alpha", content: rcontent("dup_1", "cdup_a", "/-strong", 3) }] } });
      },
    });
    try {
      await waitUntil(() => activeReactions(env).length === 2, 20000, "2 reactions applied");
      expect([...activeReactions(env)].sort()).toEqual(["dup_1|10|88004|like", "dup_1|12|88003|heart"]);
      expect(pendingRows(env).length).toBe(0);
    } finally {
      await env.close();
    }
  }, 60_000);

  // =========================================================================================
  // C4: backfill phase 3 per-group permanent error skip
  // =========================================================================================
  const stampsOf = (env: Env) => {
    const d = env.ro();
    try {
      return Object.fromEntries((d.query("SELECT external_thread_id t, last_synced_at s FROM channel_conversations WHERE kind='group' ORDER BY id").all() as any[]).map((x) => [x.t, x.s as string | null]));
    } finally {
      d.close();
    }
  };
  const msgCount = (env: Env, id: number) => {
    const d = env.ro();
    try {
      return (d.query("SELECT COUNT(*) c FROM messages WHERE conversation_id=?1").get(id) as any).c as number;
    } finally {
      d.close();
    }
  };
  const perGroup = (env: Env) => {
    const per: Record<string, number> = {};
    for (const c of env.calls.filter((x) => x.path.startsWith("/api/cm/"))) per[String(c.params?.groupId)] = (per[String(c.params?.groupId)] ?? 0) + 1;
    return per;
  };
  const CK = { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" };
  const STALE = "2999-01-01T00:00:00Z";
  const seed4 = (db: Database) => {
    seedGroup(db, 41, "9001", "N1", STALE);
    seedGroup(db, 42, "9002", "N2", STALE);
    seedGroup(db, 43, "9003", "N3", STALE);
    seedGroup(db, 44, "9004", "N4", STALE);
  };

  for (const code of [118, 113]) {
    test(`C4a. permanent application error_code ${code} (outer for 9002 / inner for 9003) is stamped once and the backfill moves on to 9004`, async () => {
      const env = await startEnv({
        tag: `c4a${code}`,
        checkpoints: CK,
        seed: seed4,
        http(url, params) {
          if (!url.pathname.startsWith("/api/cm/")) return undefined;
          const gid = String(params?.groupId ?? "");
          if (gid === "9002") return Response.json({ error_code: code, error_message: "bad group", data: "" });
          if (gid === "9003") return Response.json({ error_code: 0, data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify({ error_code: code, error_message: "x", data: null })) });
          return cmOkR(gid);
        },
      });
      try {
        await waitUntil(() => msgCount(env, 41) >= 1 && msgCount(env, 44) >= 1, 30000, "healthy groups filled");
        await sleep(1500);
        const st = stampsOf(env);
        expect(st["9002"]).not.toBeNull();
        expect(st["9003"]).not.toBeNull();
        expect(perGroup(env)["9002"]).toBe(1);
        expect(perGroup(env)["9003"]).toBe(1);
      } finally {
        await env.close();
      }
    }, 60_000);
  }

  test("C4b. rate-limit-like error_code 221 stops the phase: no group is stamped (all stay retryable)", async () => {
    const env = await startEnv({
      tag: "c4b",
      checkpoints: CK,
      seed: seed4,
      http(url) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        return Response.json({ error_code: 221, error_message: "rate", data: "" });
      },
    });
    try {
      await waitUntil(() => env.calls.some((c) => c.path.startsWith("/api/cm/")), 30000, "first cm attempt");
      await sleep(2500);
      const st = stampsOf(env);
      for (const g of ["9001", "9002", "9003", "9004"]) expect(st[g]).toBeNull();
    } finally {
      await env.close();
    }
  }, 60_000);

  test("C4c. transport failure (HTTP 500, non-API body) never stamps a group", async () => {
    const env = await startEnv({
      tag: "c4c",
      checkpoints: CK,
      seed: seed4,
      http(url) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        return new Response("upstream down", { status: 500 });
      },
    });
    try {
      await waitUntil(() => env.calls.some((c) => c.path.startsWith("/api/cm/")), 30000, "first cm attempt");
      await sleep(2500);
      const st = stampsOf(env);
      for (const g of ["9001", "9002", "9003", "9004"]) expect(st[g]).toBeNull();
    } finally {
      await env.close();
    }
  }, 60_000);
});

function cmOkR(gid: string): Response {
  return zaloResp({ groupMsgs: [{ msgId: `h_${gid}_a`, cliMsgId: `c_h_${gid}_a`, uidFrom: "99001", dName: "TV", idTo: gid, ts: String(T1), msgType: "webchat", content: "lich su" }], hasMore: false, lastMsgId: "", isOld: false });
}
