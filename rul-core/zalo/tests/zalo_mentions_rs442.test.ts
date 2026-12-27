/**
 * RS #442 (Track A, Zalo): mentions + enrichZaloMember, binary `rsale-zalo-worker` thật (Rul), DB tạm.
 *  (1) WS cmd 521 groupMsgs có `mentions` (user + @All type=1 + uid lạ): ghi `message_mentions`, delta kèm `mentions`.
 *  (2) Cloud group history (/api/cm/getrecentv2): ghi `message_mentions` (idempotent khi sync lại).
 *  (3) conversationNetwork.enrichZaloMember: infer account, https-only avatar, validate externalId, upsert, sự kiện profile.
 * Chỉ dùng DB tạm trong /tmp.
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
  pushGroup: (cmd: number, groupMsgs: object[]) => void;
  calls: { path: string; params: any }[];
  stop: () => void;
}
type ProfileHandler = (params: any, idx: number) => Response | Promise<Response>;
function startMock(onProfiles: ProfileHandler, friends: object[] = [], extra?: (url: URL, params: any) => Response | undefined | Promise<Response | undefined>): Mock {
  const cipherKey = randomBytes(32);
  const state: Mock = { baseUrl: "", profileCalls: [], friendCalls: 0, push501: () => {}, pushGroup: () => {}, calls: [], stop: () => {} };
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
      state.calls.push({ path: url.pathname, params });
      if (extra) {
        const r = await extra(url, params);
        if (r) return r;
      }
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
  state.pushGroup = (cmd, groupMsgs) => {
    if (!activeWs) throw new Error("WS not connected");
    activeWs.sendBinary(encodeFrame(cmd, 0, encryptedPayload(2, cipherKey, { data: { msgs: [], groupMsgs } })));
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
      VALUES (1, 'zalo', 'IMEI-442', 'Zalo 442', 'connected', '${now}', '${now}', '${SELF}');
    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id)
      VALUES ('IMEI-442', 'Mozilla/5.0 RS442', '[{"name":"zpw_sek","value":"tok","domain":"127.0.0.1","path":"/"}]', 'vi', 'Zalo 442', 'valid', '${SELF}', 1);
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
beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), "rs442-zalo-"));
  const pz = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS442_ZALO_WORKER_BIN;
  if (pz) {
    zaloBin = pz;
  } else {
    const built = Bun.spawnSync({ cmd: ["bash", BUILD_SCRIPT, join(rootDir, "zbin")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`zalo build failed: ${built.stderr.toString()}`);
    zaloBin = join(rootDir, "zbin", "rsale-zalo-worker");
  }
  expect(existsSync(zaloBin)).toBe(true);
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
const zaloResp = (payload: unknown): Response => {
  const inner = JSON.stringify({ error_code: 0, error_message: "Successful.", data: payload });
  return Response.json({ error_code: 0, error_message: "Successful.", data: aesCbcEncrypt(SECRET_KEY_RAW, inner) });
};
const NOWTS = "2026-12-18T00:00:00Z";
const T1 = 1_760_000_000_000;
const seedGroup = (id: number, thread: string, title: string) =>
  `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (${id}, 1, '${thread}', 'group', '${title}', 'active', '${NOWTS}', '${NOWTS}');`;
const seedIdent = (ext: string, name: string | null) =>
  `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES ('zalo', 1, 'zalo_uid', '${ext}', ${name === null ? "NULL" : `'${name}'`}, '${NOWTS}', '${NOWTS}');`;
/** Zalo `pos`/`len` are UTF-16 offsets of the `@Name` token inside `content`. */
const mention = (text: string, token: string, uid: string, type = 0) => {
  const pos = text.indexOf(token);
  if (pos < 0) throw new Error(`token ${token} not in text`);
  return { uid, pos, len: token.length, type };
};
async function connectedPush(mock: Mock, f: () => void): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    try {
      f();
      return;
    } catch (e) {
      if (Date.now() - t0 > 8000) throw e;
      await sleep(50);
    }
  }
}
const mentionRows = (dbPath: string, pmid: string) =>
  readDb<any>(
    dbPath,
    `SELECT mm.identity_id AS identityId, mm.external_id AS externalId, mm.display_text AS displayText, mm.start_utf16 AS pos, mm.length_utf16 AS len
       FROM message_mentions mm JOIN messages m ON m.id = mm.message_id WHERE m.provider_message_id = '${pmid}' ORDER BY mm.start_utf16`,
  );
