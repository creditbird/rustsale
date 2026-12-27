/**
 * RS #474: Zalo 1:1 catch-up (cmd 510) after RSale was closed.
 *   Real incident (0.1.0-33 log): the `user_msg` checkpoint was 14913774329712 (a LIVE push `actionId`, 14 digits) while a 510/511
 *   reply numbers its messages by `msgId` (13 digits, actionId == msgId there). The checkpoint was far beyond every msgId, so the
 *   server answered n=0 for good and the offline window never came. `lastId=null` returns the OLDEST retained page, so the old
 *   "ask again with null, stop at id <= checkpoint" fallback only re-read 50 old messages.
 *   (1) cursor: 510/511 are paged FORWARD from a msgId cursor stored as `user_msgid` / `group_msgid` (the poisoned `user_msg` row is ignored);
 *       no row -> lastId null -> the whole retained history is paged; a live 501/521 push never moves the cursor.
 *   (2) cap: at most RUSTSALE_ZALO_CATCHUP_MAX_PAGES requests per chain; the cursor stays on the last page read, the next start resumes there.
 *   (3) the cursor never goes backwards, a page that does not progress ends the chain.
 *   (4) diagnostic log `<data-dir>/logs/zalo-worker.log`: mode 0600, line format `t=<ms> ev=<stage> k=v ...`, per request / response
 *       facts (stream, counts, masked ids, more/next flags), no message text, no full ids.
 *   (5) size limit: the active file stays <= RUSTSALE_ZALO_LOG_MAX (clamped >= 4 KiB), the previous file is kept as zalo-worker.log.1.
 *
 * Runs on the real Rul binary (`scripts/v4/build-rul-zalo-worker.sh`) against a loopback mock Zalo and a throwaway DB under /tmp
 * (never the owner's real DB). RS474_ZALO_WORKER_BIN=/path/rsale-zalo-worker tests an already built worker instead.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, openReadOnly } from "./zalo_test_db";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");
const ZERO_IV = Buffer.alloc(16, 0);
const SELF_UID = "90005";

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
function applySchema(target: Database): void {
  for (const stmt of readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) target.exec(sql);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 10000, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitUntil timeout: ${label}`);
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
  rootDir = mkdtempSync(join(tmpdir(), "rs474-"));
  const prebuilt = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS474_ZALO_WORKER_BIN;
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

// The poisoned row of the real incident: a live actionId (14 digits) stored as the `user_msg` checkpoint.
const C = "14913774329712";
// Server side retained 1-1 history, ascending msgIds (13 digits like the real ones; the last one is newer than the "offline window").
const S = ["8609991671111", "8609991672222", "8609991773333", "8609991774444", "8617395655555"];
const SECRET_TEXT_A = "NOI-DUNG-BI-MAT-474-A";
const SECRET_TEXT_B = "NOI-DUNG-BI-MAT-474-B";
const T1 = 1734300000000;
const el = (id: string, i: number, text: string, out = false) => ({
  actionId: id,
  msgId: id,
  cliMsgId: `c_${id}`,
  uidFrom: out ? "0" : "88001",
  idTo: out ? "88001" : SELF_UID,
  dName: "Khach A",
  ts: String(T1 + i * 1000),
  msgType: "webchat",
  content: text,
});
/** Forward paging like the real server: msgs with msgId > lastId (null = from the oldest), `size` per page, lastId echoed when nothing is left. */
function serverPage(lastId: unknown, size = 2) {
  const rest = S.filter((id) => lastId == null || BigInt(id) > BigInt(String(lastId)));
  if (rest.length === 0) return { msgs: [], lastActionId: lastId ?? null, more: 0 };
  const page = rest.slice(0, size);
  return {
    msgs: page.map((id, k) => el(id, S.indexOf(id), id === S[1] ? SECRET_TEXT_A : id === S[3] ? SECRET_TEXT_B : `t${k}`, id === S[3])),
    lastActionId: page[page.length - 1],
    more: rest.length > size ? 1 : 0,
    next: 0,
  };
}

