/**
 * RS #432 (Track 1) — Zalo group P0: real 2-end-binary E2E.
 *
 * Both real compiled pure-Rul ELF64 binaries run against loopback fakes:
 *   - `rsale-zalo-worker` (WS ingest + `zalo.sync_group_history` + backfill) ingests into a TEMP SQLite DB;
 *   - `rsale-rul-worker` reads it back (`conversations.inboxTop` + `conversations.timeline`).
 * The fake Zalo WS server is a hand-rolled RFC 6455 server (raw TCP) so that frames can be fragmented
 * (FIN=0 + PING + CONT + FIN=1), which Bun's own `ws.send` cannot produce.
 *
 * Scenarios:
 *  1. cmd 521 `{"msgs":[],"groupMsgs":[..]}` plain / AES-GCM (encrypt=2) / fragmented => group msgs in DB, `group_msg`
 *     checkpoint grows, group title NOT overwritten by `dName`, participants filled, `conversation-message-delta`,
 *     rul-worker `inboxTop` + `timeline` return the group message.
 *  2. mixed `[deleteMsg, normalMsg]` batch is NOT an undo; an ALL-deleteMsg batch is.
 *  3. double-wrapped `{"data":{"data":{...}}}` and `msgs:null` + `groupMsgs`.
 *  4. cmd 511 `msgs:[]` + `groupMsgs` + `lastActionId` (old_messages => stream group_msg).
 *  5. cmd 612 `reacts:[]` + `reactGroups` and both arrays, cmd 610/611 with elements => stream 2/3 checkpoints.
 *  6. `/api/cm/getrecentv2|getoldv2` (`group_cloud_message`): `zalo.sync_group_history` + upgrade self-heal backfill.
 *  7. WS decrypt/parse failure emits `zw diag` with numeric rc/cmd/sub_cmd only.
 *
 * Temp dirs/DBs only: never touches the owner's real databases. No message text / cookie is logged.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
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
const SELF_UID = "84900432001";
const IMEI = "imei-432";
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
/**
 * RS #719: an exception thrown inside a fake-server handler used to vanish into an empty `error() {}`, so the frames after it
 * were never sent and the test only failed 20 s later with "waitUntil timeout". Handler faults are now recorded here;
 * `waitUntil` fails the running test at its next poll (<= 30 ms) and `afterEach` fails it even when nothing was waiting.
 */
