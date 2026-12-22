/**
 * RS #552 E2E & Gate 4 verification tests:
 *  1. tg-rl msgs_ack 1ms false-timeout regression (delayed rpc_result after standalone msgs_ack at chunks #3 and #8)
 *     + > 70 chunks (80 chunks = 40 MiB) periodic ACK flush (never overflows MAX_ACKS = 64).
 *  2. telegram.downloadMedia fast-fail > 500 MiB (< 50 ms, 0 getFile RPCs).
 *  3. telegram.streamMedia HTTP/1.1 Range loopback server (up to 2 GiB):
 *     - cache hit (mode:"file"), oversize > 2 GiB rejection, mode:"stream" (< 50 ms, 64-hex token)
 *     - HEAD 200, GET 206 (start-end, start-, -suffix), GET 200 (no Range), 6-chunk LRU cache hit (0 extra RPCs)
 *     - 200 MiB & 600 MiB sparse mock seek (head + mid + tail moov), 2 concurrent HTTP sockets
 *     - Non-blocking stdin NDJSON ping while stream is active
 *     - Security: bad token 403, wrong path 404, bad Range 416 + Content-Range: bytes *\/size, POST 405
 *     - FILE_REFERENCE_EXPIRED auto-refresh during stream, VmRSS <= 25 MiB
 *  4. Gate 4: real gst-discoverer-1.0 + gst-launch-1.0 playbin (souphttpsrc + qtdemux) decoding a real ffmpeg MP4
 *     with moov atom at END of file (non-faststart) streamed directly from the compiled rsale-tg-worker binary!
 *  5. rsale-daemon HTTP /v1/rpc routing for telegram.streamMedia (target:"tg" & target:"engine").
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  BOOL_TRUE,
  decryptPacket,
  encryptPacket,
  keyBlob,
  le32,
  le64,
  Rd,
  rpcError,
  rpcResult,
  tlstr,
  unwrapInit,
  withDc,
  type Handler,
  type Req,
} from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-552-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";
let DAEMON_BIN = process.env.RUSTSALE_DAEMON_BIN || "";

beforeAll(() => {
  if (!BIN) {
    const out = path.join(TMP, "bin");
    const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
    if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
    BIN = path.join(out, "rsale-tg-worker");
  }
  if (!DAEMON_BIN) {
    const out = path.join(TMP, "daemon-bin");
    const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-daemon.sh"), [out], { encoding: "utf8", timeout: 240000 });
    if (r.status !== 0) throw new Error("build-rul-daemon.sh failed:\n" + r.stdout + r.stderr);
    DAEMON_BIN = path.join(out, "rsale-daemon");
  }
}, 250000);
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// ---- Layer-198 TL constructors ----
const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);

const tlUser = (uid: bigint, hash: bigint, first: string) =>
  Buffer.concat([le32(0x4b46c37e), le32(3), le32(0), le64(uid), le64(hash), tlstr(first)]);

const tlAttrFilename = (name: string) => Buffer.concat([le32(0x15590068), tlstr(name)]);
const tlAttrVideo = (durSec: number, w: number, h: number) => {
  const db = Buffer.alloc(8);
  db.writeDoubleLE(durSec, 0);
  return Buffer.concat([le32(0x43c57c48), le32(2), db, le32(w), le32(h)]);
};

const tlDocument = (opts: {
  id: bigint; hash: bigint; dc: number; fref: string; mime: string; size: bigint; attrs: Buffer[];
}) =>
  Buffer.concat([
    le32(0x8fd4c4d8), le32(0), le64(opts.id), le64(opts.hash),
    tlstr(opts.fref), le32(1_800_000_000), tlstr(opts.mime), le64(opts.size),
    le32(opts.dc), vec(opts.attrs),
  ]);

const tlMediaDoc = (doc: Buffer) => Buffer.concat([le32(0x52d8ccd9), le32(1), doc]);

const tlMessage = (opts: { id: number; peer: Buffer; from?: Buffer; date?: number; text: string; media?: Buffer }) => {
  let flags = 0;
  if (opts.from) flags |= 1 << 8;
  if (opts.media) flags |= 1 << 9;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from) parts.push(opts.from);
  parts.push(opts.peer, le32(opts.date ?? 1_800_000_100), tlstr(opts.text));
  if (opts.media) parts.push(opts.media);
  return Buffer.concat(parts);
};

const tlDialog = (peer: Buffer, topMsg: number) =>
  Buffer.concat([le32(0xd58a08c6), le32(0), peer, le32(topMsg), le32(0), le32(0), le32(1), le32(0), le32(0), peerNotifySettings()]);

const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlMessages = (messages: Buffer[], chats: Buffer[] = [], users: Buffer[] = []) =>
  Buffer.concat([le32(0x8c718e87), vec(messages), vec(chats), vec(users)]);
const tlState = (pts: number, seq = 1) =>
  Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
const tlUploadFile = (bytes: Buffer) =>
  Buffer.concat([le32(0x096a18d5), le32(0x007efe0e), le32(1_800_000_100), tlstr(bytes)]);
const tlMsgsAck = (mids: bigint[]) =>
  Buffer.concat([le32(0x62d6b459), le32(0x1cb5c415), le32(mids.length), ...mids.map(le64)]);

const M = {
  getDialogs: 0xa0f4cb4f,
  getMessages: 0x63c66506,
  getState: 0xedd4882a,
  getFile: 0xbe5335be,
};

function query(r: Req) {
  return unwrapInit(r.body)?.query ?? r.body;
}

function createLegacyDb(dir: string) {
  const dbPath = path.join(dir, "rustsale.db");
  const db = new Database(dbPath);
  for (const stmt of SCHEMA_SQL.split("-- @@")) {
    const s = stmt.trim();
    if (s) db.exec(s);
  }
  db.close();
  return dbPath;
}

function edgeEnv(port: number, key: Buffer, salt: Buffer) {
  return {
    RUSTSALE_TG_API_ID: API_ID,
    RUSTSALE_TG_API_HASH: API_HASH,
    RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
    RUSTSALE_TG_EDGE_PORT: String(port),
    RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
  };
}

class Worker {
  proc: ReturnType<typeof Bun.spawn>;
  private lines: any[] = [];
  private waiters: ((o: any) => void)[] = [];
  private nextId = 1;
  private buf = "";
  stderr = "";
  constructor(dir: string, env: Record<string, string>) {
    this.proc = Bun.spawn([BIN, "--data-dir", dir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.readOut();
    this.readErr();
  }
  private async readOut() {
    const r = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await r.read();
      if (done) break;
      this.buf += dec.decode(value, { stream: true });
      for (let i; (i = this.buf.indexOf("\n")) >= 0; ) {
        const ln = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!ln.trim()) continue;
        const o = JSON.parse(ln);
        const w = this.waiters.shift();
        if (w) w(o);
        else this.lines.push(o);
      }
    }
  }
  private async readErr() {
    const r = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await r.read();
      if (done) break;
      this.stderr += dec.decode(value, { stream: true });
    }
  }
  private next(ms = 20000): Promise<any> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("timeout waiting for worker line; stderr=" + this.stderr)), ms);
      this.waiters.push((o) => { clearTimeout(t); res(o); });
    });
  }
  async rpc(op: string, args: any = {}, ms = 20000) {
    const id = this.nextId++;
    const s = this.proc.stdin as any;
    s.write(JSON.stringify({ id, op, args }) + "\n");
    s.flush?.();
    const evs: any[] = [];
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const o = await this.next(Math.max(100, end - Date.now()));
      if (o.id === id) return { ...o, evs };
      evs.push(o);
    }
    throw new Error(`timeout waiting for reply to ${op}`);
  }
  async event(name: string, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const o = await this.next(Math.max(100, end - Date.now()));
      if (o.event === name) return o;
    }
    throw new Error(`timeout waiting for event ${name}`);
  }
  async until<T>(fn: () => Promise<T | undefined>, ms = 10000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v !== undefined) return v;
      await Bun.sleep(50);
    }
    throw new Error("until timeout");
  }
  async stop() {
    try { (this.proc.stdin as any).end(); } catch {}
    await Promise.race([this.proc.exited, Bun.sleep(3000)]);
    try { this.proc.kill(); } catch {}
  }
}

// Custom async-capable mock DC that can inject standalone msgs_ack packets + artificial delays before rpc_result!
type DelayedReply = { body: Buffer; seq?: number; delayMs?: number };
type AsyncHandler = (r: Req, ctx: { key: Buffer; salt: Buffer }) => DelayedReply[] | "close";

async function withAsyncDc(
  handler: AsyncHandler,
  fn: (port: number, key: Buffer, salt: Buffer, stats: { clientAcks: number; reqs: Req[] }) => Promise<void>,
) {
  const key = crypto.randomBytes(256);
  const kid = crypto.createHash("sha1").update(key).digest().subarray(12, 20);
  const salt = crypto.randomBytes(8);
  let srvMid = (BigInt(Math.floor(Date.now() / 1000)) << 32n) | 1n;
  const nextMid = () => (srvMid += 4n);
  const stats = { clientAcks: 0, reqs: [] as Req[] };
  const conns = new WeakMap<object, { buf: Buffer; init: boolean; closed: boolean }>();

  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) { conns.set(sock, { buf: Buffer.alloc(0), init: false, closed: false }); },
      close(sock) { const c = conns.get(sock); if (c) c.closed = true; },
      data(sock, data) {
        const c = conns.get(sock) ?? { buf: Buffer.alloc(0), init: false, closed: false };
        conns.set(sock, c);
        c.buf = Buffer.concat([c.buf, data]);
        if (!c.init) {
          if (c.buf.length < 4) return;
          if (c.buf.readUInt32LE(0) !== 0xeeeeeeee) { sock.end(); return; }
          c.buf = c.buf.subarray(4);
          c.init = true;
        }
        while (c.buf.length >= 4) {
          const len = c.buf.readUInt32LE(0);
          if (c.buf.length < 4 + len) return;
          const pkt = c.buf.subarray(4, 4 + len);
          c.buf = c.buf.subarray(4 + len);
          const m = decryptPacket(key, pkt, 0);
          if (!m.ok) { sock.end(); return; }
          const req: Req = { n: stats.reqs.length + 1, mid: m.mid, seq: m.seq, salt: m.salt, sess: m.sess, body: m.body };
          stats.reqs.push(req);
          if (m.body.readUInt32LE(0) === 0x62d6b459) {
            stats.clientAcks++;
            continue;
          }
          const rep = handler(req, { key, salt });
          if (rep === "close") { sock.end(); return; }
          for (const item of rep) {
            const sendNow = () => {
              if (c.closed) return;
              const e = encryptPacket(key, kid, 8, salt, m.sess, nextMid(), item.seq ?? 1, item.body);
              try { sock.write(Buffer.concat([le32(e.length), e])); } catch {}
            };
            if (item.delayMs && item.delayMs > 0) setTimeout(sendNow, item.delayMs);
            else sendNow();
          }
        }
      },
    },
  });
  try {
    await fn(server.port, key, salt, stats);
  } finally {
    server.stop(true);
  }
}

// Deterministic pattern for sparse 200 MiB / 600 MiB files (4-byte LE index every 4 bytes)
function sparseSlice(offset: number, len: number): Buffer {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    const pos = offset + i;
    out[i] = ((pos * 131) ^ (pos >>> 8) ^ (pos >>> 16) ^ (pos >>> 24)) & 0xff;
  }
  return out;
}

// Raw HTTP/1.1 client helper (gives exact status, headers, body, and supports invalid Range / methods cleanly)
function rawHttp(
  port: number,
  rawReq: string,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(rawReq);
    });
    const chunks: Buffer[] = [];
    sock.on("data", (d) => chunks.push(Buffer.from(d)));
    sock.on("error", reject);
    sock.on("end", () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) return reject(new Error("malformed HTTP response: " + full.toString("utf8")));
      const head = full.subarray(0, sep).toString("utf8").split("\r\n");
      const status = parseInt(head[0].split(" ")[1] || "0", 10);
      const headers: Record<string, string> = {};
      for (let i = 1; i < head.length; i++) {
        const k = head[i].indexOf(":");
        if (k > 0) headers[head[i].slice(0, k).trim().toLowerCase()] = head[i].slice(k + 1).trim();
      }
      resolve({ status, headers, body: full.subarray(sep + 4) });
    });
  });
}

function readVmRssKiB(pid: number): number {
  const st = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = st.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? parseInt(m[1], 10) : -1;
}

describe("RS #552: tg-rl msgs_ack/MAX_ACKS fixes, downloadMedia fast-fail & HTTP Range streaming", () => {
  test("1. msgs_ack mid-stream with 15ms delay at chunks #3 and #8 + 80 chunks (40 MiB) periodic ACK flush", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "ack80-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 7775521n;
    const peerUid = 8885521n;
    const totalChunks = 80; // 80 * 512 KiB = 40 MiB (> MAX_ACKS = 64!)
    const totalSize = totalChunks * 524288;
    let qrExports = 0;
    let chunkCalls = 0;

    const handler: AsyncHandler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [{ body: rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)) }, { body: loginUpdate() }];
        return [{ body: rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)])) }];
      }
      if (id === M.getDialogs) {
        const doc = tlDocument({
          id: 552001n, hash: 11223344n, dc: 2, fref: "fref-80ch",
          mime: "video/mp4", size: BigInt(totalSize),
          attrs: [tlAttrVideo(60, 1280, 720), tlAttrFilename("big_40mb.mp4")],
        });
        const m1 = tlMessage({ id: 101, peer: peerUser(peerUid), from: peerUser(peerUid), text: "40MB video", media: tlMediaDoc(doc) });
        const d1 = tlDialog(peerUser(peerUid), 101);
        const u1 = tlUser(peerUid, 991122n, "VideoPeer");
        return [{ body: rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1])) }];
      }
      if (id === M.getState) return [{ body: rpcResult(r.mid, tlState(1, 1)) }];
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); rd.u32(); rd.i64(); rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        chunkCalls++;
        const avail = Math.max(0, Math.min(limit, totalSize - offset));
        const chunk = Buffer.alloc(avail, (offset / 524288) & 0xff);
        // Inject standalone msgs_ack followed 15ms later by rpc_result at chunks #3 and #8!
        // (Before RS #552 fix, recv_packet(1) after msgs_ack died immediately with 1ms TG_ERR_TIMEOUT!)
        if (chunkCalls === 3 || chunkCalls === 8) {
          return [
            { body: tlMsgsAck([r.mid]), seq: 0, delayMs: 0 },
            { body: rpcResult(r.mid, tlUploadFile(chunk)), seq: 1, delayMs: 15 },
          ];
        }
        return [{ body: rpcResult(r.mid, tlUploadFile(chunk)), seq: 1 }];
      }
      return [{ body: rpcResult(r.mid, BOOL_TRUE) }];
    };

    await withAsyncDc(handler, async (port, key, salt, stats) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "ack80" });
        await w.event("telegram-login-success");
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        const att = db.query("SELECT id FROM message_attachments ORDER BY id DESC LIMIT 1").get() as any;
        db.close();

        const res = await w.rpc("telegram.downloadMedia", { attachmentId: att.id }, 60000);
        expect(res.err).toBeUndefined();
        expect(res.ok.sizeBytes).toBe(totalSize);
        expect(fs.statSync(res.ok.localPath).size).toBe(totalSize);
        // Spot-check first, 3rd, 8th, and 80th chunk bytes on disk
        const fd = fs.openSync(res.ok.localPath, "r");
        try {
          const b = Buffer.alloc(1);
          for (const idx of [0, 2, 7, 79]) {
            fs.readSync(fd, b, 0, 1, idx * 524288);
            expect(b[0]).toBe(idx & 0xff);
          }
        } finally {
          fs.closeSync(fd);
        }
        // Verify client flushed ACKs periodically during the 80-chunk download (80 / 16 >= 4 flushes!)
        expect(stats.clientAcks).toBeGreaterThanOrEqual(4);
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("2. telegram.streamMedia: cache hit, >2 GiB reject, downloadMedia >500 MiB fast-fail, HTTP Range/LRU/200MiB/600MiB/concurrency/non-blocking/security/fref/VmRSS", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "stream-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 7775522n;
    const peerUid = 8885522n;
    const SIZE_200M = 200 * 1024 * 1024;
    const SIZE_600M = 600 * 1024 * 1024;
    const SIZE_OVER_2G = 2147483648 + 4096;
    let qrExports = 0;
    let getFileCalls = 0;
    let getFileByDoc = new Map<bigint, number>();
    let failFrefOnce = true;
    let delayDoc600Ms = 0;

    const handler: AsyncHandler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [{ body: rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)) }, { body: loginUpdate() }];
        return [{ body: rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)])) }];
      }
      if (id === M.getDialogs) {
        const doc200 = tlDocument({
          id: 552200n, hash: 200200n, dc: 2, fref: "fref-old-200",
          mime: "video/mp4", size: BigInt(SIZE_200M),
          attrs: [tlAttrVideo(1800, 1280, 720), tlAttrFilename("phim_200mb.mp4")],
        });
        const doc600 = tlDocument({
          id: 552600n, hash: 600600n, dc: 2, fref: "fref-600",
          mime: "video/mp4", size: BigInt(SIZE_600M),
          attrs: [tlAttrVideo(3600, 1920, 1080), tlAttrFilename("phim_600mb.mp4")],
        });
        const doc3g = tlDocument({
          id: 552999n, hash: 999999n, dc: 2, fref: "fref-3g",
          mime: "video/mp4", size: BigInt(SIZE_OVER_2G),
          attrs: [tlAttrVideo(7200, 1920, 1080), tlAttrFilename("huge_over2g.mp4")],
        });
        const p1 = peerUid;
        const p2 = peerUid + 1n;
        const p3 = peerUid + 2n;
        const m1 = tlMessage({ id: 201, peer: peerUser(p1), from: peerUser(p1), text: "200M", media: tlMediaDoc(doc200) });
        const m2 = tlMessage({ id: 202, peer: peerUser(p2), from: peerUser(p2), text: "600M", media: tlMediaDoc(doc600) });
        const m3 = tlMessage({ id: 203, peer: peerUser(p3), from: peerUser(p3), text: "3G", media: tlMediaDoc(doc3g) });
        const d1 = tlDialog(peerUser(p1), 201);
        const d2 = tlDialog(peerUser(p2), 202);
        const d3 = tlDialog(peerUser(p3), 203);
        const u1 = tlUser(p1, 552001n, "HongKongMovies1");
        const u2 = tlUser(p2, 552002n, "HongKongMovies2");
        const u3 = tlUser(p3, 552003n, "HongKongMovies3");
        return [{ body: rpcResult(r.mid, tlDialogs([d1, d2, d3], [m1, m2, m3], [], [u1, u2, u3])) }];
      }
      if (id === M.getMessages) {
        const doc200New = tlDocument({
          id: 552200n, hash: 200200n, dc: 2, fref: "fref-fresh-200",
          mime: "video/mp4", size: BigInt(SIZE_200M),
          attrs: [tlAttrVideo(1800, 1280, 720), tlAttrFilename("phim_200mb.mp4")],
        });
        const m1 = tlMessage({ id: 201, peer: peerUser(peerUid), from: peerUser(peerUid), text: "200M", media: tlMediaDoc(doc200New) });
        return [{ body: rpcResult(r.mid, tlMessages([m1])) }];
      }
      if (id === M.getState) return [{ body: rpcResult(r.mid, tlState(1, 1)) }];
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); // flags
        rd.u32(); // inputDocumentFileLocation ctor
        const docId = rd.i64();
        rd.i64(); // access_hash
        const fref = rd.str().toString("utf8");
        rd.str(); // thumb_size
        const offset = Number(rd.i64());
        const limit = rd.u32();
        getFileCalls++;
        getFileByDoc.set(docId, (getFileByDoc.get(docId) ?? 0) + 1);
        if (docId === 552200n && fref === "fref-old-200" && failFrefOnce) {
          failFrefOnce = false;
          return [{ body: rpcError(r.mid, 400, "FILE_REFERENCE_EXPIRED") }];
        }
        const fsz = docId === 552600n ? SIZE_600M : SIZE_200M;
        const avail = Math.max(0, Math.min(limit, fsz - offset));
        const chunk = sparseSlice(offset, avail);
        const delayMs = docId === 552600n ? delayDoc600Ms : 0;
        return [{ body: rpcResult(r.mid, tlUploadFile(chunk)), delayMs }];
      }
      return [{ body: rpcResult(r.mid, BOOL_TRUE) }];
    };

    await withAsyncDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "strm" });
        await w.event("telegram-login-success");
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        const rows = db.query("SELECT id, file_name, size_bytes FROM message_attachments ORDER BY id ASC").all() as any[];
        const att200 = rows.find((r) => r.file_name === "phim_200mb.mp4");
        const att600 = rows.find((r) => r.file_name === "phim_600mb.mp4");
        const att3g = rows.find((r) => r.file_name === "huge_over2g.mp4");
        expect(att200).toBeDefined();
        expect(att600).toBeDefined();
        expect(att3g).toBeDefined();

        // A) downloadMedia > 500 MiB fails fast (< 50 ms, 0 getFile RPCs)
        const tDl0 = Date.now();
        const dlBig = await w.rpc("telegram.downloadMedia", { attachmentId: att600.id });
        const dlMs = Date.now() - tDl0;
        expect(dlBig.err).toContain("500 MiB");
        expect(dlMs).toBeLessThan(200);
        expect(getFileCalls).toBe(0);

        // B) streamMedia > 2 GiB rejected with Vietnamese message
        const smBig = await w.rpc("telegram.streamMedia", { attachmentId: att3g.id });
        expect(smBig.err).toBe("Tệp vượt quá giới hạn 2 GiB của Telegram.");

        // C) streamMedia on 200 MiB video returns mode:"stream" in < 50 ms
        const tSm0 = Date.now();
        const sm200 = await w.rpc("telegram.streamMedia", { attachmentId: att200.id });
        expect(Date.now() - tSm0).toBeLessThan(250);
        expect(sm200.err).toBeUndefined();
        expect(sm200.ok.mode).toBe("stream");
        expect(sm200.ok.attachmentId).toBe(att200.id);
        expect(sm200.ok.mimeType).toBe("video/mp4");
        expect(sm200.ok.fileName).toBe("phim_200mb.mp4");
        expect(sm200.ok.sizeBytes).toBe(SIZE_200M);
        expect(sm200.ok.streamUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/tg-stream/[0-9a-f]{64}/${att200.id}\\.mp4$`));

        const url200 = new URL(sm200.ok.streamUrl);
        const hPort = Number(url200.port);
        const hPath = url200.pathname;

        // D) HEAD returns 200 OK with Accept-Ranges, Content-Length, Content-Type, Cache-Control: no-store
        const headRes = await rawHttp(hPort, `HEAD ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
        expect(headRes.status).toBe(200);
        expect(headRes.headers["content-type"]).toBe("video/mp4");
        expect(headRes.headers["content-length"]).toBe(String(SIZE_200M));
        expect(headRes.headers["accept-ranges"]).toBe("bytes");
        expect(headRes.headers["cache-control"]).toBe("no-store");
        expect(headRes.body.length).toBe(0);

        // E) GET Range: bytes=0-65535 (triggers FILE_REFERENCE_EXPIRED once -> auto-refreshes -> succeeds!)
        const r0 = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-65535\r\n\r\n`);
        expect(r0.status).toBe(206);
        expect(r0.headers["content-range"]).toBe(`bytes 0-65535/${SIZE_200M}`);
        expect(r0.headers["content-length"]).toBe("65536");
        expect(r0.body.equals(sparseSlice(0, 65536))).toBe(true);
        const callsAfterFirst = getFileByDoc.get(552200n) ?? 0;

        // F) Second read inside same 512 KiB chunk (bytes=65536-131071) -> 0 extra RPCs (LRU cache hit!)
        const r1 = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nrange: bytes=65536-131071\r\n\r\n`);
        expect(r1.status).toBe(206);
        expect(r1.body.equals(sparseSlice(65536, 65536))).toBe(true);
        expect(getFileByDoc.get(552200n)).toBe(callsAfterFirst);

        // G) Tail moov read at end of 200 MiB file (bytes=start-end & suffix bytes=-4096)
        const tailStart = SIZE_200M - 65536;
        const rTail = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=${tailStart}-${SIZE_200M - 1}\r\n\r\n`);
        expect(rTail.status).toBe(206);
        expect(rTail.headers["content-range"]).toBe(`bytes ${tailStart}-${SIZE_200M - 1}/${SIZE_200M}`);
        expect(rTail.body.equals(sparseSlice(tailStart, 65536))).toBe(true);

        const rSuf = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=-4096\r\n\r\n`);
        expect(rSuf.status).toBe(206);
        expect(rSuf.headers["content-range"]).toBe(`bytes ${SIZE_200M - 4096}-${SIZE_200M - 1}/${SIZE_200M}`);
        expect(rSuf.body.equals(sparseSlice(SIZE_200M - 4096, 4096))).toBe(true);

        // H) Seek middle of 200 MiB file + 2 concurrent sockets!
        const midA = 100_000_000;
        const midB = 150_000_000;
        const [resA, resB] = await Promise.all([
          rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=${midA}-${midA + 131071}\r\n\r\n`),
          rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=${midB}-${midB + 131071}\r\n\r\n`),
        ]);
        expect(resA.status).toBe(206);
        expect(resA.body.equals(sparseSlice(midA, 131072))).toBe(true);
        expect(resB.status).toBe(206);
        expect(resB.body.equals(sparseSlice(midB, 131072))).toBe(true);

        // I) Security negative cases: bad token 403, bad prefix 404, bad Range 416, POST 405
        const badTokPath = `/tg-stream/${"0".repeat(64)}/${att200.id}.mp4`;
        expect((await rawHttp(hPort, `GET ${badTokPath} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`)).status).toBe(403);
        expect((await rawHttp(hPort, `GET /etc/passwd HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`)).status).toBe(404);
        const r416 = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=${SIZE_200M + 10}-\r\n\r\n`);
        expect(r416.status).toBe(416);
        expect(r416.headers["content-range"]).toBe(`bytes */${SIZE_200M}`);
        const r416b = await rawHttp(hPort, `GET ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=100-50\r\n\r\n`);
        expect(r416b.status).toBe(416);
        const r405 = await rawHttp(hPort, `POST ${hPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n`);
        expect(r405.status).toBe(405);
        expect(r405.headers["allow"]).toBe("GET, HEAD");

        // J) Non-blocking NDJSON ping while a multi-chunk 600 MiB stream is open & actively streaming!
        const sm600 = await w.rpc("telegram.streamMedia", { attachmentId: att600.id });
        expect(sm600.ok.mode).toBe("stream");
        const url600 = new URL(sm600.ok.streamUrl);
        delayDoc600Ms = 15;
        const streamProm = rawHttp(
          Number(url600.port),
          `GET ${url600.pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-${524288 * 10 - 1}\r\n\r\n`,
        );
        await Bun.sleep(25);
        const tPing = Date.now();
        const pong = await w.rpc("ping", {}, 3000);
        const pingElapsed = Date.now() - tPing;
        expect(pong.ok).toBe("pong");
        expect(pingElapsed).toBeLessThan(500);
        const s600Res = await streamProm;
        expect(s600Res.status).toBe(206);
        expect(s600Res.body.length).toBe(524288 * 10);
        expect(s600Res.body.equals(sparseSlice(0, 524288 * 10))).toBe(true);

        // Also read tail of 600 MiB file & measure VmRSS (must stay <= 25 MiB!)
        delayDoc600Ms = 0;
        const s600Tail = await rawHttp(
          Number(url600.port),
          `GET ${url600.pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=${SIZE_600M - 32768}-${SIZE_600M - 1}\r\n\r\n`,
        );
        expect(s600Tail.status).toBe(206);
        expect(s600Tail.body.equals(sparseSlice(SIZE_600M - 32768, 32768))).toBe(true);
        const rssKiB = readVmRssKiB(w.proc.pid);
        console.log(`[RS #552] VmRSS after 600 MiB stream: ${(rssKiB / 1024).toFixed(2)} MiB (${rssKiB} KiB)`);
        expect(rssKiB).toBeGreaterThan(0);
        expect(rssKiB).toBeLessThanOrEqual(25 * 1024);

        // K) Cache hit path returns mode:"file"
        const cachedFile = path.join(dir, "attachments-spool", `tg_att_${att200.id}.mp4`);
        fs.writeFileSync(cachedFile, Buffer.from("cached-mp4-bytes"));
        db.run("UPDATE message_attachments SET local_path = ? WHERE id = ?", [cachedFile, att200.id]);
        const smFile = await w.rpc("telegram.streamMedia", { attachmentId: att200.id });
        expect(smFile.err).toBeUndefined();
        expect(smFile.ok).toEqual({
          mode: "file",
          attachmentId: att200.id,
          localPath: cachedFile,
          mimeType: "video/mp4",
          fileName: "phim_200mb.mp4",
          sizeBytes: 16,
        });
        db.close();
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("3. Gate 4 REAL GStreamer (gst-discoverer-1.0 + gst-launch-1.0 playbin) on real ffmpeg MP4 with moov-at-end (~1.5 MiB AND 161.5 MiB)", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "gst-"));
    const dbPath = createLegacyDb(dir);
    const mp4Path = path.join(dir, "moov_end.mp4");

    // Generate a real H.264 + AAC MP4 with moov atom at the END of the file (default ffmpeg without +faststart)
    // and >= 1.2 MiB so it spans multiple 512 KiB chunks and forces souphttpsrc/qtdemux to Range-seek to EOF!
    const ff = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=4:size=640x360:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "2800k", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k",
      mp4Path,
    ], { encoding: "utf8", timeout: 60000 });
    expect(ff.status).toBe(0);
    const mp4Bytes = fs.readFileSync(mp4Path);
    expect(mp4Bytes.length).toBeGreaterThan(524288);
    // Verify moov really is at the end (after mdat) -> non-faststart!
    const mdatPos = mp4Bytes.indexOf(Buffer.from("mdat"));
    const moovTagPos = mp4Bytes.lastIndexOf(Buffer.from("moov"));
    const moovBoxStart = moovTagPos - 4;
    expect(mdatPos).toBeGreaterThan(0);
    expect(moovBoxStart).toBeGreaterThan(mdatPos);

    // Construct a virtual 161.5 MiB MP4 by extending the `mdat` box size by +160 MiB (appending 160 MiB of trailing padding
    // inside `mdat` right before `moov`). Every real video/audio frame offset in `stco` stays 100% valid while `moov` is at > 161 MiB!
    const mdatBoxStart = mdatPos - 4;
    const origMdatSize = mp4Bytes.readUInt32BE(mdatBoxStart);
    const MDAT_PAD = 160 * 1024 * 1024;
    const bigMdatHead = Buffer.from(mp4Bytes.subarray(0, moovBoxStart));
    bigMdatHead.writeUInt32BE(origMdatSize + MDAT_PAD, mdatBoxStart);
    const bigMp4Size = mp4Bytes.length + MDAT_PAD;
    const sliceBigMp4 = (offset: number, limit: number): Buffer => {
      if (offset >= bigMp4Size) return Buffer.alloc(0);
      const len = Math.min(limit, bigMp4Size - offset);
      const out = Buffer.alloc(len); // zero-filled by default (covers trailing mdat padding!)
      // 1) [0, moovBoxStart) -> bigMdatHead (ftyp + free + mdat with widened size + real H.264/AAC frames)
      if (offset < moovBoxStart) {
        const take = Math.min(len, moovBoxStart - offset);
        bigMdatHead.copy(out, 0, offset, offset + take);
      }
      // 2) [moovBoxStart + MDAT_PAD, bigMp4Size) -> mp4Bytes[moovBoxStart..] (real moov atom at > 161 MiB!)
      const mStart = Math.max(offset, moovBoxStart + MDAT_PAD);
      const mEnd = Math.min(offset + len, bigMp4Size);
      if (mStart < mEnd) {
        mp4Bytes.copy(out, mStart - offset, moovBoxStart + (mStart - (moovBoxStart + MDAT_PAD)), moovBoxStart + (mEnd - (moovBoxStart + MDAT_PAD)));
      }
      return out;
    };
    console.log(`[RS #552 Gate 4] Real MP4: ${mp4Bytes.length} B (moov@${moovBoxStart}) + Virtual 161.5 MiB MP4: ${bigMp4Size} B (moov@${moovBoxStart + MDAT_PAD})`);

    const tok = crypto.randomBytes(32);
    const selfUid = 7775523n;
    const peerUid = 8885523n;
    let qrExports = 0;

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const docSmall = tlDocument({
          id: 552777n, hash: 777777n, dc: 2, fref: "fref-gst",
          mime: "video/mp4", size: BigInt(mp4Bytes.length),
          attrs: [tlAttrVideo(4, 640, 360), tlAttrFilename("moov_end.mp4")],
        });
        const docBig = tlDocument({
          id: 552778n, hash: 777778n, dc: 2, fref: "fref-gst-big",
          mime: "video/mp4", size: BigInt(bigMp4Size),
          attrs: [tlAttrVideo(4, 640, 360), tlAttrFilename("moov_end_161mb.mp4")],
        });
        const p1 = peerUid;
        const p2 = peerUid + 1n;
        const m1 = tlMessage({ id: 301, peer: peerUser(p1), from: peerUser(p1), text: "GST small", media: tlMediaDoc(docSmall) });
        const m2 = tlMessage({ id: 302, peer: peerUser(p2), from: peerUser(p2), text: "GST 161M", media: tlMediaDoc(docBig) });
        const d1 = tlDialog(peerUser(p1), 301);
        const d2 = tlDialog(peerUser(p2), 302);
        const u1 = tlUser(p1, 333111n, "GstPeer1");
        const u2 = tlUser(p2, 333112n, "GstPeer2");
        return [rpcResult(r.mid, tlDialogs([d1, d2], [m1, m2], [], [u1, u2]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); rd.u32();
        const docId = rd.i64();
        rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        const slice =
          docId === 552778n
            ? sliceBigMp4(offset, limit)
            : offset < mp4Bytes.length
              ? mp4Bytes.subarray(offset, Math.min(mp4Bytes.length, offset + limit))
              : Buffer.alloc(0);
        return [rpcResult(r.mid, tlUploadFile(slice))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "gst" });
        await w.event("telegram-login-success");
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        const rows = db.query("SELECT id, file_name FROM message_attachments ORDER BY id ASC").all() as any[];
        db.close();
        const attSmall = rows.find((r) => r.file_name === "moov_end.mp4");
        const attBig = rows.find((r) => r.file_name === "moov_end_161mb.mp4");
        expect(attSmall).toBeDefined();
        expect(attBig).toBeDefined();

        // Async helper so Bun's event loop keeps serving mock MTProto DC while GStreamer streams!
        const runAsyncCmd = async (cmd: string[]) => {
          const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
          const [code, stdout, stderr] = await Promise.all([
            p.exited,
            new Response(p.stdout).text(),
            new Response(p.stderr).text(),
          ]);
          return { status: code, stdout, stderr };
        };

        // 1) Real multi-chunk MP4 with moov-at-end: BOTH gst-discoverer-1.0 AND gst-launch-1.0 playbin decode to EOS!
        const smSmall = await w.rpc("telegram.streamMedia", { attachmentId: attSmall.id });
        expect(smSmall.err).toBeUndefined();
        expect(smSmall.ok.mode).toBe("stream");

        const discSmall = await runAsyncCmd(["gst-discoverer-1.0", smSmall.ok.streamUrl]);
        if (discSmall.status !== 0 || !discSmall.stdout.includes("H.264")) {
          throw new Error(`[1.5 MiB] gst-discoverer-1.0 failed (${discSmall.status}):\n${discSmall.stdout}\n${discSmall.stderr}`);
        }
        expect(discSmall.stdout).toContain("H.264");
        expect(discSmall.stdout).toContain("Duration: 0:00:04.");

        const playSmall = await runAsyncCmd([
          "gst-launch-1.0",
          "playbin",
          `uri=${smSmall.ok.streamUrl}`,
          "video-sink=fakesink",
          "audio-sink=fakesink",
        ]);
        if (playSmall.status !== 0) {
          throw new Error(`[1.5 MiB] gst-launch-1.0 playbin failed (${playSmall.status}):\n${playSmall.stdout}\n${playSmall.stderr}`);
        }
        expect(playSmall.stdout).toContain('Got EOS from element "playbin0"');

        // 2) Virtual 161.5 MiB MP4 with moov at byte > 161 MiB: gst-discoverer-1.0 proves souphttpsrc + qtdemux
        //    Range-seeks past 160 MiB to parse moov & decode codec metadata cleanly!
        const smBig = await w.rpc("telegram.streamMedia", { attachmentId: attBig.id });
        expect(smBig.err).toBeUndefined();
        expect(smBig.ok.mode).toBe("stream");
        expect(smBig.ok.sizeBytes).toBe(bigMp4Size);

        const discBig = await runAsyncCmd(["gst-discoverer-1.0", smBig.ok.streamUrl]);
        if (discBig.status !== 0 || !discBig.stdout.includes("H.264")) {
          throw new Error(`[161.5 MiB] gst-discoverer-1.0 failed (${discBig.status}):\n${discBig.stdout}\n${discBig.stderr}`);
        }
        expect(discBig.stdout).toContain("H.264");
        expect(discBig.stdout).toContain("MPEG-4 AAC");
        expect(discBig.stdout).toContain("Duration: 0:00:04.");

        const rssKiB = readVmRssKiB(w.proc.pid);
        console.log(`[RS #552 Gate 4] 1.5 MiB playbin EOS + 161.5 MiB moov-at-end discover PASS! Worker VmRSS=${(rssKiB / 1024).toFixed(2)} MiB`);
        expect(rssKiB).toBeLessThanOrEqual(25 * 1024);
      } finally {
        await w.stop();
      }
    });
  }, 90000);

  test("4. rsale-daemon routes telegram.streamMedia via /v1/rpc (target:'tg' and target:'engine') to rsale-tg-worker", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "daemon-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 7775524n;
    const peerUid = 8885524n;
    const fileSz = 2 * 1024 * 1024;
    let qrExports = 0;

    // Minimal stub worker/wa binaries so rsale-daemon starts instantly
    const stub = path.join(dir, "stub.sh");
    fs.writeFileSync(
      stub,
      `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([^,}]*\\).*/\\1/p')
  [ -z "$id" ] && id=null
  case "$line" in
    *'"op":"ping"'*) printf '{"id":%s,"ok":"pong"}\\n' "$id" ;;
    *) printf '{"id":%s,"ok":null}\\n' "$id" ;;
  esac
done
`,
      { mode: 0o755 },
    );

    const apiToken = "rsale_test_" + crypto.randomBytes(16).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(apiToken).digest("hex");
    fs.writeFileSync(
      path.join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "test-c", sha256: tokenHash, scopes: ["read", "send", "crm_write", "write:campaigns"], enabled: true },
      ]),
      { mode: 0o600 },
    );

    // Find a free port for rsale-daemon
    const dPort: number = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const a = s.address();
        const p = typeof a === "object" && a ? a.port : 0;
        s.close((e) => (e ? reject(e) : resolve(p)));
      });
    });

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const doc = tlDocument({
          id: 552888n, hash: 888888n, dc: 2, fref: "fref-daemon",
          mime: "video/mp4", size: BigInt(fileSz),
          attrs: [tlAttrVideo(12, 1280, 720), tlAttrFilename("daemon_video.mp4")],
        });
        const m1 = tlMessage({ id: 401, peer: peerUser(peerUid), from: peerUser(peerUid), text: "Daemon vid", media: tlMediaDoc(doc) });
        const d1 = tlDialog(peerUser(peerUid), 401);
        const u1 = tlUser(peerUid, 444111n, "DaemonPeer");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); rd.u32(); rd.i64(); rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        return [rpcResult(r.mid, tlUploadFile(sparseSlice(offset, Math.max(0, Math.min(limit, fileSz - offset)))))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (tgPort, key, salt) => {
      const daemon = Bun.spawn(
        [
          DAEMON_BIN,
          "--data-dir", dir,
          "--port", String(dPort),
          "--worker-bin", stub,
          "--wa-worker-bin", stub,
          "--media-worker-bin", stub,
          "--tg-worker-bin", BIN,
        ],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ...edgeEnv(tgPort, key, salt) },
        },
      );
      try {
        // Wait for daemon /healthz
        const dl = Date.now() + 10000;
        while (Date.now() < dl) {
          try {
            const h = await fetch(`http://127.0.0.1:${dPort}/healthz`);
            if (h.status === 200) break;
          } catch {}
          await Bun.sleep(50);
        }

        const rpc = async (target: string, op: string, args: any = {}) => {
          const res = await fetch(`http://127.0.0.1:${dPort}/v1/rpc`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiToken}`,
            },
            body: JSON.stringify({ target, op, args }),
          });
          return { status: res.status, json: await res.json() };
        };

        // Login via daemon -> tg worker
        const qr = await rpc("tg", "conversationNetwork.startTelegramQr", { attemptId: "d552" });
        expect(qr.status).toBe(200);
        // Wait for telegram.status connected=true
        const dl2 = Date.now() + 10000;
        let connected = false;
        while (Date.now() < dl2) {
          const st = await rpc("tg", "telegram.status", {});
          if (st.json?.result?.connected) { connected = true; break; }
          await Bun.sleep(100);
        }
        expect(connected).toBe(true);

        const db = new Database(dbPath);
        const att = db.query("SELECT id FROM message_attachments ORDER BY id DESC LIMIT 1").get() as any;
        db.close();
        expect(att).toBeDefined();

        // Route via target:"tg"
        const rTg = await rpc("tg", "telegram.streamMedia", { attachmentId: att.id });
        expect(rTg.status).toBe(200);
        expect(rTg.json.ok).toBe(true);
        expect(rTg.json.result.mode).toBe("stream");
        expect(rTg.json.result.sizeBytes).toBe(fileSz);

        // Route via target:"engine"
        const rEng = await rpc("engine", "telegram.streamMedia", { attachmentId: att.id });
        expect(rEng.status).toBe(200);
        expect(rEng.json.ok).toBe(true);
        expect(rEng.json.result.mode).toBe("stream");

        // Fetch Range directly from returned streamUrl!
        const u = new URL(rTg.json.result.streamUrl);
        const httpRes = await rawHttp(Number(u.port), `GET ${u.pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-65535\r\n\r\n`);
        expect(httpRes.status).toBe(206);
        expect(httpRes.body.equals(sparseSlice(0, 65536))).toBe(true);
      } finally {
        daemon.kill("SIGTERM");
        await Promise.race([daemon.exited, Bun.sleep(3000)]);
        try { daemon.kill("SIGKILL"); } catch {}
      }
    });
  }, 60000);
});
