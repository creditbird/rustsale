/**
 * RS-V4 #370 (Epic #366): End-to-End Test Suite for ALL 12 Zalo Domain Ops
 * + Gate A fixes (GA-B4, GA-B5, GA-B6 3-chunk upload, GA-M1 surrogate pairs)
 * + Gate B minimal-DB schema parity
 *
 * Runs directly against the 100%-real, 0-stub `rsale-zalo-worker` ELF64
 * binary compiled via `scripts/v4/build-rul-zalo-worker.sh`, speaking real
 * encrypted Zalo wire protocol (`ParamsEncryptor` v2 + AES-256-CBC zero-IV)
 * over loopback `127.0.0.1` (`--zalo-base-url`).
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
// The Rust `rustsale-core` crate is gone (0 Rust); the production schema lives in rul-core/db/legacy_schema.sql.
const CONV_SCHEMA_SQL = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

/** legacy_schema.sql holds one statement per `-- @@` block (no trailing semicolons). */
function applyConvSchema(target: Database): void {
  for (const stmt of readFileSync(CONV_SCHEMA_SQL, "utf8").split("-- @@")) {
    const sql = stmt.trim();
    if (sql) target.exec(sql);
  }
}

const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");

function md5Hex(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex");
}

function getSignKey(type: string, params: Record<string, string>): string {
  const keys = Object.keys(params).sort();
  let acc = `zsecure${type}`;
  for (const k of keys) acc += params[k];
  return md5Hex(acc);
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

function aesCbcEncrypt(key: Buffer, plaintext: string | Buffer, encoding: "base64" | "hex" = "base64"): string {
  const alg = key.length === 16 ? "aes-128-cbc" : "aes-256-cbc";
  const c = createCipheriv(alg, key, ZERO_IV);
  const out = Buffer.concat([c.update(plaintext), c.final()]);
  return out.toString(encoding);
}

function aesCbcDecrypt(key: Buffer, encoded: string, encoding: "base64" | "hex" = "base64"): string {
  const alg = key.length === 16 ? "aes-128-cbc" : "aes-256-cbc";
  const d = createDecipheriv(alg, key, ZERO_IV);
  const out = Buffer.concat([d.update(Buffer.from(encoded, encoding)), d.final()]);
  return out.toString("utf8");
}

function encodeZaloResp(dataObj: unknown): Response {
  const enc = aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify(dataObj), "base64");
  return Response.json({ error_code: 0, error_message: "Successful.", data: enc });
}

interface RecordedCall {
  path: string;
  method: string;
  params: any;
  query: Record<string, string>;
  chunkBytes?: Buffer;
}

class WorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  private lines: string[] = [];
  private waiters: Array<() => void> = [];
  private buf = "";
  private stderrBuf = "";
  private reqId = 100;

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
            this.lines.push(line);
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

  private async nextJson(timeoutMs = 15000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (this.lines.length === 0) {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`Timed out waiting for worker stdout. stderr=${this.stderrBuf}`);
      }
      await new Promise<void>((res) => {
        const t = setTimeout(res, Math.min(rem, 150));
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
    const raw = this.lines.shift()!;
    return JSON.parse(raw);
  }

  async rpc(
    op: string,
    args: Record<string, any> = {},
    timeoutMs = 15000,
  ): Promise<{ reply: any; events: Array<{ event: string; data: any }> }> {
    const id = ++this.reqId;
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await stdin.flush();

    const events: Array<{ event: string; data: any }> = [];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await this.nextJson(deadline - Date.now());
      if (msg.id === id) {
        return { reply: msg, events };
      }
      if (msg.event) {
        events.push(msg);
      }
    }
    throw new Error(`Timed out waiting for reply id=${id} op=${op}; stderr=${this.stderrBuf}`);
  }

  async close() {
    try {
      const stdin = this.proc.stdin as import("bun").FileSink;
      stdin.end();
    } catch {}
    try {
      this.proc.kill();
    } catch {}
    await this.proc.exited.catch(() => {});
  }
}

