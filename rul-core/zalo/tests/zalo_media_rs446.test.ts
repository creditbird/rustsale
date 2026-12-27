/**
 * RS #446 (Track 1A, Zalo — 100% pure Rul, 0 Rust):
 * Molecular E2E test suite running against the real compiled `rsale-zalo-worker`
 * ELF64 binary and temporary SQLite databases (never touches live user DB).
 *
 * Covers:
 *  1. `sync_group_history` inserts `message_attachments` for image/video/audio/file
 *     (with accurate mime_type, file_name, http(s)-only remote_url/thumbnail_url,
 *     metadata_json, idempotency) and NEVER inserts for text/call/system/link/malicious URLs.
 *  2. WS `ingest_ws_event` forbids `message_attachments` for `chat.recommended` (TikTok link,
 *     both object & stringified content) and calls, while inserting properly for `chat.photo`
 *     and `share.file` and blocking `javascript:`/`file:` URLs.
 *  3. `zdb::open_db` idempotent self-heal on a legacy DB (with rs426_zalo_heal_v1 already set):
 *     heals 5 images + 1 video + 1 file missing attachments, purges 2 garbage `attachment_type='text'`
 *     rows, skips `javascript:` / `file:` / malformed JSON, and stays idempotent across 2 opens.
 *  4. Multi-format Zalo sending (PDF, DOCX, ZIP, MP4, MP3, PNG, JPEG, WebP) across 1:1 & group
 *     (sendMessage + sendBatch): verifies `photo_original/*` vs `asyncfile/*` endpoints,
 *     `reply.ok.contentType`, `messages.content_type`, `message_attachments.{attachment_type,
 *     mime_type,file_name,size_bytes,local_path}`, and empty mime_type fallback.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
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

const queryAll = <T = any>(dbPath: string, sql: string, ...args: any[]): T[] => {
  const db = openReadOnly(dbPath);
  try {
    return db.query(sql).all(...args) as T[];
  } finally {
    db.close();
  }
};

describe("RS #446 Track 1A: Zalo media ingest, DB self-heal & multi-format file sending (pure Rul)", () => {
  let rootDir = "";
  let zaloBin = "";

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rs446-zalo-"));
    const override = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS446_ZALO_WORKER_BIN;
    if (override && existsSync(override)) {
      zaloBin = override;
    } else {
      const binDir = join(rootDir, "bin");
      const built = Bun.spawnSync({
        cmd: ["bash", BUILD_SCRIPT, binDir],
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (built.exitCode !== 0) {
        throw new Error(`build-rul-zalo-worker.sh failed: ${built.stderr.toString()}`);
      }
      zaloBin = join(binDir, "rsale-zalo-worker");
    }
    expect(existsSync(zaloBin)).toBe(true);
  }, 600_000);

  afterAll(() => {
    if (rootDir && existsSync(rootDir)) rmSync(rootDir, { recursive: true, force: true });
  });

  function makeCaseDir(name: string): string {
    const dir = join(rootDir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  test("1. sync_group_history inserts message_attachments for photo/video/audio/file and skips text/call/link/malicious URLs", async () => {
    const dir = makeCaseDir("case1-sync-group-history");
    const dbPath = seedDb(dir);
    const T = 1766000000000;
    const historyMsgs = [
      {
        msgId: "gh_img_png",
        cliMsgId: "c_gh_1",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 1000,
        msgType: "chat.photo",
        content: {
          title: "anh_san_pham.png",
          href: "https://photo-stal-1.zdn.vn/pic1.png?token=xyz",
          thumb: "https://photo-stal-1.zdn.vn/thumb1.jpg",
        },
      },
      {
        msgId: "gh_img_webp",
        cliMsgId: "c_gh_2",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 2000,
        msgType: "chat.photo",
        content: {
          url: "https://photo-stal-2.zdn.vn/pic2.webp#v2",
        },
      },
      {
        msgId: "gh_vid_mp4",
        cliMsgId: "c_gh_3",
        uidFrom: "88002",
        dName: "Khach 2",
        ts: T + 3000,
        msgType: "chat.video.msg",
        content: {
          title: "demo.mp4",
          href: "https://vid.zdn.vn/demo.mp4",
          thumb: "https://vid.zdn.vn/demo_thumb.jpg",
        },
      },
      {
        msgId: "gh_aud_mp3",
        cliMsgId: "c_gh_4",
        uidFrom: "88002",
        dName: "Khach 2",
        ts: T + 4000,
        msgType: "chat.voice",
        content: {
          title: "ghi_am.mp3",
          href: "https://voice.zdn.vn/v4",
        },
      },
      {
        msgId: "gh_aud_def",
        cliMsgId: "c_gh_5",
        uidFrom: "88002",
        dName: "Khach 2",
        ts: T + 5000,
        msgType: "chat.voice",
        content: {
          href: "https://voice.zdn.vn/v5",
        },
      },
      {
        msgId: "gh_file_pdf",
        cliMsgId: "c_gh_6",
        uidFrom: "88003",
        dName: "Khach 3",
        ts: T + 6000,
        msgType: "share.file",
        content: {
          title: "Bao gia thang 12",
          href: "https://f.zdn.vn/dl/991",
          params: JSON.stringify({ fileName: "bao_gia.pdf", fileExt: "pdf" }),
        },
      },
      {
        msgId: "gh_file_docx",
        cliMsgId: "c_gh_7",
        uidFrom: "88003",
        dName: "Khach 3",
        ts: T + 7000,
        msgType: "share.file",
        content: {
          href: "https://f.zdn.vn/dl/992",
          params: { fileName: "hop_dong.docx" },
        },
      },
      // Should NOT create attachments:
      {
        msgId: "gh_bad_url",
        cliMsgId: "c_gh_8",
        uidFrom: "88003",
        dName: "Khach 3",
        ts: T + 8000,
        msgType: "chat.photo",
        content: {
          title: "evil.png",
          href: "javascript:alert(1)",
          thumb: "data:image/png;base64,AAAA",
        },
      },
      {
        msgId: "gh_text",
        cliMsgId: "c_gh_9",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 9000,
        msgType: "webchat",
        content: "Xin chao ca nhom",
      },
      {
        msgId: "gh_call",
        cliMsgId: "c_gh_10",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 10000,
        msgType: "chat.recommended",
        content: {
          action: "recommened.calltime",
          title: "Cuoc goi thoai",
          href: "https://call.zdn.vn/ignored",
          params: JSON.stringify({ duration: 42 }),
        },
      },
      {
        msgId: "gh_tiktok_rec",
        cliMsgId: "c_gh_11",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 11000,
        msgType: "chat.recommended",
        content: {
          action: "recommened.link",
          title: "TikTok Video",
          href: "https://vt.tiktok.com/ZSY123456/",
          thumb: "https://p16-sign.tiktokcdn.com/thumb.jpg",
        },
      },
      {
        msgId: "gh_link_direct",
        cliMsgId: "c_gh_12",
        uidFrom: "88001",
        dName: "Khach 1",
        ts: T + 12000,
        msgType: "recommened.link",
        content: {
          title: "Website",
          href: "https://example.com/article",
          thumb: "https://example.com/og.png",
        },
      },
    ];

    const mock = startMockServer({
      groupHistory: () => ({ groupMsgs: historyMsgs, more: 0, lastMsgId: "gh_img_png" }),
    });
    const worker = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      const recon = await worker.rpc("zalo.reconnect", { imei: "IMEI-446" });
      expect(recon.err).toBeUndefined();

      const res1 = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
      expect(res1.err).toBeUndefined();
      expect(res1.ok).toBe(historyMsgs.length);

      const atts = queryAll(
        dbPath,
        `SELECT m.provider_message_id, m.content_type, a.attachment_type, a.file_name, a.mime_type, a.remote_url, a.thumbnail_url, a.metadata_json
         FROM message_attachments a
         JOIN messages m ON m.id = a.message_id
         ORDER BY m.id ASC`,
      );
      expect(atts.map((r) => r.provider_message_id)).toEqual([
        "gh_img_png",
        "gh_img_webp",
        "gh_vid_mp4",
        "gh_aud_mp3",
        "gh_aud_def",
        "gh_file_pdf",
        "gh_file_docx",
      ]);

      const byId = Object.fromEntries(atts.map((r) => [r.provider_message_id, r]));
      expect(byId.gh_img_png).toMatchObject({
        content_type: "image",
        attachment_type: "image",
        file_name: "anh_san_pham.png",
        mime_type: "image/png",
        remote_url: "https://photo-stal-1.zdn.vn/pic1.png?token=xyz",
        thumbnail_url: "https://photo-stal-1.zdn.vn/thumb1.jpg",
      });
      expect(JSON.parse(byId.gh_img_png.metadata_json).href).toBe("https://photo-stal-1.zdn.vn/pic1.png?token=xyz");

      expect(byId.gh_img_webp).toMatchObject({
        content_type: "image",
        attachment_type: "image",
        file_name: null,
        mime_type: "image/webp",
        remote_url: "https://photo-stal-2.zdn.vn/pic2.webp#v2",
        thumbnail_url: null,
      });

      expect(byId.gh_vid_mp4).toMatchObject({
        content_type: "video",
        attachment_type: "video",
        file_name: "demo.mp4",
        mime_type: "video/mp4",
        remote_url: "https://vid.zdn.vn/demo.mp4",
        thumbnail_url: "https://vid.zdn.vn/demo_thumb.jpg",
      });

      expect(byId.gh_aud_mp3).toMatchObject({
        content_type: "audio",
        attachment_type: "audio",
        file_name: "ghi_am.mp3",
        mime_type: "audio/mpeg",
        remote_url: "https://voice.zdn.vn/v4",
      });

      expect(byId.gh_aud_def).toMatchObject({
        content_type: "audio",
        attachment_type: "audio",
        mime_type: "audio/mp4",
        remote_url: "https://voice.zdn.vn/v5",
      });

      expect(byId.gh_file_pdf).toMatchObject({
        content_type: "file",
        attachment_type: "file",
        file_name: "bao_gia.pdf",
        mime_type: "application/pdf",
        remote_url: "https://f.zdn.vn/dl/991",
      });

      expect(byId.gh_file_docx).toMatchObject({
        content_type: "file",
        attachment_type: "file",
        file_name: "hop_dong.docx",
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        remote_url: "https://f.zdn.vn/dl/992",
      });

      // Re-sync same history page -> idempotent, still 7 attachments
      const res2 = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
      expect(res2.err).toBeUndefined();
      expect(res2.ok).toBe(0);
      const countAfter = queryAll<{ c: number }>(dbPath, "SELECT COUNT(*) AS c FROM message_attachments")[0]!.c;
      expect(countAfter).toBe(7);
    } finally {
      await worker.close();
      mock.stop();
    }
  }, 30_000);

  test("2. WS ingest_ws_event forbids message_attachments on chat.recommended TikTok links & calls, inserts for chat.photo/share.file", async () => {
    const dir = makeCaseDir("case2-ws-ingest");
    const dbPath = seedDb(dir);
    const mock = startMockServer();
    const worker = new ZaloWorker(zaloBin, dir, mock.baseUrl);

    try {
      const recon = await worker.rpc("zalo.reconnect", { imei: "IMEI-446" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => mock.wsConnected(), 8000, "ws connected");

      const T = Date.now();
      mock.pushDirect([
        {
          msgId: "ws_tiktok_obj",
          cliMsgId: "c_ws_1",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 1),
          msgType: "chat.recommended",
          content: {
            action: "recommened.link",
            title: "Video TikTok hay",
            href: "https://vt.tiktok.com/ZSY999/",
            thumb: "https://p16-sign.tiktokcdn.com/t999.jpg",
          },
        },
        {
          msgId: "ws_tiktok_str",
          cliMsgId: "c_ws_2",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 2),
          msgType: "chat.recommended",
          content: JSON.stringify({
            action: "recommened.link",
            title: "TikTok Stringified",
            href: "https://www.tiktok.com/@shop/video/12345",
            thumb: "https://p16-sign.tiktokcdn.com/t123.jpg",
          }),
        },
        {
          msgId: "ws_call",
          cliMsgId: "c_ws_3",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 3),
          msgType: "chat.recommended",
          content: {
            action: "recommened.calltime",
            title: "Cuoc goi",
            href: "https://call.zdn.vn/c1",
          },
        },
        {
          msgId: "ws_photo_ok",
          cliMsgId: "c_ws_4",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 4),
          msgType: "chat.photo",
          content: {
            title: "san_pham.png",
            href: "https://photo-stal.zdn.vn/ws_ok.png",
            thumb: "https://photo-stal.zdn.vn/ws_ok_thumb.jpg",
          },
        },
        {
          msgId: "ws_file_ok",
          cliMsgId: "c_ws_5",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 5),
          msgType: "share.file",
          content: {
            fileName: "hop_dong_446.pdf",
            title: "Hop dong",
            href: "https://f.zdn.vn/dl/hop_dong_446.pdf",
          },
        },
        {
          msgId: "ws_photo_xss",
          cliMsgId: "c_ws_6",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 6),
          msgType: "chat.photo",
          content: {
            title: "evil.png",
            href: "javascript:alert(1)",
            thumb: "file:///etc/passwd",
          },
        },
      ]);

      await waitUntil(
        () => worker.lines.some((l) => l.event === "conversation-message-delta" && l.data?.message?.providerMessageId === "ws_photo_xss"),
        8000,
        "all 6 ws deltas",
      );

      // Re-deliver ws_photo_ok to ensure attachment idempotency
      mock.pushDirect([
        {
          msgId: "ws_photo_ok",
          cliMsgId: "c_ws_4",
          uidFrom: "peer_446",
          idTo: SELF_UID,
          dName: "Khach 1-1",
          ts: String(T + 4),
          msgType: "chat.photo",
          content: {
            title: "san_pham.png",
            href: "https://photo-stal.zdn.vn/ws_ok.png",
            thumb: "https://photo-stal.zdn.vn/ws_ok_thumb.jpg",
          },
        },
      ]);
      await sleep(300);

      // Verify TikTok links have content_type='text', preserve href/thumb in content_json, and have 0 attachments!
      const linkMsgs = queryAll(
        dbPath,
        "SELECT provider_message_id, content_type, content_json FROM messages WHERE provider_message_id IN ('ws_tiktok_obj','ws_tiktok_str') ORDER BY provider_message_id",
      );
      expect(linkMsgs.length).toBe(2);
      for (const m of linkMsgs) {
        expect(m.content_type).toBe("text");
        const cj = JSON.parse(m.content_json);
        expect(cj.action).toBe("recommened.link");
        expect(cj.href).toStartWith("https://");
        expect(cj.thumb).toStartWith("https://");
      }

      // Strictly NO attachment_type='text' or call or xss attachments!
      const atts = queryAll(
        dbPath,
        `SELECT m.provider_message_id, a.attachment_type, a.file_name, a.mime_type, a.remote_url, a.thumbnail_url
         FROM message_attachments a
         JOIN messages m ON m.id = a.message_id
         ORDER BY a.id ASC`,
      );
      expect(atts.map((a) => a.provider_message_id)).toEqual(["ws_photo_ok", "ws_file_ok"]);
      expect(atts[0]).toMatchObject({
        provider_message_id: "ws_photo_ok",
        attachment_type: "image",
        file_name: "san_pham.png",
        mime_type: "image/png",
        remote_url: "https://photo-stal.zdn.vn/ws_ok.png",
        thumbnail_url: "https://photo-stal.zdn.vn/ws_ok_thumb.jpg",
      });
      expect(atts[1]).toMatchObject({
        provider_message_id: "ws_file_ok",
        attachment_type: "file",
        file_name: "hop_dong_446.pdf",
        mime_type: "application/pdf",
        remote_url: "https://f.zdn.vn/dl/hop_dong_446.pdf",
      });
    } finally {
      await worker.close();
      mock.stop();
    }
  }, 30_000);

  test("3. zdb::open_db self-heal on legacy DB (5 images + 1 video + 1 file, 2 text-att links, javascript:/file:/bad JSON) is idempotent across 2 opens", async () => {
    const dir = makeCaseDir("case3-self-heal");
    const now = "2026-12-17T10:00:00Z";
    const dbPath = seedDb(
      dir,
      `
      CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR REPLACE INTO app_metadata (key, value) VALUES ('rs426_zalo_heal_v1', '1');

      -- 5 legacy images (0 attachments)
      INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, content_json, ingested_at) VALUES
        (101, 20, 'inbound', 'leg_img_1', 'image', '{"title":"p1.jpg","href":"https://photo-stal-1.zdn.vn/p1.jpg","thumb":"https://photo-stal-1.zdn.vn/t1.jpg"}', '${now}'),
        (102, 20, 'inbound', 'leg_img_2', 'image', '{"title":"p2.png","href":"https://photo-stal-1.zdn.vn/p2.png?v=1"}', '${now}'),
        (103, 20, 'inbound', 'leg_img_3', 'image', '{"url":"https://photo-stal-2.zdn.vn/p3.webp"}', '${now}'),
        (104, 20, 'inbound', 'leg_img_4', 'image', '{"thumb":"https://photo-stal-2.zdn.vn/p4.gif"}', '${now}'),
        (105, 20, 'inbound', 'leg_img_5', 'image', '{"href":"HTTPS://photo-stal-3.zdn.vn/p5"}', '${now}'),
        -- 1 legacy video (0 attachments)
        (106, 20, 'inbound', 'leg_vid_1', 'video', '{"title":"clip.mp4","url":"http://vid.zdn.vn/clip.mp4","thumb":"https://vid.zdn.vn/clip_t.jpg"}', '${now}'),
        -- 1 legacy file (0 attachments)
        (107, 20, 'inbound', 'leg_file_1', 'file', '{"title":"Bao gia","href":"https://f.zdn.vn/doc1","params":"{\\"fileName\\":\\"invoice.pdf\\",\\"fileExt\\":\\"pdf\\"}"}', '${now}'),
        -- 2 legacy TikTok links with garbage attachment_type='text' / 'TEXT'
        (108, 20, 'inbound', 'leg_link_1', 'text', '{"action":"recommened.link","href":"https://vt.tiktok.com/A1","thumb":"https://p16.tiktokcdn.com/A1.jpg"}', '${now}'),
        (109, 20, 'inbound', 'leg_link_2', 'text', '{"action":"recommened.link","href":"https://vt.tiktok.com/A2","thumb":"https://p16.tiktokcdn.com/A2.jpg"}', '${now}'),
        -- Adversarial rows: javascript:, file:, malformed JSON
        (110, 20, 'inbound', 'leg_bad_js', 'image', '{"href":"javascript:alert(1)","thumb":"data:image/png;base64,AAAA"}', '${now}'),
        (111, 20, 'inbound', 'leg_bad_file', 'file', '{"href":"file:///etc/passwd"}', '${now}'),
        (112, 20, 'inbound', 'leg_bad_json', 'image', '{this is not valid json', '${now}');

      INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, remote_url, thumbnail_url, metadata_json, created_at) VALUES
        (108, 'text', 'TikTok 1', 'application/octet-stream', 'https://vt.tiktok.com/A1', 'https://p16.tiktokcdn.com/A1.jpg', '{}', '${now}'),
        (109, 'TEXT', 'TikTok 2', 'application/octet-stream', 'https://vt.tiktok.com/A2', 'https://p16.tiktokcdn.com/A2.jpg', '{}', '${now}');
      `,
    );

    // Also add 2,000 filler text messages to verify self-heal speed on larger DBs
    const prepDb = openDb(dbPath);
    const ins = prepDb.prepare(
      "INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, content_json, ingested_at) VALUES (20, 'inbound', ?, 'text', '{}', ?)",
    );
    prepDb.transaction(() => {
      for (let i = 0; i < 2000; i++) ins.run(`filler_${i}`, now);
    })();
    prepDb.close();

    const mock = startMockServer();
    try {
      // Open #1
      const w1 = new ZaloWorker(zaloBin, dir, mock.baseUrl);
      try {
        const pong1 = await w1.rpc("ping");
        expect(pong1.ok).toBe("pong");
      } finally {
        await w1.close();
      }

      const snap1 = queryAll(
        dbPath,
        "SELECT id, message_id, attachment_type, file_name, mime_type, remote_url, thumbnail_url FROM message_attachments ORDER BY message_id ASC",
      );
      expect(snap1.map((r) => r.message_id)).toEqual([101, 102, 103, 104, 105, 106, 107]);
      expect(snap1.find((r) => r.message_id === 101)).toMatchObject({
        attachment_type: "image",
        file_name: "p1.jpg",
        mime_type: "image/jpeg",
        remote_url: "https://photo-stal-1.zdn.vn/p1.jpg",
        thumbnail_url: "https://photo-stal-1.zdn.vn/t1.jpg",
      });
      expect(snap1.find((r) => r.message_id === 102)?.mime_type).toBe("image/png");
      expect(snap1.find((r) => r.message_id === 103)?.mime_type).toBe("image/webp");
      expect(snap1.find((r) => r.message_id === 104)).toMatchObject({
        attachment_type: "image",
        mime_type: "image/gif",
        remote_url: null,
        thumbnail_url: "https://photo-stal-2.zdn.vn/p4.gif",
      });
      expect(snap1.find((r) => r.message_id === 105)?.remote_url).toBe("HTTPS://photo-stal-3.zdn.vn/p5");
      expect(snap1.find((r) => r.message_id === 106)).toMatchObject({
        attachment_type: "video",
        file_name: "clip.mp4",
        mime_type: "video/mp4",
        remote_url: "http://vid.zdn.vn/clip.mp4",
        thumbnail_url: "https://vid.zdn.vn/clip_t.jpg",
      });
      expect(snap1.find((r) => r.message_id === 107)).toMatchObject({
        attachment_type: "file",
        file_name: "invoice.pdf",
        mime_type: "application/pdf",
        remote_url: "https://f.zdn.vn/doc1",
      });

      // Garbage text rows purged & adversarial rows untouched
      const garbage = queryAll<{ c: number }>(dbPath, "SELECT COUNT(*) AS c FROM message_attachments WHERE lower(attachment_type) = 'text'")[0]!.c;
      expect(garbage).toBe(0);
      const badRows = queryAll<{ c: number }>(dbPath, "SELECT COUNT(*) AS c FROM message_attachments WHERE message_id IN (108, 109, 110, 111, 112)")[0]!.c;
      expect(badRows).toBe(0);

      // Open #2 -> 100% idempotent (identical rows & IDs)
      const w2 = new ZaloWorker(zaloBin, dir, mock.baseUrl);
      try {
        const pong2 = await w2.rpc("ping");
        expect(pong2.ok).toBe("pong");
      } finally {
        await w2.close();
      }
      const snap2 = queryAll(
        dbPath,
        "SELECT id, message_id, attachment_type, file_name, mime_type, remote_url, thumbnail_url FROM message_attachments ORDER BY message_id ASC",
      );
      expect(snap2).toEqual(snap1);
    } finally {
      mock.stop();
    }
  }, 30_000);

  test("4. Multi-format Zalo send (PDF, DOCX, ZIP, MP4, MP3, PNG, JPEG, WebP) across 1:1 & group persists real media_type/mime_type and routes photo_original vs asyncfile", async () => {
    const dir = makeCaseDir("case4-multiformat-send");
    const spool = join(dir, "spool");
    mkdirSync(spool, { recursive: true, mode: 0o700 });

    interface SendCase {
      id: string;
      convId: number;
      isGroup: boolean;
      fileName: string;
      stagedMediaType: string;
      stagedMimeType: string;
      expectedType: "image" | "video" | "audio" | "file";
      expectedMime: string;
      expectedUploadPath: string;
      expectedSendPath: string;
      bytes: Buffer;
    }

    const cases: SendCase[] = [
      // 1:1 Direct (conv 10) — all 8 formats + empty mime fallback
      {
        id: "st_d_pdf",
        convId: 10,
        isGroup: false,
        fileName: "bao_gia.pdf",
        stagedMediaType: "file",
        stagedMimeType: "application/pdf",
        expectedType: "file",
        expectedMime: "application/pdf",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("%PDF-1.4\nhello pdf\n%%EOF\n"),
      },
      {
        id: "st_d_docx",
        convId: 10,
        isGroup: false,
        fileName: "hop_dong.docx",
        stagedMediaType: "file",
        stagedMimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedType: "file",
        expectedMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("PK\x03\x04mock-docx-bytes"),
      },
      {
        id: "st_d_zip",
        convId: 10,
        isGroup: false,
        fileName: "ho_so.zip",
        stagedMediaType: "file",
        stagedMimeType: "application/zip",
        expectedType: "file",
        expectedMime: "application/zip",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("PK\x03\x04mock-zip-archive"),
      },
      {
        id: "st_d_mp4",
        convId: 10,
        isGroup: false,
        fileName: "clip_demo.mp4",
        stagedMediaType: "video",
        stagedMimeType: "video/mp4",
        expectedType: "video",
        expectedMime: "video/mp4",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("\x00\x00\x00\x18ftypmp42mockvideo"),
      },
      {
        id: "st_d_mp3",
        convId: 10,
        isGroup: false,
        fileName: "voice_note.mp3",
        stagedMediaType: "audio",
        stagedMimeType: "audio/mpeg",
        expectedType: "audio",
        expectedMime: "audio/mpeg",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("ID3\x03\x00mock-mp3-audio"),
      },
      {
        id: "st_d_png",
        convId: 10,
        isGroup: false,
        fileName: "photo.png",
        stagedMediaType: "image",
        stagedMimeType: "image/png",
        expectedType: "image",
        expectedMime: "image/png",
        expectedUploadPath: "/api/message/photo_original/upload",
        expectedSendPath: "/api/message/photo_original/send",
        bytes: MINIMAL_PNG,
      },
      {
        id: "st_d_jpg",
        convId: 10,
        isGroup: false,
        fileName: "photo.jpeg",
        stagedMediaType: "image",
        stagedMimeType: "image/jpeg",
        expectedType: "image",
        expectedMime: "image/jpeg",
        expectedUploadPath: "/api/message/photo_original/upload",
        expectedSendPath: "/api/message/photo_original/send",
        bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]),
      },
      {
        id: "st_d_webp",
        convId: 10,
        isGroup: false,
        fileName: "banner.webp",
        stagedMediaType: "image",
        stagedMimeType: "image/webp",
        expectedType: "image",
        expectedMime: "image/webp",
        expectedUploadPath: "/api/message/photo_original/upload",
        expectedSendPath: "/api/message/photo_original/send",
        bytes: Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 mock"),
      },
      {
        id: "st_d_empty_mime",
        convId: 10,
        isGroup: false,
        fileName: "raw.bin",
        stagedMediaType: "file",
        stagedMimeType: "",
        expectedType: "file",
        expectedMime: "application/octet-stream",
        expectedUploadPath: "/api/message/asyncfile/upload",
        expectedSendPath: "/api/message/asyncfile/msg",
        bytes: Buffer.from("raw-binary-fallback"),
      },
      // Group (conv 20) — photo_original vs asyncfile across PDF, DOCX, ZIP, MP4, MP3, PNG, JPEG, WebP
      {
        id: "st_g_pdf",
        convId: 20,
        isGroup: true,
        fileName: "nhom_bao_gia.pdf",
        stagedMediaType: "file",
        stagedMimeType: "application/pdf",
        expectedType: "file",
        expectedMime: "application/pdf",
        expectedUploadPath: "/api/group/asyncfile/upload",
        expectedSendPath: "/api/group/asyncfile/msg",
        bytes: Buffer.from("%PDF-1.4\ngroup pdf\n%%EOF\n"),
      },
      {
        id: "st_g_docx",
        convId: 20,
        isGroup: true,
        fileName: "nhom_hd.docx",
        stagedMediaType: "file",
        stagedMimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedType: "file",
        expectedMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedUploadPath: "/api/group/asyncfile/upload",
        expectedSendPath: "/api/group/asyncfile/msg",
        bytes: Buffer.from("PK\x03\x04group-docx"),
      },
      {
        id: "st_g_zip",
        convId: 20,
        isGroup: true,
        fileName: "nhom_files.zip",
        stagedMediaType: "file",
        stagedMimeType: "application/zip",
        expectedType: "file",
        expectedMime: "application/zip",
        expectedUploadPath: "/api/group/asyncfile/upload",
        expectedSendPath: "/api/group/asyncfile/msg",
        bytes: Buffer.from("PK\x03\x04group-zip"),
      },
      {
        id: "st_g_mp4",
        convId: 20,
        isGroup: true,
        fileName: "nhom_clip.mp4",
        stagedMediaType: "video",
        stagedMimeType: "video/mp4",
        expectedType: "video",
        expectedMime: "video/mp4",
        expectedUploadPath: "/api/group/asyncfile/upload",
        expectedSendPath: "/api/group/asyncfile/msg",
        bytes: Buffer.from("\x00\x00\x00\x18ftypmp42groupvid"),
      },
      {
        id: "st_g_mp3",
        convId: 20,
        isGroup: true,
        fileName: "nhom_voice.mp3",
        stagedMediaType: "audio",
        stagedMimeType: "audio/mpeg",
        expectedType: "audio",
        expectedMime: "audio/mpeg",
        expectedUploadPath: "/api/group/asyncfile/upload",
        expectedSendPath: "/api/group/asyncfile/msg",
        bytes: Buffer.from("ID3\x03\x00group-mp3"),
      },
      {
        id: "st_g_png",
        convId: 20,
        isGroup: true,
        fileName: "nhom_pic.png",
        stagedMediaType: "image",
        stagedMimeType: "image/png",
        expectedType: "image",
        expectedMime: "image/png",
        expectedUploadPath: "/api/group/photo_original/upload",
        expectedSendPath: "/api/group/photo_original/send",
        bytes: MINIMAL_PNG,
      },
      {
        id: "st_g_jpg",
        convId: 20,
        isGroup: true,
        fileName: "nhom_pic.jpg",
        stagedMediaType: "image",
        stagedMimeType: "image/jpeg",
        expectedType: "image",
        expectedMime: "image/jpeg",
        expectedUploadPath: "/api/group/photo_original/upload",
        expectedSendPath: "/api/group/photo_original/send",
        bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]),
      },
      {
        id: "st_g_webp",
        convId: 20,
        isGroup: true,
        fileName: "nhom_pic.webp",
        stagedMediaType: "image",
        stagedMimeType: "image/webp",
        expectedType: "image",
        expectedMime: "image/webp",
        expectedUploadPath: "/api/group/photo_original/upload",
        expectedSendPath: "/api/group/photo_original/send",
        bytes: Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 grp"),
      },
    ];

    const now = "2026-12-18T00:00:00Z";
    const exp = "2026-12-19T00:00:00Z";
    const filePaths = new Map<string, string>();
    const inserts: string[] = [];
    for (const c of cases) {
      const fp = join(spool, `${c.id}_${c.fileName}`);
      writeFileSync(fp, c.bytes, { mode: 0o600 });
      filePaths.set(c.id, fp);
      inserts.push(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('${c.id}', ${c.convId}, '${c.id}', '${c.stagedMediaType}', '${c.stagedMimeType}', '${c.fileName}', ${c.bytes.length}, '${fp.replace(/'/g, "''")}', 'staged', '${exp}', '${now}');`,
      );
    }

    const dbPath = seedDb(dir, inserts.join("\n"));
    const mock = startMockServer();
    const worker = new ZaloWorker(zaloBin, dir, mock.baseUrl);

    try {
      const recon = await worker.rpc("zalo.reconnect", { imei: "IMEI-446" });
      expect(recon.err).toBeUndefined();

      // Send first 14 cases individually via conversationActions.sendMessage
      for (const c of cases.slice(0, 14)) {
        mock.calls.length = 0;
        const r = await worker.rpc("conversationActions.sendMessage", {
          conversationId: c.convId,
          stagedAttachmentId: c.id,
        });
        expect(r.err).toBeUndefined();
        expect(r.ok.contentType).toBe(c.expectedType);

        // Verify upload & send endpoint routing
        const paths = mock.calls.map((x) => x.path);
        expect(paths).toContain(c.expectedUploadPath);
        expect(paths).toContain(c.expectedSendPath);

        // Verify SQLite messages + message_attachments rows
        const msgRow = queryAll(dbPath, "SELECT content_type, status FROM messages WHERE id = ?", r.ok.id)[0];
        expect(msgRow).toMatchObject({ content_type: c.expectedType, status: "sent" });

        const attRow = queryAll(
          dbPath,
          "SELECT attachment_type, file_name, mime_type, size_bytes, local_path FROM message_attachments WHERE message_id = ?",
          r.ok.id,
        )[0];
        expect(attRow).toEqual({
          attachment_type: c.expectedType,
          file_name: c.fileName,
          mime_type: c.expectedMime,
          size_bytes: c.bytes.length,
          local_path: filePaths.get(c.id),
        });
      }

      // Send remaining 3 group images (PNG/JPEG/WebP) together in one sendBatch!
      const batchCases = cases.slice(14);
      mock.calls.length = 0;
      const batchRes = await worker.rpc("conversationActions.sendBatch", {
        conversationId: 20,
        clientBatchId: "batch-rs446-grp-imgs",
        parts: batchCases.map((c) => ({ kind: "attachment", stagedAttachmentId: c.id })),
      });
      expect(batchRes.err).toBeUndefined();
      expect(batchRes.ok.messages).toHaveLength(batchCases.length);

      for (let i = 0; i < batchCases.length; i++) {
        const c = batchCases[i]!;
        const m = batchRes.ok.messages[i]!;
        expect(m.contentType).toBe(c.expectedType);
        const attRow = queryAll(
          dbPath,
          "SELECT attachment_type, file_name, mime_type, size_bytes, local_path FROM message_attachments WHERE message_id = ?",
          m.id,
        )[0];
        expect(attRow).toEqual({
          attachment_type: c.expectedType,
          file_name: c.fileName,
          mime_type: c.expectedMime,
          size_bytes: c.bytes.length,
          local_path: filePaths.get(c.id),
        });
      }
      const batchPaths = mock.calls.map((x) => x.path);
      expect(batchPaths.filter((p) => p === "/api/group/photo_original/upload")).toHaveLength(3);
      expect(batchPaths.filter((p) => p === "/api/group/photo_original/send")).toHaveLength(3);
    } finally {
      await worker.close();
      mock.stop();
    }
  }, 45_000);
});