type Handler = (cmd: number, json: any) => unknown | null;

/** Starts mock Zalo (http + ws) and a worker on a fresh data dir seeded with the user_msg checkpoint. */
async function startRig(opts: { handler: Handler; env?: Record<string, string>; onOpen?: (sock: any, key: Buffer) => void; checkpoint?: string; msgidCheckpoint?: string }) {
  const dataDir = mkdtempSync(join(tmpdir(), "rs474-data-"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "rustsale.db");
  const seed = openDb(dbPath);
  applySchema(seed);
  seed.exec(
    "CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));",
  );
  seed
    .query(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES ('zalo', ?1, 'WS Owner', 1, 'connected', '{}', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', ?1)",
    )
    .run(SELF_UID);
  seed
    .query(
      "INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-474', 'zca-rl-test/1.0', ?1, 'vi', 'WS Owner', 'valid', ?2, 1)",
    )
    .run('[{"name":"zpw_sek","value":"ws_tok","domain":"chat.zalo.me","path":"/"}]', SELF_UID);
  seed
    .query("INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msg', ?1, '2026-12-19T08:40:00.000Z')")
    .run(opts.checkpoint ?? C);
  if (opts.msgidCheckpoint)
    seed
      .query("INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msgid', ?1, '2026-12-19T08:40:00.000Z')")
      .run(opts.msgidCheckpoint);
  seed.close();
  chmodSync(dbPath, 0o600);

  const cipherKey = randomBytes(32);
  const secretKeyB64 = Buffer.from("fedcba9876543210fedcba9876543210", "utf8").toString("base64");
  const seen: { cmd: number; lastId: unknown }[] = [];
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
        opts.onOpen?.(sock, cipherKey);
      },
      message(sock, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
        const f = decodeFrame(Buffer.from(raw));
        if (![510, 511, 610, 611].includes(f.cmd)) return;
        seen.push({ cmd: f.cmd, lastId: f.json.lastId });
        const data = opts.handler(f.cmd, f.json);
        if (data) sock.send(encodeFrame(f.cmd, 1, encryptedPayload(2, cipherKey, { data })));
      },
    },
  });
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.includes("getLoginInfo")) {
        const key = deriveZcidKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
        const payload = { uid: SELF_UID, zpw_enk: secretKeyB64, zpw_ws: [`ws://127.0.0.1:${ws.port}/ws1`], zpw_service_map_v3: {} };
        return Response.json({ error_code: 0, data: aesCbcEncrypt(key, JSON.stringify(payload)) });
      }
      return Response.json({ error_code: 0, data: { settings: {} } });
    },
  });
  const w = new Worker(binPath, ["--stdio", "--data-dir", dataDir], { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${http.port}`, ...(opts.env ?? {}) });
  return {
    dataDir,
    dbPath,
    w,
    seen,
    ids510: () => seen.filter((s) => s.cmd === 510).map((s) => s.lastId),
    async stop() {
      await w.close();
      http.stop(true);
      ws.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const empty = (ids?: { lastActionId?: string }) => ({ msgs: [], ...(ids ?? {}) });

describe("RS #474 Zalo 1:1 catch-up: msgId cursor, forward paging, diagnostic log", () => {
  const others = (cmd: number) => (cmd === 511 ? { groupMsgs: [] } : cmd === 610 ? { reacts: [] } : cmd === 611 ? { reactGroups: [] } : null);
  const cpOf = (dbPath: string, stream: string) => {
    const rdb = openReadOnly(dbPath);
    try {
      return (rdb.query("SELECT last_action_id AS id FROM zalo_sync_checkpoints WHERE channel_account_id=1 AND stream=?1").get(stream) as any)?.id ?? null;
    } finally {
      rdb.close();
    }
  };

  test("1. real incident: stored checkpoint in the live-actionId space -> the whole retained history is paged forward by msgId (offline gap filled), a live push never moves the cursor, log has no content", async () => {
    const rig = await startRig({
      onOpen: (sock, key) => {
        // a live 501 push: actionId is in the 14-digit space, msgId in the 13-digit one
        sock.send(
          encodeFrame(501, 0, encryptedPayload(0, key, { data: { msgs: [{ actionId: "14913774400000", msgId: "8617395699999", cliMsgId: "c_live", uidFrom: "88001", idTo: SELF_UID, ts: String(T1 + 99000), msgType: "webchat", content: "live" }] } })),
        );
      },
      handler: (cmd, json) => (cmd === 510 ? serverPage(json.lastId) : others(cmd)),
    });
    try {
      const seenIds = () => rig.w.lines.filter((e) => e.event === "conversation-message-delta").map((e) => e.data?.message?.providerMessageId);
      await waitUntil(() => S.every((id) => seenIds().includes(id)), 15000, "every retained 1-1 message ingested");
      await waitUntil(() => rig.ids510().length >= 4, 8000, "last empty page");
      await sleep(600);
      // from the oldest (null: no msgId cursor yet), then each page from the msgId of its last element, ended by the empty page
      expect(rig.ids510()).toEqual([null, S[1], S[3], S[4]]);
      const rdb = openReadOnly(rig.dbPath);
      const row = (id: string) =>
        rdb.query(`SELECT m.direction, c.external_thread_id AS thread FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE m.provider_message_id = ?1`).get(id) as any;
      expect(row(S[0])).toMatchObject({ direction: "inbound", thread: "88001" });
      expect(row(S[3])).toMatchObject({ direction: "outbound", thread: "88001" });
      rdb.close();
      // cursor = msgId of the last catch-up element; the live push (msgId 8617395699999 / actionId 14913774400000) did not move it, the poisoned row is untouched
      expect(cpOf(rig.dbPath, "user_msgid")).toBe(S[4]);
      expect(cpOf(rig.dbPath, "user_msg")).toBe(C);

      const logPath = join(rig.dataDir, "logs", "zalo-worker.log");
      expect(existsSync(logPath)).toBe(true);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
      const log = readFileSync(logPath, "utf8");
      for (const l of log.trim().split("\n")) expect(l).toMatch(/^t=\d+ ev=[a-z_0-9]+( [a-z_0-9]+=[-*0-9a-z_]+)*$/);
      expect(log).toContain("ev=cu_req");
      expect(log).toContain("ev=cu_resp");
      expect(log).toContain("ev=cu_stop");
      expect(log).not.toContain("ev=cu_fallback");
      expect(log).toMatch(/ev=cu_stop s=0 why=empty/);
      const resp = log.split("\n").filter((l) => l.includes("ev=cu_resp") && l.includes(" s=0 "));
      expect(resp.length).toBe(4);
      expect(resp[0]).toMatch(/ msgs=2 /);
      expect(resp[0]).toMatch(/ more=1 /);
      expect(resp[3]).toMatch(/ msgs=0 /);
      for (const l of resp) expect(l).toMatch(/ msgs=-?\d+ gmsgs=-?\d+ more=-?\d+ next=-?\d+ hasla=\d+ dn=\d+ /);
      // RS #482 N1: reaction streams (s=2/3) must not print the message-stream fields (msgs/gmsgs/more/next/hasla/dn) left over from the previous response
      const reactResp = log.split("\n").filter((l) => l.includes("ev=cu_resp") && / s=[23] /.test(l));
      expect(reactResp.length).toBeGreaterThan(0);
      for (const l of reactResp) {
        expect(l).toMatch(/ n=\d+ /);
        expect(l).not.toMatch(/ (msgs|gmsgs|more|next|hasla|dn)=/);
      }
      const req = log.split("\n").filter((l) => l.includes("ev=cu_req") && l.includes(" s=0 "));
      expect(req[0]).toMatch(/ last=none /);
      expect(req[1]).toMatch(/ last=\*\*\*2222 /);
      for (const secret of [SECRET_TEXT_A, SECRET_TEXT_B, "Khach A", C, ...S, "ws_tok", "imei-474"]) expect(log).not.toContain(secret);
    } finally {
      await rig.stop();
    }
  }, 60000);

  test("2. page cap: RUSTSALE_ZALO_CATCHUP_MAX_PAGES=2 bounds the chain; the cursor stays on the last page read and the next start resumes from it", async () => {
    const rig = await startRig({
      env: { RUSTSALE_ZALO_CATCHUP_MAX_PAGES: "2" },
      handler: (cmd, json) => (cmd === 510 ? serverPage(json.lastId) : others(cmd)),
    });
    try {
      await waitUntil(() => rig.ids510().length >= 2, 12000, "2 requests");
      await sleep(1500);
      expect(rig.ids510()).toEqual([null, S[1]]);
      expect(cpOf(rig.dbPath, "user_msgid")).toBe(S[3]);
      const log = readFileSync(join(rig.dataDir, "logs", "zalo-worker.log"), "utf8");
      expect(log).toMatch(/ev=cu_stop s=0 why=max_pages/);
    } finally {
      await rig.stop();
    }
    // next start: resumes from the stored msgId cursor, not from the beginning
    const rig2 = await startRig({
      msgidCheckpoint: S[3],
      handler: (cmd, json) => (cmd === 510 ? serverPage(json.lastId) : others(cmd)),
    });
    try {
      await waitUntil(() => rig2.ids510().length >= 2, 12000, "resume requests");
      await sleep(600);
      expect(rig2.ids510()).toEqual([S[3], S[4]]);
      expect(cpOf(rig2.dbPath, "user_msgid")).toBe(S[4]);
    } finally {
      await rig2.stop();
    }
  }, 90000);

  test("3. the cursor never goes backwards: a page older than the stored cursor ends the chain without moving it", async () => {
    const rig = await startRig({
      msgidCheckpoint: S[3],
      handler: (cmd, json) => {
        if (cmd === 510) return { msgs: [el(S[0], 0, "x")], lastActionId: S[0], more: 1 };
        return others(cmd);
      },
    });
    try {
      await waitUntil(() => rig.ids510().length >= 1, 12000, "first request");
      await sleep(1000);
      expect(rig.ids510()).toEqual([S[3]]); // the older page makes no progress -> no further request
      expect(cpOf(rig.dbPath, "user_msgid")).toBe(S[3]);
    } finally {
      await rig.stop();
    }
  }, 60000);

  test("4. log size limit: RUSTSALE_ZALO_LOG_MAX keeps zalo-worker.log <= limit (+ .1), lines stay whole, worker keeps ingesting", async () => {
    const LIMIT = 4096;
    const rig = await startRig({
      env: { RUSTSALE_ZALO_LOG_MAX: String(LIMIT) },
      onOpen: (sock, key) => {
        for (let i = 0; i < 400; i++) {
          sock.send(
            encodeFrame(501, 0, encryptedPayload(0, key, { data: { msgs: [{ msgId: `flood_${i}`, cliMsgId: `fc_${i}`, uidFrom: "88003", idTo: SELF_UID, ts: String(T1 + i), msgType: "webchat", content: "x" }] } })),
          );
        }
      },
      handler: (cmd) => (cmd === 510 ? { msgs: [] } : cmd === 511 ? { groupMsgs: [] } : cmd === 610 ? { reacts: [] } : cmd === 611 ? { reactGroups: [] } : null),
    });
    try {
      const deltas = () => rig.w.lines.filter((e) => e.event === "conversation-message-delta").length;
      await waitUntil(() => deltas() >= 400, 20000, "400 flooded messages ingested");
      const dir = join(rig.dataDir, "logs");
      const files = readdirSync(dir).sort();
      expect(files).toEqual(["zalo-worker.log", "zalo-worker.log.1"]);
      for (const f of files) {
        expect(statSync(join(dir, f)).size).toBeLessThanOrEqual(LIMIT);
        expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
        const txt = readFileSync(join(dir, f), "utf8");
        for (const l of txt.trim().split("\n")) expect(l).toMatch(/^t=\d+ ev=[a-z_0-9]+( [a-z_0-9]+=[-*0-9a-z_]+)*$/);
      }
    } finally {
      await rig.stop();
    }
  }, 90000);
});
