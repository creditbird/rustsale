/**
 * RS-V4 #403 (Workstream C - Zalo 1:1): Pure-Rul 1:1 Zalo Avatar Sync via `op_get_user_info`
 *
 * End-to-end test suite against the real 0-stub ELF64 `rsale-zalo-worker` binary
 * (`scripts/v4/build-rul-zalo-worker.sh`) with encrypted Zalo HTTP + WSS loopback server:
 *   (a) Missing 1:1 Zalo contact avatars -> calls POST /api/social/friend/getprofiles/v2,
 *       extracts fullAvt/avatar/avt (both `<uid>_0` and `<uid>` keys), fills blank display_name
 *       (displayName/zaloName/dName without overwriting existing names), persists avatar_url
 *       + profile_synced_at, rejects public NDJSON RPC `zalo.syncDirectAvatars`, and also
 *       triggers on new inbound 1:1 WS messages.
 *   (b) Contacts that already have avatar_url or were synced within the 24h TTL window are
 *       not re-queried; stale (>24h) negative-cached rows ARE retried.
 *   (c) Batch cap of 10 UIDs/cycle + anti-ban 30s rate-limit (no second burst request);
 *       upstream HTTP 429 / 500 back off via Func 75 without stamping profile_synced_at
 *       (avoiding a 24h lockout while preventing immediate retry bursts), while empty JSON /
 *       unchanged_profiles stamp profile_synced_at; none block WS message sync or NDJSON RPCs.
 *   (d) Unsafe URLs (javascript:, file://, data:, http://, credential-in-URL, blank) are
 *       rejected while stamping profile_synced_at (negative cache); safe fallback field wins
 *       when primary field is unsafe.
 *   (e) Strict tenant/channel/account isolation: channel='zalo' AND channel_account_id=?
 *       AND identity_namespace='zalo_uid'.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA_SQL = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");

function applyLegacySchema(db: Database): void {
  db.exec("PRAGMA foreign_keys=OFF;");
  for (const stmt of readFileSync(LEGACY_SCHEMA_SQL, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) db.exec(sql);
  }
}

function md5Hex(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex");
}

function processStr(str: string): { even: string[]; odd: string[] } {
  const even: string[] = [];
  const odd: string[] = [];
  for (let i = 0; i < str.length; i++) {
    (i % 2 === 0 ? even : odd).push(str[i]);
  }
  return { even, odd };
}

function deriveZcidKey(zcid: string, zcidExt: string): Buffer {
  const n = md5Hex(zcidExt).toUpperCase();
  const a = processStr(n).even;
  const { even: s, odd: e } = processStr(zcid);
  const keyStr = a.slice(0, 8).join("") + s.slice(0, 12).join("") + e.reverse().slice(0, 12).join("");
  return Buffer.from(keyStr, "utf8");
}

function aesCbcEncrypt(key: Buffer, plaintext: string | Buffer): string {
  const alg = key.length === 16 ? "aes-128-cbc" : "aes-256-cbc";
  const c = createCipheriv(alg, key, ZERO_IV);
  return Buffer.concat([c.update(plaintext), c.final()]).toString("base64");
}

function aesCbcDecrypt(key: Buffer, b64: string): string {
  const alg = key.length === 16 ? "aes-128-cbc" : "aes-256-cbc";
  const d = createDecipheriv(alg, key, ZERO_IV);
  return Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]).toString("utf8");
}

function encodeZaloResp(dataObj: unknown): Response {
  return Response.json({
    error_code: 0,
    error_message: "Successful.",
    data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify(dataObj)),
  });
}

function encodeZaloWsFrame(version: number, cmd: number, subCmd: number, payload: object): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const frame = Buffer.alloc(4 + body.length);
  frame[0] = version;
  frame.writeUInt16LE(cmd, 1);
  frame[3] = subCmd;
  body.copy(frame, 4);
  return frame;
}

function makeWsEncryptedPayload(encryptType: number, keyBytes: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  if (encryptType === 0) return { encrypt: 0, data: plain.toString("utf8") };
  const deflated = deflateSync(plain);
  if (encryptType === 1) return { encrypt: 1, data: deflated.toString("base64") };
  const iv = randomBytes(16);
  const aad = randomBytes(16);
  const c = createCipheriv("aes-256-gcm", keyBytes, iv);
  c.setAAD(aad);
  const clear = encryptType === 2 ? deflated : plain;
  const ct = Buffer.concat([c.update(clear), c.final()]);
  const tag = c.getAuthTag();
  const raw = Buffer.concat([iv, aad, ct, tag]).toString("base64");
  return { encrypt: encryptType, data: encodeURIComponent(raw) };
}

interface GetProfilesCall {
  method: string;
  path: string;
  params: any;
}

interface MockZaloHarness {
  baseUrl: string;
  profileCalls: GetProfilesCall[];
  pushDirectMessage: (msg: {
    msgId: string;
    cliMsgId: string;
    uidFrom: string;
    idTo: string;
    dName: string;
    content: string;
  }) => void;
  stop: () => void;
}

function startMockZalo(
  onGetProfiles: (params: any, callIndex: number) => Response,
): MockZaloHarness {
  const cipherKeyBytes = randomBytes(32);
  const cipherKeyB64 = cipherKeyBytes.toString("base64");
  const profileCalls: GetProfilesCall[] = [];
  let activeWs: any = null;
  let baseUrl = "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    websocket: {
      open(ws) {
        activeWs = ws;
        ws.sendBinary(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
      },
      message(ws, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw)) || raw.length < 4) return;
        const buf = Buffer.from(raw);
        const cmd = buf.readUInt16LE(1);
        if (cmd === 2) {
          ws.sendBinary(new Uint8Array([1, 2, 0, 1, 123, 125]));
        } else if (cmd === 510) {
          ws.sendBinary(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
        } else if (cmd === 511) {
          ws.sendBinary(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
        } else if (cmd === 610) {
          ws.sendBinary(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
        } else if (cmd === 611) {
          ws.sendBinary(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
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
      if (path === "/api/login/getLoginInfo") {
        const zcid = url.searchParams.get("zcid") ?? "";
        const zcidExt = url.searchParams.get("zcid_ext") ?? "";
        const zcidKey = deriveZcidKey(zcid, zcidExt);
        const inner = {
          uid: "90001",
          zpw_enk: SECRET_KEY_B64,
          zpw_service_map_v3: {
            chat: [baseUrl],
            group: [baseUrl],
            friend: [baseUrl],
            profile: [baseUrl],
          },
          zpw_ws: [`ws://127.0.0.1:${server.port}/ws1`],
        };
        return Response.json({
          error_code: 0,
          data: aesCbcEncrypt(zcidKey, JSON.stringify({ error_code: 0, data: inner })),
        });
      }
      if (path === "/api/login/getServerInfo") {
        return Response.json({ error_code: 0, data: { settings: {} } });
      }
      if (path === "/api/social/friend/getprofiles/v2") {
        let encParams = url.searchParams.get("params") ?? "";
        if (!encParams && req.method === "POST") {
          const sp = new URLSearchParams(await req.text());
          encParams = sp.get("params") ?? "";
        }
        const decParams = encParams ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams)) : {};
        const idx = profileCalls.length;
        profileCalls.push({ method: req.method, path, params: decParams });
        return onGetProfiles(decParams, idx);
      }
      return Response.json({ error_code: -1, error_message: `unexpected path: ${path}` }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;

  return {
    baseUrl,
    profileCalls,
    pushDirectMessage(msg) {
      if (!activeWs) throw new Error("WS not connected");
      const frame = encodeZaloWsFrame(
        1,
        501,
        0,
        makeWsEncryptedPayload(2, cipherKeyBytes, {
          data: {
            msgs: [
              {
                msgId: msg.msgId,
                cliMsgId: msg.cliMsgId,
                uidFrom: msg.uidFrom,
                idTo: msg.idTo,
                dName: msg.dName,
                ts: String(Date.now()),
                msgType: "webchat",
                content: msg.content,
              },
            ],
          },
        }),
      );
      activeWs.sendBinary(frame);
    },
    stop() {
      try {
        server.stop(true);
      } catch {}
    },
  };
}

class WorkerRunner {
  proc: ReturnType<typeof Bun.spawn>;
  private lines: any[] = [];
  private waiters: Array<() => void> = [];
  private buf = "";
  private stderrBuf = "";
  private nextId = 1;

  constructor(binPath: string, dataDir: string, baseUrl: string) {
    this.proc = Bun.spawn({
      cmd: [binPath, "--stdio", "--data-dir", dataDir, "--zalo-base-url", baseUrl],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let idx = this.buf.indexOf("\n");
        while (idx !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (line.length > 0) {
            try {
              this.lines.push(JSON.parse(line));
            } catch {}
            const ws = this.waiters.splice(0, this.waiters.length);
            for (const w of ws) w();
          }
          idx = this.buf.indexOf("\n");
        }
      }
    } catch {}
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrBuf += dec.decode(value, { stream: true });
      }
    } catch {}
  }

  async rpc(op: string, args: Record<string, any> = {}, timeoutMs = 8000): Promise<any> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();
    return this.waitFor((m) => m.id === id, timeoutMs);
  }

  async waitFor(pred: (m: any) => boolean, timeoutMs = 8000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = this.lines.findIndex(pred);
      if (idx !== -1) return this.lines.splice(idx, 1)[0];
      await new Promise<void>((res) => {
        const t = setTimeout(res, Math.min(100, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
    throw new Error(`Timed out waiting for worker message. stderr=${this.stderrBuf}`);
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

async function waitUntil(cond: () => boolean, timeoutMs = 6000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function seedBaseDb(dbPath: string, extraSql: string): void {
  const db = new Database(dbPath);
  applyLegacySchema(db);
  const now = "2026-12-16T00:00:00Z";
  db.exec(`
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at, self_external_id)
    VALUES
      (1, 'zalo', 'IMEI-AV-1', 'Zalo Primary', 'connected', '${now}', '${now}', '90001'),
      (2, 'zalo', 'IMEI-AV-2', 'Zalo Secondary', 'connected', '${now}', '${now}', '90002'),
      (3, 'whatsapp', 'wa-acc-3', 'WA Account', 'connected', '${now}', '${now}', '84999999999');

    INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id)
    VALUES
      ('IMEI-AV-2', 'Mozilla/5.0 RustSale-Test', '[{"name":"zpw_sek","value":"tok2","domain":"127.0.0.1","path":"/"}]', 'vi', 'Zalo Secondary', 'valid', '90002', 2),
      ('IMEI-AV-1', 'Mozilla/5.0 RustSale-Test', '[{"name":"zpw_sek","value":"tok1","domain":"127.0.0.1","path":"/"}]', 'vi', 'Zalo Primary', 'valid', '90001', 1);

    ${extraSql}
  `);
  db.close();
}

describe("RS #403 (Workstream C - Zalo 1:1): background avatar sync via op_get_user_info", () => {
  let buildDir = "";
  let workDir = "";
  let binPath = "";

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "rs403-zalo-work-"));
    const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN;
    if (preZalo && existsSync(preZalo)) {
      binPath = preZalo;
    } else {
      buildDir = mkdtempSync(join(tmpdir(), "rs403-zalo-bin-"));
      const built = Bun.spawnSync({
        cmd: ["bash", BUILD_SCRIPT, buildDir],
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (built.exitCode !== 0) {
        throw new Error(
          `build-rul-zalo-worker.sh failed (${built.exitCode}):\n${built.stdout.toString()}\n${built.stderr.toString()}`,
        );
      }
      binPath = join(buildDir, "rsale-zalo-worker");
    }
    expect(existsSync(binPath)).toBe(true);
  });

  afterAll(() => {
    for (const d of [workDir, buildDir]) {
      if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  test("(a) fetches missing 1:1 Zalo avatars via getUserInfo, prefers fullAvt/avatar/avt, fills blank display_name, isolates account/channel", async () => {
    const caseDir = join(workDir, "case-a");
    mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    const dbPath = join(caseDir, "rustsale.db");
    const ts = "2026-12-16T00:00:00Z";
    seedBaseDb(
      dbPath,
      `
      INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, profile_synced_at, created_at, updated_at)
      VALUES
        -- Account 1, missing avatar -> MUST be synced
        ('zalo', 1, 'zalo_uid', 'u101', 'Keep Existing Name', NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'u102', '', '   ', NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'u103', NULL, '', NULL, '${ts}', '${ts}'),
        -- Account 2 (different account) -> MUST NOT be queried
        ('zalo', 2, 'zalo_uid', 'u_other_acc', 'Other Account Contact', NULL, NULL, '${ts}', '${ts}'),
        -- WhatsApp channel -> MUST NOT be queried
        ('whatsapp', 3, 'wa_jid', '84912345678@s.whatsapp.net', 'WA Contact', NULL, NULL, '${ts}', '${ts}');
      `,
    );

    const mock = startMockZalo(() =>
      encodeZaloResp({
        changed_profiles: {
          // Standard Zalo `_0` key with fullAvt + avatar (fullAvt wins)
          "u101_0": {
            userId: "u101",
            displayName: "Server Should Not Overwrite",
            fullAvt: "  https://s240-ava-talk.zadn.vn/u101-full.jpg  ",
            avatar: "https://s120-ava-talk.zadn.vn/u101.jpg",
          },
          // Plain UID key with avatar + zaloName fallback for empty display_name
          u102: {
            userId: "u102",
            zaloName: "Zalo Name 102",
            avatar: "https://s120-ava-talk.zadn.vn/u102.jpg",
          },
          // `_0` key with avt + dName fallback for NULL display_name
          "u103_0": {
            userId: "u103",
            dName: "Display 103",
            avt: "https://s120-ava-talk.zadn.vn/u103-avt.jpg",
          },
        },
        unchanged_profiles: {},
      }),
    );

    const worker = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker.rpc("ping")).ok).toBe("pong");
      await waitUntil(() => mock.profileCalls.length >= 1, 5000);
      await waitUntil(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const r = db.query("SELECT avatar_url, profile_synced_at FROM channel_identities WHERE external_id='u103'").get() as any;
          return Boolean(r?.avatar_url && r?.profile_synced_at);
        } finally {
          db.close();
        }
      }, 4000);

      expect(mock.profileCalls).toHaveLength(1);
      expect(mock.profileCalls[0].method).toBe("POST");
      expect(mock.profileCalls[0].path).toBe("/api/social/friend/getprofiles/v2");
      expect(mock.profileCalls[0].params.friend_pversion_map).toEqual(["u101_0", "u102_0", "u103_0"]);

      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db
          .query(
            "SELECT channel, channel_account_id, external_id, display_name, avatar_url, profile_synced_at FROM channel_identities ORDER BY id",
          )
          .all() as any[];

        const byExt = Object.fromEntries(rows.map((r) => [r.external_id, r]));
        // u101: fullAvt trimmed, existing display_name preserved
        expect(byExt.u101.avatar_url).toBe("https://s240-ava-talk.zadn.vn/u101-full.jpg");
        expect(byExt.u101.display_name).toBe("Keep Existing Name");
        expect(byExt.u101.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        // u102: avatar saved, empty display_name filled from zaloName
        expect(byExt.u102.avatar_url).toBe("https://s120-ava-talk.zadn.vn/u102.jpg");
        expect(byExt.u102.display_name).toBe("Zalo Name 102");
        expect(byExt.u102.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        // u103: avt saved, NULL display_name filled from dName
        expect(byExt.u103.avatar_url).toBe("https://s120-ava-talk.zadn.vn/u103-avt.jpg");
        expect(byExt.u103.display_name).toBe("Display 103");
        expect(byExt.u103.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        // Isolation: account 2 and WhatsApp untouched
        expect(byExt.u_other_acc.avatar_url).toBeNull();
        expect(byExt.u_other_acc.profile_synced_at).toBeNull();
        expect(byExt["84912345678@s.whatsapp.net"].avatar_url).toBeNull();
        expect(byExt["84912345678@s.whatsapp.net"].profile_synced_at).toBeNull();
      } finally {
        db.close();
      }
      // Internal op `zalo.syncDirectAvatars` must NOT be exposed through the public NDJSON allowlist (Func 62)
      const pubDenied = await worker.rpc("zalo.syncDirectAvatars", { accountId: 1, limit: 10 });
      expect(pubDenied.err).toBeDefined();
      expect(mock.profileCalls).toHaveLength(1);
    } finally {
      await worker.close();
      mock.stop();
    }
  });

  test("(b) skips contacts with existing avatar_url or recent profile_synced_at (<24h), retries stale (>24h) rows", async () => {
    const caseDir = join(workDir, "case-b");
    mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    const dbPath = join(caseDir, "rustsale.db");
    const ts = "2026-12-16T00:00:00Z";
    seedBaseDb(
      dbPath,
      `
      INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, profile_synced_at, created_at, updated_at)
      VALUES
        ('zalo', 1, 'zalo_uid', '800001', 'Has Avatar', 'https://s120-ava-talk.zadn.vn/existing.jpg', NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', '800002', 'Fresh Cooldown', NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 hours'), '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', '800003', 'Stale Cooldown', NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now','-25 hours'), '${ts}', '${ts}');
      `,
    );

    const mock = startMockZalo(() =>
      encodeZaloResp({
        changed_profiles: {
          "800003_0": {
            avatar: "https://s120-ava-talk.zadn.vn/stale-now-ok.jpg",
          },
        },
      }),
    );

    const worker = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker.rpc("ping")).ok).toBe("pong");
      await waitUntil(() => mock.profileCalls.length >= 1, 5000);
      await waitUntil(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const r = db.query("SELECT avatar_url FROM channel_identities WHERE external_id='800003'").get() as any;
          return r?.avatar_url === "https://s120-ava-talk.zadn.vn/stale-now-ok.jpg";
        } finally {
          db.close();
        }
      }, 4000);

      // Only 800003 (stale >24h) was queried; 800001 (has avatar) and 800002 (within 24h TTL) were skipped
      expect(mock.profileCalls).toHaveLength(1);
      expect(mock.profileCalls[0].params.friend_pversion_map).toEqual(["800003_0"]);
    } finally {
      await worker.close();
    }

    // Restart a fresh worker against the same DB: now all rows have avatar or fresh TTL -> 0 calls!
    const callsBeforeRestart = mock.profileCalls.length;
    const worker2 = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker2.rpc("ping")).ok).toBe("pong");
      await Bun.sleep(600);
      expect(mock.profileCalls.length).toBe(callsBeforeRestart);
    } finally {
      await worker2.close();
      mock.stop();
    }
  });

  test("(c) enforces batch cap (10 UIDs/cycle), rate-limits bursts, and stays resilient on HTTP 429/500 & empty JSON without blocking WS messages", async () => {
    // Part 1: 15 missing contacts -> strictly capped at 10 UIDs in a single request, no immediate 2nd batch
    const caseDir1 = join(workDir, "case-c-cap");
    mkdirSync(caseDir1, { recursive: true, mode: 0o700 });
    const dbPath1 = join(caseDir1, "rustsale.db");
    const ts = "2026-12-16T00:00:00Z";
    const rowsSql = Array.from({ length: 15 }, (_, idx) => {
      const uid = `cap_${String(idx + 1).padStart(2, "0")}`;
      return `('zalo', 1, 'zalo_uid', '${uid}', 'User ${idx + 1}', NULL, NULL, '${ts}', '${ts}')`;
    }).join(",\n");
    seedBaseDb(
      dbPath1,
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, profile_synced_at, created_at, updated_at) VALUES ${rowsSql};`,
    );

    const mock1 = startMockZalo((params) => {
      const changed: Record<string, any> = {};
      for (const item of params.friend_pversion_map ?? []) {
        const uid = String(item).replace(/_0$/, "");
        changed[item] = { avatar: `https://s120-ava-talk.zadn.vn/${uid}.jpg` };
      }
      return encodeZaloResp({ changed_profiles: changed });
    });

    const w1 = new WorkerRunner(binPath, caseDir1, mock1.baseUrl);
    try {
      expect((await w1.rpc("ping")).ok).toBe("pong");
      await waitUntil(() => mock1.profileCalls.length >= 1, 5000);
      // Wait past initial timer window to prove anti-ban rate-limit prevents an immediate 2nd batch
      await Bun.sleep(650);
      expect(mock1.profileCalls).toHaveLength(1);
      expect(mock1.profileCalls[0].params.friend_pversion_map).toHaveLength(10);

      const db = new Database(dbPath1, { readonly: true });
      try {
        const synced = db
          .query("SELECT COUNT(*) AS c FROM channel_identities WHERE channel_account_id=1 AND avatar_url IS NOT NULL AND profile_synced_at IS NOT NULL")
          .get() as any;
        const remaining = db
          .query("SELECT COUNT(*) AS c FROM channel_identities WHERE channel_account_id=1 AND avatar_url IS NULL AND profile_synced_at IS NULL")
          .get() as any;
        expect(synced.c).toBe(10);
        expect(remaining.c).toBe(5);
      } finally {
        db.close();
      }
    } finally {
      await w1.close();
      mock1.stop();
    }

    // Part 2: HTTP 429 / 500 soft errors must NOT lock rows for 24h (profile_synced_at stays NULL)
    // while Func 75 backoff prevents an immediate retry burst; empty JSON / unchanged_profiles still
    // stamp profile_synced_at (negative cache); none block live WS message ingest or NDJSON RPCs.
    for (const mode of ["http429", "http500", "emptyJson"] as const) {
      const caseDir2 = join(workDir, `case-c-${mode}`);
      mkdirSync(caseDir2, { recursive: true, mode: 0o700 });
      const dbPath2 = join(caseDir2, "rustsale.db");
      seedBaseDb(
        dbPath2,
        `
        INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, profile_synced_at, created_at, updated_at)
        VALUES
          ('zalo', 1, 'zalo_uid', 'u_err_1', 'Err Contact 1', NULL, NULL, '${ts}', '${ts}'),
          ('zalo', 1, 'zalo_uid', 'u_err_2', 'Err Contact 2', NULL, NULL, '${ts}', '${ts}');
        `,
      );

      const mock2 = startMockZalo(() => {
        if (mode === "http429") {
          return Response.json({ error_code: 429, error_message: "Too Many Requests" }, { status: 429 });
        }
        if (mode === "http500") {
          return new Response("Internal Server Error", { status: 500 });
        }
        return encodeZaloResp({ unchanged_profiles: { u_err_1_0: {}, u_err_2_0: {} } });
      });

      const w2 = new WorkerRunner(binPath, caseDir2, mock2.baseUrl);
      try {
        expect((await w2.rpc("ping")).ok).toBe("pong");
        await waitUntil(() => mock2.profileCalls.length >= 1, 5000);
        if (mode === "emptyJson") {
          await waitUntil(() => {
            const db = new Database(dbPath2, { readonly: true });
            try {
              const c = db
                .query("SELECT COUNT(*) AS c FROM channel_identities WHERE external_id IN ('u_err_1','u_err_2') AND profile_synced_at IS NOT NULL")
                .get() as any;
              return c.c === 2;
            } finally {
              db.close();
            }
          }, 4000);
        }

        // Live WS message ingest + NDJSON RPC remain completely unblocked after upstream error!
        mock2.pushDirectMessage({
          msgId: `msg_${mode}_1`,
          cliMsgId: `cli_${mode}_1`,
          uidFrom: "u_live_msg",
          idTo: "90001",
          dName: "Live Sender",
          content: `hello after ${mode}`,
        });
        const delta = await w2.waitFor(
          (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === `msg_${mode}_1`,
          5000,
        );
        expect(delta.data.message.textContent).toBe(`hello after ${mode}`);
        expect((await w2.rpc("ping")).ok).toBe("pong");

        if (mode !== "emptyJson") {
          // Wait past both the 200ms poll cadence and the 1000ms WS nudge window to confirm
          // Func 75 backoff suppresses any immediate retry burst on 429/500
          await Bun.sleep(1150);
          expect(mock2.profileCalls).toHaveLength(1);
        }

        // Verify soft errors keep profile_synced_at NULL (retryable after backoff),
        // whereas empty JSON / unchanged_profiles stamp profile_synced_at (negative cache)
        const db = new Database(dbPath2, { readonly: true });
        try {
          const rows = db
            .query("SELECT external_id, avatar_url, profile_synced_at FROM channel_identities WHERE external_id IN ('u_err_1','u_err_2') ORDER BY external_id")
            .all() as any[];
          expect(rows).toHaveLength(2);
          for (const r of rows) {
            expect(r.avatar_url).toBeNull();
            if (mode === "emptyJson") {
              expect(r.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
            } else {
              expect(r.profile_synced_at).toBeNull();
            }
          }
        } finally {
          db.close();
        }
      } finally {
        await w2.close();
        mock2.stop();
      }
    }
  }, 15000);

  test("(d) blocks unsafe URLs (javascript:, file://, data:, http://, credential-in-URL, blank) with negative cache, and falls back to safe field", async () => {
    const caseDir = join(workDir, "case-d");
    mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    const dbPath = join(caseDir, "rustsale.db");
    const ts = "2026-12-16T00:00:00Z";
    seedBaseDb(
      dbPath,
      `
      INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, profile_synced_at, created_at, updated_at)
      VALUES
        ('zalo', 1, 'zalo_uid', 'bad_js',    'Bad JS',    NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'bad_file',  'Bad File',  NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'bad_data',  'Bad Data',  NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'bad_http',  'Bad HTTP',  NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'bad_auth',  'Bad Auth',  NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'bad_empty', 'Bad Empty', NULL, NULL, '${ts}', '${ts}'),
        ('zalo', 1, 'zalo_uid', 'fallback_ok', 'Fallback Safe', NULL, NULL, '${ts}', '${ts}');
      `,
    );

    const mock = startMockZalo(() =>
      encodeZaloResp({
        changed_profiles: {
          bad_js_0: { avatar: "javascript:alert(1)" },
          bad_file_0: { avatar: "file:///etc/passwd" },
          bad_data_0: { fullAvt: "data:image/png;base64,AAAA" },
          bad_http_0: { avatar: "http://insecure.example.com/a.jpg" },
          bad_auth_0: { avatar: "https://user:pass@evil.example.com/a.jpg" },
          bad_empty_0: { avatar: "   ", avt: "" },
          // fullAvt is unsafe -> must reject fullAvt and fall back to safe `avatar`
          fallback_ok_0: {
            fullAvt: "javascript:void(0)",
            avatar: "https://s120-ava-talk.zadn.vn/fallback-safe.jpg",
          },
        },
      }),
    );

    const worker = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker.rpc("ping")).ok).toBe("pong");
      await waitUntil(() => mock.profileCalls.length >= 1, 5000);
      await waitUntil(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const c = db
            .query("SELECT COUNT(*) AS c FROM channel_identities WHERE channel_account_id=1 AND profile_synced_at IS NOT NULL")
            .get() as any;
          return c.c === 7;
        } finally {
          db.close();
        }
      }, 4000);

      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db
          .query("SELECT external_id, avatar_url, profile_synced_at FROM channel_identities WHERE channel_account_id=1")
          .all() as any[];
        const byExt = Object.fromEntries(rows.map((r) => [r.external_id, r]));

        for (const bad of ["bad_js", "bad_file", "bad_data", "bad_http", "bad_auth", "bad_empty"]) {
          expect(byExt[bad].avatar_url).toBeNull();
          expect(byExt[bad].profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        }
        expect(byExt.fallback_ok.avatar_url).toBe("https://s120-ava-talk.zadn.vn/fallback-safe.jpg");
        expect(byExt.fallback_ok.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      } finally {
        db.close();
      }
    } finally {
      await worker.close();
    }

    // Negative cache proof: restarting worker does NOT re-query the rejected unsafe-URL contacts
    const callsAfterFirst = mock.profileCalls.length;
    const worker2 = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker2.rpc("ping")).ok).toBe("pong");
      await Bun.sleep(600);
      expect(mock.profileCalls.length).toBe(callsAfterFirst);
    } finally {
      await worker2.close();
      mock.stop();
    }
  });

  test("(e) live inbound 1:1 WS message from brand-new sender triggers background avatar sync and enriches next delta", async () => {
    const caseDir = join(workDir, "case-e-ws-live");
    mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    const dbPath = join(caseDir, "rustsale.db");
    seedBaseDb(dbPath, "");

    const mock = startMockZalo(() =>
      encodeZaloResp({
        changed_profiles: {
          "77901_0": {
            userId: "77901",
            displayName: "New WS Contact",
            avatar: "https://s120-ava-talk.zadn.vn/77901.jpg",
          },
        },
      }),
    );

    const worker = new WorkerRunner(binPath, caseDir, mock.baseUrl);
    try {
      expect((await worker.rpc("ping")).ok).toBe("pong");
      // First WS message from brand-new 1:1 sender 77901 -> creates identity without avatar
      mock.pushDirectMessage({
        msgId: "ws_live_1",
        cliMsgId: "cli_live_1",
        uidFrom: "77901",
        idTo: "90001",
        dName: "New WS Contact",
        content: "Hello message 1",
      });
      const d1 = await worker.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "ws_live_1",
        5000,
      );
      expect(d1.data.message.senderAvatarUrl).toBeNull();

      // Background avatar sync picks up 77901 automatically
      await waitUntil(() => mock.profileCalls.length >= 1, 5000);
      await waitUntil(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const r = db.query("SELECT avatar_url FROM channel_identities WHERE external_id='77901'").get() as any;
          return r?.avatar_url === "https://s120-ava-talk.zadn.vn/77901.jpg";
        } finally {
          db.close();
        }
      }, 4000);
      expect(mock.profileCalls[0].params.friend_pversion_map).toEqual(["77901_0"]);

      // Second WS message from 77901 now carries the synced senderAvatarUrl
      mock.pushDirectMessage({
        msgId: "ws_live_2",
        cliMsgId: "cli_live_2",
        uidFrom: "77901",
        idTo: "90001",
        dName: "New WS Contact",
        content: "Hello message 2",
      });
      const d2 = await worker.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "ws_live_2",
        5000,
      );
      expect(d2.data.message.senderAvatarUrl).toBe("https://s120-ava-talk.zadn.vn/77901.jpg");
    } finally {
      await worker.close();
      mock.stop();
    }
  });
});