const deltaOf = (w: ZaloWorker, pmid: string) =>
  w.lines.find((e) => e.event === "conversation-message-delta" && e.data?.message?.providerMessageId === pmid)?.data?.message;
const TEXT = "Chào @Bob và @All và @Ghost ok";
const GROUP = "g_rs442";

describe("RS #442 Zalo: mentions ingest (WS + cloud history)", () => {
  test("(1) WS cmd 521 groupMsgs: user + @All(type=1) + uid lạ -> message_mentions + delta.mentions", async () => {
    const dir = caseDir("m1");
    const dbPath = seedDb(dir, seedGroup(11, GROUP, "Nhom 442") + seedIdent("u_bob", "Bob Tran"));
    const mock = startMock(() => encodeZaloResp({ changed_profiles: {}, unchanged_profiles: {} }));
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const ments = [mention(TEXT, "@Bob", "u_bob"), mention(TEXT, "@All", "-1", 1), mention(TEXT, "@Ghost", "u_ghost")];
      await connectedPush(mock, () =>
        mock.pushGroup(521, [
          { msgId: "mm_ws1", cliMsgId: "c_mm_ws1", uidFrom: "88003", idTo: GROUP, dName: "Sender", ts: String(T1), msgType: "webchat", content: TEXT, mentions: ments },
        ]),
      );
      await waitUntil(() => mentionRows(dbPath, "mm_ws1").length >= 3, 8000);
      const rows = mentionRows(dbPath, "mm_ws1");
      const idBob = readDb<any>(dbPath, "SELECT id FROM channel_identities WHERE external_id='u_bob'")[0].id;
      expect(rows).toEqual([
        { identityId: idBob, externalId: "u_bob", displayText: "@Bob", pos: ments[0]!.pos, len: 4 },
        { identityId: null, externalId: null, displayText: "@All", pos: ments[1]!.pos, len: 4 },
        { identityId: null, externalId: "u_ghost", displayText: "@Ghost", pos: ments[2]!.pos, len: 6 },
      ]);
      await waitUntil(() => deltaOf(w, "mm_ws1") !== undefined, 5000);
      const delta = deltaOf(w, "mm_ws1");
      expect(Array.isArray(delta.mentions)).toBe(true);
      expect(delta.mentions).toHaveLength(3);
      expect(delta.mentions[0]).toMatchObject({ pos: ments[0]!.pos, len: 4, identityId: idBob, externalId: "u_bob", targetIdentityId: idBob, targetExternalId: "u_bob", isAll: false });
      expect(delta.mentions[1]).toMatchObject({ pos: ments[1]!.pos, len: 4, identityId: null, externalId: null, displayName: "@All", isAll: true });
      expect(delta.mentions[2]).toMatchObject({ externalId: "u_ghost", identityId: null, isAll: false });
      // content_json keeps the raw array (legacy fallback) and re-delivering the same frame is idempotent
      const cj = JSON.parse(readDb<any>(dbPath, "SELECT content_json AS c FROM messages WHERE provider_message_id='mm_ws1'")[0].c);
      expect(JSON.stringify(cj.mentions)).toContain("u_bob");
      mock.pushGroup(521, [
        { msgId: "mm_ws1", cliMsgId: "c_mm_ws1", uidFrom: "88003", idTo: GROUP, dName: "Sender", ts: String(T1), msgType: "webchat", content: TEXT, mentions: ments },
      ]);
      await sleep(400);
      expect(mentionRows(dbPath, "mm_ws1")).toHaveLength(3);
      // message without mentions: delta.mentions is []
      mock.pushGroup(521, [{ msgId: "mm_ws2", cliMsgId: "c_mm_ws2", uidFrom: "88003", idTo: GROUP, dName: "Sender", ts: String(T1 + 1000), msgType: "webchat", content: "khong tag ai" }]);
      await waitUntil(() => deltaOf(w, "mm_ws2") !== undefined, 5000);
      expect(deltaOf(w, "mm_ws2").mentions).toEqual([]);
      expect(mentionRows(dbPath, "mm_ws2")).toHaveLength(0);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 60_000);

  test("(2) cloud group history (/api/cm/getrecentv2): ghi message_mentions, sync lại idempotent", async () => {
    const dir = caseDir("m2");
    const dbPath = seedDb(dir, seedGroup(21, "g8801", "Nhom Cloud") + seedIdent("u_bob", "Bob Tran"));
    const cmText = "Alo @Bob ơi @All xem nhé";
    const cm = ments(cmText);
    function ments(t: string) {
      return [mention(t, "@Bob", "u_bob"), mention(t, "@All", "-1", 1)];
    }
    const mock = startMock(
      () => encodeZaloResp({ changed_profiles: {}, unchanged_profiles: {} }),
      [],
      (url) => {
        if (url.pathname !== "/api/cm/getrecentv2" && url.pathname !== "/api/cm/getoldv2") return undefined;
        return zaloResp({
          groupMsgs: [{ msgId: "cm_h1", cliMsgId: "c_cm_h1", uidFrom: "99001", dName: "TV", idTo: "8801", ts: String(T1), msgType: "webchat", content: cmText, mentions: cm }],
          hasMore: false,
          lastMsgId: "",
          isOld: false,
        });
      },
    );
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const idBob = readDb<any>(dbPath, "SELECT id FROM channel_identities WHERE external_id='u_bob'")[0].id;
      const r1 = await w.rpc("zalo.sync_group_history", { conversationId: 21 });
      expect(r1.err).toBeUndefined();
      expect(r1.ok.added).toBe(1);
      expect(mentionRows(dbPath, "cm_h1")).toEqual([
        { identityId: idBob, externalId: "u_bob", displayText: "@Bob", pos: cm[0]!.pos, len: 4 },
        { identityId: null, externalId: null, displayText: "@All", pos: cm[1]!.pos, len: 4 },
      ]);
      const r2 = await w.rpc("zalo.sync_group_history", { conversationId: 21 });
      expect(r2.err).toBeUndefined();
      expect(r2.ok.added).toBe(0);
      expect(mentionRows(dbPath, "cm_h1")).toHaveLength(2);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 60_000);
});

describe("RS #442 Zalo: conversationNetwork.enrichZaloMember", () => {
  const OP = "conversationNetwork.enrichZaloMember";
  const NEW_UID = "7001002003";
  const AV = "https://s120-ava-talk.zadn.vn/member-7001002003.jpg";
  const directConv = (id: number, uid: string) =>
    `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (${id}, 1, '${uid}', 'direct', NULL, 'active', '${NOWTS}', '${NOWTS}');`;

  test("(3a) infer account từ conversationId, upsert identity, phát profile; gọi lại => updated=false, không event", async () => {
    const dir = caseDir("e1");
    const dbPath = seedDb(dir, seedGroup(31, "g_enrich", "Nhom E") + directConv(32, NEW_UID));
    const mock = startMock(() => profileResp(NEW_UID, { displayName: "Thanh Vien Moi", fullAvt: AV, phoneNumber: "84901234567" }));
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const r = await w.rpc(OP, { conversationId: 31, externalId: NEW_UID });
      expect(r.err).toBeUndefined();
      const row = readDb<any>(dbPath, `SELECT id, display_name, avatar_url, profile_synced_at FROM channel_identities WHERE external_id='${NEW_UID}'`)[0];
      expect(row.display_name).toBe("Thanh Vien Moi");
      expect(row.avatar_url).toBe(AV);
      expect(row.profile_synced_at).toBeTruthy();
      expect(r.ok).toEqual({ identityId: row.id, externalId: NEW_UID, displayName: "Thanh Vien Moi", avatarUrl: AV, phone: "84901234567", updated: true });
      expect(mock.profileCalls[0].friend_pversion_map).toEqual([`${NEW_UID}_0`]);
      await waitUntil(() => w.profileEvents().length >= 1, 4000);
      expect(w.profileEvents()[0]).toEqual({
        event: "conversation-invalidated",
        data: { conversationId: 31, leadId: null, channel: "zalo", reason: "profile", messageId: null, channelAccountId: 1 },
      });
      const evBefore = w.profileEvents().length;
      const r2 = await w.rpc(OP, { conversationId: 31, externalId: NEW_UID });
      expect(r2.ok).toEqual({ identityId: row.id, externalId: NEW_UID, displayName: "Thanh Vien Moi", avatarUrl: AV, phone: "84901234567", updated: false });
      await sleep(300);
      expect(w.profileEvents().length).toBe(evBefore);
      expect(readDb<any>(dbPath, `SELECT COUNT(*) c FROM channel_identities WHERE external_id='${NEW_UID}'`)[0].c).toBe(1);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);

  test("(3b) không có account/conversation: dùng tài khoản Zalo đang connected; channelAccountId tường minh; không có hội thoại direct => conversationId null", async () => {
    const dir = caseDir("e2");
    const dbPath = seedDb(dir, seedIdent(NEW_UID, null));
    const mock = startMock(() => profileResp(NEW_UID, { zaloName: "Ten Zalo", avatar: AV }));
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const r = await w.rpc(OP, { externalId: NEW_UID });
      expect(r.err).toBeUndefined();
      expect(r.ok).toMatchObject({ externalId: NEW_UID, displayName: "Ten Zalo", avatarUrl: AV, phone: null, updated: true });
      expect(typeof r.ok.identityId).toBe("number");
      await waitUntil(() => w.profileEvents().length >= 1, 4000);
      expect(w.profileEvents()[0].data.conversationId).toBeNull();
      const r2 = await w.rpc(OP, { channelAccountId: 1, external_id: NEW_UID });
      expect(r2.ok).toMatchObject({ displayName: "Ten Zalo", updated: false });
      expect(readDb<any>(dbPath, `SELECT display_name FROM channel_identities WHERE external_id='${NEW_UID}'`)[0].display_name).toBe("Ten Zalo");
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);

  test("(3c) avatar không-https / URL nguy hiểm bị bỏ (SSRF), tên vẫn lưu; upstream rỗng => identity null, không event", async () => {
    const dir = caseDir("e3");
    const dbPath = seedDb(dir, directConv(41, NEW_UID));
    let mode = "http";
    const mock = startMock(() => {
      if (mode === "http") return profileResp(NEW_UID, { displayName: "Chi Ten", fullAvt: "http://s120-ava-talk.zadn.vn/a.jpg", avatar: "javascript:alert(1)", avt: "https://user@evil.example.com/x.jpg" });
      return encodeZaloResp({ changed_profiles: {}, unchanged_profiles: {} });
    });
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const r = await w.rpc(OP, { conversationId: 41, externalId: NEW_UID });
      expect(r.err).toBeUndefined();
      expect(r.ok).toMatchObject({ externalId: NEW_UID, displayName: "Chi Ten", avatarUrl: null, updated: true });
      expect(readDb<any>(dbPath, `SELECT avatar_url FROM channel_identities WHERE external_id='${NEW_UID}'`)[0].avatar_url ?? null).toBeNull();
      mode = "empty";
      const ev = w.profileEvents().length;
      const r2 = await w.rpc(OP, { conversationId: 41, externalId: "9990001" });
      expect(r2.err).toBeUndefined();
      expect(r2.ok).toEqual({ identityId: null, externalId: "9990001", displayName: null, avatarUrl: null, phone: null, updated: false });
      expect(readDb<any>(dbPath, "SELECT COUNT(*) c FROM channel_identities WHERE external_id='9990001'")[0].c).toBe(0);
      await sleep(300);
      expect(w.profileEvents().length).toBe(ev);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);

  test("(3d) externalId không hợp lệ / thiếu => invalid_request, không gọi upstream; upstream 500 => provider_failure", async () => {
    const dir = caseDir("e4");
    const dbPath = seedDb(dir, seedGroup(51, "g_bad", "Nhom Bad"));
    let fail = false;
    const mock = startMock(() => (fail ? new Response("boom", { status: 500 }) : profileResp(NEW_UID, { displayName: "X" })));
    const w = new ZaloWorker(zaloBin, dir, mock.baseUrl);
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      const bad = ["", "a'b", "x; DROP TABLE messages", "a b", "ab\"c", "a".repeat(65), "../etc"];
      for (const id of bad) {
        const r = await w.rpc(OP, { conversationId: 51, externalId: id });
        expect(r.ok).toBeUndefined();
        expect(JSON.stringify(r.err)).toContain("invalid_request");
      }
      const miss = await w.rpc(OP, { conversationId: 51 });
      expect(JSON.stringify(miss.err)).toContain("invalid_request");
      expect(mock.profileCalls).toHaveLength(0);
      expect(readDb<any>(dbPath, "SELECT COUNT(*) c FROM messages")[0].c).toBe(0);
      fail = true;
      const r = await w.rpc(OP, { conversationId: 51, externalId: NEW_UID });
      expect(r.ok).toBeUndefined();
      expect(JSON.stringify(r.err)).toMatch(/provider_failure|provider_auth/);
      expect(w.profileEvents()).toHaveLength(0);
    } finally {
      await w.close();
      mock.stop();
    }
  }, 40_000);
});
