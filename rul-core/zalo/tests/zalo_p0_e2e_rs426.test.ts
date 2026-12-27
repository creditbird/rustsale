/**
 * RS #426 (RSale 0.1.0-21) — Track 1 Real 2-End Binary E2E Test Suite.
 *
 * Exercises BOTH real compiled pure-Rul ELF64 binaries (`rsale-zalo-worker` + `rsale-rul-worker`)
 * against a genuine double-wrapped AES Zalo server (`outer {"error_code":0,"data":"<AES(inner)>"}`
 * with `inner={"error_code":0,"error_message":"Successful.","data":{...}}`) and SEPARATE loopback
 * hosts for `reaction` (#17) and `alias` (#18).
 *
 * Covers:
 *  - P0 #1: `_unwrap_zalo_resp` inner "data" unwrap + auto-backfill groups even when
 *           `zalo_sync_checkpoints` already exists (with 0 group rows in DB) + `zw diag` on 0 groups.
 *  - P0 #2: Reaction service #17 host routing (never chat/group), all 7 emojis + Unicode (`🙏` -> `/-thanks` rType=70),
 *           unreact + legacy `'self'` cleanup, populated `reactions` array in RPC response, reject system/call/no-pmid.
 *  - P0 #3 + Addition 1: Outbound `msgId` + `cliMsgId` fallback to `clientId`, zero duplicate bubble on WS echo,
 *           phone self-listen (`status='sent'`, ISO-8601 UTC, immediate delta, bottom of `timeline`),
 *           Zalo call card (`recommened.calltime`), and idempotent legacy DB self-healing on `zdb::open_db`.
 *  - Addition 2: Zalo WS receipts `delivered` (`seen=0`), combined `seen` (`seen=1`, `deliveredUids=[]`, `seenUids=[peer]`),
 *           sweep advancement, late `delivered` non-downgrade, `m_s_ts=0` -> now, `msgId="0"` -> `realMsgId`,
 *           and junk receipt 0-mutation guardrails + sanitized logs (zero UID leakage).
 *  - Addition 3: `chat.sticker` metadata (`stickerId`, `cateId`, `type`, `stickerUrl`) for both object & string `content`.
 *
 * Uses ONLY temp DBs under `/tmp`; never touches real user DBs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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
const SELF_UID = "84900999888";
const PEER_UID = "84900111222";
const GROUP_ID_1 = "77001";
const GROUP_ID_2 = "77002";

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

/** Genuine Zalo double-wrapped AES response: outer {error_code:0, data: AES({error_code:0, error_message, data: payload})}. */
function encodeDoubleWrappedZaloResp(payload: unknown): Response {
  const inner = JSON.stringify({
    error_code: 0,
    error_message: "Successful.",
    data: payload,
  });
  return Response.json({
    error_code: 0,
    error_message: "Successful.",
    data: aesCbcEncrypt(SECRET_KEY_RAW, inner),
  });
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

function decodeFrame(buf: Buffer): { cmd: number; json: any } {
  let json: any = {};
  try {
    json = JSON.parse(buf.subarray(4).toString("utf8"));
  } catch {}
  return { cmd: buf[1]! | (buf[2]! << 8), json };
}

function encryptedWsPayload(type: number, key: Buffer, obj: unknown): { encrypt: number; data: string } {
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
  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 15000): Promise<{ reply: any; events: any[] }> {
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

let buildDir = "";
let zaloBin = "";
let rulBin = "";

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), "rs426-e2e-build-"));
  const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS426_ZALO_WORKER_BIN;
  if (preZalo && existsSync(preZalo)) {
    zaloBin = preZalo;
  } else {
    const b1 = Bun.spawnSync({ cmd: ["bash", ZALO_BUILD_SCRIPT, join(buildDir, "zalo")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (b1.exitCode !== 0) throw new Error(`zalo build failed: ${b1.stdout.toString()}\n${b1.stderr.toString()}`);
    zaloBin = join(buildDir, "zalo", "rsale-zalo-worker");
  }
  const preRul = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN || process.env.RS426_RUL_WORKER_BIN;
  if (preRul && existsSync(preRul)) {
    rulBin = preRul;
  } else {
    const b2 = Bun.spawnSync({ cmd: ["bash", RUL_BUILD_SCRIPT, join(buildDir, "worker")], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    if (b2.exitCode !== 0) throw new Error(`worker build failed: ${b2.stdout.toString()}\n${b2.stderr.toString()}`);
    rulBin = join(buildDir, "worker", "rsale-rul-worker");
  }
  expect(existsSync(zaloBin)).toBe(true);
  expect(existsSync(rulBin)).toBe(true);
}, 180_000);

afterAll(() => {
  if (buildDir && existsSync(buildDir)) rmSync(buildDir, { recursive: true, force: true });
});

async function decodeRequestParams(req: Request, url: URL): Promise<any> {
  const b64 =
    url.searchParams.get("params") ??
    (req.method === "POST" ? new URLSearchParams(await req.text()).get("params") : null);
  if (!b64) return null;
  try {
    return JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, b64));
  } catch {
    return null;
  }
}

describe("RS #426 Track 1 — Real 2-End Binary E2E (Double-Wrapped AES Zalo)", () => {
  test("1. Full E2E: double-wrapped AES, auto-backfill with old checkpoints, service #17 reactions (7 emojis), outbound dedup + phone self-listen, call/sticker, WS receipts & sweep, 2-end rsale-rul-worker readback", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rs426-e2e-full-"));
    chmodSync(dataDir, 0o700);
    const dbPath = join(dataDir, "rustsale.db");

    // Seed temp DB: connected Zalo account + session + PRE-EXISTING sync checkpoints + 0 groups!
    const db = new Database(dbPath);
    applySchema(db);
    const nowIso = "2026-12-17T10:00:00.000Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'imei_rs426', 'Shop RS426', 1, 'connected', '{}', '${nowIso}', '${nowIso}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('imei_rs426', 'Mozilla/5.0', '[{"name":"zpw_sek","value":"tok_426","domain":".zalo.me","path":"/"}]', 'vi', 'Shop RS426', '', 'valid', '${SELF_UID}', 1);
      CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES
        (1, 'user_msg', '500001', '${nowIso}'),
        (1, 'group_msg', '500002', '${nowIso}'),
        (1, 'user_react', '500003', '${nowIso}'),
        (1, 'group_react', '500004', '${nowIso}');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
      VALUES (10, 1, '${PEER_UID}', 'direct', 'Khach A', 'active', '2026-12-17T15:00:00.000Z', '${nowIso}', '${nowIso}');
      INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
      VALUES (100, 'zalo', 1, 'zalo_uid', '${PEER_UID}', 'Khach A', '${nowIso}', '${nowIso}');
      INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
      VALUES (10, 100, 'member', '${nowIso}');
      INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id, provider_client_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
      VALUES
        (101, 10, 100, 'inbound', '800101', '700101', 'text', 'Tin cu tu khach', '{}', '2026-12-17T15:00:00.000Z', '${nowIso}', 'received'),
        (102, 10, NULL, 'system', '800102', '700102', 'system', 'Da tao nhom', '{}', '2026-12-17T15:00:01.000Z', '${nowIso}', 'received'),
        (103, 10, 100, 'inbound', NULL, NULL, 'text', 'Khong co pmid', '{}', '2026-12-17T15:00:02.000Z', '${nowIso}', 'received');
    `);
    db.close();
    chmodSync(dbPath, 0o600);

    const cipherKey = randomBytes(32);
    let activeWs: any = null;
    const mainCalls: Array<{ path: string; params: any }> = [];
    const reactionCalls: Array<{ path: string; params: any; parsedMsg: any }> = [];
    const aliasCalls: Array<{ path: string; params: any }> = [];

    // Separate server for service #17 (reaction)
    const reactionServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const params = await decodeRequestParams(req, url);
        let parsedMsg: any = null;
        try {
          parsedMsg = JSON.parse(params?.react_list?.[0]?.message ?? "null");
        } catch {}
        reactionCalls.push({ path: url.pathname, params, parsedMsg });
        return encodeDoubleWrappedZaloResp({ msgIds: [999001] });
      },
    });

    // Separate server for service #18 (alias)
    const aliasServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const params = await decodeRequestParams(req, url);
        aliasCalls.push({ path: url.pathname, params });
        return encodeDoubleWrappedZaloResp({ items: [] });
      },
    });

    // WS server
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open(ws) {
          activeWs = ws;
          ws.send(encodeFrame(1, 1, { key: cipherKey.toString("base64") }));
        },
        message(ws, raw) {
          const f = decodeFrame(Buffer.from(raw as Uint8Array));
          if (f.cmd === 510) {
            ws.send(encodeFrame(510, 1, encryptedWsPayload(0, cipherKey, { data: { msgs: [] } })));
          } else if (f.cmd === 511) {
            ws.send(encodeFrame(511, 1, encryptedWsPayload(0, cipherKey, { data: { groupMsgs: [] } })));
          } else if (f.cmd === 610) {
            ws.send(encodeFrame(610, 1, encryptedWsPayload(0, cipherKey, { data: { reacts: [] } })));
          } else if (f.cmd === 611) {
            ws.send(encodeFrame(611, 1, encryptedWsPayload(0, cipherKey, { data: { reactGroups: [] } })));
          }
        },
        close() {
          activeWs = null;
        },
      },
    });

    // Main Zalo API server (all encrypted endpoints return TRUE double-wrapped JSON!)
    const mainServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${mainServer.port}`;
        const reactBase = `http://127.0.0.1:${reactionServer.port}`;
        const aliasBase = `http://127.0.0.1:${aliasServer.port}`;

        if (url.pathname === "/api/login/getLoginInfo") {
          const zcid = url.searchParams.get("zcid")!;
          const zcidExt = url.searchParams.get("zcid_ext")!;
          const k = deriveZcidKey(zcid, zcidExt);
          const inner = JSON.stringify({
            error_code: 0,
            error_message: "Successful.",
            data: {
              uid: SELF_UID,
              zpw_enk: SECRET_KEY_B64,
              zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws`],
              zpw_service_map_v3: {
                chat: [base],
                group: [base],
                friend: [base],
                profile: [base],
                sticker: [base],
                file: [base],
                group_cloud_message: [base],
                reaction: [reactBase],
                alias: [aliasBase],
              },
            },
          });
          return Response.json({ error_code: 0, data: aesCbcEncrypt(k, inner) });
        }
        if (url.pathname === "/api/login/getServerInfo") {
          return Response.json({ error_code: 0, data: { setttings: { features: {} } } });
        }

        // Reaction MUST NEVER hit chat/group host!
        if (url.pathname.includes("/reaction")) {
          mainCalls.push({ path: url.pathname, params: "WRONG_HOST" });
          return new Response("WRONG_HOST_FOR_REACTION", { status: 500 });
        }

        const params = await decodeRequestParams(req, url);
        mainCalls.push({ path: url.pathname, params });

        if (url.pathname === "/api/group/getlg/v4") {
          return encodeDoubleWrappedZaloResp({
            gridVerMap: { [GROUP_ID_1]: "1", [GROUP_ID_2]: "2" },
          });
        }
        if (url.pathname === "/api/group/getmg-v2") {
          return encodeDoubleWrappedZaloResp({
            gridInfoMap: {
              [GROUP_ID_1]: {
                groupId: GROUP_ID_1,
                name: "Nhom Sales VIP",
                fullAvt: "https://ava.zalo.test/g1.jpg",
              },
              [GROUP_ID_2]: {
                groupId: GROUP_ID_2,
                name: "Nhom Ky Thuat",
                avt: "https://ava.zalo.test/g2.jpg",
              },
            },
          });
        }
        if (url.pathname === "/api/cm/getrecentv2" || url.pathname === "/api/cm/getoldv2") {
          const gid = String(params?.groupId ?? params?.grid ?? "");
          if (gid === GROUP_ID_1) {
            return encodeDoubleWrappedZaloResp({
              hasMore: false,
              lastMsgId: "600001",
              groupMsgs: [
                {
                  msgId: "610001",
                  cliMsgId: "6100010",
                  uidFrom: PEER_UID,
                  idTo: GROUP_ID_1,
                  dName: "Khach A",
                  msgType: "webchat",
                  ts: 1797520000000,
                  content: "Chao ca nhom VIP",
                },
                {
                  msgId: "610002",
                  cliMsgId: "6100020",
                  uidFrom: SELF_UID,
                  idTo: GROUP_ID_1,
                  dName: "Shop RS426",
                  msgType: "webchat",
                  ts: 1797520060000,
                  content: "Shop da nhan thong tin nhom",
                },
              ],
            });
          }
          return encodeDoubleWrappedZaloResp({ hasMore: false, lastMsgId: "", groupMsgs: [] });
        }
        if (url.pathname === "/api/social/friend/getfriends") {
          return encodeDoubleWrappedZaloResp([
            { userId: PEER_UID, displayName: "Khach A", avatar: "https://ava.zalo.test/p1.jpg" },
            { userId: "84900333444", displayName: "Khach B", avatar: "https://ava.zalo.test/p2.jpg" },
          ]);
        }
        if (url.pathname === "/api/message/sms" || url.pathname === "/api/group/sendmsg") {
          // Deliberately omit cliMsgId to prove P0 #3.1 fallback to clientId!
          return encodeDoubleWrappedZaloResp({ msgId: "900100" });
        }
        if (url.pathname === "/api/message/sticker/sticker_detail") {
          return encodeDoubleWrappedZaloResp({
            id: Number(params?.sid ?? 44102),
            catId: 89,
            type: 2,
            stickerUrl: "https://stk.zalo.test/44102.webp",
          });
        }
        return encodeDoubleWrappedZaloResp({});
      },
    });

    const worker = new ZaloWorker(zaloBin, ["--stdio", "--data-dir", dataDir], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${mainServer.port}`,
      RS_ZALO_BACKFILL_GAP_MS: "60",
    });

    try {
      // Wait for WS connect + full auto-backfill (groups -> group info -> group history -> friends)
      await waitUntil(() => activeWs !== null, 10000, "ws connected");
      await waitUntil(
        () =>
          mainCalls.some((c) => c.path === "/api/group/getlg/v4") &&
          mainCalls.some((c) => c.path === "/api/group/getmg-v2") &&
          mainCalls.some((c) => c.path === "/api/cm/getrecentv2") &&
          mainCalls.some((c) => c.path === "/api/social/friend/getfriends"),
        15000,
        "auto-backfill all 4 phases",
      );
      await sleep(200);

      // ---- Verify P0 #1: Backfilled groups + group history + ISO timestamps ----
      const rdb = new Database(dbPath);
      const grpRows = rdb
        .query("SELECT id, external_thread_id, title, avatar_url FROM channel_conversations WHERE kind='group' ORDER BY external_thread_id")
        .all() as any[];
      expect(grpRows.length).toBe(2);
      expect(grpRows[0]).toMatchObject({ external_thread_id: GROUP_ID_1, title: "Nhom Sales VIP", avatar_url: "https://ava.zalo.test/g1.jpg" });
      expect(grpRows[1]).toMatchObject({ external_thread_id: GROUP_ID_2, title: "Nhom Ky Thuat", avatar_url: "https://ava.zalo.test/g2.jpg" });

      const g1ConvId = grpRows[0].id as number;
      const g1Msgs = rdb
        .query("SELECT id, direction, provider_message_id, provider_timestamp, sent_at, status, text_content FROM messages WHERE conversation_id=?1 ORDER BY id")
        .all(g1ConvId) as any[];
      expect(g1Msgs.length).toBe(2);
      expect(g1Msgs[0]).toMatchObject({ direction: "inbound", provider_message_id: "610001", status: "received", text_content: "Chao ca nhom VIP" });
      expect(g1Msgs[0].provider_timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(g1Msgs[1]).toMatchObject({ direction: "outbound", provider_message_id: "610002", status: "sent" });
      expect(g1Msgs[1].sent_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      // ---- Verify P0 #2: All 7 emoji reactions on service #17 (direct + group) + unreact + rejections ----
      const emojiCases: Array<{ input: string; expectIcon: string; expectType: number }> = [
        { input: "👍", expectIcon: "/-strong", expectType: 3 },
        { input: "❤️", expectIcon: "/-heart", expectType: 5 },
        { input: "😂", expectIcon: ":>", expectType: 0 },
        { input: "😮", expectIcon: ":o", expectType: 32 },
        { input: "😢", expectIcon: ":-((", expectType: 2 },
        { input: "😡", expectIcon: ":-h", expectType: 20 },
        { input: "🙏", expectIcon: "/-thanks", expectType: 70 },
      ];
      for (const tc of emojiCases) {
        reactionCalls.length = 0;
        const res = await worker.rpc("conversationNetwork.setReaction", {
          clientMutationId: `mut-${tc.expectType}`,
          messageId: 101,
          reaction: tc.input,
          active: true,
        });
        expect(res.reply.err).toBeUndefined();
        expect(res.reply.ok.status).toBe("succeeded");
        expect(reactionCalls.length).toBe(1);
        expect(reactionCalls[0]!.path).toBe("/api/message/reaction");
        expect(reactionCalls[0]!.params.toid).toBe(PEER_UID);
        expect(reactionCalls[0]!.parsedMsg).toMatchObject({
          rIcon: tc.expectIcon,
          rType: tc.expectType,
          source: 6,
          rMsg: [{ gMsgID: 800101, cMsgID: 700101, msgType: 1 }],
        });
        expect(Array.isArray(res.reply.ok.reactions)).toBe(true);
        const found = res.reply.ok.reactions.find((r: any) => r.reactionIcon === tc.input);
        expect(found).toBeDefined();
        expect(found.count).toBe(1);
        expect(found.includesMe).toBe(true);
        expect(found.actors?.[0]?.externalId).toBe(SELF_UID);
      }
      // Verify reaction on group message hits /api/group/reaction on host #17 with grid + imei!
      reactionCalls.length = 0;
      const gReact = await worker.rpc("conversationNetwork.setReaction", {
        clientMutationId: "mut-grp-pray",
        messageId: g1Msgs[0].id,
        reaction: "🙏",
        active: true,
      });
      expect(gReact.reply.err).toBeUndefined();
      expect(reactionCalls.length).toBe(1);
      expect(reactionCalls[0]!.path).toBe("/api/group/reaction");
      expect(reactionCalls[0]!.params.grid).toBe(GROUP_ID_1);
      expect(reactionCalls[0]!.params.imei).toBe("imei_rs426");
      expect(reactionCalls[0]!.parsedMsg).toMatchObject({ rIcon: "/-thanks", rType: 70 });
      expect(gReact.reply.ok.reactions.length).toBe(1);
      expect(gReact.reply.ok.reactions[0]).toMatchObject({ reactionIcon: "🙏", count: 1, includesMe: true });

      // Assert main chat/group server NEVER received any /reaction call!
      expect(mainCalls.filter((c) => c.path.includes("/reaction")).length).toBe(0);

      // Seed legacy 'self' row, then unreact '👍' and verify both SELF_UID and legacy 'self' are removed
      rdb.exec(`INSERT OR REPLACE INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) VALUES (101, 'self', '👍', 1, '${nowIso}', NULL)`);
      const unreact = await worker.rpc("conversationNetwork.setReaction", {
        clientMutationId: "mut-unreact",
        messageId: 101,
        reaction: "👍",
        active: false,
      });
      expect(unreact.reply.err).toBeUndefined();
      expect(unreact.reply.ok.requestedActive).toBe(false);
      expect(unreact.reply.ok.reactions.some((r: any) => r.reactionIcon === "👍")).toBe(false);
      expect(unreact.reply.ok.reactions.length).toBe(6);
      const activeThumb = rdb.query("SELECT COUNT(*) c FROM message_reactions WHERE message_id=101 AND reaction='👍' AND removed_at IS NULL").get() as any;
      expect(activeThumb.c).toBe(0);

      // Rejections: system message (102) and message without provider_message_id (103)
      const rejSys = await worker.rpc("conversationNetwork.setReaction", { messageId: 102, reaction: "👍", active: true });
      expect(rejSys.reply.err?.code).toBe(-315);
      const rejNoPmid = await worker.rpc("conversationNetwork.setReaction", { messageId: 103, reaction: "👍", active: true });
      expect(rejNoPmid.reply.err?.code).toBe(-315);

      // ---- Verify P0 #3: Outbound sendMessage (fallback cliMsgId = clientId) + zero dup bubble on WS echo ----
      const sendRes = await worker.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        text: "Gui tu desktop RS426",
      });
      expect(sendRes.reply.err).toBeUndefined();
      const sentLocalId = sendRes.reply.ok.id as number;
      const sendCall = mainCalls.find((c) => c.path === "/api/message/sms");
      expect(sendCall?.params?.clientId).toBeGreaterThan(1_000_000_000_000);
      const expectedCliId = String(sendCall!.params.clientId);

      const sentRowBefore = rdb
        .query("SELECT id, provider_message_id, provider_client_message_id, provider_timestamp, sent_at, status FROM messages WHERE id=?1")
        .get(sentLocalId) as any;
      expect(sentRowBefore.provider_message_id).toBe("900100");
      expect(sentRowBefore.provider_client_message_id).toBe(expectedCliId);
      expect(sentRowBefore.provider_timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(sentRowBefore.sent_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(sentRowBefore.status).toBe("sent");

      // Push WS self-listen echo with numeric ms ts -> MUST merge into existing row (ZERO duplicate bubble!)
      const echoMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          501,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              msgs: [
                {
                  msgId: "900100",
                  cliMsgId: expectedCliId,
                  uidFrom: "0",
                  idTo: PEER_UID,
                  dName: "Shop RS426",
                  msgType: "webchat",
                  ts: "1797523314823",
                  content: "Gui tu desktop RS426",
                },
              ],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(echoMark).some((l) => l.event === "conversation-message-delta" && l.data?.message?.providerMessageId === "900100"),
        5000,
        "echo delta",
      );
      const echoRows = rdb
        .query("SELECT id, provider_message_id, provider_client_message_id, provider_timestamp, sent_at, status FROM messages WHERE conversation_id=10 AND text_content='Gui tu desktop RS426'")
        .all() as any[];
      expect(echoRows.length).toBe(1);
      expect(echoRows[0].id).toBe(sentLocalId);
      expect(echoRows[0].provider_timestamp).toBe("2026-12-17T16:01:54.823Z");
      expect(echoRows[0].sent_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(echoRows[0].status).toBe("sent");

      // ---- Verify Addition 1.2: Phone self-listen WS -> status='sent', ISO-8601 UTC, delta emitted immediately ----
      const phoneMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          501,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              msgs: [
                {
                  msgId: "900200",
                  cliMsgId: "9002001",
                  uidFrom: "0",
                  idTo: PEER_UID,
                  dName: "Shop RS426",
                  msgType: "webchat",
                  ts: "1797523500000",
                  content: "Gui tu dien thoai",
                },
              ],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(phoneMark).some((l) => l.event === "conversation-message-delta" && l.data?.message?.providerMessageId === "900200"),
        5000,
        "phone self-listen delta",
      );
      const phoneDelta = worker.lines.slice(phoneMark).find((l) => l.event === "conversation-message-delta" && l.data?.message?.providerMessageId === "900200");
      expect(phoneDelta.data.message.direction).toBe("outbound");
      expect(phoneDelta.data.message.status).toBe("sent");

      const phoneRow = rdb
        .query("SELECT id, direction, status, provider_timestamp, sent_at FROM messages WHERE provider_message_id='900200'")
        .get() as any;
      expect(phoneRow).toMatchObject({
        direction: "outbound",
        status: "sent",
        provider_timestamp: "2026-12-17T16:05:00.000Z",
        sent_at: "2026-12-17T16:05:00.000Z",
      });
      const conv10Lma = (rdb.query("SELECT last_message_at FROM channel_conversations WHERE id=10").get() as any).last_message_at;
      expect(conv10Lma).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      // ---- Verify P0 #3.2 & Addition 3: Call card + Sticker (object AND string content) ----
      const mediaMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          501,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              msgs: [
                {
                  msgId: "900300",
                  cliMsgId: "9003001",
                  uidFrom: PEER_UID,
                  idTo: SELF_UID,
                  dName: "Khach A",
                  msgType: "chat.recommended",
                  ts: "1797523505000",
                  content: {
                    action: "recommened.calltime",
                    title: "Cuoc goi thoai",
                    params: JSON.stringify({ duration: 125, isVideo: false }),
                  },
                },
                {
                  msgId: "900301",
                  cliMsgId: "9003011",
                  uidFrom: PEER_UID,
                  idTo: SELF_UID,
                  dName: "Khach A",
                  msgType: "chat.sticker",
                  ts: "1797523506000",
                  content: { id: 44101, catId: 88, type: 1, stickerUrl: "https://stk.zalo.test/44101.webp" },
                },
                {
                  msgId: "900302",
                  cliMsgId: "9003021",
                  uidFrom: PEER_UID,
                  idTo: SELF_UID,
                  dName: "Khach A",
                  msgType: "chat.sticker",
                  ts: "1797523507000",
                  content: JSON.stringify({ id: 44102, catId: 89, type: 2 }),
                },
              ],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(mediaMark).some((l) => l.event === "conversation-message-delta" && l.data?.message?.providerMessageId === "900302"),
        5000,
        "call + sticker deltas",
      );

      const callRow = rdb.query("SELECT id, content_type, content_json FROM messages WHERE provider_message_id='900300'").get() as any;
      expect(callRow.content_type).toBe("call");
      const callCj = JSON.parse(callRow.content_json);
      expect(callCj.action).toBe("recommened.calltime");
      expect(callCj.title).toBe("Cuoc goi thoai");
      expect(callCj.params).toContain("125");
      // Reaction on call message MUST be rejected (-315)!
      const rejCall = await worker.rpc("conversationNetwork.setReaction", { messageId: callRow.id, reaction: "👍", active: true });
      expect(rejCall.reply.err?.code).toBe(-315);

      const stkObjRow = rdb.query("SELECT content_type, text_content, content_json FROM messages WHERE provider_message_id='900301'").get() as any;
      expect(stkObjRow.content_type).toBe("sticker");
      expect(JSON.parse(stkObjRow.content_json)).toMatchObject({
        stickerId: 44101,
        cateId: 88,
        type: 1,
        stickerUrl: "https://stk.zalo.test/44101.webp",
      });

      const stkStrRow = rdb.query("SELECT content_type, text_content, content_json FROM messages WHERE provider_message_id='900302'").get() as any;
      expect(stkStrRow.content_type).toBe("sticker");
      expect(stkStrRow.text_content).toBeNull();
      expect(JSON.parse(stkStrRow.content_json)).toMatchObject({
        stickerId: 44102,
        cateId: 89,
        type: 2,
      });

      // Verify stickerDetail also works with double-wrapped AES!
      const stkDet = await worker.rpc("conversationNetwork.stickerDetail", { conversationId: 10, stickerId: 44102 });
      expect(stkDet.reply.err).toBeUndefined();
      expect(stkDet.reply.ok).toMatchObject({ stickerId: 44102, cateId: 89, stickerType: 2, url: "https://stk.zalo.test/44102.webp" });

      // ---- Verify Addition 2: WS Receipts (junk guardrails -> delivered -> seen sweep -> late delivered non-downgrade) ----
      // 1) Junk receipts: {}, msgId="0" without realMsgId, missing threadId -> 0 DB mutation!
      activeWs.send(
        encodeFrame(
          502,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              delivereds: [
                {},
                { msgId: "0", seen: 1, deliveredUids: [PEER_UID], seenUids: [PEER_UID] },
                { msgId: "900200", seen: 1, deliveredUids: [], seenUids: [] },
              ],
              seens: [{}, { idTo: PEER_UID, msgId: "0" }, { idTo: "", msgId: "900200" }],
            },
          }),
        ),
      );
      await sleep(250);
      expect((rdb.query("SELECT COUNT(*) c FROM message_receipts").get() as any).c).toBe(0);
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(sentLocalId) as any).status).toBe("sent");
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(phoneRow.id) as any).status).toBe("sent");
      // R-06: warning logged without leaking PEER_UID or SELF_UID!
      expect(worker.stderr).toContain("invalid receipt skipped");
      expect(worker.stderr).not.toContain(PEER_UID);
      expect(worker.stderr).not.toContain(SELF_UID);

      // 2) WS delivered (seen=0, msgId="0" -> realMsgId="900100") -> advances 900100 to delivered, NOT 900200!
      const delMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          502,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              delivereds: [
                {
                  msgId: "0",
                  realMsgId: "900100",
                  seen: 0,
                  deliveredUids: [PEER_UID],
                  seenUids: [],
                  m_s_ts: 1797523510000,
                },
              ],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(delMark).some((l) => l.event === "conversation-invalidated" && l.data?.reason === "receipt"),
        5000,
        "delivered receipt event",
      );
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(sentLocalId) as any).status).toBe("delivered");
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(phoneRow.id) as any).status).toBe("sent");
      const delRcpt = rdb
        .query("SELECT receipt_type, occurred_at FROM message_receipts WHERE message_id=?1 AND recipient_external_id=?2 AND receipt_type='delivered'")
        .get(sentLocalId, PEER_UID) as any;
      expect(delRcpt).toEqual({ receipt_type: "delivered", occurred_at: "2026-12-17T16:05:10.000Z" });

      // 3) WS combined seen (seen=1, deliveredUids=[], seenUids=[PEER_UID], m_s_ts=0) -> sweep BOTH outbound rows to 'read'!
      const seenMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          502,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              seens: [],
              delivereds: [
                {
                  msgId: "900200",
                  seen: 1,
                  deliveredUids: [],
                  seenUids: [PEER_UID],
                  m_s_ts: 0,
                },
              ],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(seenMark).some((l) => l.event === "conversation-invalidated" && l.data?.reason === "receipt"),
        5000,
        "seen sweep receipt event",
      );
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(sentLocalId) as any).status).toBe("read");
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(phoneRow.id) as any).status).toBe("read");
      const readRcpt = rdb
        .query("SELECT receipt_type, occurred_at FROM message_receipts WHERE message_id=?1 AND receipt_type='read'")
        .get(phoneRow.id) as any;
      expect(readRcpt.receipt_type).toBe("read");
      expect(readRcpt.occurred_at).toMatch(/^20\d{2}-\d{2}-\d{2}T/);

      // 4) Late delivered MUST NOT downgrade 'read' -> 'delivered'
      activeWs.send(
        encodeFrame(
          502,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              delivereds: [
                { msgId: "900200", seen: 0, deliveredUids: [PEER_UID], seenUids: [], m_s_ts: 1797523515000 },
              ],
            },
          }),
        ),
      );
      await sleep(200);
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(sentLocalId) as any).status).toBe("read");
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(phoneRow.id) as any).status).toBe("read");

      // 5) Group WS receipt (cmd=522 groupSeens) advances outbound group message 610002 -> 'read'
      const grpSeenMark = worker.lines.length;
      activeWs.send(
        encodeFrame(
          522,
          0,
          encryptedWsPayload(0, cipherKey, {
            data: {
              groupSeens: [{ groupId: GROUP_ID_1, msgId: "610002", seenUids: [PEER_UID] }],
            },
          }),
        ),
      );
      await waitUntil(
        () => worker.lines.slice(grpSeenMark).some((l) => l.event === "conversation-invalidated" && l.data?.reason === "receipt" && l.data?.conversationId === g1ConvId),
        5000,
        "group seen receipt event",
      );
      expect((rdb.query("SELECT status FROM messages WHERE id=?1").get(g1Msgs[1].id) as any).status).toBe("read");

      // ---- Verify 2nd End: Real `rsale-rul-worker` inboxTop + timeline ----
      const reader = await readerFor(rulBin, dbPath);
      try {
        const inbox = await reader.top(100);
        const shown = new Set<number>();
        for (const it of inbox.items) {
          shown.add(it.conversationId);
          for (const rt of it.replyTargets ?? []) shown.add(rt.conversationId);
        }
        const g2ConvId = grpRows[1].id as number;
        expect(shown.has(10)).toBe(true);
        expect(shown.has(g1ConvId)).toBe(true);
        expect(shown.has(g2ConvId)).toBe(true);

        // Group timeline shows backfilled messages + 🙏 reaction + ISO timestamps
        const g1Tl = await reader.timeline(g1ConvId, 50);
        const g1Items = g1Tl.messages ?? g1Tl.items ?? [];
        expect(g1Items.length).toBe(2);
        expect(g1Items[0].textContent).toBe("Chao ca nhom VIP");
        expect(g1Items[0].occurredAt).toMatch(/^20\d{2}-\d{2}-\d{2}T/);
        expect(g1Items[0].reactions?.some((r: any) => r.reactionIcon === "🙏" && r.count === 1)).toBe(true);
        expect(g1Items[1].direction).toBe("outbound");
        expect(g1Items[1].status).toBe("read");

        // Direct timeline: phone self-listen & desktop outbound appear in chronological order with status='read', reactions, stickers, call!
        const dTl = await reader.timeline(10, 50);
        const dItems = dTl.messages ?? dTl.items ?? [];
        const p101 = dItems.find((m: any) => m.id === 101);
        expect(p101?.reactions?.length).toBe(6);
        const desktopMsg = dItems.find((m: any) => m.id === sentLocalId);
        const phoneMsg = dItems.find((m: any) => m.id === phoneRow.id);
        expect(desktopMsg?.status).toBe("read");
        expect(phoneMsg?.status).toBe("read");
        // Phone message (16:05:00) MUST sort AFTER desktop message (16:01:54) and old message (15:00:00)!
        const idxOld = dItems.findIndex((m: any) => m.id === 101);
        const idxDesk = dItems.findIndex((m: any) => m.id === sentLocalId);
        const idxPhone = dItems.findIndex((m: any) => m.id === phoneRow.id);
        expect(idxOld).toBeLessThan(idxDesk);
        expect(idxDesk).toBeLessThan(idxPhone);
        // Sticker messages carry stickerId + cateId through rsale-rul-worker!
        const stk2 = dItems.find((m: any) => m.providerMessageId === "900302" || m.content?.stickerId === 44102);
        expect(stk2?.contentType).toBe("sticker");
        expect(stk2?.content).toMatchObject({ stickerId: 44102, cateId: 89 });
      } finally {
        reader.rw.close();
      }
      rdb.close();
    } finally {
      await worker.close();
      mainServer.stop(true);
      reactionServer.stop(true);
      aliasServer.stop(true);
      wsServer.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("2. Legacy 0.1.0-20 DB self-healing on zdb::open_db + zw diag 4 0 when backfill gets 0 groups", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rs426-e2e-heal-"));
    chmodSync(dataDir, 0o700);
    const dbPath = join(dataDir, "rustsale.db");

    const db = new Database(dbPath);
    applySchema(db);
    const nowIso = "2026-12-17T10:00:00.000Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'imei_heal', 'Heal Shop', 1, 'connected', '{}', '${nowIso}', '${nowIso}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('imei_heal', 'Mozilla/5.0', '[{"name":"zpw_sek","value":"tok_h","domain":".zalo.me","path":"/"}]', 'vi', 'Heal Shop', '', 'valid', '${SELF_UID}', 1);
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES
        (20, 1, '${PEER_UID}', 'direct', 'Khach Heal', 'active', '1797523314823', '${nowIso}', '${nowIso}'),
        (21, 1, '84900555666', 'direct', 'Khach 20 Digits', 'active', '12345678901234567890', '${nowIso}', '${nowIso}');
      INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, sent_at, status) VALUES
        (201, 20, 'outbound', NULL, 'text', 'Tin bi trung 0.1.0-20', '{}', '2026-12-17T16:01:50.000Z', '2026-12-17T16:01:50.000Z', '2026-12-17T16:01:50.000Z', 'sent'),
        (202, 20, 'outbound', 'legacy_pm202', 'text', 'Tin bi trung 0.1.0-20', '{}', '1797523314823', '2026-12-17T16:01:55.000Z', NULL, 'received'),
        (203, 20, 'inbound', 'legacy_pm203', 'text', 'Tin den numeric ms', '{}', '1797523310000', '2026-12-17T16:01:51.000Z', NULL, 'received'),
        (204, 20, 'outbound', NULL, 'text', 'Tin bi trung 0.1.0-20', '{}', '2026-12-17T16:01:52.000Z', '2026-12-17T16:01:52.000Z', NULL, 'queued'),
        (205, 20, 'outbound', NULL, 'text', 'Tin bi trung 0.1.0-20', '{}', '2026-12-17T16:01:53.000Z', '2026-12-17T16:01:53.000Z', NULL, 'sending'),
        (206, 20, 'outbound', NULL, 'text', 'Tin bi trung 0.1.0-20', '{}', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', NULL, 'failed'),
        (207, 20, 'outbound', 'legacy_pm207_img', 'image', NULL, '{}', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', 'sent'),
        (208, 20, 'outbound', NULL, 'image', NULL, '{}', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', 'sent'),
        (209, 20, 'outbound', NULL, 'image', 'Tin bi trung 0.1.0-20', '{}', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', '2026-12-17T16:01:54.000Z', 'sent'),
        (210, 21, 'inbound', 'legacy_pm210_20d', 'text', 'Tin 20 chu so', '{}', '12345678901234567890', '2026-12-17T16:01:56.000Z', NULL, 'received');
      INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, remote_url, created_at) VALUES
        (208, 'image', 'only-img.jpg', 'image/jpeg', 'https://cdn.zalo.test/only-img.jpg', '${nowIso}'),
        (209, 'image', 'captioned-img.jpg', 'image/jpeg', 'https://cdn.zalo.test/captioned-img.jpg', '${nowIso}');
    `);
    db.close();
    chmodSync(dbPath, 0o600);

    const cipherKey = randomBytes(32);
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open(ws) {
          ws.send(encodeFrame(1, 1, { key: cipherKey.toString("base64") }));
        },
        message(ws, raw) {
          const f = decodeFrame(Buffer.from(raw as Uint8Array));
          if (f.cmd === 510) ws.send(encodeFrame(510, 1, encryptedWsPayload(0, cipherKey, { data: { msgs: [] } })));
          if (f.cmd === 511) ws.send(encodeFrame(511, 1, encryptedWsPayload(0, cipherKey, { data: { groupMsgs: [] } })));
          if (f.cmd === 610) ws.send(encodeFrame(610, 1, encryptedWsPayload(0, cipherKey, { data: { reacts: [] } })));
          if (f.cmd === 611) ws.send(encodeFrame(611, 1, encryptedWsPayload(0, cipherKey, { data: { reactGroups: [] } })));
        },
      },
    });
    let sawEmptyGroups = false;
    const httpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${httpServer.port}`;
        if (url.pathname === "/api/login/getLoginInfo") {
          const k = deriveZcidKey(url.searchParams.get("zcid")!, url.searchParams.get("zcid_ext")!);
          const inner = JSON.stringify({
            error_code: 0,
            data: {
              uid: SELF_UID,
              zpw_enk: SECRET_KEY_B64,
              zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws`],
              zpw_service_map_v3: { chat: [base], group: [base], friend: [base], profile: [base], group_cloud_message: [base], reaction: [base], alias: [base] },
            },
          });
          return Response.json({ error_code: 0, data: aesCbcEncrypt(k, inner) });
        }
        if (url.pathname === "/api/login/getServerInfo") return Response.json({ error_code: 0, data: {} });
        if (url.pathname === "/api/group/getlg/v4") {
          sawEmptyGroups = true;
          return encodeDoubleWrappedZaloResp({ gridVerMap: {} });
        }
        if (url.pathname === "/api/social/friend/getfriends") return encodeDoubleWrappedZaloResp([]);
        return encodeDoubleWrappedZaloResp({});
      },
    });

    const worker = new ZaloWorker(zaloBin, ["--stdio", "--data-dir", dataDir], {
      RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}`,
      RS_ZALO_BACKFILL_GAP_MS: "50",
    });
    let worker2: ZaloWorker | null = null;
    try {
      expect((await worker.rpc("ping")).reply.ok).toBe("pong");
      await waitUntil(() => sawEmptyGroups && worker.stderr.includes("zw diag 4 0"), 10000, "zw diag 4 0 on 0 groups");

      const rdb = new Database(dbPath, { readonly: true });
      const msgs = rdb.query("SELECT id, direction, provider_message_id, provider_timestamp, sent_at, status FROM messages ORDER BY id").all() as any[];
      // Only orphan text duplicate 201 is deleted; 202..210 (9 rows) are ALL preserved!
      expect(msgs.map((m) => m.id)).toEqual([202, 203, 204, 205, 206, 207, 208, 209, 210]);
      const byId = new Map(msgs.map((m) => [m.id, m]));
      expect(byId.get(202)).toEqual({
        id: 202,
        direction: "outbound",
        provider_message_id: "legacy_pm202",
        provider_timestamp: "2026-12-17T16:01:54.823Z",
        sent_at: "2026-12-17T16:01:54.823Z",
        status: "sent",
      });
      expect(byId.get(203)).toEqual({
        id: 203,
        direction: "inbound",
        provider_message_id: "legacy_pm203",
        provider_timestamp: "2026-12-17T16:01:50.000Z",
        sent_at: null,
        status: "received",
      });
      // Toro T1: queued / sending / failed and attachment messages are NEVER deleted or mutated
      expect(byId.get(204)).toMatchObject({ id: 204, status: "queued", sent_at: null, provider_message_id: null });
      expect(byId.get(205)).toMatchObject({ id: 205, status: "sending", sent_at: null, provider_message_id: null });
      expect(byId.get(206)).toMatchObject({ id: 206, status: "failed", sent_at: null, provider_message_id: null });
      expect(byId.get(207)).toMatchObject({ id: 207, status: "sent", provider_message_id: "legacy_pm207_img" });
      expect(byId.get(208)).toMatchObject({ id: 208, status: "sent", provider_message_id: null });
      expect(byId.get(209)).toMatchObject({ id: 209, status: "sent", provider_message_id: null });
      // Toro T4: 20-digit numeric timestamps MUST NOT become NULL
      expect(byId.get(210)).toEqual({
        id: 210,
        direction: "inbound",
        provider_message_id: "legacy_pm210_20d",
        provider_timestamp: "12345678901234567890",
        sent_at: null,
        status: "received",
      });
      const conv20Lma = (rdb.query("SELECT last_message_at FROM channel_conversations WHERE id=20").get() as any).last_message_at;
      const conv21Lma = (rdb.query("SELECT last_message_at FROM channel_conversations WHERE id=21").get() as any).last_message_at;
      expect(conv20Lma).toBe("2026-12-17T16:01:54.823Z");
      expect(conv21Lma).toBe("12345678901234567890");
      const metaRow = rdb.query("SELECT value FROM app_metadata WHERE key='rs426_zalo_heal_v1'").get() as any;
      expect(metaRow?.value).toBe("1");
      rdb.close();

      // One-time app_metadata gate check: reopening DB skips re-scanning messages
      await worker.close();
      const wdb = new Database(dbPath);
      wdb.exec(
        "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, sent_at, status) " +
          "VALUES (211, 20, 'outbound', 'legacy_pm211', 'text', 'Sentinel', '{}', '1797523399000', '2026-12-17T16:03:00.000Z', NULL, 'received');",
      );
      wdb.close();
      worker2 = new ZaloWorker(zaloBin, ["--stdio", "--data-dir", dataDir], {
        RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}`,
        RS_ZALO_BACKFILL_GAP_MS: "50",
      });
      expect((await worker2.rpc("ping")).reply.ok).toBe("pong");
      const rdb2 = new Database(dbPath, { readonly: true });
      const sentinel = rdb2.query("SELECT provider_timestamp, sent_at, status FROM messages WHERE id=211").get() as any;
      expect(sentinel).toEqual({ provider_timestamp: "1797523399000", sent_at: null, status: "received" });
      rdb2.close();
    } finally {
      await worker.close();
      if (worker2) await worker2.close();
      httpServer.stop(true);
      wsServer.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