const serverFaults: string[] = [];
function recordServerFault(where: string, e: unknown): void {
  serverFaults.push(`${where}: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
}
beforeEach(() => {
  serverFaults.length = 0;
});
afterEach(() => {
  if (serverFaults.length > 0) throw new Error(`fake WS server handler threw (${serverFaults.length}): ${serverFaults.join(" | ")}`);
});
/** `diag` is called only on timeout; it must return ids / counts / numeric diag lines, never message text, keys or cookies. */
async function waitUntil(cond: () => boolean, timeoutMs = 15000, label = "condition", diag?: () => string): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (serverFaults.length > 0) throw new Error(`fake WS server handler threw while waiting for (${label}): ${serverFaults.join(" | ")}`);
    if (Date.now() - t0 > timeoutMs) {
      let extra = "";
      try {
        extra = diag ? `\n${diag()}` : "";
      } catch (e) {
        extra = `\n(diag failed: ${e instanceof Error ? e.message : String(e)})`;
      }
      throw new Error(`waitUntil timeout (${label})${extra}`);
    }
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
  /** RS #719: `socket.write` may accept fewer bytes than given; the rest is queued and written on `drain`, never dropped. */
  private queue: Buffer[] = [];
  shortWrites = 0;
  constructor(
    private sock: { write(d: Buffer | string): number; end(): void },
    readonly key: Buffer,
  ) {}
  raw(b: Buffer) {
    if (this.closed) return;
    this.queue.push(b);
    this.flush();
  }
  flush() {
    while (!this.closed && this.queue.length > 0) {
      const head = this.queue[0]!;
      const n = this.sock.write(head);
      if (n >= head.length) {
        this.queue.shift();
        continue;
      }
      this.shortWrites++;
      this.queue[0] = head.subarray(Math.max(n, 0));
      return;
    }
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
          try {
            handleData(s, chunk);
          } catch (e) {
            recordServerFault("data handler", e);
            s.end();
          }
        },
        drain(s) {
          s.data?.conn?.flush();
        },
        close(s) {
          if (s.data?.conn) s.data.conn.closed = true;
        },
        error(_s, e) {
          recordServerFault("socket error", e);
        },
      },
    });
    const handleData = (s: { data: { buf: Buffer; shaken: boolean; conn?: WsConn }; write(d: Buffer | string): number; end(): void }, chunk: Uint8Array) => {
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
    };
  }
  get port() {
    return this.server.port;
  }
  /** RS #719: counters only (no message content, keys or cookies) for timeout diagnostics. */
  summary(): string {
    const open = this.conns.filter((c) => !c.closed).length;
    const short = this.conns.reduce((n, c) => n + c.shortWrites, 0);
    return `ws conns=${this.conns.length} open=${open} pongs=${this.pongs} clientFrames=${this.clientFrames.length} shortWrites=${short}`;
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
  /**
   * RS #719: what a timed-out wait prints about the worker: process state, event counts by name, and the `zw diag` stderr
   * lines (numeric rc/cmd/sub_cmd only by contract, see test 7). Never message text, keys or cookies.
   */
  diagLines(): string {
    const byName: Record<string, number> = {};
    for (const l of this.lines) {
      const k = typeof l?.event === "string" ? l.event : "(reply)";
      byName[k] = (byName[k] ?? 0) + 1;
    }
    const zw = this.stderr
      .split("\n")
      .filter((l) => /zw diag /.test(l))
      .slice(-20)
      .map((l) => l.replace(/[^\x20-\x7e]/g, "?").slice(0, 200));
    const alive = this.proc.exitCode === null;
    return `worker alive=${alive} exitCode=${this.proc.exitCode} stderrBytes=${this.stderr.length} events=${JSON.stringify(byName)}\nzw diag lines (${zw.length}${zw.length === 20 ? ", last 20" : ""}):\n${zw.join("\n")}`;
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
  buildDir = mkdtempSync(join(tmpdir(), "rs432-build-"));
  const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS432_ZALO_WORKER_BIN;
  if (preZalo && existsSync(preZalo)) zaloBin = preZalo;
  else {
    const b = Bun.spawnSync({ cmd: ["bash", ZALO_BUILD_SCRIPT, join(buildDir, "zalo")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (b.exitCode !== 0) throw new Error(`zalo build failed: ${b.stdout.toString()}\n${b.stderr.toString()}`);
    zaloBin = join(buildDir, "zalo", "rsale-zalo-worker");
  }
  const preRul = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN || process.env.RS432_RUL_WORKER_BIN;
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
  const dataDir = mkdtempSync(join(tmpdir(), `rs432-${o.tag}-`));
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
      VALUES (1, 'zalo', '${IMEI}', 'Shop RS432', 1, 'connected', '{}', '${nowIso}', '${nowIso}', '${SELF_UID}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('${IMEI}', 'Mozilla/5.0 RS432', '[{"name":"zpw_sek","value":"tok_432","domain":".zalo.me","path":"/"}]', 'vi', 'Shop RS432', '', 'valid', '${SELF_UID}', 1);
  `);
  for (const [stream, id] of Object.entries(o.checkpoints ?? {})) {
    db.query("INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, ?1, ?2, ?3)").run(cpStream(stream), id, nowIso);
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
        const r = d.query("SELECT last_action_id v FROM zalo_sync_checkpoints WHERE channel_account_id=1 AND stream=?1").get(cpStream(stream)) as any;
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
// RS #474: the 1-1 / group message cursor (msgId numbering, advanced only by old_messages pages) is stored under *_msgid; the tests keep the short names.
/** Deterministic pseudo-random hex (sha256 chain): high entropy, so deflate cannot shrink it, and identical on every run. */
function hexChain(nBytes: number): string {
  let out = "";
  let h = createHash("sha256").update("rs719-p0-s1").digest();
  while (out.length < nBytes * 2) {
    out += h.toString("hex");
    h = createHash("sha256").update(h).digest();
  }
  return out.slice(0, nBytes * 2);
}
/** Smallest frame `encodeFrame(.., encPayload(2, ..))` can be: 4-byte header + JSON wrapper + base64 of (iv+aad+deflate+tag), no % escapes. */
function minEncodedFrameLen(obj: unknown): number {
  const deflated = zlib.deflateSync(Buffer.from(JSON.stringify(obj), "utf8"));
  const b64 = Math.ceil((16 + 16 + deflated.length + 16) / 3) * 4;
  return 4 + Buffer.byteLength(JSON.stringify({ encrypt: 2, data: "" })) + b64;
}
const cpStream = (s: string) => (s === "user_msg" ? "user_msgid" : s === "group_msg" ? "group_msgid" : s);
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

// =============================================================================================
// 1. cmd 521 {"msgs":[],"groupMsgs":[..]}: plain / AES-GCM / fragmented
// =============================================================================================
describe("RS #432 Track 1 — group P0 real 2-end E2E", () => {
  test("1. cmd 521 msgs:[]+groupMsgs: plain, AES-GCM(2), fragmented FIN=0+PING+CONT+FIN=1 => DB, checkpoint, title kept, participants, deltas, inboxTop+timeline", async () => {
    // RS #719: deterministic, incompressible content (sha256 chain). The old `randomBytes` made the deflated frame <= 3000 bytes in
    // ~0.3% of runs; the assertion lived in the socket callback, where the fake server swallowed it and the test timed out.
    const longText = hexChain(2400); // 4800 hex chars => the deflated+AES frame is far above 3000 bytes => several fragments
    const fragPayload = { data: { msgs: [], groupMsgs: [gm("s1_frag", { actionId: "60003", ts: String(T1 + 2000), content: longText })] } };
    // The frame length only varies by percent-escapes (which only add bytes), so this floor holds for every key/iv/aad.
    expect(minEncodedFrameLen(fragPayload)).toBeGreaterThan(3200);
    const env = await startEnv({
      tag: "s1",
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
      onWsOpen(c) {
        c.zca(521, 0, 0, { data: { msgs: [], groupMsgs: [gm("s1_plain", { actionId: "60001" })] } });
        c.zca(521, 0, 2, { data: { msgs: [], groupMsgs: [gm("s1_aes", { actionId: "60002", ts: String(T1 + 1000) })] } });
        // fragmented: 2 bytes (< ZCA header!), then 1500, 1100, rest; PING injected between fragments
        const frag = encodeFrame(521, 0, encPayload(2, c.key, fragPayload));
        if (frag.length <= 3000) throw new Error(`fragmented frame is ${frag.length} bytes, cuts need > 3000`);
        c.fragmented(frag, [2, 1500, 2600], [0, 2]);
        // group the owner has never seen: conversation is created; its title must NOT be the sender's dName
        c.zca(521, 0, 0, { data: { msgs: [], groupMsgs: [gm("s1_beta", { idTo: "grp_beta", actionId: "60004", ts: String(T1 + 3000) })] } });
      },
    });
    try {
      const wanted = ["s1_plain", "s1_aes", "s1_frag", "s1_beta"];
      await waitUntil(() => wanted.every((id) => env.worker.deltaIds().includes(id)), 20000, "4 group deltas", () => {
        const seen = env.worker.deltaIds();
        return `missing ids: [${wanted.filter((id) => !seen.includes(id)).join(", ")}] of [${wanted.join(", ")}]\n${env.ws!.summary()}\n${env.worker.diagLines()}`;
      });
      expect(env.cp("group_msg")).toBeNull(); // RS #474: a live 521 push (actionId numbering) never moves the msgId cursor
      expect(env.ws!.pongs).toBeGreaterThanOrEqual(2); // control frames between fragments were answered

      const d = env.ro();
      const rows = d
        .query(
          `SELECT m.provider_message_id id, m.direction, m.text_content text, c.kind, c.external_thread_id thread, c.title, i.external_id sender
             FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id
             LEFT JOIN channel_identities i ON i.id = m.sender_identity_id ORDER BY m.provider_message_id`,
        )
        .all() as any[];
      expect(rows.map((r) => r.id)).toEqual(["s1_aes", "s1_beta", "s1_frag", "s1_plain"]);
      for (const r of rows) {
        expect(r.kind).toBe("group");
        expect(r.direction).toBe("inbound");
        expect(r.sender).toBe("88003");
      }
      expect(rows.find((r) => r.id === "s1_frag").text).toBe(longText);
      expect(rows.filter((r) => r.thread === "grp_alpha").length).toBe(3);

      // title: the seeded group keeps its name; the new group is not named after the sender's dName
      expect((d.query("SELECT title FROM channel_conversations WHERE id=10").get() as any).title).toBe("Nhom Alpha");
      const beta = d.query("SELECT id, title FROM channel_conversations WHERE external_thread_id='grp_beta'").get() as any;
      expect(beta.title ?? "").not.toBe("Sender X");
      // sender identity + participants of BOTH groups
      const ident = d.query("SELECT id, display_name FROM channel_identities WHERE channel_account_id=1 AND external_id='88003'").get() as any;
      expect(ident.display_name).toBe("Sender X");
      for (const convId of [10, beta.id]) {
        const p = d.query("SELECT COUNT(*) c FROM conversation_participants WHERE conversation_id=?1 AND identity_id=?2").get(convId, ident.id) as any;
        expect(p.c).toBe(1);
      }
      d.close();

      // deltas carry the group conversation
      const delta = env.worker.lines.find((e) => e.event === "conversation-message-delta" && e.data?.message?.providerMessageId === "s1_frag");
      expect(delta.data.message.direction).toBe("inbound");
      expect(env.worker.stderr).not.toMatch(/zw diag [126] /);

      // 2nd end: rsale-rul-worker reads the same DB
      const r = await readerFor(rulBin, env.dbPath);
      try {
        const top = await r.top(100);
        const shown = new Set<number>();
        for (const it of top.items) {
          shown.add(it.conversationId);
          for (const rt of it.replyTargets ?? []) shown.add(rt.conversationId);
        }
        expect(shown.has(10)).toBe(true);
        expect(shown.has(beta.id)).toBe(true);
        const tl = await r.timeline(10, 50);
        const items = (tl.messages ?? tl.items ?? []) as any[];
        expect(items.length).toBe(3);
        expect(items.map((x) => x.textContent)).toContain(longText);
        expect(items.every((x) => /^20\d{2}-\d{2}-\d{2}T/.test(x.occurredAt))).toBe(true);
      } finally {
        r.rw.close();
      }
    } finally {
      await env.close();
    }
  }, 60_000);

  // ===========================================================================================
  // 2. mixed [deleteMsg, normalMsg] is not an undo; all-deleteMsg is
  // ===========================================================================================
  test("2. mixed [deleteMsg, normalMsg] cmd 521 is NOT classified as undo (normal msg still ingested, each deleteMsg applied per element); ALL-deleteMsg batch undoes every target", async () => {
    const env = await startEnv({
      tag: "s2",
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        seedMsg(db, 201, 10, "t_1", "ct_1", "muc tieu 1");
        seedMsg(db, 202, 10, "t_2", "ct_2", "muc tieu 2");
        seedMsg(db, 203, 10, "t_3", "ct_3", "muc tieu 3");
      },
      onWsOpen(c) {
        // mixed batch: classified as group_message (not undo) => n_1 is ingested; its deleteMsg element removes t_1 per element
        c.zca(521, 0, 2, {
          data: {
            groupMsgs: [
              gm("d_1", { content: { deleteMsg: { globalMsgId: "t_1", cliMsgId: "ct_1" } } }),
              gm("n_1", { content: "tin binh thuong", actionId: "61002" }),
            ],
          },
        });
        // all-delete batch targeting t_2 and t_3
        c.zca(521, 0, 2, {
          data: {
            msgs: [],
            groupMsgs: [
              gm("d_2", { content: { deleteMsg: { globalMsgId: "t_2", cliMsgId: "ct_2" } } }),
              gm("d_3", { content: { deleteMsg: { globalMsgId: "t_3", cliMsgId: "ct_3" } } }),
            ],
          },
        });
      },
    });
    try {
      await waitUntil(() => {
        const d = env.ro();
        try {
          return msgStatus(d, "t_2")?.status === "removed" && msgStatus(d, "t_3")?.status === "removed";
        } finally {
          d.close();
        }
      }, 20000, "all-delete batch applied");
      const d = env.ro();
      expect(msgStatus(d, "t_1").status).toBe("removed"); // per-element deleteMsg still applied inside a mixed batch
      expect(msgStatus(d, "t_1").removed_at).not.toBeNull();
      // the undo element itself is never stored as a chat message
      expect((d.query("SELECT COUNT(*) c FROM messages WHERE provider_message_id IN ('d_1','d_2','d_3')").get() as any).c).toBe(0);
      // and the normal message of the mixed batch was NOT swallowed as part of an "undo"
      expect((d.query("SELECT text_content t FROM messages WHERE provider_message_id='n_1'").get() as any).t).toBe("tin binh thuong");
      expect(msgStatus(d, "t_2").removed_at).not.toBeNull();
      expect(msgStatus(d, "t_3").removed_at).not.toBeNull();
      d.close();
    } finally {
      await env.close();
    }
  }, 40_000);

  // ===========================================================================================
  // 3. double-wrapped data + msgs:null
  // ===========================================================================================
  test("3. double-wrapped {data:{data:{..}}} (cmd 521 AES + cmd 501) and msgs:null + groupMsgs are ingested", async () => {
    const env = await startEnv({
      tag: "s3",
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
      onWsOpen(c) {
        c.zca(521, 0, 2, { data: { data: { msgs: [], groupMsgs: [gm("s3_dw_grp", { actionId: "62001" })] } } });
        c.zca(501, 0, 0, {
          data: { data: { msgs: [{ msgId: "s3_dw_dm", cliMsgId: "c_s3dm", uidFrom: "88001", idTo: SELF_UID, dName: "Khach A", ts: String(T1), msgType: "webchat", content: "tin rieng", actionId: "62002" }] } },
        });
        c.zca(521, 0, 2, { data: { msgs: null, groupMsgs: [gm("s3_null_msgs", { actionId: "62003", ts: String(T1 + 1000) })] } });
      },
    });
    try {
      await waitUntil(() => ["s3_dw_grp", "s3_dw_dm", "s3_null_msgs"].every((id) => env.worker.deltaIds().includes(id)), 20000, "3 deltas");
      const d = env.ro();
      const kind = (id: string) =>
        (d.query("SELECT c.kind k, c.external_thread_id t FROM messages m JOIN channel_conversations c ON c.id=m.conversation_id WHERE m.provider_message_id=?1").get(id) as any);
      expect(kind("s3_dw_grp")).toEqual({ k: "group", t: "grp_alpha" });
      expect(kind("s3_dw_dm")).toEqual({ k: "direct", t: "88001" });
      expect(kind("s3_null_msgs")).toEqual({ k: "group", t: "grp_alpha" });
      d.close();
      expect(env.cp("group_msg")).toBeNull();
      expect(env.cp("user_msg")).toBeNull();
    } finally {
      await env.close();
    }
  }, 40_000);

  // ===========================================================================================
  // 4. cmd 511 msgs:[] + groupMsgs + lastActionId
  // ===========================================================================================
  test("4. cmd 511 msgs:[]+groupMsgs+lastActionId => group msgs ingested, group_msg checkpoint = msgId of the last element (stream 1)", async () => {
    let served = 0;
    const env = await startEnv({
      tag: "s4",
      checkpoints: { group_msg: "69000" },
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
    });
    // The fake WS was created inside startEnv; install the 511 responder now (worker connects asynchronously).
    env.ws!.respond = (c, f) => {
      if (f.cmd !== 511) return false;
      if (served === 0) {
        served++;
        c.zca(511, 1, 2, {
          data: {
            msgs: [],
            groupMsgs: [gm("s4_h1", { msgId: "70001", actionId: "70001", ts: String(T1 - 2000) }), gm("s4_h2", { msgId: "70002", actionId: "70002", ts: String(T1 - 1000) })],
            lastActionId: "70009",
          },
        });
      } else {
        c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [] } });
      }
      return true;
    };
    try {
      await waitUntil(() => ["70001", "70002"].every((id) => env.worker.deltaIds().includes(id)), 20000, "511 history ingested");
      await waitUntil(() => env.cp("group_msg") === "70002", 10000, "group_msg checkpoint = msgId of the last element");
      const d = env.ro();
      const n = d.query("SELECT COUNT(*) c FROM messages m JOIN channel_conversations c ON c.id=m.conversation_id WHERE c.kind='group' AND m.provider_message_id IN ('70001','70002')").get() as any;
      expect(n.c).toBe(2);
      d.close();
      // the user-message checkpoint is untouched by a group-only page
      expect(env.cp("user_msg")).toBeNull();
      // worker keeps paging from the new cursor
      await waitUntil(() => env.ws!.clientFrames.some((f) => f.cmd === 511 && String(f.json.lastId) === "70002"), 10000, "next 511 page asks from the msgId cursor");
    } finally {
      await env.close();
    }
  }, 50_000);

  // ===========================================================================================
  // 5. reactions: cmd 612 both arrays; cmd 610/611 with elements
  // ===========================================================================================
  test("5. cmd 612 reacts:[]+reactGroups and both arrays; cmd 610/611 pages => reactions stored, user_react/group_react (streams 2/3) checkpoints grow", async () => {
    const served = { c610: 0, c611: 0 };
    const env = await startEnv({
      tag: "s5",
      checkpoints: { user_react: "80000", group_react: "81000" },
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        seedMsg(db, 301, 10, "g_r1", "cg_r1", "tin nhom 1");
        seedMsg(db, 302, 10, "g_r2", "cg_r2", "tin nhom 2");
        db.exec(
          `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`,
        );
        seedMsg(db, 311, 11, "d_r1", "cd_r1", "tin rieng 1");
        seedMsg(db, 312, 11, "d_r2", "cd_r2", "tin rieng 2");
      },
      onWsOpen(c) {
        // 612 live: only reactGroups (reacts is an EMPTY array)
        c.zca(612, 0, 2, { data: { reacts: [], reactGroups: [{ actionId: "81001", msgId: "g_r1", uidFrom: "88003", idTo: "grp_alpha", rIcon: "/-heart", rType: 5 }] } });
        // 612 live: BOTH arrays in one frame
        c.zca(612, 0, 0, {
          data: {
            reacts: [{ actionId: "80001", msgId: "d_r1", uidFrom: "88001", idTo: SELF_UID, rIcon: "/-strong", rType: 3 }],
            reactGroups: [{ actionId: "81002", msgId: "g_r1", uidFrom: "88004", idTo: "grp_alpha", rIcon: "/-strong", rType: 3 }],
          },
        });
      },
    });
    env.ws!.respond = (c, f) => {
      if (f.cmd === 610 && served.c610 === 0) {
        served.c610++;
        c.zca(610, 1, 2, { data: { reacts: [{ actionId: "80005", msgId: "d_r2", uidFrom: "88001", idTo: SELF_UID, rIcon: "/-heart", rType: 5 }] } });
        return true;
      }
      if (f.cmd === 611 && served.c611 === 0) {
        served.c611++;
        c.zca(611, 1, 2, { data: { reactGroups: [{ actionId: "81005", msgId: "g_r2", uidFrom: "88005", idTo: "grp_alpha", rIcon: "/-heart", rType: 5 }] } });
        return true;
      }
      return false;
    };
    try {
      await waitUntil(() => env.cp("group_react") === "81005" && env.cp("user_react") === "80005", 20000, "react checkpoints (streams 2 and 3)");
      const d = env.ro();
      const reacts = d
        .query(
          `SELECT m.provider_message_id pmid, r.actor_external_id actor, r.reaction FROM message_reactions r JOIN messages m ON m.id = r.message_id ORDER BY m.provider_message_id, r.actor_external_id`,
        )
        .all() as any[];
      expect(reacts).toEqual([
        { pmid: "d_r1", actor: "88001", reaction: "like" },
        { pmid: "d_r2", actor: "88001", reaction: "heart" },
        { pmid: "g_r1", actor: "88003", reaction: "heart" },
        { pmid: "g_r1", actor: "88004", reaction: "like" },
        { pmid: "g_r2", actor: "88005", reaction: "heart" },
      ]);
      d.close();
      // each stream moved independently
      expect(env.cp("user_react")).toBe("80005");
      expect(env.cp("group_react")).toBe("81005");
      expect(env.cp("group_msg")).toBeNull();
    } finally {
      await env.close();
    }
  }, 50_000);

  // ===========================================================================================
  // 6. group_cloud_message: zalo.sync_group_history + upgrade self-heal
  // ===========================================================================================
  function cmPage(groupMsgs: any[], extra: Record<string, unknown>, asString: boolean): Response {
    const page = { groupMsgs, ...extra };
    return zaloResp(asString ? JSON.stringify(page) : page);
  }
  const cmMsg = (id: string, ts: number, thread: string) => ({ msgId: id, cliMsgId: `c_${id}`, uidFrom: "99001", dName: "TV", idTo: thread, ts: String(ts), msgType: "webchat", content: `lich su ${id}` });

  test("6a. zalo.sync_group_history over /api/cm/getrecentv2|getoldv2: 'g' strip, nretry=0, src 1->3, string/object data, old: cursor, -69 and filtered ends", async () => {
    let phase = "p1";
    const env = await startEnv({
      tag: "s6a",
      withWs: false,
      seed: (db) => {
        seedGroup(db, 31, "g8801", "Nhom CM");
        db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (32, 1, '8802', 'group', 'Nhom CM 2', 'active', '${NOW}', '${NOW}')`);
      },
      http(url, params) {
        if (url.pathname !== "/api/cm/getrecentv2" && url.pathname !== "/api/cm/getoldv2") return undefined;
        switch (phase) {
          case "p1": // newest page, data as a JSON STRING
            return cmPage([cmMsg("cm1", T1, "8801"), cmMsg("cm2", T1 + 1000, "8801")], { hasMore: true, lastMsgId: "900", isOld: true, isFiltered: false }, true);
          case "p2": // older page, data as an OBJECT
            return cmPage([cmMsg("cm3", T1 - 1000, "8801"), cmMsg("cm4", T1 - 2000, "8801")], { hasMore: true, lastMsgId: "800", isOld: true }, false);
          case "m69_outer":
            return Response.json({ error_code: -69, error_message: "stop", data: "" });
          case "m69_inner":
            return Response.json({ error_code: 0, data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify({ error_code: -69, error_message: "stop", data: null })) });
          case "filtered":
            return cmPage([], { hasMore: true, lastMsgId: "700", isOld: true, isFiltered: true }, false);
          case "repeat":
            return cmPage([cmMsg("cm5", T1 - 3000, "8801")], { hasMore: true, lastMsgId: "555", isOld: true }, false);
          default:
            return undefined;
        }
      },
    });
    try {
      const w = env.worker;
      const call = (args: Record<string, unknown>) => w.rpc("zalo.sync_group_history", args);
      const count = (d: Database) => (d.query("SELECT COUNT(*) c FROM messages WHERE conversation_id=31").get() as any).c;

      // page 1: newest (no cursor) => getrecentv2, src 1, 'g' stripped
      const r1 = await call({ conversationId: 31 });
      expect(r1.reply.ok).toEqual({ added: 2, ingested: 2, nextCursor: "900", hasMore: true, isOld: true });
      const c1 = env.calls.filter((c) => c.path.startsWith("/api/cm/"));
      expect(c1.length).toBe(1);
      expect(c1[0]!.path).toBe("/api/cm/getrecentv2");
      expect(c1[0]!.search).toContain("nretry=0");
      expect(c1[0]!.params).toEqual({ groupId: "8801", globalMsgId: "0", count: 50, msgIds: [], imei: IMEI, src: 1 });

      // page 2: "old:" cursor => getoldv2, src 3, data as object
      phase = "p2";
      const r2 = await call({ conversationId: 31, cursor: "old:900" });
      expect(r2.reply.ok).toEqual({ added: 2, ingested: 2, nextCursor: "800", hasMore: true, isOld: true });
      const c2 = env.calls.filter((c) => c.path.startsWith("/api/cm/"))[1]!;
      expect(c2.path).toBe("/api/cm/getoldv2");
      expect(c2.search).toContain("nretry=0");
      expect(c2.params).toMatchObject({ groupId: "8801", globalMsgId: "900", count: 50, src: 3 });

      // aliases: snake_case conversation_id + lastMsgId + is_old, plain numeric thread id (no 'g' to strip)
      phase = "m69_outer";
      const r3 = await call({ conversation_id: 32, lastMsgId: "800", is_old: true });
      expect(r3.reply.ok).toEqual({ added: 0, ingested: 0, nextCursor: null, hasMore: false, isOld: false });
      const c3 = env.calls.filter((c) => c.path.startsWith("/api/cm/"))[2]!;
      expect(c3.path).toBe("/api/cm/getoldv2");
      expect(c3.params).toMatchObject({ groupId: "8802", globalMsgId: "800", src: 3 });

      // -69 inside the encrypted layer is a clean end too
      phase = "m69_inner";
      const r4 = await call({ conversationId: 31, cursor: "old:800" });
      expect(r4.reply.ok).toEqual({ added: 0, ingested: 0, nextCursor: null, hasMore: false, isOld: false });

      // server says hasMore but returns nothing and isFiltered => stop
      phase = "filtered";
      const r5 = await call({ conversationId: 31, cursor: "old:800" });
      expect(r5.reply.ok.ingested).toBe(0);
      expect(r5.reply.ok.hasMore).toBe(false);

      // provider repeats the cursor we sent => loop guard
      phase = "repeat";
      const r6 = await call({ conversationId: 31, cursor: "old:555" });
      expect(r6.reply.ok.hasMore).toBe(false);
      expect(r6.reply.ok.nextCursor).toBe("555");

      const d = env.ro();
      expect(count(d)).toBe(5);
      const senders = d.query("SELECT COUNT(DISTINCT sender_identity_id) c FROM messages WHERE conversation_id=31").get() as any;
      expect(senders.c).toBe(1);
      expect((d.query("SELECT COUNT(*) c FROM conversation_participants WHERE conversation_id=31").get() as any).c).toBe(1);
      d.close();
      // never touches the legacy endpoint
      expect(env.calls.some((c) => c.path === "/api/group/history")).toBe(false);
    } finally {
      await env.close();
    }
  }, 60_000);

  test("6b. upgrade self-heal (DB from 0.1.0-21: groups, 0 group messages, stale last_synced_at) => backfill phase 3 fills every group; stamps last_synced_at", async () => {
    // stamped in the FUTURE: the ordinary post-connect pass skips these groups, so only the upgrade self-heal can refill them
    const STALE = "2999-01-01T00:00:00Z";
    const env = await startEnv({
      tag: "s6b",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "g9001", "Nhom Cu 1", STALE);
        seedGroup(db, 42, "9002", "Nhom Cu 2", STALE);
        seedGroup(db, 43, "9003", "Nhom Cu 3", STALE);
        // a direct conversation with messages must not count as "has group messages"
        db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (44, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`);
        seedMsg(db, 441, 44, "dm_old", "cdm_old", "tin rieng cu");
      },
      http(url, params) {
        if (url.pathname !== "/api/cm/getrecentv2" && url.pathname !== "/api/cm/getoldv2") return undefined;
        const gid = String(params?.groupId ?? "");
        const asString = gid === "9002"; // mix both response shapes
        return cmPage([cmMsg(`h_${gid}_a`, T1, gid), cmMsg(`h_${gid}_b`, T1 + 1000, gid)], { hasMore: false, lastMsgId: "", isOld: false }, asString);
      },
    });
    try {
      await waitUntil(() => {
        const d = env.ro();
        try {
          return (d.query("SELECT COUNT(*) c FROM messages m JOIN channel_conversations c ON c.id=m.conversation_id WHERE c.kind='group'").get() as any).c === 6;
        } finally {
          d.close();
        }
      }, 25000, "6 group messages backfilled");
      const d = env.ro();
      for (const id of [41, 42, 43]) {
        const r = d.query("SELECT last_synced_at s FROM channel_conversations WHERE id=?1").get(id) as any;
        expect(r.s).not.toBeNull();
        expect(r.s < STALE).toBe(true); // reset to NULL by the heal, then re-stamped with the real sync time
        expect((d.query("SELECT COUNT(*) c FROM messages WHERE conversation_id=?1").get(id) as any).c).toBe(2);
      }
      d.close();
      const cm = env.calls.filter((c) => c.path.startsWith("/api/cm/"));
      expect(cm.length).toBe(3);
      for (const c of cm) {
        expect(c.path).toBe("/api/cm/getrecentv2");
        expect(c.params).toMatchObject({ globalMsgId: "0", count: 50, src: 1, imei: IMEI });
      }
      expect(cm.map((c) => c.params.groupId).sort()).toEqual(["9001", "9002", "9003"]);
      expect(env.calls.some((c) => c.path === "/api/group/history")).toBe(false);
    } finally {
      await env.close();
    }
  }, 60_000);

  test("6c. no heal when the account already has group messages (no cm calls, last_synced_at untouched)", async () => {
    const STAMP = "2999-01-01T00:00:00Z";
    const env = await startEnv({
      tag: "s6c",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "9001", "Nhom Co Tin", STAMP);
        seedGroup(db, 42, "9002", "Nhom Chua Co Tin", STAMP);
        seedMsg(db, 411, 41, "gm_exists", "cgm_exists", "da co tin nhom");
      },
    });
    try {
      // post-connect backfill has run to its last phase (friends), then give the one-shot heal tick room to fire
      await waitUntil(() => env.calls.some((c) => c.path === "/api/social/friend/getfriends"), 20000, "backfill reached friends phase");
      await sleep(2000);
      expect(env.calls.filter((c) => c.path.startsWith("/api/cm/")).length).toBe(0);
      const d = env.ro();
      expect((d.query("SELECT COUNT(*) c FROM channel_conversations WHERE last_synced_at='2999-01-01T00:00:00Z'").get() as any).c).toBe(2);
      d.close();
    } finally {
      await env.close();
    }
  }, 40_000);

  test("6d. network failure during backfill never stamps last_synced_at (group stays retryable)", async () => {
    const env = await startEnv({
      tag: "s6d",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => seedGroup(db, 41, "9001", "Nhom Loi Mang", "2999-01-01T00:00:00Z"),
      http(url) {
        if (url.pathname === "/api/cm/getrecentv2" || url.pathname === "/api/cm/getoldv2") return new Response("boom", { status: 500 });
        return undefined;
      },
    });
    try {
      await waitUntil(() => env.calls.some((c) => c.path.startsWith("/api/cm/")), 25000, "first cm attempt");
      await sleep(800);
      const d = env.ro();
      const r = d.query("SELECT last_synced_at s FROM channel_conversations WHERE id=41").get() as any;
      expect(r.s).toBeNull(); // reset by the heal, NOT re-stamped by the failed call
      expect((d.query("SELECT COUNT(*) c FROM messages").get() as any).c).toBe(0);
      d.close();
    } finally {
      await env.close();
    }
  }, 50_000);

  // ===========================================================================================
  // 7. numeric-only diagnostics on WS decrypt / parse failure
  // ===========================================================================================
  test("7. WS decrypt/parse failure emits `zw diag` with numeric rc/cmd/sub_cmd only (no content, key or cookie), worker keeps ingesting", async () => {
    const SECRET_MARK = "SECRET_BODY_XYZ_432";
    const env = await startEnv({
      tag: "s7",
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
      onWsOpen(c) {
        // (a) encrypt=2 with an authentic-looking but corrupted GCM blob (bad tag) on cmd 521 / sub 0
        const good = encPayload(2, c.key, { data: { groupMsgs: [gm("s7_bad", { content: SECRET_MARK })] } });
        const raw = Buffer.from(decodeURIComponent(good.data), "base64");
        raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
        c.bin(encodeFrame(521, 0, { encrypt: 2, data: encodeURIComponent(raw.toString("base64")) }));
        // (b) encrypt=1 whose payload is valid base64 but NOT a deflate stream, on cmd 501 / sub 3
        c.bin(encodeFrame(501, 3, { encrypt: 1, data: Buffer.from(`${SECRET_MARK}-not-deflate`).toString("base64") }));
        // (b2) encrypt=2 blob shorter than iv+aad+tag, on cmd 511 / sub 2
        c.bin(encodeFrame(511, 2, { encrypt: 2, data: encodeURIComponent(Buffer.from("short").toString("base64")) }));
        // (c) a valid frame afterwards: the worker survived
        c.zca(521, 0, 2, { data: { msgs: [], groupMsgs: [gm("s7_ok", { actionId: "64001" })] } });
      },
    });
    try {
      await waitUntil(() => env.worker.deltaIds().includes("s7_ok"), 20000, "valid frame after failures ingested");
      await waitUntil(() => [501, 511, 521].every((k) => new RegExp(`zw diag 6 ${k}\\b`).test(env.worker.stderr)), 5000, "cmd diag lines");
      const diag = env.worker.stderr.split("\n").filter((l) => l.startsWith("zw diag"));
      expect(diag.length).toBeGreaterThanOrEqual(9); // 3 failures x (rc, cmd, sub_cmd)
      for (const l of diag) expect(l).toMatch(/^zw diag \d+ -?\d+$/); // numbers only
      const find = (code: number, val: number) => diag.some((l) => l === `zw diag ${code} ${val}`);
      expect(diag.some((l) => /^zw diag 2 \d+$/.test(l))).toBe(true); // rc
      expect(find(6, 521) && find(7, 0)).toBe(true); // cmd 521 sub 0
      expect(find(6, 501) && find(7, 3)).toBe(true); // cmd 501 sub 3
      expect(find(6, 511) && find(7, 2)).toBe(true); // cmd 511 sub 2
      // nothing sensitive anywhere on stderr/stdout
      const everything = env.worker.stderr + JSON.stringify(env.worker.lines);
      expect(everything).not.toContain(SECRET_MARK);
      expect(everything).not.toContain(env.ws!.key.toString("base64"));
      expect(everything).not.toContain("tok_432");
      const d = env.ro();
      expect((d.query("SELECT COUNT(*) c FROM messages WHERE provider_message_id='s7_bad'").get() as any).c).toBe(0);
      d.close();
    } finally {
      await env.close();
    }
  }, 40_000);

  // ===========================================================================================
  // 8. RS #432 R1 — real Zalo reaction frames: content is a JSON *string*, uidFrom "0" = self
  // ===========================================================================================
  test("8. cmd 612/610/611 real format (content JSON-string rMsg/rIcon/rType, uidFrom 0 = self, number/string ids, removal) => message_reactions + invalidated(reason reaction) + timeline reactionIcon/includesMe", async () => {
    const served = { c610: 0, c611: 0 };
    const content = (gid: number | string, cid: number | string, icon: string, rType: number) =>
      JSON.stringify({ rMsg: [{ gMsgID: gid, cMsgID: cid, msgType: 1 }], rIcon: icon, rType, source: 6 });
    const env = await startEnv({
      tag: "s8",
      checkpoints: { user_react: "80000", group_react: "81000" },
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        seedMsg(db, 401, 10, "8610505877740", "1797552095715", "tin nhom chinh");
        seedMsg(db, 402, 10, "8610505877741", "1797552095716", "tin nhom 2");
        seedMsg(db, 403, 10, "8610505877742", "1797552095717", "tin nhom 3");
        db.exec(
          `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`,
        );
        seedMsg(db, 411, 11, "9100000000001", "9100000000011", "tin rieng 1");
        seedMsg(db, 412, 11, "9100000000002", "9100000000012", "tin rieng 2");
      },
      onWsOpen(c) {
        // (a) real group frame: self (uidFrom "0") hearts msg 401; ids are JSON NUMBERS inside the string
        c.zca(612, 0, 2, {
          data: { reacts: [], reactGroups: [{ actionId: "82001", msgId: "evt1", cliMsgId: "evc1", uidFrom: "0", idTo: "grp_alpha", msgType: "chat.reaction", ts: String(T1), content: content(8610505877740, 1797552095715, "/-heart", 5) }] },
        });
        // (b) another member likes the same message (/-strong, rType 3); different actor => kept side by side
        c.zca(612, 0, 2, {
          data: { reactGroups: [{ actionId: "82002", msgId: "evt2", uidFrom: "88003", idTo: "grp_alpha", content: content(8610505877740, 1797552095715, "/-strong", 3) }] },
        });
        // (c) 1:1 (reacts) with ids as STRINGS, ":>" => haha, plus reactGroups in the same frame
        c.zca(612, 0, 0, {
          data: {
            reacts: [{ actionId: "80001", msgId: "evt3", uidFrom: "88001", idTo: SELF_UID, content: content("9100000000001", "9100000000011", ":>", 0) }],
            reactGroups: [{ actionId: "82003", msgId: "evt4", uidFrom: "88004", idTo: "grp_alpha", content: content("8610505877741", "1797552095716", ":o", 1) }],
          },
        });
        // (d) self hearts msg 403 then REMOVES it (rType -1, empty icon, uidFrom "0")
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "82004", msgId: "evt5", uidFrom: "0", idTo: "grp_alpha", content: content(8610505877742, 1797552095717, "/-heart", 5) }] } });
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "82005", msgId: "evt6", uidFrom: "0", idTo: "grp_alpha", content: content(8610505877742, 1797552095717, "", -1) }] } });
        // (e) content as an OBJECT (not a string) + top-level fallback fields still work
        c.zca(612, 0, 2, { data: { reactGroups: [{ actionId: "82006", msgId: "evt7", uidFrom: "88005", idTo: "grp_alpha", content: { rMsg: [{ gMsgID: 8610505877741, cMsgID: 1797552095716 }], rIcon: "/-heart", rType: 5 } }] } });
      },
    });
    env.ws!.respond = (c, f) => {
      if (f.cmd === 610 && served.c610 === 0) {
        served.c610++;
        c.zca(610, 1, 2, { data: { reacts: [{ actionId: "80005", msgId: "evt8", uidFrom: "88001", idTo: SELF_UID, content: content(9100000000002, 9100000000012, "/-heart", 5) }] } });
        return true;
      }
      if (f.cmd === 611 && served.c611 === 0) {
        served.c611++;
        c.zca(611, 1, 2, { data: { reactGroups: [{ actionId: "82010", msgId: "evt9", uidFrom: "0", idTo: "grp_alpha", content: content(8610505877741, 1797552095716, "/-strong", 3) }] } });
        return true;
      }
      return false;
    };
    try {
      // RS #719: the checkpoints can be written before the last `conversation-invalidated` lines arrive on stdout, so wait for
      // the 8 events too (same 25 s budget) and only then assert; the old code counted them once, right after the checkpoints.
      const reactionInvalidations = () => env.worker.lines.filter((e) => e.event === "conversation-invalidated" && e.data?.reason === "reaction");
      await waitUntil(
        () => env.cp("group_react") === "82010" && env.cp("user_react") === "80005" && reactionInvalidations().length >= 8,
        25000,
        "react checkpoints + 8 reaction invalidations",
        () => `group_react=${env.cp("group_react")} user_react=${env.cp("user_react")} reactionInvalidations=${reactionInvalidations().length}/8\n${env.ws!.summary()}\n${env.worker.diagLines()}`,
      );
      const d = env.ro();
      const rows = d
        .query(`SELECT message_id mid, actor_external_id actor, reaction, removed_at IS NULL active FROM message_reactions ORDER BY message_id, actor_external_id, reaction`)
        .all() as any[];
      const act = rows.filter((r) => r.active).map((r) => `${r.mid}|${r.actor}|${r.reaction}`);
      expect(act).toEqual([
        `401|${SELF_UID}|heart`,
        "401|88003|like",
        `402|${SELF_UID}|like`,
        "402|88004|wow",
        "402|88005|heart",
        "411|88001|haha",
        "412|88001|heart",
      ]);
      // 403: self heart added then removed => no active row, none under the raw "0" uid and no leftover 'self'
      expect(rows.filter((r) => r.mid === 403 && r.active).length).toBe(0);
      expect(rows.some((r) => r.actor === "0")).toBe(false);
      expect((d.query("SELECT COUNT(*) c FROM pending_message_reactions").get() as any).c).toBe(0);
      d.close();

      // conversation-invalidated reason "reaction" with messageId
      const inv = reactionInvalidations();
      expect(inv.length).toBeGreaterThanOrEqual(8);
      expect(inv.some((e) => e.data.conversationId === 10 && e.data.messageId === 401)).toBe(true);
      expect(inv.some((e) => e.data.conversationId === 11 && e.data.messageId === 411)).toBe(true);

      // 2nd end: rsale-rul-worker timeline
      const r = await readerFor(rulBin, env.dbPath);
      try {
        const tl = await r.timeline(10, 50);
        const items = (tl.messages ?? tl.items ?? []) as any[];
        const m401 = items.find((x) => x.providerMessageId === "8610505877740");
        const flat = JSON.stringify(m401);
        expect(flat).toContain('"heart"');
        expect(flat).toContain('"like"');
        expect(flat).toMatch(/"includesMe":true/);
        const m403 = items.find((x) => x.providerMessageId === "8610505877742");
        expect(JSON.stringify(m403)).not.toContain('"heart"');
        const tl1 = await r.timeline(11, 50);
        const m411 = ((tl1.messages ?? tl1.items ?? []) as any[]).find((x) => x.providerMessageId === "9100000000001");
        expect(JSON.stringify(m411)).toContain('"haha"');
      } finally {
        r.rw.close();
      }
    } finally {
      await env.close();
    }
  }, 60_000);

  // ===========================================================================================
  // 9. catch-up stream routing (old_messages / old_reactions) must follow the cmd, never an empty counterpart array
  // ===========================================================================================
  const dmMsg = (id: string, actionId: string) => gm(id, { uidFrom: "88001", idTo: SELF_UID, dName: "Khach A", actionId });
  const directConv = (db: Database) =>
    db.exec(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (11, 1, '88001', 'direct', 'Khach A', 'active', '${NOW}', '${NOW}')`);
  const catchFrames = (env: Env) => env.ws!.clientFrames.filter((f) => [510, 511, 610, 611].includes(f.cmd)).map((f) => `${f.cmd}:${f.json?.lastId ?? "?"}`);
  const reactedIds = (env: Env) => {
    const d = env.ro();
    try {
      return (d.query("SELECT m.provider_message_id p FROM message_reactions r JOIN messages m ON m.id=r.message_id ORDER BY 1").all() as any[]).map((x) => x.p as string);
    } finally {
      d.close();
    }
  };

  for (const withEmpty of [true, false]) {
    test(`9a. cmd 510 {msgs:[..]${withEmpty ? ", groupMsgs:[]" : ""}, lastActionId} => checkpoint goes to user_msg (stream 0) and 510 paging continues (never group_msg)`, async () => {
      let n = 0;
      const env = await startEnv({ tag: `s9a${withEmpty ? "e" : "n"}`, checkpoints: { user_msg: "49000" }, seed: directConv });
      const pg = (msgs: any[], last?: string) => ({ data: { msgs, ...(withEmpty ? { groupMsgs: [] } : {}), ...(last ? { lastActionId: last } : {}) } });
      env.ws!.respond = (c, f) => {
        if (f.cmd !== 510) return false;
        n++;
        const lastId = String(f.json?.lastId ?? "");
        if (n === 1) c.zca(510, 1, 2, pg([dmMsg("50001", "50001"), dmMsg("50002", "50002")], "50009"));
        else if (lastId === "50002") c.zca(510, 1, 2, pg([dmMsg("50010", "50010")], "50019"));
        else c.zca(510, 1, 2, { data: { msgs: [] } });
        return true;
      };
      try {
        await waitUntil(() => env.worker.deltaIds().includes("50010"), 20000, "510 page 2 ingested");
        await waitUntil(() => env.cp("user_msg") === "50010", 10000, "user_msg checkpoint (msgId of the last element)");
        expect(env.cp("group_msg")).toBeNull();
        expect(catchFrames(env)).not.toContain("511:50002");
      } finally {
        await env.close();
      }
    }, 60_000);

    test(`9b. cmd 610 {reacts:[..]${withEmpty ? ", reactGroups:[]" : ""}, lastActionId} => checkpoint goes to user_react (stream 2) and 610 paging continues (never group_react)`, async () => {
      let n = 0;
      const env = await startEnv({
        tag: `s9b${withEmpty ? "e" : "n"}`,
        checkpoints: { user_react: "80000" },
        seed: (db) => {
          directConv(db);
          seedMsg(db, 311, 11, "d_r1", "cd_r1", "tin rieng 1");
          seedMsg(db, 312, 11, "d_r2", "cd_r2", "tin rieng 2");
          seedMsg(db, 313, 11, "d_r3", "cd_r3", "tin rieng 3");
        },
      });
      const rx = (aid: string, mid: string, icon: string) => ({ actionId: aid, msgId: mid, uidFrom: "88001", idTo: SELF_UID, rIcon: icon, rType: 5 });
      const pg = (reacts: any[], last?: string) => ({ data: { reacts, ...(withEmpty ? { reactGroups: [] } : {}), ...(last ? { lastActionId: last } : {}) } });
      env.ws!.respond = (c, f) => {
        if (f.cmd !== 610) return false;
        n++;
        const lastId = String(f.json?.lastId ?? "");
        if (n === 1) c.zca(610, 1, 2, pg([rx("80001", "d_r1", "/-heart"), rx("80002", "d_r2", "/-heart")], "80009"));
        else if (lastId === "80009") c.zca(610, 1, 2, pg([rx("80010", "d_r3", "/-strong")], "80019"));
        else c.zca(610, 1, 2, { data: { reacts: [] } });
        return true;
      };
      try {
        await waitUntil(() => reactedIds(env).includes("d_r3"), 20000, "610 page 2 ingested");
        await waitUntil(() => env.cp("user_react") === "80019", 10000, "user_react checkpoint");
        expect(env.cp("group_react")).toBeNull();
        expect(catchFrames(env)).not.toContain("611:80009");
      } finally {
        await env.close();
      }
    }, 60_000);
  }

  test("9c. an EMPTY 510 page carrying both keys {msgs:[],groupMsgs:[]} must not end the 511 group catch-up (2 pages still fetched, group_msg checkpoint advances)", async () => {
    let n511 = 0;
    const env = await startEnv({ tag: "s9c", checkpoints: { group_msg: "69000" }, seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha") });
    env.ws!.respond = (c, f) => {
      if (f.cmd === 510) {
        c.zca(510, 1, 2, { data: { msgs: [], groupMsgs: [] } });
        return true;
      }
      if (f.cmd !== 511) return false;
      n511++;
      const lastId = String(f.json?.lastId ?? "");
      // answer 511 page 1 a bit later so the empty 510 page is processed first
      if (n511 === 1) setTimeout(() => c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [gm("70001", { actionId: "70001" }), gm("70002", { actionId: "70002" })], lastActionId: "70009" } }), 300);
      else if (lastId === "70002") c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [gm("70010", { actionId: "70010" })], lastActionId: "70019" } });
      else c.zca(511, 1, 2, { data: { msgs: [], groupMsgs: [] } });
      return true;
    };
    try {
      await waitUntil(() => env.worker.deltaIds().includes("70010"), 20000, "511 group page 2 ingested");
      await waitUntil(() => env.cp("group_msg") === "70010", 10000, "group_msg checkpoint");
      expect(env.cp("user_msg")).toBeNull();
    } finally {
      await env.close();
    }
  }, 60_000);

  test("9d. an EMPTY 610 page carrying both keys {reacts:[],reactGroups:[]} must not end the 611 group-reaction catch-up (2 pages still fetched, group_react checkpoint advances)", async () => {
    let n611 = 0;
    const env = await startEnv({
      tag: "s9d",
      checkpoints: { group_react: "81000" },
      seed: (db) => {
        seedGroup(db, 10, "grp_alpha", "Nhom Alpha");
        seedMsg(db, 301, 10, "g_r1", "cg_r1", "tin nhom 1");
        seedMsg(db, 302, 10, "g_r2", "cg_r2", "tin nhom 2");
        seedMsg(db, 303, 10, "g_r3", "cg_r3", "tin nhom 3");
      },
    });
    const rg = (aid: string, mid: string) => ({ actionId: aid, msgId: mid, uidFrom: "88003", idTo: "grp_alpha", rIcon: "/-heart", rType: 5 });
    env.ws!.respond = (c, f) => {
      if (f.cmd === 610) {
        c.zca(610, 1, 2, { data: { reacts: [], reactGroups: [] } });
        return true;
      }
      if (f.cmd !== 611) return false;
      n611++;
      const lastId = String(f.json?.lastId ?? "");
      if (n611 === 1) setTimeout(() => c.zca(611, 1, 2, { data: { reacts: [], reactGroups: [rg("81001", "g_r1"), rg("81002", "g_r2")], lastActionId: "81009" } }), 300);
      else if (lastId === "81009") c.zca(611, 1, 2, { data: { reacts: [], reactGroups: [rg("81010", "g_r3")], lastActionId: "81019" } });
      else c.zca(611, 1, 2, { data: { reacts: [], reactGroups: [] } });
      return true;
    };
    try {
      await waitUntil(() => reactedIds(env).includes("g_r3"), 20000, "611 group reaction page 2 ingested");
      await waitUntil(() => env.cp("group_react") === "81019", 10000, "group_react checkpoint");
      expect(env.cp("user_react")).toBeNull();
    } finally {
      await env.close();
    }
  }, 60_000);

  // ===========================================================================================
  // 10. backfill phase 3: only a permanent group error (114) is stamped; session/transient errors (102) are retryable
  // ===========================================================================================
  const stampsOf = (env: Env) => {
    const d = env.ro();
    try {
      return Object.fromEntries((d.query("SELECT external_thread_id t, last_synced_at s FROM channel_conversations WHERE kind='group' ORDER BY id").all() as any[]).map((x) => [x.t, x.s as string | null]));
    } finally {
      d.close();
    }
  };
  const cmOk = (gid: string) =>
    zaloResp({ groupMsgs: [{ msgId: `h_${gid}_a`, cliMsgId: `c_h_${gid}_a`, uidFrom: "99001", dName: "TV", idTo: gid, ts: String(T1), msgType: "webchat", content: "lich su" }], hasMore: false, lastMsgId: "", isOld: false });

  test("10a. server error_code 102 (session/transient) on /api/cm/* never stamps last_synced_at (groups stay retryable)", async () => {
    const STALE = "2999-01-01T00:00:00Z";
    const env = await startEnv({
      tag: "s10a",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "9001", "N1", STALE);
        seedGroup(db, 42, "9002", "N2", STALE);
        seedGroup(db, 43, "9003", "N3", STALE);
      },
      http(url) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        return Response.json({ error_code: 102, error_message: "session", data: "" });
      },
    });
    try {
      await waitUntil(() => env.calls.some((c) => c.path.startsWith("/api/cm/")), 30000, "first cm attempt");
      await sleep(2500);
      const st = stampsOf(env);
      expect(st["9001"]).toBeNull();
      expect(st["9002"]).toBeNull();
      expect(st["9003"]).toBeNull();
    } finally {
      await env.close();
    }
  }, 60_000);

  test("10b. error_code 114 (outer for 9002 / inner for 9003) is stamped once and the backfill moves on: 9001/9004 filled, 1 cm call per bad group", async () => {
    const STALE = "2999-01-01T00:00:00Z";
    const env = await startEnv({
      tag: "s10b",
      checkpoints: { user_msg: "500", group_msg: "501", user_react: "502", group_react: "503" },
      seed: (db) => {
        seedGroup(db, 41, "9001", "N1", STALE);
        seedGroup(db, 42, "9002", "N2", STALE);
        seedGroup(db, 43, "9003", "N3", STALE);
        seedGroup(db, 44, "9004", "N4", STALE);
      },
      http(url, params) {
        if (!url.pathname.startsWith("/api/cm/")) return undefined;
        const gid = String(params?.groupId ?? "");
        if (gid === "9002") return Response.json({ error_code: 114, error_message: "not a member", data: "" });
        if (gid === "9003") return Response.json({ error_code: 0, data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify({ error_code: 114, error_message: "x", data: null })) });
        return cmOk(gid);
      },
    });
    const count = (id: number) => {
      const d = env.ro();
      try {
        return (d.query("SELECT COUNT(*) c FROM messages WHERE conversation_id=?1").get(id) as any).c as number;
      } finally {
        d.close();
      }
    };
    try {
      await waitUntil(() => count(41) >= 1 && count(44) >= 1, 30000, "healthy groups filled");
      await sleep(1500);
      const st = stampsOf(env);
      expect(st["9002"]).not.toBeNull();
      expect(st["9003"]).not.toBeNull();
      const per: Record<string, number> = {};
      for (const c of env.calls.filter((x) => x.path.startsWith("/api/cm/"))) per[String(c.params?.groupId)] = (per[String(c.params?.groupId)] ?? 0) + 1;
      expect(per["9002"]).toBe(1);
      expect(per["9003"]).toBe(1);
    } finally {
      await env.close();
    }
  }, 60_000);
});

// =============================================================================================
// RS #667: fixed byte buffers must not split a UTF-8 character
// =============================================================================================
describe("RS #667 — zalo worker UTF-8 safe cuts", () => {
  test("long title / action / sender name / text (object and string content) are stored as valid UTF-8", async () => {
    const title = "a" + "ạ".repeat(600); // 1801 bytes: title buffer is 1024 and params follow it
    const card = { title, action: "ab" + "ạ".repeat(100), href: "https://example.test/f", params: { k: "p".repeat(200) } };
    const dName = "a" + "é".repeat(300); // 601 bytes: name buffer is 512
    const text = "a" + "ạ".repeat(3000); // 9001 bytes: text buffer is 8192
    const env = await startEnv({
      tag: "u8",
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
      onWsOpen(c) {
        c.zca(521, 0, 2, {
          data: {
            msgs: [],
            groupMsgs: [
              gm("u8_obj", { msgType: "chat.ecard", dName, content: card, actionId: "62001" }),
              gm("u8_str", { msgType: "chat.ecard", content: JSON.stringify(card), actionId: "62002", ts: String(T1 + 1000) }),
              gm("u8_txt", { content: text, actionId: "62003", ts: String(T1 + 2000) }),
            ],
          },
        });
        // a 1-1 chat from an unseen sender takes its conversation title from dName
        c.zca(501, 0, 2, { data: { msgs: [gm("u8_dm", { uidFrom: "88009", idTo: SELF_UID, dName, actionId: "62004", ts: String(T1 + 3000) })] } });
      },
    });
    try {
      const wanted = ["u8_obj", "u8_str", "u8_txt", "u8_dm"];
      await waitUntil(() => wanted.every((id) => env.worker.deltaIds().includes(id)), 20000, "4 deltas");
      const d = env.ro();
      try {
        const bad: string[] = [];
        for (const [table, col] of [
          ["messages", "text_content"],
          ["messages", "content_json"],
          ["channel_identities", "display_name"],
          ["channel_conversations", "title"],
          ["message_attachments", "file_name"],
        ] as const) {
          const rows = d.query(`SELECT CAST(${col} AS BLOB) b FROM ${table} WHERE ${col} IS NOT NULL`).all() as { b: Uint8Array }[];
          for (const r of rows) {
            try {
              new TextDecoder("utf-8", { fatal: true }).decode(r.b);
            } catch {
              bad.push(`${table}.${col}(${r.b.length}B)`);
            }
          }
        }
        expect(bad).toEqual([]);
        const name = d.query("SELECT display_name n FROM channel_identities WHERE external_id='88009'").get() as any;
        expect(name.n).toBe("a" + "é".repeat(255));
        for (const id of ["u8_obj", "u8_str"]) {
          const row = d.query("SELECT content_json j FROM messages WHERE provider_message_id=?1").get(id) as any;
          const c = JSON.parse(row.j);
          expect(title.startsWith(c.title)).toBe(true);
          expect(Buffer.byteLength(c.title)).toBeGreaterThan(1020);
          expect(card.action.startsWith(c.action)).toBe(true);
        }
      } finally {
        d.close();
      }
    } finally {
      await env.close();
    }
  }, 60_000);
});

// RS #667 (second round): every cut must land on a character boundary and no field may spill into its neighbour.
describe("RS #667 — zalo worker field caps", () => {
  const validUtf8 = (b: Uint8Array) => {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(b);
      return true;
    } catch {
      return false;
    }
  };
  async function ingest(tag: string, msgs: Record<string, unknown>[], check: (d: Database) => void) {
    const env = await startEnv({
      tag,
      seed: (db) => seedGroup(db, 10, "grp_alpha", "Nhom Alpha"),
      onWsOpen(c) {
        c.zca(521, 0, 2, { data: { msgs: [], groupMsgs: msgs.map((m, i) => gm(`${tag}_${i}`, { actionId: String(63001 + i), ts: String(T1 + i * 1000), ...m })) } });
      },
    });
    try {
      await waitUntil(() => msgs.every((_, i) => env.worker.deltaIds().includes(`${tag}_${i}`)), 20000, `${tag} deltas`);
      const d = env.ro();
      try {
        check(d);
      } finally {
        d.close();
      }
    } finally {
      await env.close();
    }
  }
  const blob = (d: Database, col: string, pmid: string) => (d.query(`SELECT CAST(${col} AS BLOB) b FROM messages WHERE provider_message_id=?1`).get(pmid) as any).b as Uint8Array;
  const json = (d: Database, pmid: string) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob(d, "content_json", pmid)));

  // `{"k":"` is 6 bytes and every "ạ" is 3, so byte 4000 falls inside a character
  const bigParams = { k: "ạ".repeat(1500) };

  test("object params over the cap", async () => {
    await ingest("cap_po", [{ msgType: "chat.ecard", content: { title: "t", params: bigParams } }], (d) => {
      expect(validUtf8(blob(d, "content_json", "cap_po_0"))).toBe(true);
      expect(JSON.stringify(bigParams).startsWith(json(d, "cap_po_0").params)).toBe(true);
    });
  }, 60_000);

  test("string params over the cap (object and string content)", async () => {
    const params = "ab" + "ạ".repeat(1500);
    const card = { title: "t", params };
    await ingest("cap_ps", [{ msgType: "chat.ecard", content: card }, { msgType: "chat.ecard", content: JSON.stringify(card) }], (d) => {
      for (const id of ["cap_ps_0", "cap_ps_1"]) {
        expect(validUtf8(blob(d, "content_json", id))).toBe(true);
        expect(params.startsWith(json(d, id).params)).toBe(true);
      }
    });
  }, 60_000);

  test("raw payload over the cap", async () => {
    // four paddings so that at least three of them put the cap inside a character, wherever the key order puts it
    await ingest("cap_raw", [0, 1, 2].map((n) => ({ content: "x".repeat(n + 1) + "ạ".repeat(12000) })), (d) => {
      for (let i = 0; i < 3; i++) expect(validUtf8(blob(d, "raw_payload_json", `cap_raw_${i}`))).toBe(true);
    });
  }, 60_000);

  test("overlong title, href and thumb leave the message text alone (object and string content)", async () => {
    const card = { description: "noi dung that cua tin", title: "T".repeat(5000), href: "https://example.test/" + "h".repeat(7000), thumb: "https://example.test/" + "i".repeat(7000) };
    await ingest("cap_ov", [{ msgType: "chat.ecard", content: card }, { msgType: "chat.ecard", content: JSON.stringify(card) }], (d) => {
      for (const id of ["cap_ov_0", "cap_ov_1"]) {
        const text = new TextDecoder().decode(blob(d, "text_content", id));
        expect(json(d, id).title).toBe("T".repeat(1024));
        if (id === "cap_ov_0") expect(text).toBe(card.description);
        else expect(JSON.stringify(card).startsWith(text)).toBe(true);
      }
    });
  }, 60_000);

  test("overlong ids and sticker fields do not spill into the next field", async () => {
    const sticker = { id: "s".repeat(600), catId: "c".repeat(600), type: "7", stickerUrl: "https://example.test/" + "u".repeat(3000) };
    await ingest("cap_id", [{ uidFrom: "8".repeat(600), idTo: "grp_alpha", content: "id dai" }, { msgType: "chat.sticker", content: sticker }, { msgType: "chat.sticker", content: JSON.stringify(sticker) }], (d) => {
      expect(new TextDecoder().decode(blob(d, "text_content", "cap_id_0"))).toBe("id dai");
      for (const id of ["cap_id_1", "cap_id_2"]) {
        const j = JSON.stringify(json(d, id));
        expect(j).toContain(`"${"s".repeat(256)}"`);
        expect(j).toContain(`"${"c".repeat(256)}"`);
      }
    });
  }, 60_000);
});
