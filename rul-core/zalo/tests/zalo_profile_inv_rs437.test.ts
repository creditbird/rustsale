/**
 * RS #437 (Track 1, Zalo): hai đầu thật. `rsale-zalo-worker` (Rul thật, DB tạm) ingest + enrich hồ sơ 1:1,
 * rồi `rsale-rul-worker` (Rul thật) đọc `conversations.inboxTop`.
 *
 * Bao phủ:
 *  (1) cmd 501 outbound self-echo (uidFrom "0", dName = tên CHÍNH CHỦ) tới `1000000000000000114`:
 *      title KHÔNG bị ghi tên chính chủ; inboxTop ban đầu hiện `Unknown (1000000000000000114)`;
 *      get_user_info trả "Cloud của tôi" + avatar https -> DB cập nhật -> stdout phát `conversation-invalidated`
 *      (channel zalo, reason profile, conversationId = hội thoại đó) -> inboxTop trả đúng tên + avatarUrl.
 *  (2) identity ĐÃ có avatar nhưng thiếu display_name: vẫn được chọn, điền tên, giữ avatar, phát sự kiện.
 *  (3) identity chỉ có display_name (thiếu avatar): điền avatar, giữ tên, phát sự kiện.
 *  (4) upstream rỗng / lỗi 500 / không có gì điền được: 0 sự kiện profile rác.
 *  (5) backfill phase 4 (getfriends) thêm/điền identity: đúng 1 sự kiện profile (conversationId null).
 * Chỉ dùng DB tạm trong /tmp. Không log cookie/nội dung.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const RUL_BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");
const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const SELF = "90001";
const CLOUD_UID = "1000000000000000114";
const OWNER_NAME = "Hello World";
const CLOUD_NAME = "Cloud của tôi";
const CLOUD_AVATAR = "https://s120-ava-talk.zadn.vn/cloud-1000000000000000114.jpg";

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
async function waitUntil(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitUntil timeout");
    await sleep(40);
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
function encryptedPayload(type: number, key: Buffer, obj: unknown): { encrypt: number; data: string } {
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

/** zalo worker stdio client: keeps every stdout line (replies + events). */
class ZaloWorker {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  stderr = "";
  private reqId = 100;
  constructor(bin: string, dataDir: string, baseUrl: string) {
    this.proc = Bun.spawn({
      cmd: [bin, "--stdio", "--data-dir", dataDir],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, RUSTSALE_ZALO_BASE_URL: baseUrl, RS_ZALO_BACKFILL_GAP_MS: "60" },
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
          let i = buf.indexOf("\n");
          while (i !== -1) {
            const l = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (l) onLine(l);
            i = buf.indexOf("\n");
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
  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 10000): Promise<any> {
    const id = ++this.reqId;
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    await waitUntil(() => this.lines.some((m) => m.id === id), timeoutMs);
    return this.lines.find((m) => m.id === id);
  }
  /** conversation-invalidated lines with reason "profile" seen so far. */
  profileEvents(): any[] {
    return this.lines.filter((m) => m.event === "conversation-invalidated" && m.data?.reason === "profile");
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

/** rsale-rul-worker client (NDJSON {id,op,args} -> {id,ok|err}). */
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
async function inboxTopOf(rulBin: string, dbPath: string): Promise<any[]> {
  const rw = new RulWorker(rulBin, dirname(dbPath));
  try {
    const h = (await rw.call("db.open", { path: basename(dbPath) })).h;
    const top = (await rw.call("conversations.inboxTop", { h, limit: 100 })) as { items: any[] };
    return top.items;
  } finally {
    rw.close();
  }
}

/** inboxTop groups chats per person: the item that owns `convId` (directly or as a reply target). */
const itemFor = (items: any[], convId: number) =>
  items.find((it) => it.conversationId === convId || (it.replyTargets ?? []).some((r: any) => r.conversationId === convId));

interface Mock {
  baseUrl: string;
  profileCalls: any[];
  friendCalls: number;
  push501: (msgs: object[]) => void;
  stop: () => void;
}
type ProfileHandler = (params: any, idx: number) => Response | Promise<Response>;
function startMock(onProfiles: ProfileHandler, friends: object[] = []): Mock {
  const cipherKey = randomBytes(32);
  const state: Mock = { baseUrl: "", profileCalls: [], friendCalls: 0, push501: () => {}, stop: () => {} };
  let activeWs: any = null;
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
        const arr: Record<number, string> = { 510: "msgs", 511: "groupMsgs", 610: "reacts", 611: "reactGroups" };
        if (cmd === 2) ws.sendBinary(new Uint8Array([1, 2, 0, 1, 123, 125]));
        else if (arr[cmd]) ws.sendBinary(encodeFrame(cmd, 1, encryptedPayload(2, cipherKey, { data: { [arr[cmd]!]: [] } })));
      },
      close() {
        activeWs = null;
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws1") {
        if (srv.upgrade(req)) return undefined as any;
        return new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/api/login/getLoginInfo") {
        const key = deriveZcidKey(url.searchParams.get("zcid") ?? "", url.searchParams.get("zcid_ext") ?? "");
        const inner = {
          uid: SELF,
          zpw_enk: SECRET_KEY_B64,
          zpw_ws: [`ws://127.0.0.1:${server.port}/ws1`],
          zpw_service_map_v3: { chat: [state.baseUrl], group: [state.baseUrl], friend: [state.baseUrl], profile: [state.baseUrl], file: [state.baseUrl] },
        };
        return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify({ error_code: 0, data: inner })) });
      }
      if (url.pathname === "/api/login/getServerInfo") return Response.json({ error_code: 0, data: { settings: {} } });
      let enc = url.searchParams.get("params") ?? "";
      if (!enc && req.method === "POST") enc = new URLSearchParams(await req.text()).get("params") ?? "";
      const params = enc ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, enc)) : {};
      if (url.pathname === "/api/social/friend/getprofiles/v2") {
        const idx = state.profileCalls.length;
        state.profileCalls.push(params);
        return await onProfiles(params, idx);
      }
      if (url.pathname === "/api/social/friend/getfriends") {
        state.friendCalls++;
        return encodeZaloResp(Number(params.page ?? 1) === 1 ? friends : []);
      }
      if (url.pathname === "/api/group/getlg/v4") return encodeZaloResp({ version: "1", gridVerMap: {} });
      return Response.json({ error_code: -1, error_message: `unexpected ${url.pathname}` }, { status: 404 });
    },
  });
  state.baseUrl = `http://127.0.0.1:${server.port}`;
  state.push501 = (msgs) => {
    if (!activeWs) throw new Error("WS not connected");
    activeWs.sendBinary(encodeFrame(501, 0, encryptedPayload(2, cipherKey, { data: { msgs } })));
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
      VALUES (1, 'zalo', 'IMEI-437', 'Zalo 437', 'connected', '${now}', '${now}', '${SELF}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id)
      VALUES ('IMEI-437', 'Mozilla/5.0 RS437', '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]', 'vi', 'Zalo 437', 'valid', '${SELF}', 1);
    ${extraSql}
  `);
  db.close();
  chmodSync(dbPath, 0o600);
  return dbPath;
}

const selfEcho = (id: string, to: string, ownerName = OWNER_NAME) => ({
  msgId: id,
  cliMsgId: `c_${id}`,
  uidFrom: "0",
  idTo: to,
  dName: ownerName,
  ts: String(Date.now()),
  msgType: "webchat",
  content: `echo ${id}`,
});
const profileResp = (uid: string, fields: Record<string, string>) =>
  encodeZaloResp({ changed_profiles: { [`${uid}_0`]: { userId: uid, ...fields } }, unchanged_profiles: {} });

let rootDir = "";
let zaloBin = "";
let rulBin = "";
beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), "rs437-zalo-"));
  const pz = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS437_ZALO_WORKER_BIN;
  if (pz) {
    zaloBin = pz;
  } else {
    const built = Bun.spawnSync({ cmd: ["bash", BUILD_SCRIPT, join(rootDir, "zbin")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`zalo build failed: ${built.stderr.toString()}`);
    zaloBin = join(rootDir, "zbin", "rsale-zalo-worker");
  }
  const pr = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN || process.env.RS437_RUL_WORKER_BIN;
  if (pr) {
    rulBin = pr;
  } else {
    const built = Bun.spawnSync({ cmd: ["bash", RUL_BUILD_SCRIPT, join(rootDir, "rbin")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`rul-worker build failed: ${built.stderr.toString()}`);
    rulBin = join(rootDir, "rbin", "rsale-rul-worker");
  }
  expect(existsSync(zaloBin)).toBe(true);
  expect(existsSync(rulBin)).toBe(true);
}, 600_000);
afterAll(() => {
  if (rootDir && existsSync(rootDir)) rmSync(rootDir, { recursive: true, force: true });
});

function caseDir(name: string): string {
  const d = join(rootDir, name);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
const readDb = <T>(dbPath: string, sql: string): T[] => {
  const db = openReadOnly(dbPath);
  try {
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
};

describe("RS #437 Zalo: tên/ảnh hồ sơ 1:1 + conversation-invalidated(profile), hai đầu thật", () => {
  test("(1) My Documents / Cloud của tôi: self-echo không ghi tên chính chủ; enrich -> sự kiện profile -> inboxTop đúng tên + avatar", async () => {
    const dir = caseDir("c1");
    const dbPath = seedDb(dir);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const mock = startMock(async (p) => {
      await gate;
      return profileResp(CLOUD_UID, { displayName: CLOUD_NAME, fullAvt: CLOUD_AVATAR });
    });
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      mock.push501([selfEcho("echo_cloud_1", CLOUD_UID)]);
      await waitUntil(() => readDb<any>(dbPath, `SELECT 1 FROM channel_conversations WHERE external_thread_id='${CLOUD_UID}'`).length === 1);
      // title must NOT be the owner's dName
      const conv = readDb<any>(dbPath, `SELECT id, title, kind FROM channel_conversations WHERE external_thread_id='${CLOUD_UID}'`)[0];
      expect(conv.kind).toBe("direct");
      expect(conv.title).toBeNull();
      const idn = readDb<any>(dbPath, `SELECT display_name, avatar_url FROM channel_identities WHERE external_id='${CLOUD_UID}'`)[0];
      expect(idn.display_name ?? null).toBeNull();
      expect(idn.avatar_url ?? null).toBeNull();
      // the enrichment is held at the mock: inboxTop shows the fallback name
      await waitUntil(() => mock.profileCalls.length >= 1, 5000);
      expect(w.profileEvents()).toHaveLength(0);
      const before = itemFor(await inboxTopOf(rulBin, dbPath), conv.id);
      expect(before).toBeDefined();
      expect(String(before.title)).toBe(`Unknown (${CLOUD_UID})`);
      expect(String(before.title)).not.toContain(OWNER_NAME);
      expect(mock.profileCalls[0].friend_pversion_map).toEqual([`${CLOUD_UID}_0`]);

      release();
      await waitUntil(() => w.profileEvents().length >= 1, 6000);
      const evs = w.profileEvents();
      expect(evs).toHaveLength(1);
      expect(evs[0]).toEqual({
        event: "conversation-invalidated",
        data: { conversationId: conv.id, leadId: null, channel: "zalo", reason: "profile", messageId: null, channelAccountId: 1 },
      });
      const idn2 = readDb<any>(dbPath, `SELECT display_name, avatar_url FROM channel_identities WHERE external_id='${CLOUD_UID}'`)[0];
      expect(idn2.display_name).toBe(CLOUD_NAME);
      expect(idn2.avatar_url).toBe(CLOUD_AVATAR);
      const conv2 = readDb<any>(dbPath, `SELECT title FROM channel_conversations WHERE id=${conv.id}`)[0];
      expect(conv2.title ?? null).not.toBe(OWNER_NAME);

      const after = itemFor(await inboxTopOf(rulBin, dbPath), conv.id);
      expect(after).toBeDefined();
      expect(after.title).toBe(CLOUD_NAME);
      expect(after.avatarUrl).toBe(CLOUD_AVATAR);
    } finally {
      release();
      await w.close();
      mock.stop();
    }
  }, 60_000);

  test("(2) identity đã có avatar nhưng thiếu display_name: điền tên, giữ avatar, phát sự kiện profile", async () => {
    const dir = caseDir("c2");
    const ts = "2026-12-17T00:00:00Z";
    const dbPath = seedDb(
      dir,
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
         VALUES ('zalo', 1, 'zalo_uid', 'u_av_only', NULL, 'https://old.example.test/keep.jpg', '${ts}', '${ts}');`,
    );
    const mock = startMock(() =>
      profileResp("u_av_only", { displayName: "Ten Moi", fullAvt: "https://s120-ava-talk.zadn.vn/should-not-replace.jpg" }),
    );
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      mock.push501([selfEcho("echo_c2", "u_av_only")]);
      await waitUntil(() => w.profileEvents().length >= 1, 8000);
      const row = readDb<any>(dbPath, "SELECT display_name, avatar_url FROM channel_identities WHERE external_id='u_av_only'")[0];
      expect(row.display_name).toBe("Ten Moi");
      expect(row.avatar_url).toBe("https://old.example.test/keep.jpg");
      const convId = readDb<any>(dbPath, "SELECT id FROM channel_conversations WHERE external_thread_id='u_av_only'")[0].id;
      expect(w.profileEvents()[0].data.conversationId).toBe(convId);
      expect(mock.profileCalls[0].friend_pversion_map).toEqual(["u_av_only"]);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);

  test("(3) identity chỉ có display_name: điền avatar, giữ tên, phát sự kiện profile", async () => {
    const dir = caseDir("c3");
    const ts = "2026-12-17T00:00:00Z";
    const dbPath = seedDb(
      dir,
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
         VALUES ('zalo', 1, 'zalo_uid', 'u_name_only', 'Ten Co San', NULL, '${ts}', '${ts}');`,
    );
    const mock = startMock(() => profileResp("u_name_only", { displayName: "Khong Duoc Ghi De", fullAvt: "https://s120-ava-talk.zadn.vn/n.jpg" }));
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      mock.push501([selfEcho("echo_c3", "u_name_only")]);
      await waitUntil(() => w.profileEvents().length >= 1, 8000);
      const row = readDb<any>(dbPath, "SELECT display_name, avatar_url FROM channel_identities WHERE external_id='u_name_only'")[0];
      expect(row.display_name).toBe("Ten Co San");
      expect(row.avatar_url).toBe("https://s120-ava-talk.zadn.vn/n.jpg");
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);

  for (const mode of ["emptyJson", "http500", "unsafeUrl", "nothingNew"] as const) {
    test(`(4) upstream ${mode}: 0 sự kiện profile rác, worker vẫn sống`, async () => {
      const dir = caseDir(`c4-${mode}`);
      const ts = "2026-12-17T00:00:00Z";
      // nothingNew: identity thiếu avatar, upstream chỉ trả tên khi tên đã có -> không có trường thiếu nào được điền
      const dbPath = seedDb(
        dir,
        mode === "nothingNew"
          ? `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
               VALUES ('zalo', 1, 'zalo_uid', 'u_err', 'Da Co Ten', NULL, '${ts}', '${ts}');`
          : `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
               VALUES ('zalo', 1, 'zalo_uid', 'u_err', NULL, NULL, '${ts}', '${ts}');`,
      );
      const mock = startMock(() => {
        if (mode === "http500") return new Response("boom", { status: 500 });
        if (mode === "emptyJson") return encodeZaloResp({ changed_profiles: {}, unchanged_profiles: { u_err_0: {} } });
        if (mode === "unsafeUrl") return profileResp("u_err", { fullAvt: "javascript:alert(1)", avatar: "http://insecure.example.test/a.jpg" });
        return profileResp("u_err", { displayName: "Ten Khac" });
      });
      const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
      try {
        expect((await w.rpc("ping")).ok).toBe("pong");
        mock.push501([selfEcho(`echo_${mode}`, "u_err")]);
        await waitUntil(() => mock.profileCalls.length >= 1, 8000);
        await sleep(1300);
        expect(w.profileEvents()).toHaveLength(0);
        expect((await w.rpc("ping")).ok).toBe("pong");
        const row = readDb<any>(dbPath, "SELECT display_name, avatar_url FROM channel_identities WHERE external_id='u_err'")[0];
        expect(row.avatar_url ?? null).toBeNull();
        expect(row.display_name ?? null).toBe(mode === "nothingNew" ? "Da Co Ten" : null);
      } finally {
        await w.close();
        mock.stop();
      }
    }, 40_000);
  }

  test("(5) backfill phase 4 getfriends thêm/điền identity: đúng 1 sự kiện profile (conversationId null)", async () => {
    const dir = caseDir("c5");
    const dbPath = seedDb(dir);
    const mock = startMock(
      () => encodeZaloResp({ changed_profiles: {}, unchanged_profiles: {} }),
      [
        { userId: "fr_1", displayName: "Ban 1", avatar: "https://s120-ava-talk.zadn.vn/fr1.jpg" },
        { userId: "fr_2", displayName: "Ban 2", avatar: "https://s120-ava-talk.zadn.vn/fr2.jpg" },
      ],
    );
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      await waitUntil(() => readDb<any>(dbPath, "SELECT 1 FROM channel_identities WHERE external_id IN ('fr_1','fr_2')").length === 2, 15000);
      await waitUntil(() => w.profileEvents().length >= 1, 5000);
      await sleep(600);
      const evs = w.profileEvents();
      expect(evs).toHaveLength(1);
      expect(evs[0].data).toEqual({ conversationId: null, leadId: null, channel: "zalo", reason: "profile", messageId: null, channelAccountId: 1 });
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);
});