describe("rsale-zalo-worker (0-stub real ELF64: all 12 domain ops + GA-B4/B5/B6/M1 + Gate B DB)", () => {
  let buildDir = "";
  let binPath = "";
  let dataDir = "";
  let dbPath = "";
  let db: Database;
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";
  let worker: WorkerClient;
  const calls: RecordedCall[] = [];
  const uploadedChunks = new Map<number, Buffer>();
  let bigFileExpected = Buffer.alloc(0);
  let msgCounter = 5000;
  let loginInfoCalls = 0;
  let seenLoginCookieHeader = "";

  beforeAll(async () => {
    const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN;
    if (preZalo && existsSync(preZalo)) {
      binPath = preZalo;
    } else {
      buildDir = mkdtempSync(join(tmpdir(), "rsv4-zdom-bin-"));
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

    dataDir = mkdtempSync(join(tmpdir(), "rsv4-zdom-data-"));
    dbPath = join(dataDir, "rustsale.db");

    // Start real encrypted loopback Zalo HTTP + WS mock server
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      websocket: {
        open(ws) {
          // Send cipher key handshake (cmd=1, sub_cmd=1)
          const payload = JSON.stringify({ key: SECRET_KEY_B64 });
          const body = Buffer.from(payload, "utf8");
          const frame = Buffer.alloc(4 + body.length);
          frame[0] = 1;
          frame[1] = 1;
          frame[2] = 0;
          frame[3] = 1;
          body.copy(frame, 4);
          ws.sendBinary(frame);
        },
        message(ws, message) {
          if (message instanceof Uint8Array && message.length >= 4 && message[1] === 2) {
            // Pong for Zalo ping
            ws.sendBinary(new Uint8Array([1, 2, 0, 1, 123, 125]));
          }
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

        // 1. Login Info (strict GA-B4 outer signkey verification!)
        if (path === "/api/login/getLoginInfo") {
          loginInfoCalls++;
          seenLoginCookieHeader = req.headers.get("cookie") ?? "";
          const zcid = query["zcid"] ?? "";
          const zcidExt = query["zcid_ext"] ?? "";
          const encVer = query["enc_ver"] ?? "";
          const paramsEnc = query["params"] ?? "";
          const type = query["type"] ?? "";
          const clientVersion = query["client_version"] ?? "";
          const signkey = query["signkey"] ?? "";

          const expectedSign = getSignKey("getlogininfo", {
            client_version: clientVersion,
            enc_ver: encVer,
            params: paramsEnc,
            type,
            zcid,
            zcid_ext: zcidExt,
          });
          if (signkey !== expectedSign) {
            return Response.json(
              { error_code: -999, error_message: `GA-B4 signkey mismatch: got=${signkey} expected=${expectedSign}` },
              { status: 400 },
            );
          }

          const zcidKey = deriveZcidKey(zcid, zcidExt);
          const innerObj = {
            uid: "84900001111",
            zpw_enk: SECRET_KEY_B64,
            zpw_service_map_v3: {
              chat: [baseUrl],
              group: [baseUrl],
              friend: [baseUrl],
              file: [baseUrl],
              sticker: [baseUrl],
              profile: [baseUrl],
              group_board: [baseUrl],
              group_poll: [baseUrl],
              group_cloud_message: [baseUrl],
              catalog: [baseUrl],
              reminder: [baseUrl],
              auto_reply: [baseUrl],
              quick_message: [baseUrl],
              label: [baseUrl],
              zimsg: [baseUrl],
            },
            zpw_ws: [`ws://127.0.0.1:${server.port}/ws1`],
          };
          const enc = aesCbcEncrypt(zcidKey, JSON.stringify({ error_code: 0, data: innerObj }), "base64");
          return Response.json({ error_code: 0, data: enc });
        }

        if (path === "/api/login/getServerInfo") {
          return Response.json({
            error_code: 0,
            data: {
              settings: { features: { sharefile: { chunk_size_file: 2097152 } } },
            },
          });
        }

        // 2. Multipart chunked file / photo upload (verifies GA-B6!)
        if (
          path.includes("/asyncfile/upload") ||
          path.includes("/photo_original/upload")
        ) {
          // GA-B6 requires zpw_ver and zpw_type on multipart upload URL
          expect(query["zpw_ver"]).toBe("695");
          expect(query["zpw_type"]).toBe("30");
          const encParams = query["params"] ?? "";
          const decParams = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams, "base64"));

          const rawBody = Buffer.from(await req.arrayBuffer());
          const ct = req.headers.get("content-type") ?? "";
          const bMatch = ct.match(/boundary=([^\s;]+)/i);
          let chunkData = Buffer.alloc(0);
          if (bMatch) {
            const boundary = `--${bMatch[1]}`;
            const startMarker = Buffer.from("\r\n\r\n");
            const endMarker = Buffer.from(`\r\n${boundary}--`);
            const headerEnd = rawBody.indexOf(startMarker);
            const bodyEnd = rawBody.lastIndexOf(endMarker);
            if (headerEnd !== -1 && bodyEnd > headerEnd + 4) {
              chunkData = rawBody.subarray(headerEnd + 4, bodyEnd);
            }
          }

          const cid = Number(decParams.chunkId ?? 1);
          const totalChunk = Number(decParams.totalChunk ?? 1);
          uploadedChunks.set(cid, Buffer.from(chunkData));
          calls.push({ path, method: req.method, params: decParams, query, chunkBytes: chunkData });

          if (cid < totalChunk) {
            // Return large encrypted response payload on intermediate chunks to catch any zcac.in clobber!
            return encodeZaloResp({
              finished: 0,
              chunkId: cid,
              clientFileId: decParams.clientId,
              padding: "X".repeat(2048),
            });
          }
          return encodeZaloResp({
            finished: 1,
            fileUrl: `https://cdn.mock.zalo.local/${decParams.fileName ?? "file"}`,
            normalUrl: `https://cdn.mock.zalo.local/norm/${decParams.fileName ?? "file"}`,
            hdUrl: `https://cdn.mock.zalo.local/hd/${decParams.fileName ?? "file"}`,
            thumbUrl: `https://cdn.mock.zalo.local/thumb/${decParams.fileName ?? "file"}`,
            photoId: "pid_9901",
            fileId: "fid_9901",
            checksum: "md5mockchecksum",
            totalSize: decParams.totalSize ?? chunkData.length,
          });
        }

        // 3. Standard encrypted Zalo API (GET query params or POST form-urlencoded params=...)
        let encParams = query["params"] ?? "";
        if (!encParams && req.method === "POST") {
          const bodyText = await req.text();
          const sp = new URLSearchParams(bodyText);
          encParams = sp.get("params") ?? "";
        }
        const decParams = encParams ? JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams, "base64")) : {};
        calls.push({ path, method: req.method, params: decParams, query });

        if (path === "/api/friend/sendreq") {
          return encodeZaloResp({ toid: decParams.toid, status: 0 });
        }
        if (
          path === "/api/message/sms" ||
          path === "/api/message/quote" ||
          path === "/api/group/sendmsg" ||
          path === "/api/group/mention" ||
          path === "/api/group/quote" ||
          path === "/api/message/sticker" ||
          path === "/api/message/photo_original/send" ||
          path === "/api/group/photo_original/send" ||
          path === "/api/message/asyncfile/msg" ||
          path === "/api/group/asyncfile/msg"
        ) {
          const mid = `zmsg_${++msgCounter}`;
          return encodeZaloResp({ msgId: mid, cliMsgId: String(decParams.clientId ?? `zcli_${msgCounter}`) });
        }
        if (path === "/api/friend/profile/get") {
          const phone = String(decParams.phone ?? "");
          if (phone.endsWith("999999999")) {
            return Response.json({ error_code: 216, error_message: "User not found", data: "" });
          }
          // RS #555: simulate Zalo error codes (216/219 search disabled/not found, 212 invalid, 114 rate limit, HTTP 500, empty data)
          if (phone === "84900000216") {
            return Response.json({ error_code: 216, error_message: "User not found or search disabled", data: "" });
          }
          if (phone === "84900000219") {
            return Response.json({ error_code: 219, error_message: "Search by phone blocked", data: "" });
          }
          if (phone === "84900000212") {
            return Response.json({ error_code: 212, error_message: "Invalid phone number", data: "" });
          }
          if (phone === "84900000114") {
            return Response.json({ error_code: 114, error_message: "Rate limited", data: "" });
          }
          if (phone === "84900000122") {
            return Response.json({ error_code: 122, error_message: "Blocked stranger lookup", data: "" });
          }
          if (phone === "84900000221") {
            return Response.json({ error_code: 221, error_message: "Rate limited 221", data: "" });
          }
          if (phone === "84900000500") {
            return new Response("upstream error", { status: 500 });
          }
          if (phone === "84900000000") {
            return encodeZaloResp(null);
          }
          // Return UTF-16 surrogate pair escape \uD83D\uDE80 (🚀) in display_name to verify GA-M1!
          const uid = phone.endsWith("901234567") ? "uid_901" : `uid_0${phone.replace(/^84/, "")}`;
          const rawJson = `{"uid":"${uid}","display_name":"Khach \\uD83D\\uDE80 ${phone}","avatar":"https://avatar.mock.zalo.local/u.jpg"}`;
          const enc = aesCbcEncrypt(SECRET_KEY_RAW, rawJson, "base64");
          return Response.json({ error_code: 0, error_message: "Successful.", data: enc });
        }
        if (path === "/api/message/mforward" || path === "/api/group/mforward") {
          return encodeZaloResp({
            success: [{ msgId: `fwd_${++msgCounter}` }],
            failed: [],
          });
        }
        if (path === "/api/message/reaction" || path === "/api/group/reaction") {
          return encodeZaloResp({ ok: true });
        }
        if (path === "/api/message/undo" || path === "/api/group/undomsg") {
          return encodeZaloResp({ status: 1 });
        }
        if (path === "/api/message/sticker/suggest/stickers") {
          return encodeZaloResp({
            sugg_sticker: [
              { id: 1001, cateId: 50, type: 1, stickerWebpUrl: "https://stk.mock/1001.webp", text: "hi" },
              { id: 1002, cateId: 50, type: 1, stickerUrl: "https://stk.mock/1002.png", text: "hello" },
              { id: 1003, cateId: 51, type: 2, stickerSpriteUrl: "https://stk.mock/1003.png", text: "wave" },
            ],
          });
        }
        if (path === "/api/message/sticker/sticker_detail") {
          const sid = Number(decParams.sid ?? 1001);
          if (sid === 1002) {
            return encodeZaloResp({
              id: sid,
              catId: 52,
              type: 2,
              stickerWebpUrl: "",
              stickerUrl: `https://stk.mock/${sid}.png`,
              text: "detail-fallback",
            });
          }
          return encodeZaloResp({
            id: sid,
            cateId: 50,
            type: 1,
            stickerWebpUrl: `https://stk.mock/${sid}.webp`,
            text: "detail",
          });
        }
        if (path === "/api/group/getmg-v2") {
          const gvm = JSON.parse(String(decParams.gridVerMap ?? "{}"));
          if ("grp_comm_443" in gvm) {
            return encodeZaloResp({
              gridInfoMap: {
                grp_comm_443: {
                  groupId: "grp_comm_443",
                  name: "Cong Dong Ban Hang Moi",
                  fullAvt: "https://av.mock/comm-full.jpg",
                  creatorId: "uid_c_owner",
                  adminIds: ["uid_c_admin"],
                  memVerList: ["uid_c_owner_0", "uid_c_admin_0"],
                  totalMember: 150,
                  setting: { lockViewMember: 1 },
                },
              },
            });
          }
          if ("grp_big_65" in gvm) {
            const memVerList = Array.from({ length: 65 }, (_, idx) => `uid_big_${String(idx + 1).padStart(2, "0")}_0`);
            return encodeZaloResp({
              gridInfoMap: {
                grp_big_65: {
                  groupId: "grp_big_65",
                  name: "Nhom Lon 65 Thanh Vien",
                  avt: "https://av.mock/big65.jpg",
                  creatorId: "uid_big_01",
                  adminIds: ["uid_big_02", "uid_big_03"],
                  memVerList,
                  totalMember: 65,
                  setting: { lockViewMember: 0 },
                },
              },
            });
          }
          return encodeZaloResp({
            gridInfoMap: {
              grp_team_1: {
                groupId: "grp_team_1",
                name: "Nhom Ban Hang",
                fullAvt: "https://av.mock/group-full.jpg",
                avt: "https://av.mock/group-small.jpg",
                creatorId: "uid_m1",
                adminIds: ["uid_m2"],
                memVerList: ["uid_m1_0", "uid_m2_0", "uid_m3_0"],
              },
            },
          });
        }
        if (path === "/api/group/link/detail") {
          const gid = String(decParams.grid ?? "");
          if (gid === "grp_comm_443") {
            return encodeZaloResp({ link: "https://zalo.me/g/comm-rs443", enabled: 1 });
          }
          if (gid === "grp_big_65") {
            return Response.json({ error_code: 1001, error_message: "Link disabled", data: "" });
          }
          return encodeZaloResp({ enabled: 0 });
        }
        if (path === "/api/group/link/ginfo") {
          const mpage = Number(decParams.mpage ?? 1);
          if (decParams.link === "https://zalo.me/g/comm-rs443") {
            if (mpage === 1) {
              return encodeZaloResp({
                groupId: "grp_comm_443",
                creatorId: "uid_c_owner",
                adminIds: ["uid_c_admin"],
                currentMems: [
                  { id: "uid_c_link1", dName: "Link Member 1", zaloName: "lm1", avatar: "https://av.mock/l1.jpg" },
                  { id: "uid_c_owner", dName: "", zaloName: "", avatar: "" },
                ],
                hasMoreMember: 1,
              });
            }
            if (mpage === 2) {
              return encodeZaloResp({
                groupId: "grp_comm_443",
                currentMems: [
                  { id: "uid_c_link2", dName: "", zaloName: "Link ZaloName 2", avatar: "https://av.mock/l2.jpg" },
                ],
                hasMoreMember: 0,
              });
            }
          }
          return encodeZaloResp({ currentMems: [], hasMoreMember: 0 });
        }
        if (path === "/api/board/list") {
          const gid = String(decParams.group_id ?? "");
          if (gid === "grp_comm_443" && Number(decParams.page ?? 1) === 1) {
            return encodeZaloResp({
              items: [
                {
                  boardType: 1,
                  data: {
                    creatorId: "uid_c_board_creator",
                    params: JSON.stringify({ authorId: "uid_c_board_param", pollId: 7001 }),
                  },
                },
                {
                  boardType: 3,
                  data: {
                    poll_id: 7002,
                    creator: "uid_c_poll_creator",
                  },
                },
              ],
              count: 2,
            });
          }
          return encodeZaloResp({ items: [], count: 0 });
        }
        if (path === "/api/poll/detail") {
          const pid = Number(decParams.poll_id ?? 0);
          if (pid === 7001) {
            return encodeZaloResp({
              poll_id: 7001,
              creator: "uid_c_p7001_creator",
              options: [
                { option_id: 1, voters: ["uid_c_p7001_v1", "uid_c_p7001_v2", "-1", "0"] },
              ],
            });
          }
          if (pid === 7002) {
            return encodeZaloResp({
              poll_id: 7002,
              creatorId: "uid_c_p7002_creator",
              options: [
                { option_id: 1, voters: ["uid_c_p7002_v1"] },
              ],
            });
          }
          return Response.json({ error_code: 404, error_message: "Poll not found", data: "" });
        }
        if (path === "/api/social/group/members") {
          const reqList: string[] = Array.isArray(decParams.friend_pversion_map) ? decParams.friend_pversion_map : [];
          if (reqList.some((x) => x.startsWith("uid_big_"))) {
            const profiles: Record<string, any> = {};
            for (const entry of reqList) {
              const uid = entry.replace(/_0$/, "");
              profiles[uid] = {
                displayName: `Thanh Vien ${uid}`,
                avatar: `https://av.mock/${uid}.jpg`,
                zaloName: uid,
              };
            }
            return encodeZaloResp({ profiles });
          }
          if (reqList.some((x) => x.startsWith("uid_c_"))) {
            const profiles: Record<string, any> = {};
            for (const entry of reqList) {
              const uid = entry.replace(/_0$/, "");
              if (uid === "uid_c_lead") {
                // Empty displayName/zaloName must NEVER clobber existing display_name in DB!
                profiles[uid] = { displayName: "", zaloName: "", avatar: "https://av.mock/lead-new.jpg" };
              } else if (uid === "uid_c_owner") {
                profiles[uid] = { displayName: "Chu Cong Dong", avatar: "https://av.mock/c-owner.jpg" };
              } else if (uid === "uid_c_admin") {
                profiles[uid] = { displayName: "Pho Cong Dong", avatar: "https://av.mock/c-admin.jpg" };
              } else if (uid === "uid_c_link1" || uid === "uid_c_link2") {
                // Omit from profiles to ensure names from link preview are preserved
              } else {
                profiles[uid] = { displayName: `Mem ${uid}`, avatar: `https://av.mock/${uid}.jpg` };
              }
            }
            return encodeZaloResp({ profiles });
          }
          // Include UTF-16 surrogate pair \uD83D\uDE80 (🚀) in displayName
          const rawJson =
            '{"profiles":{"uid_m1":{"displayName":"Minh \\uD83D\\uDE80 Truong","avatar":"https://av.mock/m1.jpg","zaloName":"minhtruong"},"uid_m2":{"displayName":"Lan Pho","avatar":"https://av.mock/m2.jpg","zaloName":"lanpho"},"uid_m3":{"displayName":"Nam Thanh Vien","avatar":"https://av.mock/m3.jpg","zaloName":"namtv"}}}';
          const enc = aesCbcEncrypt(SECRET_KEY_RAW, rawJson, "base64");
          return Response.json({ error_code: 0, error_message: "Successful.", data: enc });
        }
        if (path === "/api/cm/getrecentv2" || path === "/api/cm/getoldv2") {
          return encodeZaloResp({
            groupMsgs: [
              { msgId: "gh_1", cliMsgId: "gc_1", uidFrom: "uid_m1", content: "Chao ca nhom", ts: "1734220800000" },
              { msgId: "gh_2", cliMsgId: "gc_2", uidFrom: "uid_m2", content: "Bao cao doanh so hom nay", ts: "1734220860000" },
            ],
          });
        }

        return Response.json({ error_code: -1, error_message: `unexpected path: ${path}` }, { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    // Initialize isolated SQLite DB with full production schema + zalo_sessions + leads & templates
    db = new Database(dbPath);
    applyConvSchema(db);
    // Use this suite's slim leads/templates/zalo_sessions fixtures instead of the full legacy shapes.
    db.exec("DROP TABLE IF EXISTS zalo_sessions; DROP TABLE IF EXISTS leads; DROP TABLE IF EXISTS templates;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        company TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        value REAL NOT NULL DEFAULT 0.0,
        last_activity TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        about TEXT,
        address TEXT,
        has_zalo INTEGER DEFAULT NULL,
        zalo_reached INTEGER NOT NULL DEFAULT 0,
        zalo_uid TEXT,
        zalo_status TEXT DEFAULT 'UNTESTED'
      );
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'zalo',
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS zalo_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        imei TEXT NOT NULL UNIQUE,
        user_agent TEXT NOT NULL,
        cookies_json TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'vi',
        zalo_uid TEXT,
        display_name TEXT,
        avatar TEXT,
        auth_status TEXT NOT NULL DEFAULT 'valid',
        last_verified_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create 3-chunk file (> 4 MiB = 2 MiB + 2 MiB + 64 KiB) to thoroughly prove GA-B6!
    const spoolFile1 = join(dataDir, "big_report.pdf");
    const spoolFile2 = join(dataDir, "photo.png");
    bigFileExpected = randomBytes(2 * 2097152 + 65536);
    writeFileSync(spoolFile1, bigFileExpected);
    // Valid minimal 1x1 PNG header + bytes
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d44e0000000049454e44ae426082",
      "hex",
    );
    writeFileSync(spoolFile2, pngBytes);

    const now = "2026-12-15T00:00:00Z";
    // Include literal JSON surrogate pair escape \uD83D\uDE80 in cookies_json to prove GA-M1 in zca_context.rul!
    const cookiesJson = '[{"name":"zpw_sek","value":"mock_\\uD83D\\uDE80_val","domain":"127.0.0.1","path":"/"}]';
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
      VALUES
        (1, 'zalo', 'IMEI-001', 'Sales Zalo 1', 'connected', '${now}', '${now}'),
        (2, 'zalo', 'IMEI-002', 'Sales Zalo 2', 'connected', '${now}', '${now}'),
        (3, 'zalo', 'IMEI-003', 'Disconnected Zalo', 'disconnected', '${now}', '${now}');

      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, zalo_uid, display_name, auth_status)
      VALUES
        ('IMEI-001', 'Mozilla/5.0 RustSale-Test', '${cookiesJson}', 'vi', '84900001111', 'Sales Zalo 1', 'valid'),
        ('IMEI-002', 'Mozilla/5.0 RustSale-Test', '${cookiesJson}', 'vi', '84900002222', 'Sales Zalo 2', 'valid'),
        ('IMEI-003', 'Mozilla/5.0 RustSale-Test', '${cookiesJson}', 'vi', '84900003333', 'Disconnected Zalo', 'expired');

      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES
        (10, 1, 'uid_alice',  'direct', 'Alice Nguyen', '${now}', '${now}'),
        (20, 1, 'grp_team_1', 'group',  'Nhom Ban Hang', '${now}', '${now}'),
        (30, 2, 'uid_bob',    'direct', 'Bob Tran', '${now}', '${now}'),
        (40, 3, 'uid_disc',   'direct', 'Disconnected Chat', '${now}', '${now}');

      INSERT INTO messages (id, conversation_id, direction, provider_message_id, provider_client_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
      VALUES
        (100, 10, 'outbound', 'pmsg_100', 'cmsg_100', 'text', 'Tin nhan goc 100', '{}', '${now}', '${now}', 'sent'),
        (101, 10, 'inbound',  'pmsg_101', 'cmsg_101', 'text', 'Tin nhan den 101', '{}', '${now}', '${now}', 'received'),
        (102, 10, 'outbound', NULL,       'cmsg_102', 'text', 'Tin dang gui',     '{}', '${now}', '${now}', 'pending'),
        (103, 20, 'outbound', 'pmsg_103', 'cmsg_103', 'text', 'Tin nhom 103',     '{}', '${now}', '${now}', 'sent'),
        (104, 10, 'inbound',  'pmsg_104', 'cmsg_104', 'image', NULL,               '{}', '${now}', '${now}', 'received'),
        (105, 20, 'inbound',  'pmsg_105', 'cmsg_105', 'image', '',                 '{}', '${now}', '${now}', 'received'),
        (106, 10, 'inbound',  NULL,       NULL,       'image', NULL,               '{}', '${now}', '${now}', 'received'),
        (107, 20, 'inbound',  'pmsg_107', 'cmsg_107', 'text', 'Tin nhom nguoi khac', '{}', '${now}', '${now}', 'received');

      INSERT INTO templates (id, name, channel, content)
      VALUES (1, 'Chao khach', 'zalo', 'Xin chao anh chi tu RustSale v4!');

      INSERT INTO leads (id, name, phone, zalo_uid, zalo_reached)
      VALUES
        (1, 'Khach A', '0901234567', NULL, 0),
        (2, 'Khach B', '0902222222', 'uid_existing_2', 0),
        (3, 'Khach C', '0999999999', NULL, 0);
    `);

    const insStage = db.prepare(
      `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insStage.run("s1", 10, "stage-ok-1", "file", "application/pdf", "big_report.pdf", bigFileExpected.length, spoolFile1, "staged", "2099-01-01T00:00:00Z", now);
    insStage.run("s2", 10, "stage-ok-2", "image", "image/png", "photo.png", pngBytes.length, spoolFile2, "staged", "2099-01-01T00:00:00Z", now);
    insStage.run("s3", 10, "stage-claimed", "file", "application/pdf", "used.pdf", 10, spoolFile1, "claimed", "2099-01-01T00:00:00Z", now);
    insStage.run("s4", 10, "stage-expired", "file", "application/pdf", "old.pdf", 10, spoolFile1, "expired", "2020-01-01T00:00:00Z", now);

    // Spawn the real 0-stub binary (auto-logs in via GA-B4 getLoginInfo and connects WSS via GA-B5!)
    worker = new WorkerClient(binPath, dataDir, baseUrl);
    const { reply: pingRes } = await worker.rpc("ping");
    expect(pingRes.ok).toBe("pong");
    expect(loginInfoCalls).toBeGreaterThanOrEqual(1);
    // GA-M1: Fetch decodes HTTP headers as Latin-1; verify raw bytes are exact 4-byte UTF-8 F0 9F 9A 80 (🚀)!
    const cookieUtf8 = Buffer.from(seenLoginCookieHeader, "latin1").toString("utf8");
    expect(cookieUtf8).toContain("zpw_sek=mock_🚀_val");
  });

  afterAll(async () => {
    await worker?.close();
    try {
      server?.stop(true);
    } catch {}
    try {
      db?.close();
    } catch {}
    for (const d of [dataDir, buildDir]) {
      if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  test("1. conversationNetwork.sendZaloFriendRequest (targetUid & Gate B userId/accountId aliases + errors)", async () => {
    const missing = await worker.rpc("conversationNetwork.sendZaloFriendRequest", { channelAccountId: 1 });
    expect(missing.reply.err?.code).toBe(-311);

    const disc = await worker.rpc("conversationNetwork.sendZaloFriendRequest", {
      channelAccountId: 3,
      targetUid: "uid_target_99",
    });
    expect(disc.reply.err?.code).toBe(-301);

    calls.length = 0;
    const ok = await worker.rpc("conversationNetwork.sendZaloFriendRequest", {
      conversationId: 10,
      targetUid: "uid_target_88",
      message: "Ket ban nhe!",
    });
    expect(ok.reply.ok).toEqual({
      sent: true,
      targetUid: "uid_target_88",
      channelAccountId: 1,
    });
    expect(calls[0].path).toBe("/api/friend/sendreq");
    expect(calls[0].params.toid).toBe("uid_target_88");
    expect(calls[0].params.msg).toBe("Ket ban nhe!");

    // Gate B alias shape: { accountId, userId, message }
    calls.length = 0;
    const alias = await worker.rpc("conversationNetwork.sendZaloFriendRequest", {
      accountId: 1,
      userId: "84911222333",
      message: "Xin chao Gate B!",
    });
    expect(alias.reply.ok).toEqual({
      sent: true,
      targetUid: "84911222333",
      channelAccountId: 1,
    });
    expect(calls[0].path).toBe("/api/friend/sendreq");
    expect(calls[0].params.toid).toBe("84911222333");
  });

  test("2. conversationActions.sendMessage (text+quote, group @mention, sticker, GA-B6 3-chunk upload, error codes)", async () => {
    const dirMention = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Hello @Alice",
      mentions: [{ startUtf16: 6, lengthUtf16: 6, externalId: "uid_alice" }],
    });
    expect(dirMention.reply.err?.code).toBe(-327);

    const badMention = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 20,
      text: "Hi",
      mentions: [{ startUtf16: -1, lengthUtf16: 5, externalId: "uid_m1" }],
    });
    expect(badMention.reply.err?.code).toBe(-325);

    const badQuote = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Tra loi tin chua gui",
      replyToMessageId: 102,
    });
    expect(badQuote.reply.err?.code).toBe(-306);

    // Text + Quote
    calls.length = 0;
    const textQuote = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Cam on ban da lien he!",
      replyToMessageId: 100,
    });
    expect(textQuote.reply.ok.conversationId).toBe(10);
    expect(textQuote.reply.ok.direction).toBe("outbound");
    expect(textQuote.reply.ok.contentType).toBe("text");
    expect(textQuote.reply.ok.textContent).toBe("Cam on ban da lien he!");
    expect(textQuote.reply.ok.replyToMessageId).toBe(100);
    expect(calls[0].path).toBe("/api/message/quote");

    // Group text + @mention
    calls.length = 0;
    const grpMention = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 20,
      text: "Chao @Minh nhe",
      mentions: [{ startUtf16: 5, lengthUtf16: 5, externalId: "uid_m1" }],
    });
    expect(grpMention.reply.ok.conversationId).toBe(20);
    expect(calls[0].path).toBe("/api/group/mention");

    // Sticker
    calls.length = 0;
    const stk = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      sticker: { stickerId: 1001, cateId: 50, stickerType: 1 },
    });
    expect(stk.reply.ok.contentType).toBe("sticker");
    expect(calls[0].path).toBe("/api/message/sticker");
    expect(calls[0].params.stickerId).toBe(1001);

    // Staged attachment errors
    const claimed = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-claimed",
    });
    expect(claimed.reply.err?.code).toBe(-303);

    const expired = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-expired",
    });
    expect(expired.reply.err?.code).toBe(-302);

    // GA-B6: Real 3-chunk multipart upload (4.06 MiB = 2 MiB + 2 MiB + 64 KiB) with byte-for-byte integrity check!
    calls.length = 0;
    uploadedChunks.clear();
    const media = await worker.rpc("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-ok-1",
    });
    expect(media.reply.ok.conversationId).toBe(10);
    expect(uploadedChunks.size).toBe(3);
    const reassembled = Buffer.concat([
      uploadedChunks.get(1)!,
      uploadedChunks.get(2)!,
      uploadedChunks.get(3)!,
    ]);
    expect(reassembled.length).toBe(bigFileExpected.length);
    expect(Buffer.compare(reassembled, bigFileExpected)).toBe(0);

    const stRow = db
      .prepare("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id='stage-ok-1'")
      .get() as any;
    expect(stRow.status).toBe("claimed");
    const attRow = db
      .prepare("SELECT file_name, size_bytes FROM message_attachments WHERE message_id=?")
      .get(media.reply.ok.id) as any;
    expect(attRow.file_name).toBe("big_report.pdf");
    expect(attRow.size_bytes).toBe(bigFileExpected.length);
  });

  test("3. conversationActions.sendBatch (multi-part text + sticker + staged photo)", async () => {
    calls.length = 0;
    const res = await worker.rpc("conversationActions.sendBatch", {
      conversationId: 10,
      clientBatchId: "batch-client-01",
      parts: [
        { kind: "text", text: "Gui kem bao gia va hinh anh:" },
        { kind: "sticker", stickerId: 1002, cateId: 50, stickerType: 1 },
        { kind: "attachment", stagedAttachmentId: "stage-ok-2" },
      ],
    });
    expect(res.reply.ok.batchId).toBe("batch-client-01");
    expect(res.reply.ok.clientBatchId).toBe("batch-client-01");
    expect(res.reply.ok.status).toBe("sent");
    expect(res.reply.ok.messages).toHaveLength(3);

    const batchRow = db
      .prepare("SELECT status, client_batch_id, part_count FROM message_send_batches WHERE client_batch_id='batch-client-01'")
      .get() as any;
    expect(batchRow.status).toBe("sent");
    expect(batchRow.part_count).toBe(3);
  });

  test("4. conversationNetwork.startDirect (phone lookup via find_user + GA-M1 surrogate pair 🚀 + send_message)", async () => {
    calls.length = 0;
    const res = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0908887777",
      displayName: "Khach Moi",
      initialMessage: "Xin chao khach moi!",
    });
    expect(res.reply.ok.conversationId).toBeGreaterThan(0);
    expect(res.reply.ok.messageId).toBeGreaterThan(0);
    expect(res.reply.ok.channelAccountId).toBe(1);
    expect(res.reply.ok.externalThreadId).toBe("uid_0908887777");
    expect(calls.map((c) => c.path)).toEqual(["/api/friend/profile/get", "/api/message/sms"]);

    const convRow = db
      .prepare("SELECT external_thread_id, kind, title FROM channel_conversations WHERE id=?")
      .get(res.reply.ok.conversationId) as any;
    expect(convRow.external_thread_id).toBe("uid_0908887777");
    expect(convRow.kind).toBe("direct");
    expect(convRow.title).toBe("Khach Moi");
  });

  test("5. conversationNetwork.forwardMessage (-320 account mismatch, -319 only when no text and no id, -328 media source, text direct + group)", async () => {
    const mismatch = await worker.rpc("conversationNetwork.forwardMessage", {
      clientOperationId: "fwd-mismatch-01",
      sourceMessageId: 100,
      targetConversationIds: [30],
    });
    expect(mismatch.reply.err?.code).toBe(-320);

    // -319 only when the source has neither text nor provider id.
    const noText = await worker.rpc("conversationNetwork.forwardMessage", {
      clientOperationId: "fwd-notext-01",
      sourceMessageId: 106,
      targetConversationIds: [20],
    });
    expect(noText.reply.err?.code).toBe(-319);
    expect(noText.reply.err?.message).toContain("forward_source_missing_provider_ids");

    // Media/no-text source that has ids is a different, explicit error (-328), not -319.
    for (const [id, target] of [[104, 20], [105, 10]] as const) {
      const media = await worker.rpc("conversationNetwork.forwardMessage", {
        clientOperationId: `fwd-media-${id}`,
        sourceMessageId: id,
        targetConversationIds: [target],
      });
      expect(media.reply.err?.code).toBe(-328);
      expect(media.reply.err?.message).toContain("forward_source_unsupported");
    }

    // Text without provider id (pending outbound) no longer needs a provider id.
    calls.length = 0;
    const noPid = await worker.rpc("conversationNetwork.forwardMessage", {
      clientOperationId: "fwd-nopid-01",
      sourceMessageId: 102,
      targetConversationIds: [20],
    });
    expect(noPid.reply.ok.status).toBe("sent");
    expect(calls[0].path).toBe("/api/group/mforward");

    // Text to a direct conversation.
    calls.length = 0;
    const direct = await worker.rpc("conversationNetwork.forwardMessage", {
      sourceMessageId: 103,
      clientOperationId: "fwd-direct-01",
      targetConversationIds: [10],
    });
    expect(direct.reply.ok.status).toBe("sent");
    expect(calls[0].path).toBe("/api/message/mforward");

    // Text of an inbound group message (group source) to a group target.
    calls.length = 0;
    const grp = await worker.rpc("conversationNetwork.forwardMessage", {
      sourceMessageId: 107,
      clientOperationId: "fwd-group-src-01",
      targetConversationIds: [20],
    });
    expect(grp.reply.ok.status).toBe("sent");
    expect(calls[0].path).toBe("/api/group/mforward");

    calls.length = 0;
    const ok = await worker.rpc("conversationNetwork.forwardMessage", {
      sourceMessageId: 100,
      clientOperationId: "fwd-op-01",
      targetConversationIds: [20],
    });
    expect(ok.reply.ok.sourceMessageId).toBe(100);
    expect(ok.reply.ok.status).toBe("sent");
    expect(calls[0].path).toBe("/api/group/mforward");

    const fwdTarget = db
      .prepare("SELECT status, target_conversation_id FROM message_forward_targets WHERE client_operation_id='fwd-op-01'")
      .get() as any;
    expect(fwdTarget.status).toBe("sent");
    expect(fwdTarget.target_conversation_id).toBe(20);
  });

  test("6. conversationNetwork.setReaction (numeric id + Gate B string provider_message_id & icon alias)", async () => {
    calls.length = 0;
    const add = await worker.rpc("conversationNetwork.setReaction", {
      clientMutationId: "mut-heart-add",
      messageId: 100,
      reaction: "heart",
      active: true,
    });
    expect(add.reply.ok.clientMutationId).toBe("mut-heart-add");
    expect(add.reply.ok.messageId).toBe(100);
    expect(add.reply.ok.reaction).toBe("heart");
    expect(add.reply.ok.requestedActive).toBe(true);
    expect(add.reply.ok.status).toBe("succeeded");
    expect(calls[0].path).toBe("/api/message/reaction");

    let row = db
      .prepare("SELECT removed_at FROM message_reactions WHERE message_id=100 AND reaction='heart'")
      .get() as any;
    expect(row.removed_at).toBeNull();

    // Gate B shape: string provider_message_id + icon alias
    calls.length = 0;
    const aliasAdd = await worker.rpc("conversationNetwork.setReaction", {
      messageId: "pmsg_100",
      icon: "/-heart",
      active: true,
    });
    expect(aliasAdd.reply.ok.messageId).toBe(100);
    expect(aliasAdd.reply.ok.status).toBe("succeeded");

    // Remove reaction
    calls.length = 0;
    const rem = await worker.rpc("conversationNetwork.setReaction", {
      clientMutationId: "mut-heart-rem",
      messageId: 100,
      reaction: "heart",
      active: false,
    });
    expect(rem.reply.ok.requestedActive).toBe(false);
    expect(rem.reply.ok.status).toBe("succeeded");

    row = db
      .prepare("SELECT removed_at FROM message_reactions WHERE message_id=100 AND reaction='heart'")
      .get() as any;
    expect(row.removed_at).not.toBeNull();
  });

  test("7. conversationNetwork.recallMessage (rejects inbound -310, recalls outbound, rejects double -310)", async () => {
    const inbound = await worker.rpc("conversationNetwork.recallMessage", { messageId: 101 });
    expect(inbound.reply.err?.code).toBe(-310);

    calls.length = 0;
    const ok = await worker.rpc("conversationNetwork.recallMessage", { messageId: 100 });
    expect(ok.reply.ok.id).toBe(100);
    expect(ok.reply.ok.status).toBe("removed");
    expect(calls[0].path).toBe("/api/message/undo");

    const row = db.prepare("SELECT status, removed_at FROM messages WHERE id=100").get() as any;
    expect(row.status).toBe("removed");
    expect(row.removed_at).not.toBeNull();

    const again = await worker.rpc("conversationNetwork.recallMessage", { messageId: 100 });
    expect(again.reply.err?.code).toBe(-310);
  });

  test("8 & 9. conversationNetwork.searchStickers and stickerDetail", async () => {
    calls.length = 0;
    const search = await worker.rpc("conversationNetwork.searchStickers", {
      conversationId: 10,
      keyword: "hello",
      limit: 2,
    });
    expect(search.reply.ok).toHaveLength(2);
    expect(search.reply.ok[0]).toEqual({
      stickerId: 1001,
      cateId: 50,
      stickerType: 1,
      url: "https://stk.mock/1001.webp",
    });
    expect(search.reply.ok[1]).toEqual({
      stickerId: 1002,
      cateId: 50,
      stickerType: 1,
      url: "https://stk.mock/1002.png",
    });
    expect(calls[0].path).toBe("/api/message/sticker/suggest/stickers");

    calls.length = 0;
    const detail = await worker.rpc("conversationNetwork.stickerDetail", {
      conversationId: 10,
      stickerId: 1001,
    });
    expect(detail.reply.ok).toEqual({
      stickerId: 1001,
      cateId: 50,
      stickerType: 1,
      url: "https://stk.mock/1001.webp",
    });
    expect(calls[0].path).toBe("/api/message/sticker/sticker_detail");

    // Empty stickerWebpUrl falls back to stickerUrl + catId alias
    const detailFallback = await worker.rpc("conversationNetwork.stickerDetail", {
      conversationId: 10,
      stickerId: 1002,
    });
    expect(detailFallback.reply.ok).toEqual({
      stickerId: 1002,
      cateId: 52,
      stickerType: 2,
      url: "https://stk.mock/1002.png",
    });
  });

  test("10. conversationNetwork.deepScanGroupMembers (hydrates profiles + upserts identities & participants with roles)", async () => {
    calls.length = 0;
    const res = await worker.rpc("conversationNetwork.deepScanGroupMembers", { conversationId: 20 });
    expect(res.reply.ok.discovered_count).toBe(3);
    expect(res.reply.ok.profile_hydrated_count).toBe(3);
    expect(res.reply.ok.membership_complete).toBe(true);
    expect(res.reply.ok.warning).toBeNull();
    expect(res.reply.ok.members).toHaveLength(3);
    expect(res.reply.ok.members[0]).toMatchObject({
      external_id: "uid_m1",
      display_name: "Minh 🚀 Truong",
      avatar_url: "https://av.mock/m1.jpg",
      participant_role: "owner",
      lead_id: null,
      lead_name: null,
      categories: [],
    });
    expect(res.reply.ok.members[1]).toMatchObject({
      external_id: "uid_m2",
      display_name: "Lan Pho",
      avatar_url: "https://av.mock/m2.jpg",
      participant_role: "admin",
    });
    expect(res.reply.ok.members[2]).toMatchObject({
      external_id: "uid_m3",
      display_name: "Nam Thanh Vien",
      avatar_url: "https://av.mock/m3.jpg",
      participant_role: "member",
    });
    expect(calls.map((c) => c.path)).toEqual([
      "/api/group/getmg-v2",
      "/api/group/link/detail",
      "/api/board/list",
      "/api/social/group/members",
    ]);
    expect(res.events).toContainEqual({
      event: "conversation-invalidated",
      data: {
        conversationId: 20,
        leadId: null,
        channel: "zalo",
        reason: "profile",
        messageId: null,
        channelAccountId: 1,
      },
    });

    // M2 (#401): group avatar from get_group_info (fullAvt preferred over avt) is persisted on the conversation,
    // and member avatars land on channel_identities.
    const grp = db.prepare("SELECT avatar_url FROM channel_conversations WHERE id = 20").get() as any;
    expect(grp.avatar_url).toBe("https://av.mock/group-full.jpg");
    const mav = db
      .prepare("SELECT external_id, avatar_url FROM channel_identities WHERE external_id IN ('uid_m1','uid_m2','uid_m3') ORDER BY external_id")
      .all() as any[];
    expect(mav).toEqual([
      { external_id: "uid_m1", avatar_url: "https://av.mock/m1.jpg" },
      { external_id: "uid_m2", avatar_url: "https://av.mock/m2.jpg" },
      { external_id: "uid_m3", avatar_url: "https://av.mock/m3.jpg" },
    ]);

    const parts = db
      .prepare(
        `SELECT ci.external_id, ci.display_name, cp.participant_role
         FROM conversation_participants cp
         JOIN channel_identities ci ON ci.id = cp.identity_id
         WHERE cp.conversation_id = 20
         ORDER BY ci.external_id`,
      )
      .all() as any[];
    expect(parts).toEqual([
      { external_id: "uid_m1", display_name: "Minh 🚀 Truong", participant_role: "owner" },
      { external_id: "uid_m2", display_name: "Lan Pho", participant_role: "admin" },
      { external_id: "uid_m3", display_name: "Nam Thanh Vien", participant_role: "member" },
    ]);
  });

  test("11. conversationNetwork.syncZaloGroupHistory (idempotent group history backfill)", async () => {
    calls.length = 0;
    const first = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
    expect(first.reply.ok).toBe(2);
    expect(calls[0].path).toBe("/api/cm/getrecentv2");

    const second = await worker.rpc("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
    expect(second.reply.ok).toBe(0);

    const rows = db
      .prepare(
        "SELECT provider_message_id, text_content FROM messages WHERE conversation_id=20 AND provider_message_id IN ('gh_1','gh_2') ORDER BY provider_message_id",
      )
      .all() as any[];
    expect(rows).toEqual([
      { provider_message_id: "gh_1", text_content: "Chao ca nhom" },
      { provider_message_id: "gh_2", text_content: "Bao cao doanh so hom nay" },
    ]);
  });

  test("12. campaigns.startZaloOutreach (rotates IMEIs via zdb.buf, resolves phone, sends, updates leads, emits events)", async () => {
    calls.length = 0;
    const { reply, events } = await worker.rpc("campaigns.startZaloOutreach", {
      template_id: 1,
      lead_ids: [1, 2, 3],
      imeis: ["IMEI-001", "IMEI-002"],
    });
    expect(reply.ok).toEqual({
      queued: 2,
      skipped: 1,
      skipped_leads: [3],
    });

    const smsCalls = calls.filter((c) => c.path === "/api/message/sms");
    expect(smsCalls).toHaveLength(2);
    expect(smsCalls[0].params.toid).toBe("uid_901");
    expect(smsCalls[1].params.toid).toBe("uid_existing_2");

    expect(events).toHaveLength(3);
    expect(events.map((e) => e.event)).toEqual([
      "zalo-outreach-progress",
      "zalo-outreach-progress",
      "zalo-outreach-progress",
    ]);
    expect(events[0].data).toMatchObject({ leadId: 1, index: 1, total: 3, queued: 1, skipped: 0, status: "sent" });
    expect(events[1].data).toMatchObject({ leadId: 2, index: 2, total: 3, queued: 2, skipped: 0, status: "sent" });
    expect(events[2].data).toMatchObject({ leadId: 3, index: 3, total: 3, queued: 2, skipped: 1, status: "skipped" });

    const leads = db.prepare("SELECT id, zalo_uid, has_zalo, zalo_reached FROM leads ORDER BY id").all() as any[];
    expect(leads).toEqual([
      { id: 1, zalo_uid: "uid_901", has_zalo: 1, zalo_reached: 1 },
      { id: 2, zalo_uid: "uid_existing_2", has_zalo: null, zalo_reached: 1 },
      { id: 3, zalo_uid: null, has_zalo: null, zalo_reached: 0 },
    ]);
  });

  test("13. Gate B minimal-DB schema auto-migration parity (boot on minimal tables + friend request)", async () => {
    const miniDir = mkdtempSync(join(tmpdir(), "rsv4-gateb-mini-"));
    const miniDb = new Database(join(miniDir, "rustsale.db"));
    miniDb.exec(`
      CREATE TABLE channel_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        provider_account_key TEXT NOT NULL,
        display_name TEXT,
        connection_status TEXT NOT NULL DEFAULT 'disconnected',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE channel_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_account_id INTEGER NOT NULL,
        external_thread_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'direct',
        title TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        direction TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'text',
        text_content TEXT,
        status TEXT NOT NULL DEFAULT 'sent',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status)
      VALUES (10, 'zalo', '84900001111', 'Minimal Acc', 'connected');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title)
      VALUES (500, 10, '84911222333', 'direct', 'Minimal Target');
    `);
    miniDb.close();

    const miniWorker = new WorkerClient(binPath, miniDir, baseUrl);
    try {
      const p = await miniWorker.rpc("ping");
      expect(p.reply.ok).toBe("pong");
      // Verify auto-created zalo_sessions & migrated columns exist!
      const checkDb = new Database(join(miniDir, "rustsale.db"), { readonly: true });
      const cols = checkDb.prepare("PRAGMA table_info(channel_accounts)").all() as Array<{ name: string }>;
      expect(cols.map((c) => c.name)).toContain("avatar_url");
      expect(cols.map((c) => c.name)).toContain("self_external_id");
      const msgCols = checkDb.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
      expect(msgCols.map((c) => c.name)).toContain("provider_message_id");
      const zs = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='zalo_sessions'").get() as any;
      expect(zs?.name).toBe("zalo_sessions");
      checkDb.close();
    } finally {
      await miniWorker.close();
      rmSync(miniDir, { recursive: true, force: true });
    }
  });

  test("14. GB-B3: supports --flag=<val> CLI syntax (daemon execve) AND RUSTSALE_* env fallbacks", async () => {
    // 14a: --data-dir=<path>, --secret-store=file, --secrets-dir=<path>, --zalo-base-url=<url>
    const eqDir = mkdtempSync(join(tmpdir(), "rsv4-gbb3-eq-"));
    const eqSec = join(eqDir, "secrets");
    const eqProc = Bun.spawn({
      cmd: [
        binPath,
        "--stdio",
        `--data-dir=${eqDir}`,
        "--secret-store=file",
        `--secrets-dir=${eqSec}`,
        `--zalo-base-url=${baseUrl}`,
      ],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const stdin = eqProc.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify({ id: "eq-1", op: "ping", args: {} }) + "\n");
      stdin.write(JSON.stringify({ id: "eq-2", op: "conversationActions.sendMessage", args: { conversationId: 99999, text: "hi" } }) + "\n");
      stdin.end();
      const out = await new Response(eqProc.stdout).text();
      await eqProc.exited;
      const lines = out.trim().split("\n").map((l) => JSON.parse(l));
      expect(lines[0]).toEqual({ id: "eq-1", ok: "pong" });
      // -312 not_found proves SQLite DB was opened cleanly (NOT -314 sqlite database handle unavailable!)
      expect(lines[1].err?.code).toBe(-312);
      expect(existsSync(join(eqDir, "rustsale.db"))).toBe(true);
    } finally {
      rmSync(eqDir, { recursive: true, force: true });
    }

    // 14b: RUSTSALE_DATA_DIR + RUSTSALE_SECRET_STORE + RUSTSALE_SECRETS_DIR env fallbacks (no CLI flags)
    const envDir = mkdtempSync(join(tmpdir(), "rsv4-gbb3-env-"));
    const envProc = Bun.spawn({
      cmd: [binPath, "--stdio"],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        RUSTSALE_DATA_DIR: envDir,
        RUSTSALE_SECRET_STORE: "file",
        RUSTSALE_SECRETS_DIR: join(envDir, "secrets"),
        RUSTSALE_ZALO_BASE_URL: baseUrl,
      },
    });
    try {
      const stdin = envProc.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify({ id: "env-1", op: "ping", args: {} }) + "\n");
      stdin.write(JSON.stringify({ id: "env-2", op: "conversationActions.sendMessage", args: { conversationId: 99999, text: "hi" } }) + "\n");
      stdin.end();
      const out = await new Response(envProc.stdout).text();
      await envProc.exited;
      const lines = out.trim().split("\n").map((l) => JSON.parse(l));
      expect(lines[0]).toEqual({ id: "env-1", ok: "pong" });
      expect(lines[1].err?.code).toBe(-312);
      expect(existsSync(join(envDir, "rustsale.db"))).toBe(true);
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  });

  test("15. GB-B4: offline/seeded outbox queueing when enabled=1 & connected, strict -301 when disabled or disconnected", async () => {
    const qDir = mkdtempSync(join(tmpdir(), "rsv4-gbb4-queue-"));
    const qDb = new Database(join(qDir, "rustsale.db"));
    applyConvSchema(qDb);
    const now = "2026-12-15T00:00:00Z";
    const imgPath = join(qDir, "seal.png");
    writeFileSync(
      imgPath,
      Buffer.from(
        "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d44e0000000049454e44ae426082",
        "hex",
      ),
    );
    qDb.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
      VALUES
        (1, 'zalo', 'seeded-conn', 'Seeded Connected', 1, 'connected', '${now}', '${now}'),
        (2, 'zalo', 'seeded-dis',  'Seeded Disabled',  0, 'connected', '${now}', '${now}'),
        (3, 'zalo', 'seeded-off',  'Seeded Offline',   1, 'disconnected', '${now}', '${now}');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES
        (42, 1, 'z_c42', 'direct', 'Seeded Customer', '${now}', '${now}'),
        (43, 2, 'z_c43', 'direct', 'Disabled Acc Conv', '${now}', '${now}'),
        (44, 3, 'z_c44', 'direct', 'Disconnected Acc Conv', '${now}', '${now}');
      INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, ingested_at, status)
      VALUES (101, 42, 'inbound', 'ext_101', 'text', 'Xin chao', '${now}', 'received');
    `);
    qDb
      .prepare(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('st-q1', 42, 'stage-q-img', 'image', 'image/png', 'seal.png', 67, ?, 'staged', '2099-01-01T00:00:00Z', ?)`,
      )
      .run(imgPath, now);
    qDb.close();

    // No zalo_sessions rows at all (pure headless/seeded DB mode)!
    const qWorker = new WorkerClient(binPath, qDir, baseUrl);
    try {
      // 1. enabled=1 & connected -> queues text message (status='queued', deliveryStatus='queued')
      const rText = await qWorker.rpc("conversationActions.sendMessage", {
        conversationId: 42,
        text: "Queued offline reply",
        replyToMessageId: 101,
      });
      expect(rText.reply.ok.status).toBe("queued");
      expect(rText.reply.ok.deliveryStatus).toBe("queued");
      expect(rText.reply.ok.textContent).toBe("Queued offline reply");
      expect(rText.reply.ok.replyToMessageId).toBe(101);

      // 2. enabled=1 & connected -> queues sendBatch with staged image + caption
      const rBatch = await qWorker.rpc("conversationActions.sendBatch", {
        conversationId: 42,
        clientBatchId: "batch-q-1",
        parts: [
          { kind: "attachment", stagedAttachmentId: "stage-q-img" },
          { kind: "text", text: "Seal PNG" },
        ],
      });
      expect(rBatch.reply.ok.status).toBe("queued");
      expect(rBatch.reply.ok.deliveryStatus).toBe("queued");
      expect(rBatch.reply.ok.messages).toHaveLength(2);
      expect(rBatch.reply.ok.messages[0].status).toBe("queued");
      expect(rBatch.reply.ok.messages[1].status).toBe("queued");

      // 3. enabled=0 -> MUST still reject with -301 account_disconnected!
      const rDisabled = await qWorker.rpc("conversationActions.sendMessage", {
        conversationId: 43,
        text: "Should reject disabled",
      });
      expect(rDisabled.reply.err?.code).toBe(-301);

      // 4. connection_status='disconnected' -> MUST still reject with -301 account_disconnected!
      const rDisc = await qWorker.rpc("conversationActions.sendMessage", {
        conversationId: 44,
        text: "Should reject disconnected",
      });
      expect(rDisc.reply.err?.code).toBe(-301);

      // Verify SQLite persisted rows + message_attachments + claimed stage
      const vDb = new Database(join(qDir, "rustsale.db"), { readonly: true });
      const queuedMsgs = vDb
        .prepare("SELECT direction, content_type, text_content, status, sent_at FROM messages WHERE conversation_id=42 AND direction='outbound' ORDER BY id")
        .all() as any[];
      expect(queuedMsgs).toHaveLength(3);
      for (const m of queuedMsgs) {
        expect(m.status).toBe("queued");
        expect(m.sent_at).toBeNull();
      }
      const att = vDb.prepare("SELECT file_name, local_path FROM message_attachments WHERE message_id=?").get(rBatch.reply.ok.messages[0].id) as any;
      expect(att?.file_name).toBe("seal.png");
      expect(att?.local_path).toBe(imgPath);
      const batch = vDb.prepare("SELECT status FROM message_send_batches WHERE client_batch_id='batch-q-1'").get() as any;
      expect(batch?.status).toBe("queued");
      vDb.close();
    } finally {
      await qWorker.close();
      rmSync(qDir, { recursive: true, force: true });
    }
  });

  test("16. RS #443: Zalo Community deepScanGroupMembers (lockViewMember=1, totalMember=150 -> >=13 preserved, 4 tiers, lead/categories, roles, warning)", async () => {
    const now = "2026-12-18T00:00:00Z";
    db.exec(`
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES (21, 1, 'grp_comm_443', 'group', 'Cong Dong Cu', '${now}', '${now}');

      INSERT OR IGNORE INTO categories (id, name) VALUES (101, 'VIP'), (102, 'Enterprise');
      INSERT OR IGNORE INTO lead_categories (lead_id, category_id) VALUES (1, 102), (1, 101);
    `);

    // Pre-seed 13 existing members/senders/mentions/reactions/reply_sender/content_json in DB
    const insIdent = db.prepare(
      `INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
       VALUES (?, 'zalo', 1, 'zalo_uid', ?, ?, ?, ?, ?)`,
    );
    const insPart = db.prepare(
      `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at, left_at)
       VALUES (21, ?, ?, ?, NULL)`,
    );

    // 1. Lead-linked member with existing display_name that must NOT be overwritten by empty profile
    const leadIdentId = Number(
      insIdent.run(1, "uid_c_lead", "Ten Goc VIP", "https://av.mock/lead-orig.jpg", now, now).lastInsertRowid,
    );
    insPart.run(leadIdentId, "member", now);

    // 2. Existing deputy participant whose role must NOT be downgraded to member
    const depIdentId = Number(insIdent.run(null, "uid_c_deputy", "Pho Nhom Cu", null, now, now).lastInsertRowid);
    insPart.run(depIdentId, "deputy", now);

    // 3..10. 8 existing conversation_participants
    for (let i = 1; i <= 8; i++) {
      const id = Number(insIdent.run(null, `uid_c_seed_${i}`, `Seed Member ${i}`, null, now, now).lastInsertRowid);
      insPart.run(id, "member", now);
    }

    // 11. Message sender (NOT yet in conversation_participants)
    const senderIdentId = Number(insIdent.run(null, "uid_c_sender", "Sender Old", null, now, now).lastInsertRowid);
    // 12. Reply sender (NOT yet in conversation_participants)
    const replyIdentId = Number(insIdent.run(null, "uid_c_reply", "Reply Old", null, now, now).lastInsertRowid);

    const insMsg = db.prepare(
      `INSERT INTO messages (id, conversation_id, sender_identity_id, reply_sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
       VALUES (?, 21, ?, ?, 'inbound', ?, 'text', 'msg', ?, ?, ?, 'received')`,
    );
    // 13 + content_json uidFrom + quote.ownerId + quote.uidFrom + mentions[].uid + sentinels
    insMsg.run(
      5001,
      senderIdentId,
      replyIdentId,
      "comm_m_1",
      JSON.stringify({
        uidFrom: "uid_c_json_from",
        quote: { ownerId: "uid_c_quote_owner", uidFrom: "uid_c_quote_from" },
        mentions: [{ uid: "uid_c_json_mention" }, { uid: "-1" }, { uid: "0" }, { uid: "self" }],
      }),
      now,
      now,
    );
    // Malformed content_json must NOT break Tier 4 SQL!
    insMsg.run(5002, null, null, "comm_m_bad", "{broken-json", now, now);

    // message_mentions + message_reactions (with sentinel 'self' filtered out)
    db.prepare(
      `INSERT INTO message_mentions (message_id, external_id, display_text, start_utf16, length_utf16, created_at)
       VALUES (5001, 'uid_c_mm_ext', '@mm', 0, 3, ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at)
       VALUES (5001, 'uid_c_reactor', 'heart', 1, ?, NULL), (5001, 'self', 'like', 1, ?, NULL)`,
    ).run(now, now);

    calls.length = 0;
    const { reply, events } = await worker.rpc("conversationNetwork.deepScanGroupMembers", { conversationId: 21 });
    expect(reply.err).toBeUndefined();
    const ok = reply.ok;

    // Must preserve all 13+ pre-existing + Tier 1/2/3/4 discovered members (NEVER drop to 2!)
    expect(ok.membership_complete).toBe(false);
    expect(ok.warning).toBe(
      "Nhóm cộng đồng Zalo đang ẩn danh sách thành viên; hiển thị thành viên thu thập được từ quản trị viên, liên kết nhóm, bảng tin và lịch sử hội thoại.",
    );
    expect(ok.members.length).toBeGreaterThanOrEqual(25);
    expect(ok.discovered_count).toBe(ok.members.length);

    const byExt = new Map<string, any>(ok.members.map((m: any) => [m.external_id, m]));
    // Sentinels strictly excluded
    for (const bad of ["0", "-1", "null", "undefined", "self", ""]) {
      expect(byExt.has(bad)).toBe(false);
    }

    // Tier 1 roles preserved and NOT downgraded by Tier 2/3/4
    expect(byExt.get("uid_c_owner")).toMatchObject({ participant_role: "owner", display_name: "Chu Cong Dong" });
    expect(byExt.get("uid_c_admin")).toMatchObject({ participant_role: "admin", display_name: "Pho Cong Dong" });
    expect(byExt.get("uid_c_deputy")).toMatchObject({ participant_role: "deputy" });

    // Role sort order: owner -> admin -> deputy -> member
    expect(ok.members[0].participant_role).toBe("owner");
    expect(ok.members[1].participant_role).toBe("admin");
    expect(ok.members[2].participant_role).toBe("deputy");

    // Lead + categories + non-clobbered existing display_name preserved!
    expect(byExt.get("uid_c_lead")).toMatchObject({
      external_id: "uid_c_lead",
      display_name: "Ten Goc VIP",
      avatar_url: "https://av.mock/lead-new.jpg",
      participant_role: "member",
      lead_id: 1,
      lead_name: "Khach A",
      categories: [
        { id: 101, name: "VIP" },
        { id: 102, name: "Enterprise" },
      ],
    });

    // Tier 2 paginated link members (page 1 & page 2)
    expect(byExt.get("uid_c_link1")).toMatchObject({ display_name: "Link Member 1", avatar_url: "https://av.mock/l1.jpg" });
    expect(byExt.get("uid_c_link2")).toMatchObject({ display_name: "Link ZaloName 2", avatar_url: "https://av.mock/l2.jpg" });
    const linkInfoCalls = calls.filter((c) => c.path === "/api/group/link/ginfo");
    expect(linkInfoCalls.map((c) => c.params.mpage)).toEqual([1, 2]);

    // Tier 3 board + stringified params + poll creators/voters
    for (const uid of [
      "uid_c_board_creator",
      "uid_c_board_param",
      "uid_c_poll_creator",
      "uid_c_p7001_creator",
      "uid_c_p7001_v1",
      "uid_c_p7001_v2",
      "uid_c_p7002_creator",
      "uid_c_p7002_v1",
    ]) {
      expect(byExt.has(uid)).toBe(true);
    }

    // Tier 4 local SQLite evidence (senders, reply_sender, mentions, reactions, content_json)
    for (const uid of [
      "uid_c_seed_1",
      "uid_c_seed_8",
      "uid_c_sender",
      "uid_c_reply",
      "uid_c_mm_ext",
      "uid_c_reactor",
      "uid_c_json_from",
      "uid_c_quote_owner",
      "uid_c_quote_from",
      "uid_c_json_mention",
    ]) {
      expect(byExt.has(uid)).toBe(true);
    }

    // Group title & avatar updated
    const convRow = db.prepare("SELECT title, avatar_url FROM channel_conversations WHERE id = 21").get() as any;
    expect(convRow).toEqual({ title: "Cong Dong Ban Hang Moi", avatar_url: "https://av.mock/comm-full.jpg" });

    // conversation-invalidated (reason: "profile") emitted
    expect(events).toContainEqual({
      event: "conversation-invalidated",
      data: {
        conversationId: 21,
        leadId: null,
        channel: "zalo",
        reason: "profile",
        messageId: null,
        channelAccountId: 1,
      },
    });
  });

  test("17. RS #443: Large Zalo group (>32 members, 65 UIDs with _0 suffix -> 2 batches 50+15, full 65 returned)", async () => {
    const now = "2026-12-18T00:00:00Z";
    db.exec(`
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES (22, 1, 'grp_big_65', 'group', 'Nhom Lon Cu', '${now}', '${now}');
    `);

    calls.length = 0;
    const { reply, events } = await worker.rpc("conversationNetwork.deepScanGroupMembers", { conversationId: 22 });
    expect(reply.err).toBeUndefined();
    const ok = reply.ok;

    expect(ok.members).toHaveLength(65);
    expect(ok.discovered_count).toBe(65);
    expect(ok.profile_hydrated_count).toBe(65);
    expect(ok.membership_complete).toBe(true);
    expect(ok.warning).toBeNull();

    // Must split into EXACTLY 2 batches of 50 + 15 for get_group_members_info
    const memberInfoCalls = calls.filter((c) => c.path === "/api/social/group/members");
    expect(memberInfoCalls).toHaveLength(2);
    expect(memberInfoCalls[0]!.params.friend_pversion_map).toHaveLength(50);
    expect(memberInfoCalls[1]!.params.friend_pversion_map).toHaveLength(15);

    // Verify roles & order: owner -> 2 admins -> 62 members
    expect(ok.members[0]).toMatchObject({
      external_id: "uid_big_01",
      display_name: "Thanh Vien uid_big_01",
      participant_role: "owner",
    });
    expect(ok.members[1]).toMatchObject({ external_id: "uid_big_02", participant_role: "admin" });
    expect(ok.members[2]).toMatchObject({ external_id: "uid_big_03", participant_role: "admin" });
    expect(ok.members[3].participant_role).toBe("member");
    expect(ok.members[64]).toMatchObject({
      external_id: "uid_big_65",
      display_name: "Thanh Vien uid_big_65",
      participant_role: "member",
    });

    expect(events).toContainEqual({
      event: "conversation-invalidated",
      data: {
        conversationId: 22,
        leadId: null,
        channel: "zalo",
        reason: "profile",
        messageId: null,
        channelAccountId: 1,
      },
    });
  });

  test("18. RS #555 Bug B: startDirect phone formats (0xxx, +84xxx, 84xxx, formatted), raw UID, and explicit error_code mapping (216/219 -> -312, 212 -> -311, 114/500 -> -314)", async () => {
    // 1. All VN phone formats normalize to clean 84xxxxxxxxx for /api/friend/profile/get
    for (const [rawPhone, expectedParam, expectedUid] of [
      ["0908887771", "84908887771", "uid_0908887771"],
      ["+84908887772", "84908887772", "uid_0908887772"],
      ["84908887773", "84908887773", "uid_0908887773"],
      ["+84 908-887.774", "84908887774", "uid_0908887774"],
    ] as const) {
      calls.length = 0;
      const { reply } = await worker.rpc("conversationNetwork.startDirect", {
        phoneOrExternalId: rawPhone,
        displayName: "RS555 Zalo Lead",
      });
      expect(reply.err).toBeUndefined();
      expect(reply.ok.externalThreadId).toBe(expectedUid);
      expect(reply.ok.channelAccountId).toBe(1);
      expect(calls.map((c) => c.path)).toEqual(["/api/friend/profile/get"]);
      expect(calls[0]!.params.phone).toBe(expectedParam);
    }

    // 2. Raw 19-digit Zalo UID skips find_user
    calls.length = 0;
    const rawUidRes = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "5123456789012345678",
      displayName: "Raw UID User",
    });
    expect(rawUidRes.reply.err).toBeUndefined();
    expect(rawUidRes.reply.ok.externalThreadId).toBe("5123456789012345678");
    expect(calls).toHaveLength(0);

    // 3. Zalo error_code 216 & 219 -> -312 not_found: zalo_user_not_found_or_search_disabled
    const e216 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000216",
    });
    expect(e216.reply.err?.code).toBe(-312);
    expect(e216.reply.err?.message).toContain("zalo_user_not_found_or_search_disabled");
    expect(e216.reply.err?.message).toContain("216");

    const e219 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "+84900000219",
    });
    expect(e219.reply.err?.code).toBe(-312);
    expect(e219.reply.err?.message).toContain("zalo_user_not_found_or_search_disabled");
    expect(e219.reply.err?.message).toContain("219");

    // 4. Zalo error_code 212 -> -311 invalid_request
    const e212 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "84900000212",
    });
    expect(e212.reply.err?.code).toBe(-311);
    expect(e212.reply.err?.message).toContain("212");

    // 5. Empty/null data -> -312 (never silently falls through with phone as UID!)
    const eNull = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000000",
    });
    expect(eNull.reply.err?.code).toBe(-312);
    expect(eNull.reply.err?.message).toContain("zalo_user_not_found_or_search_disabled");

    // 6. Zalo error_code 114 (rate limit) & HTTP 500 -> -314 with explicit diagnostic codes
    const e114 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000114",
    });
    expect(e114.reply.err?.code).toBe(-314);
    expect(e114.reply.err?.message).toContain("114");

    const e500 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000500",
    });
    expect(e500.reply.err?.code).toBe(-314);
    expect(e500.reply.err?.message).toContain("500");

    // 7. RS #555 QA B1: non-phone alphanumeric strings ("090000049a", "uid_alice") must NOT infinite-loop
    //    and control characters (< 32, e.g. \r\n) must be rejected immediately with -311
    for (const nonPhone of ["090000049a", "uid_alice"]) {
      calls.length = 0;
      const res = await worker.rpc("conversationNetwork.startDirect", {
        channelAccountId: 1,
        phoneOrExternalId: nonPhone,
        displayName: "NonPhone QA B1",
      });
      expect(res.reply.err).toBeUndefined();
      expect(res.reply.ok.externalThreadId).toBe(nonPhone);
      expect(calls).toHaveLength(0);
    }

    for (const ctrlBad of ["0900000497\r\n", "uid_alice\n", "0909\t123456"]) {
      calls.length = 0;
      const res = await worker.rpc("conversationNetwork.startDirect", {
        channelAccountId: 1,
        phoneOrExternalId: ctrlBad,
      });
      expect(res.reply.err?.code).toBe(-311);
      expect(calls).toHaveLength(0);
    }
  });

  test("19. RS #559 Bug 2: op_find_user zca-js payload parity (phone/avatar_size/language/imei/reqSrc + 840->84) & error_code 122/221 mapping", async () => {
    // 1. Verify exact zca-js findUser JSON payload & GET query contract across 0xxx, +84xxx, 84xxx, 0084xxx, and stray +84 0xxx (840->84)
    for (const rawPhone of ["0900000497", "+84900000497", "84900000497", "0084900000497", "+84 0900000497", "840900000497"]) {
      calls.length = 0;
      const { reply } = await worker.rpc("conversationNetwork.startDirect", {
        channelAccountId: 1,
        phoneOrExternalId: rawPhone,
        displayName: "RS559 Zalo Parity",
      });
      expect(reply.err).toBeUndefined();
      expect(reply.ok.externalThreadId).toBe("uid_0900000497");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("GET");
      expect(calls[0]!.path).toBe("/api/friend/profile/get");
      expect(calls[0]!.query["zpw_ver"]).toBe("695");
      expect(calls[0]!.query["zpw_type"]).toBe("30");
      expect(calls[0]!.params).toEqual({
        phone: "84900000497",
        avatar_size: 240,
        language: "vi",
        imei: "IMEI-001",
        reqSrc: 40,
      });
    }

    // 2. Zalo error_code=122 (BLOCKED_STRANGER_USER, http=200) -> -312 not_found: zalo_stranger_search_blocked (NOT generic -314)
    calls.length = 0;
    const e122 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000122",
    });
    expect(e122.reply.err?.code).toBe(-312);
    expect(e122.reply.err?.message).toContain("zalo_stranger_search_blocked");
    expect(e122.reply.err?.message).toContain("122");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.phone).toBe("84900000122");

    // 3. Zalo error_code=221 (rate limited) -> -314 with explicit rate-limit diagnostic
    calls.length = 0;
    const e221 = await worker.rpc("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0900000221",
    });
    expect(e221.reply.err?.code).toBe(-314);
    expect(e221.reply.err?.message).toContain("rate limited");
    expect(e221.reply.err?.message).toContain("221");
  });
});
