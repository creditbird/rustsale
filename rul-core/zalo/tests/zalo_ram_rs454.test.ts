/**
 * RS #454 (Track 3, Zalo - 100% pure Rul, 0 Rust):
 * Real /proc/<pid>/smaps proof that `rsale-zalo-worker` stays under 20 MiB RSS
 * (PSS under 15 MiB) at startup, in steady state (WS + direct message + text send) and
 * after 1 / 8 / 12 / 14 MiB attachment uploads.
 *
 * Root cause covered: THP=always backed the sparsely written 16 MiB / 30 MiB Rul regions with
 * 2 MiB zero huge pages (8 + 16 MiB of Private_Dirty `[anon]`), and payload-grown scratch
 * regions (mremap, never shrunk) stayed resident after a big upload.
 * Fix: prctl(PR_SET_THP_DISABLE) first thing in main + zdom::trim_scratch (RegionFree + RegionNew)
 * between polls.
 *
 * Runs against a temporary SQLite DB in mktemp -d (never the live user DB). Set
 * RS454_ZALO_WORKER_BIN to use a prebuilt binary instead of building one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb } from "./zalo_test_db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");
const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const SELF_UID = "90446";

// Minimal valid 1x1 PNG bytes for image dimension sniffer in zca_apis.rul
const MINIMAL_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
    "0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitUntil timeout: ${label}`);
    await sleep(30);
  }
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

function encryptedWsPayload(type: number, key: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  if (type === 0) return { encrypt: 0, data: plain.toString("utf8") };
  const deflated = deflateSync(plain);
  if (type === 1) return { encrypt: 1, data: deflated.toString("base64") };
  const iv = randomBytes(16);
  const aad = randomBytes(16);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(type === 2 ? deflated : plain), c.final()]);
  return { encrypt: type, data: encodeURIComponent(Buffer.concat([iv, aad, ct, c.getAuthTag()]).toString("base64")) };
}

class ZaloWorker {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  stderr = "";
  private reqId = 100;

  constructor(bin: string, dataDir: string, baseUrl: string) {
    this.proc = Bun.spawn({
      cmd: [bin, "--stdio", "--data-dir", dataDir, "--zalo-base-url", baseUrl],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, RS_ZALO_BACKFILL_GAP_MS: "5000" },
    });
    const pump = async (stream: ReadableStream<Uint8Array>, onLine: (l: string) => void) => {
      const dec = new TextDecoder();
      let buf = "";
      const reader = stream.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx = buf.indexOf("\n");
          while (idx !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) onLine(line);
            idx = buf.indexOf("\n");
          }
        }
      } catch {}
    };
    void pump(this.proc.stdout as ReadableStream<Uint8Array>, (l) => {
      try {
        this.lines.push(JSON.parse(l));
      } catch {
        this.lines.push({ _raw: l });
      }
    });
    void pump(this.proc.stderr as ReadableStream<Uint8Array>, (l) => {
      this.stderr += l + "\n";
    });
  }

  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 12_000): Promise<any> {
    const id = ++this.reqId;
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    await waitUntil(() => this.lines.some((m) => m.id === id), timeoutMs, `rpc ${op}`);
    return this.lines.find((m) => m.id === id);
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

interface MockServer {
  baseUrl: string;
  calls: Array<{ path: string; method: string; params: any; query: Record<string, string> }>;
  wsConnected: () => boolean;
  pushDirect: (msgs: object[]) => void;
  pushGroup: (groupMsgs: object[]) => void;
  stop: () => void;
}

function startMockServer(opts: {
  groupHistory?: (params: any) => object;
} = {}): MockServer {
  const cipherKey = randomBytes(32);
  let activeWs: any = null;
  let msgSeq = 8000;
  const state: MockServer = {
    baseUrl: "",
    calls: [],
    wsConnected: () => activeWs !== null,
    pushDirect: () => {},
    pushGroup: () => {},
    stop: () => {},
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    websocket: {
      open(ws) {
        activeWs = ws;
        ws.sendBinary(encodeFrame(1, 1, { key: cipherKey.toString("base64") }));
      },
      message(ws, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw)) || raw.length < 4) return;
        const buf = Buffer.from(raw);
        const cmd = buf[1]! | (buf[2]! << 8);
        const arrMap: Record<number, string> = { 510: "msgs", 511: "groupMsgs", 610: "reacts", 611: "reactGroups" };
        if (cmd === 2) {
          ws.sendBinary(new Uint8Array([1, 2, 0, 1, 123, 125]));
        } else if (arrMap[cmd]) {
          ws.sendBinary(encodeFrame(cmd, 1, encryptedWsPayload(2, cipherKey, { data: { [arrMap[cmd]!]: [] } })));
        }
      },
      close() {
        activeWs = null;
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/ws1") {
        if (srv.upgrade(req)) return undefined as any;
        return new Response("upgrade failed", { status: 400 });
      }
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        query[k] = v;
      });

      if (path === "/api/login/getLoginInfo") {
        const key = deriveZcidKey(query.zcid ?? "", query.zcid_ext ?? "");
        const inner = {
          uid: SELF_UID,
          zpw_enk: SECRET_KEY_B64,
          zpw_ws: [`ws://127.0.0.1:${server.port}/ws1`],
          zpw_service_map_v3: {
            chat: [state.baseUrl],
            group: [state.baseUrl],
            friend: [state.baseUrl],
            profile: [state.baseUrl],
            file: [state.baseUrl],
            group_cloud_message: [state.baseUrl],
          },
        };
        return Response.json({
          error_code: 0,
          data: aesCbcEncrypt(key, JSON.stringify({ error_code: 0, data: inner })),
        });
      }
      if (path === "/api/login/getServerInfo") {
        return Response.json({ error_code: 0, data: { settings: { features: { sharefile: { chunk_size_file: 2097152 } } } } });
      }

      // Realistic photo_original vs asyncfile upload responses!
      // photo_original returns photoId + normalUrl/hdUrl/thumbUrl (NO fileId).
      // asyncfile returns fileId + fileUrl (NO photoId) so send_message routes strictly to asyncfile/msg.
      if (path.includes("/photo_original/upload")) {
        const decParams = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, query.params ?? ""));
        await req.arrayBuffer();
        state.calls.push({ path, method: req.method, params: decParams, query });
        return encodeZaloResp({
          finished: 1,
          photoId: `pid_${++msgSeq}`,
          normalUrl: `https://photo-stal.zdn.vn/norm/${decParams.fileName ?? "img.jpg"}`,
          hdUrl: `https://photo-stal.zdn.vn/hd/${decParams.fileName ?? "img.jpg"}`,
          thumbUrl: `https://photo-stal.zdn.vn/thumb/${decParams.fileName ?? "img.jpg"}`,
          totalSize: decParams.totalSize ?? 0,
        });
      }
      if (path.includes("/asyncfile/upload")) {
        const decParams = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, query.params ?? ""));
        await req.arrayBuffer();
        state.calls.push({ path, method: req.method, params: decParams, query });
        return encodeZaloResp({
          finished: 1,
          fileId: `fid_${++msgSeq}`,
          fileUrl: `https://f.zdn.vn/file/${decParams.fileName ?? "file.bin"}`,
          checksum: "mockmd5checksum",
          totalSize: decParams.totalSize ?? 0,
        });
      }

      let enc = query.params ?? "";
      if (!enc && req.method === "POST") {
        enc = new URLSearchParams(await req.text()).get("params") ?? "";
      }
      const params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : {};
      state.calls.push({ path, method: req.method, params, query });

      if (path === "/api/cm/getrecentv2" || path === "/api/cm/getoldv2") {
        return encodeZaloResp(opts.groupHistory ? opts.groupHistory(params) : { groupMsgs: [], more: 0 });
      }
      if (
        path === "/api/message/photo_original/send" ||
        path === "/api/group/photo_original/send" ||
        path === "/api/message/asyncfile/msg" ||
        path === "/api/group/asyncfile/msg" ||
        path === "/api/message/sms" ||
        path === "/api/group/sendmsg"
      ) {
        const mid = `zmsg_${++msgSeq}`;
        return encodeZaloResp({ msgId: mid, cliMsgId: String(params.clientId ?? `zcli_${msgSeq}`) });
      }
      if (path === "/api/group/getlg/v4") return encodeZaloResp({ version: "1", gridVerMap: {} });
      if (path === "/api/social/friend/getfriends") return encodeZaloResp([]);
      if (path === "/api/social/friend/getprofiles/v2") return encodeZaloResp({ changed_profiles: {}, unchanged_profiles: {} });
      return Response.json({ error_code: -1, error_message: `unexpected ${path}` }, { status: 404 });
    },
  });

  state.baseUrl = `http://127.0.0.1:${server.port}`;
  state.pushDirect = (msgs) => {
    if (!activeWs) throw new Error("WS not connected");
    activeWs.sendBinary(encodeFrame(501, 0, encryptedWsPayload(2, cipherKey, { data: { msgs } })));
  };
  state.pushGroup = (groupMsgs) => {
    if (!activeWs) throw new Error("WS not connected");
    activeWs.sendBinary(encodeFrame(521, 0, encryptedWsPayload(2, cipherKey, { data: { msgs: [], groupMsgs } })));
  };
  state.stop = () => {
    try {
      server.stop(true);
    } catch {}
  };
  return state;
}


function seedDb(dataDir: string, extraSql = ""): string {
  const dbPath = join(dataDir, "rustsale.db");
  const db = openDb(dbPath);
  db.exec("PRAGMA foreign_keys=OFF;");
  for (const stmt of readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) db.exec(sql);
  }
  const now = "2026-12-18T00:00:00Z";
  db.exec(`
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'IMEI-446', 'Zalo 446', 'connected', '${now}', '${now}', '${SELF_UID}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id)
      VALUES ('IMEI-446', 'Mozilla/5.0 RS446', '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]', 'vi', 'Zalo 446', 'valid', '${SELF_UID}', 1);
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES
      (10, 1, 'peer_446', 'direct', 'Khach 1-1', 'active', '${now}', '${now}'),
      (20, 1, 'grp_446', 'group', 'Nhom RS446', 'active', '${now}', '${now}');
    ${extraSql}
  `);
  db.close();
  chmodSync(dbPath, 0o600);
  return dbPath;
}

interface Smaps { rssKb: number; pssKb: number; privDirtyKb: number; anonKb: number }
function readSmaps(pid: number): Smaps {
  const roll: Record<string, number> = {};
  for (const l of readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").split("\n")) {
    const m = /^(\w+):\s+(\d+) kB/.exec(l);
    if (m) roll[m[1]!] = Number(m[2]);
  }
  return { rssKb: roll.Rss ?? 0, pssKb: roll.Pss ?? 0, privDirtyKb: roll.Private_Dirty ?? 0, anonKb: roll.Anonymous ?? 0 };
}
const mib = (kb: number) => (kb / 1024).toFixed(1);

const RSS_LIMIT_KB = 20 * 1024;
const PSS_LIMIT_KB = 15 * 1024;
const MIB = 1024 * 1024;
const PAYLOADS: Array<[string, number]> = [
  ["big1", 1 * MIB],
  ["big8", 8 * MIB],
  ["big12", 12 * MIB],
  ["big14", 14 * MIB],
];

describe("RS #454 T3 zalo-worker steady-state memory", () => {
  let rootDir = "";
  let zaloBin = "";
  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rs454-zalo-"));
    const override = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS454_ZALO_WORKER_BIN;
    if (override && existsSync(override)) {
      zaloBin = override;
    } else {
      const binDir = join(rootDir, "bin");
      const built = Bun.spawnSync({ cmd: ["bash", BUILD_SCRIPT, binDir], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
      if (built.exitCode !== 0) throw new Error(`build-rul-zalo-worker.sh failed: ${built.stderr.toString()}`);
      zaloBin = join(binDir, "rsale-zalo-worker");
    }
  }, 600_000);
  afterAll(() => {
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  test("RSS < 20 MiB and PSS < 15 MiB at startup, steady state and after 1-14 MiB uploads", async () => {
    const dataDir = join(rootDir, "data");
    const spool = join(dataDir, "spool");
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    const now = "2026-12-18T00:00:00Z";
    const exp = "2026-12-19T00:00:00Z";
    const inserts: string[] = [];
    for (const [id, n] of PAYLOADS) {
      const fp = join(spool, `${id}.bin`);
      writeFileSync(fp, randomBytes(n), { mode: 0o600 });
      inserts.push(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at) VALUES ('${id}', 10, '${id}', 'file', 'application/octet-stream', '${id}.bin', ${n}, '${fp}', 'staged', '${exp}', '${now}');`,
      );
    }
    seedDb(dataDir, inserts.join("\n"));
    const mock = startMockServer();
    const worker = new ZaloWorker(zaloBin, dataDir, mock.baseUrl);
    const pid = worker.proc.pid;
    const rows: string[] = [];
    const failures: string[] = [];
    const check = (label: string) => {
      const s = readSmaps(pid);
      rows.push(`${label.padEnd(22)} RSS=${mib(s.rssKb).padStart(5)}M PSS=${mib(s.pssKb).padStart(5)}M PrivDirty=${mib(s.privDirtyKb).padStart(5)}M Anon=${mib(s.anonKb).padStart(5)}M`);
      if (s.rssKb >= RSS_LIMIT_KB) failures.push(`${label}: RSS ${mib(s.rssKb)} MiB >= 20 MiB`);
      if (s.pssKb >= PSS_LIMIT_KB) failures.push(`${label}: PSS ${mib(s.pssKb)} MiB >= 15 MiB`);
    };
    try {
      await sleep(300);
      check("startup");
      const recon = await worker.rpc("zalo.reconnect", { imei: "IMEI-446" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => mock.wsConnected(), 10_000, "ws connected");
      await sleep(300);
      check("reconnect+ws");
      mock.pushDirect([{ msgId: "m1", cliMsgId: "c1", uidFrom: "88001", dName: "K", ts: 1766000000000, msgType: "webchat", content: "hi" }]);
      await sleep(500);
      check("ws direct msg");
      const t = await worker.rpc("conversationActions.sendMessage", { conversationId: 10, text: "hello" });
      expect(t.err).toBeUndefined();
      check("send text");
      for (const [id] of PAYLOADS) {
        const r = await worker.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: id }, 60_000);
        expect(r.err).toBeUndefined();
        expect(r.ok?.contentType).toBeDefined();
        check(`send ${id}`);
      }
      await worker.rpc("ping");
      await sleep(300);
      check("idle after uploads");
    } finally {
      console.log("\n" + rows.join("\n"));
      await worker.close();
      mock.stop();
    }
    expect(failures).toEqual([]);
  }, 300_000);
});
