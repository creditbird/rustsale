/**
 * RS #729 — Zalo asyncfile/upload WS cmd=601 (act_type="file_done") E2E test suite.
 *
 * Exercises the real compiled pure-Rul ELF64 `rsale-zalo-worker` binary against a realistic
 * encrypted Zalo HTTP + WebSocket mock server where `/api/{message,group}/asyncfile/upload`
 * returns ONLY `{ fileId, finished: 1 }` (NO `fileUrl`), and the server asynchronously pushes
 * encrypted WS `cmd=601` (`controls[].content.{act_type:"file_done", fileId, data:{url}}`).
 *
 * Covers:
 *  1. DM video `.mp4` (mixed int/string fileId normalization, uppercase `.MP4` -> `extention: "mp4"`,
 *     full 14-field zca-js `asyncfile/msg` payload + MD5 checksum).
 *  2. Group document `.pdf` + no-extension MIME fallback (`xlsx`) + injection-char sanitization.
 *  3. Interleaved WS inbound message (`cmd=501`) arriving BEFORE `cmd=601` -> NOT swallowed,
 *     persisted to SQLite & emitted as NDJSON delta while upload still completes.
 *  4. Mismatched `fileId` on WS `cmd=601` -> ignored while continuing to wait for target `fileId`.
 *  5. WS timeout (`RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS=350`) -> clean error, 0 `asyncfile/msg` requests,
 *     and any interleaved inbound message during the failed wait is still preserved.
 *  6. Early `cmd=601` arrival race (WS pushes `file_done` BEFORE HTTP final chunk response returns).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";
import { openDb } from "./zalo_test_db";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "v4", "build-rul-zalo-worker.sh");
const LEGACY_SCHEMA = path.join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

const ZERO_IV = Buffer.alloc(16, 0);
const SECRET_KEY_RAW = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const SECRET_KEY_B64 = SECRET_KEY_RAW.toString("base64");
const WS_CIPHER_KEY_RAW = Buffer.from("fedcba9876543210fedcba9876543210", "utf8");
const WS_CIPHER_KEY_B64 = WS_CIPHER_KEY_RAW.toString("base64");

const SELF_UID = "90729001";
const PEER_UID = "80729002";
const GROUP_ID = "70729003";

const md5Hex = (s: string | Buffer) => createHash("md5").update(s).digest("hex");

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
  Response.json({
    error_code: 0,
    error_message: "Successful.",
    data: aesCbcEncrypt(SECRET_KEY_RAW, JSON.stringify(obj)),
  });

function encodeWsFrame(cmd: number, sub: number, payload: unknown): Buffer {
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
  const deflated = zlib.deflateSync(plain);
  if (type === 1) return { encrypt: 1, data: deflated.toString("base64") };
  const iv = randomBytes(16);
  const aad = randomBytes(16);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(type === 2 ? deflated : plain), c.final()]);
  return {
    encrypt: type,
    data: encodeURIComponent(Buffer.concat([iv, aad, ct, c.getAuthTag()]).toString("base64")),
  };
}

function makeFileDoneFrame(fileId: string | number, url: string, encryptType = 2): Buffer {
  const inner = {
    error_code: 0,
    error_message: "Successful.",
    data: {
      controls: [
        {
          content: {
            act_type: "file_done",
            fileId,
            data: { url },
          },
        },
      ],
    },
  };
  return encodeWsFrame(601, 0, encryptedWsPayload(encryptType, WS_CIPHER_KEY_RAW, inner));
}

function makeInboundDmFrame(msgId: string, cliMsgId: string, text: string): Buffer {
  const ts = String(Date.now());
  const inner = {
    error_code: 0,
    error_message: "Successful.",
    data: {
      msgs: [
        {
          msgId,
          cliMsgId,
          uidFrom: PEER_UID,
          idTo: SELF_UID,
          dName: "Synthetic Peer",
          ts,
          msgType: "webchat",
          content: text,
        },
      ],
    },
  };
  return encodeWsFrame(501, 0, encryptedWsPayload(2, WS_CIPHER_KEY_RAW, inner));
}

interface UploadRec {
  path: string;
  params: Record<string, any>;
  bodyBytes: number;
}
interface SendRec {
  path: string;
  params: Record<string, any>;
}

type UploadBehavior = (args: {
  path: string;
  params: Record<string, any>;
  pushWs: (frame: Buffer) => void;
}) => Promise<{ fileId: string | number; finished: number; clientFileId?: number }>;

async function waitUntil(cond: () => boolean, timeoutMs = 10000, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("RS #729 Zalo asyncfile/upload WS cmd=601 fileUrl + extention + zca-js payload", () => {
  let tmp = "";
  let bin = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  let activeWs: any = null;
  let wsUrlOverride: string | null = null;
  let uploadBehavior: UploadBehavior | null = null;

  const uploadCalls: UploadRec[] = [];
  const sendCalls: SendRec[] = [];
  let msgSeq = 729100;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rs729-zalo-"));
    const override =
      process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN || process.env.RS729_ZALO_WORKER_BIN;
    if (override && fs.existsSync(override)) {
      bin = override;
    } else {
      const outDir = path.join(tmp, "bin");
      const r = spawnSync("bash", [BUILD_SCRIPT, outDir], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) throw new Error(`build-rul-zalo-worker.sh failed: ${r.stderr}\n${r.stdout}`);
      bin = path.join(outDir, "rsale-zalo-worker");
    }

    const pushWs = (frame: Buffer) => {
      if (!activeWs) throw new Error("No active WS client to push frame to");
      activeWs.sendBinary(frame);
    };

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: {
        open(ws) {
          activeWs = ws;
          // Send Zalo cipher_key handshake frame (version=1, cmd=1, sub=1)
          ws.sendBinary(encodeWsFrame(1, 1, { key: WS_CIPHER_KEY_B64 }));
        },
        message() {},
        close(ws) {
          if (activeWs === ws) activeWs = null;
        },
      },
      async fetch(req, srv) {
        const u = new URL(req.url);
        const p = u.pathname;
        if (p === "/ws") {
          if (srv.upgrade(req)) return undefined as any;
          return new Response("ws upgrade failed", { status: 400 });
        }
        const base = `http://127.0.0.1:${srv.port}`;
        if (p === "/api/login/getLoginInfo") {
          const zcid = u.searchParams.get("zcid") || "";
          const zcidExt = u.searchParams.get("zcid_ext") || "";
          const zKey = deriveZcidKey(zcid, zcidExt);
          const payload = {
            uid: SELF_UID,
            zpw_enk: SECRET_KEY_B64,
            zpw_service_map_v3: {
              chat: [base],
              group: [base],
              file: [base],
              profile: [base],
              friend: [base],
              sticker: [base],
              reaction: [base],
              chat_zalo: [base],
            },
            zpw_ws: [wsUrlOverride ?? `ws://127.0.0.1:${srv.port}/ws`],
          };
          return Response.json({
            error_code: 0,
            error_message: "Successful.",
            data: aesCbcEncrypt(zKey, JSON.stringify(payload)),
          });
        }
        if (p === "/api/login/getServerInfo") {
          return Response.json({
            error_code: 0,
            error_message: "Successful.",
            data: { settings: { features: { sharefile: { chunk_size_file: 2 * 1024 * 1024 } } } },
          });
        }
        if (p.includes("/asyncfile/upload")) {
          const encParams = u.searchParams.get("params") || "";
          const params = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams));
          const form = await req.formData();
          const chunkFile = form.get("chunkContent") as File | null;
          const chunkBuf = chunkFile ? Buffer.from(await chunkFile.arrayBuffer()) : Buffer.alloc(0);
          uploadCalls.push({ path: p, params, bodyBytes: chunkBuf.length });
          if (!uploadBehavior) throw new Error("uploadBehavior not configured");
          const respObj = await uploadBehavior({ path: p, params, pushWs });
          return encodeZaloResp(respObj);
        }
        if (p === "/api/message/asyncfile/msg" || p === "/api/group/asyncfile/msg") {
          const formText = await req.text();
          const sp = new URLSearchParams(formText);
          const encParams = sp.get("params") || u.searchParams.get("params") || "";
          const params = JSON.parse(aesCbcDecrypt(SECRET_KEY_RAW, encParams));
          sendCalls.push({ path: p, params });
          return encodeZaloResp({ msgId: String(++msgSeq) });
        }
        return encodeZaloResp({});
      },
    });
  }, 120000);

  afterAll(() => {
    try {
      server?.stop(true);
    } catch {
      /* ignore */
    }
    if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function spawnWorkerSession(subName: string, extraEnv: Record<string, string> = {}) {
    const dataDir = path.join(tmp, subName);
    const spool = path.join(dataDir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");

    const db = openDb(dbPath);
    for (const stmt of fs.readFileSync(LEGACY_SCHEMA, "utf8").split("-- @@")) {
      const s = stmt.trim();
      if (s) db.exec(s);
    }
    const now = "2026-12-28T00:00:00.000Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id)
      VALUES (1, 'zalo', 'imei-rs729', 'Zalo 729', 1, 'connected', '{}', '${now}', '${now}', '${SELF_UID}');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id)
      VALUES ('imei-rs729', 'Mozilla/5.0', '[{"name":"zpw_sek","value":"tok729","domain":".zalo.me","path":"/"}]', 'vi', 'Zalo 729', '', 'valid', '${SELF_UID}', 1);
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
      VALUES (10, 1, '${PEER_UID}', 'direct', 'Synthetic Peer', 'active', '${now}', '${now}');
      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
      VALUES (20, 1, '${GROUP_ID}', 'group', 'Synthetic Group', 'active', '${now}', '${now}');
    `);

    const base = `http://127.0.0.1:${server!.port}`;
    const proc = Bun.spawn([bin, "--stdio", "--data-dir", dataDir, "--zalo-base-url", base], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        RS_ZALO_BACKFILL_GAP_MS: "5000",
        ...extraEnv,
      },
    });

    const lines: any[] = [];
    const waiters: Array<() => void> = [];
    void (async () => {
      const rd = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += Buffer.from(value).toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            lines.push(JSON.parse(l));
          } catch {
            /* ignore */
          }
          waiters.splice(0).forEach((w) => w());
        }
      }
    })();

    let reqSeq = 0;
    const rpc = async (op: string, args: Record<string, unknown>, timeoutMs = 20000): Promise<any> => {
      const id = `z729-${++reqSeq}`;
      (proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
      (proc.stdin as any).flush();
      const t0 = Date.now();
      for (;;) {
        const hit = lines.find((m) => m.id === id);
        if (hit) return hit;
        if (Date.now() - t0 > timeoutMs) throw new Error(`RPC timeout for ${op}`);
        await new Promise<void>((res) => {
          waiters.push(res);
          setTimeout(res, 20);
        });
      }
    };

    const stage = (
      convId: number,
      id: string,
      mediaType: string,
      mimeType: string,
      fileName: string,
      filePath: string,
      size: number,
    ) => {
      db.query(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'staged', '2099-01-01T00:00:00Z', ?)`,
      ).run(id, convId, id, mediaType, mimeType, fileName, size, filePath, now);
    };

    const close = async () => {
      db.close();
      try {
        (proc.stdin as any).end();
      } catch {
        /* ignore */
      }
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))]);
      proc.kill();
    };

    return { db, spool, proc, lines, rpc, stage, close };
  }

  test("1-4 & 6: DM .mp4, Group .pdf + MIME/sanitized extention, interleaved cmd=501, mismatched fileId, and early cmd=601 race", async () => {
    const sess = spawnWorkerSession("sess-main", { RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS: "5000" });
    try {
      expect((await sess.rpc("ping", {})).ok).toBe("pong");
      activeWs = null;
      const recon = await sess.rpc("zalo.reconnect", { imei: "imei-rs729" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => activeWs !== null, 5000, "WS connected");
      // Let worker consume initial cipher_key (cmd=1, sub=1) before sending encrypted WS frames
      await new Promise((r) => setTimeout(r, 150));

      // ---- 1. DM Video .mp4 (HTTP returns numeric fileId=7290001 with NO fileUrl; WS cmd=601 sends string fileId="7290001") ----
      const mp4Bytes = Buffer.alloc(192 * 1024);
      for (let i = 0; i < mp4Bytes.length; i++) mp4Bytes[i] = (i * 13 + 7) & 0xff;
      const mp4Md5 = md5Hex(mp4Bytes);
      const mp4Path = path.join(sess.spool, "Demo_Clip.MP4");
      fs.writeFileSync(mp4Path, mp4Bytes, { mode: 0o600 });
      sess.stage(10, "st-dm-mp4", "video", "video/mp4", "Demo_Clip.MP4", mp4Path, mp4Bytes.length);

      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame("7290001", "https://f64.mock.zalo.local/video/demo_729.mp4"));
        }, 40);
        return { fileId: 7290001, finished: 1, clientFileId: params.clientId };
      };

      const sendBefore1 = sendCalls.length;
      const r1 = await sess.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dm-mp4" });
      expect(r1.err).toBeUndefined();
      expect(sendCalls.length).toBe(sendBefore1 + 1);
      const s1 = sendCalls[sendCalls.length - 1]!;
      expect(s1.path).toBe("/api/message/asyncfile/msg");
      expect(s1.params.toid).toBe(PEER_UID);
      expect(s1.params.grid).toBeUndefined();
      expect(s1.params.fileId).toBe("7290001");
      expect(s1.params.fileUrl).toBe("https://f64.mock.zalo.local/video/demo_729.mp4");
      expect(s1.params.extention).toBe("mp4");
      expect(s1.params.checksum).toBe(mp4Md5);
      expect(s1.params.checksumSha).toBe("");
      expect(s1.params.totalSize).toBe(mp4Bytes.length);
      expect(s1.params.fileName).toBe("Demo_Clip.MP4");
      expect(typeof s1.params.clientId).toBe("number");
      expect(s1.params.clientId).toBe(uploadCalls[uploadCalls.length - 1]!.params.clientId);
      expect(s1.params.fType).toBe(1);
      expect(s1.params.fileCount).toBe(0);
      expect(s1.params.fdata).toBe("{}");
      expect(s1.params.zsource).toBe(-1);
      expect(s1.params.ttl).toBe(0);

      // ---- 2. Group Document .pdf (HTTP returns string fileId="7290002"; WS cmd=601 sends numeric fileId=7290002) ----
      const pdfBytes = Buffer.from("%PDF-1.4\nsynthetic test payload for rs729 group doc\n%%EOF\n", "utf8");
      const pdfMd5 = md5Hex(pdfBytes);
      const pdfPath = path.join(sess.spool, "Invoice_Q4.PDF");
      fs.writeFileSync(pdfPath, pdfBytes, { mode: 0o600 });
      sess.stage(20, "st-grp-pdf", "file", "application/pdf", "Invoice_Q4.PDF", pdfPath, pdfBytes.length);

      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame(7290002, "https://f64.mock.zalo.local/doc/invoice_q4.pdf"));
        }, 35);
        return { fileId: "7290002", finished: 1, clientFileId: params.clientId };
      };

      const r2 = await sess.rpc("conversationActions.sendMessage", { conversationId: 20, stagedAttachmentId: "st-grp-pdf" });
      expect(r2.err).toBeUndefined();
      const s2 = sendCalls[sendCalls.length - 1]!;
      expect(s2.path).toBe("/api/group/asyncfile/msg");
      expect(s2.params.grid).toBe(GROUP_ID);
      expect(s2.params.toid).toBeUndefined();
      expect(s2.params.fileId).toBe("7290002");
      expect(s2.params.fileUrl).toBe("https://f64.mock.zalo.local/doc/invoice_q4.pdf");
      expect(s2.params.extention).toBe("pdf");
      expect(s2.params.checksum).toBe(pdfMd5);
      expect(s2.params.totalSize).toBe(pdfBytes.length);
      expect(s2.params.fileName).toBe("Invoice_Q4.PDF");

      // ---- 2b. No-extension filename falls back to MIME -> "xlsx"; bad chars sanitized -> fallback ----
      const xlsxBytes = Buffer.from("PK\x03\x04synthetic-xlsx-content", "utf8");
      const xlsxPath = path.join(sess.spool, "quarterly_sheet");
      fs.writeFileSync(xlsxPath, xlsxBytes, { mode: 0o600 });
      sess.stage(
        20,
        "st-grp-xlsx",
        "file",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "quarterly_sheet",
        xlsxPath,
        xlsxBytes.length,
      );
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame("7290003", "https://f64.mock.zalo.local/doc/sheet.xlsx"));
        }, 25);
        return { fileId: "7290003", finished: 1, clientFileId: params.clientId };
      };
      const r2b = await sess.rpc("conversationActions.sendMessage", { conversationId: 20, stagedAttachmentId: "st-grp-xlsx" });
      expect(r2b.err).toBeUndefined();
      expect(sendCalls[sendCalls.length - 1]!.params.extention).toBe("xlsx");

      const weirdBytes = Buffer.from("synthetic-weird-ext", "utf8");
      const weirdPath = path.join(sess.spool, "weird_file.bin");
      fs.writeFileSync(weirdPath, weirdBytes, { mode: 0o600 });
      sess.stage(10, "st-dm-weird", "file", "application/octet-stream", 'evil.mp4","x":"y', weirdPath, weirdBytes.length);
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame("7290004", "https://f64.mock.zalo.local/doc/weird.bin"));
        }, 25);
        return { fileId: "7290004", finished: 1, clientFileId: params.clientId };
      };
      const r2c = await sess.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dm-weird" });
      expect(r2c.err).toBeUndefined();
      expect(sendCalls[sendCalls.length - 1]!.params.extention).toBe("bin");

      // ---- 3. Interleaved WS inbound message (cmd=501) BEFORE cmd=601 -> NOT dropped! ----
      const interleavedText = "RS729 interleaved inbound message before file_done";
      const mp3Bytes = Buffer.from("ID3synthetic-mp3-audio-payload", "utf8");
      const mp3Path = path.join(sess.spool, "voice_note.mp3");
      fs.writeFileSync(mp3Path, mp3Bytes, { mode: 0o600 });
      sess.stage(10, "st-dm-interleave", "audio", "audio/mpeg", "voice_note.mp3", mp3Path, mp3Bytes.length);

      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          // Push inbound DM message FIRST, then cmd=601 40ms later
          pushWs(makeInboundDmFrame("99501001", "cli-99501001", interleavedText));
        }, 20);
        setTimeout(() => {
          pushWs(makeFileDoneFrame("7290005", "https://f64.mock.zalo.local/audio/voice_note.mp3"));
        }, 65);
        return { fileId: "7290005", finished: 1, clientFileId: params.clientId };
      };

      const linesBefore3 = sess.lines.length;
      const r3 = await sess.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dm-interleave" });
      expect(r3.err).toBeUndefined();
      const s3 = sendCalls[sendCalls.length - 1]!;
      expect(s3.path).toBe("/api/message/asyncfile/msg");
      expect(s3.params.fileId).toBe("7290005");
      expect(s3.params.fileUrl).toBe("https://f64.mock.zalo.local/audio/voice_note.mp3");
      expect(s3.params.extention).toBe("mp3");

      // Verify the interleaved inbound message was ingested into SQLite AND emitted as an NDJSON event!
      await waitUntil(
        () => {
          const row = sess.db
            .query("SELECT text_content FROM messages WHERE provider_message_id = '99501001'")
            .get() as { text_content?: string } | null;
          return row?.text_content === interleavedText;
        },
        5000,
        "interleaved cmd=501 message persisted in SQLite",
      );
      await waitUntil(
        () =>
          sess.lines
            .slice(linesBefore3)
            .some((ev) => typeof ev?.event === "string" && JSON.stringify(ev).includes("99501001")),
        5000,
        "interleaved cmd=501 event emitted to stdout",
      );

      // ---- 4. Mismatched fileId on cmd=601 -> ignored until target fileId arrives ----
      const zipBytes = Buffer.from("PK\x03\x04synthetic-archive-rs729", "utf8");
      const zipPath = path.join(sess.spool, "bundle.zip");
      fs.writeFileSync(zipPath, zipBytes, { mode: 0o600 });
      sess.stage(10, "st-dm-zip", "file", "application/zip", "bundle.zip", zipPath, zipBytes.length);

      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          // Wrong fileId first -> MUST be ignored!
          pushWs(makeFileDoneFrame("99999999", "https://f64.mock.zalo.local/wrong/ignored.zip"));
        }, 20);
        setTimeout(() => {
          // Matching target fileId second -> MUST resolve!
          pushWs(makeFileDoneFrame("7290006", "https://f64.mock.zalo.local/right/bundle.zip"));
        }, 65);
        return { fileId: "7290006", finished: 1, clientFileId: params.clientId };
      };

      const r4 = await sess.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dm-zip" });
      expect(r4.err).toBeUndefined();
      const s4 = sendCalls[sendCalls.length - 1]!;
      expect(s4.params.fileId).toBe("7290006");
      expect(s4.params.fileUrl).toBe("https://f64.mock.zalo.local/right/bundle.zip");
      expect(s4.params.extention).toBe("zip");

      // ---- 6. Pre-arrival race: cmd=601 arrives BEFORE HTTP final chunk response finishes ----
      const raceBytes = Buffer.from("synthetic-race-video-bytes", "utf8");
      const racePath = path.join(sess.spool, "early_race.mp4");
      fs.writeFileSync(racePath, raceBytes, { mode: 0o600 });
      sess.stage(10, "st-dm-race", "video", "video/mp4", "early_race.mp4", racePath, raceBytes.length);

      uploadBehavior = async ({ params, pushWs }) => {
        // Push cmd=601 IMMEDIATELY before HTTP response is even sent back!
        pushWs(makeFileDoneFrame("7290008", "https://f64.mock.zalo.local/video/early_race.mp4"));
        await new Promise((r) => setTimeout(r, 30));
        return { fileId: "7290008", finished: 1, clientFileId: params.clientId };
      };

      const r6 = await sess.rpc("conversationActions.sendMessage", { conversationId: 10, stagedAttachmentId: "st-dm-race" });
      expect(r6.err).toBeUndefined();
      const s6 = sendCalls[sendCalls.length - 1]!;
      expect(s6.params.fileId).toBe("7290008");
      expect(s6.params.fileUrl).toBe("https://f64.mock.zalo.local/video/early_race.mp4");
      expect(s6.params.extention).toBe("mp4");
    } finally {
      await sess.close();
    }
  }, 60000);

  test("5: WS cmd=601 timeout (RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS=350) returns clean error, sends 0 asyncfile/msg, preserves interleaved inbound msg", async () => {
    const sess = spawnWorkerSession("sess-timeout", { RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS: "350" });
    try {
      expect((await sess.rpc("ping", {})).ok).toBe("pong");
      activeWs = null;
      const recon = await sess.rpc("zalo.reconnect", { imei: "imei-rs729" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => activeWs !== null, 5000, "WS connected (timeout test)");
      await new Promise((r) => setTimeout(r, 150));

      const vidBytes = Buffer.from("synthetic-timeout-video-payload", "utf8");
      const vidPath = path.join(sess.spool, "never_arrives.mp4");
      fs.writeFileSync(vidPath, vidBytes, { mode: 0o600 });
      sess.stage(10, "st-dm-timeout", "video", "video/mp4", "never_arrives.mp4", vidPath, vidBytes.length);

      const timeoutInterleavedText = "RS729 inbound message during upload timeout";
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          // Only push an unrelated inbound message; NEVER push cmd=601 for 7290007
          pushWs(makeInboundDmFrame("99501009", "cli-99501009", timeoutInterleavedText));
        }, 40);
        return { fileId: "7290007", finished: 1, clientFileId: params.clientId };
      };

      const sendCountBefore = sendCalls.length;
      const t0 = Date.now();
      const rTimeout = await sess.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-dm-timeout",
      });
      const elapsedMs = Date.now() - t0;

      // Must fail cleanly with timeout error and NEVER call asyncfile/msg!
      expect(rTimeout.err).toBeTruthy();
      expect(rTimeout.err.code).toBe(-314);
      expect(String(rTimeout.err.message)).toContain("timeout");
      expect(sendCalls.length).toBe(sendCountBefore);
      expect(elapsedMs).toBeGreaterThanOrEqual(300);
      expect(elapsedMs).toBeLessThan(3000);

      // Interleaved inbound message during the failed wait MUST still be ingested!
      await waitUntil(
        () => {
          const row = sess.db
            .query("SELECT text_content FROM messages WHERE provider_message_id = '99501009'")
            .get() as { text_content?: string } | null;
          return row?.text_content === timeoutInterleavedText;
        },
        5000,
        "interleaved inbound message preserved even after upload timeout",
      );
    } finally {
      await sess.close();
    }
  }, 30000);

  test("B1 regression: partial WS frame (4 header bytes of 1024 B frame) does NOT busy-spin CPU", async () => {
    const readCpuTicks = (pid: number): number => {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = raw.lastIndexOf(")");
      const fields = raw.slice(rp + 2).trim().split(/\s+/);
      // fields[11]=utime (field 14), fields[12]=stime (field 15)
      return Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
    };

    let rawClientSock: net.Socket | null = null;
    let upgradeCount = 0;
    const rawSrv = net.createServer((sock) => {
      rawClientSock = sock;
      let reqBuf = "";
      let sockUpgraded = false;
      sock.on("data", (chunk) => {
        if (sockUpgraded) return;
        reqBuf += chunk.toString("latin1");
        if (!reqBuf.includes("\r\n\r\n")) return;
        const m = reqBuf.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
        const key = (m?.[1] ?? "").trim();
        const accept = createHash("sha1")
          .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        sock.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        sockUpgraded = true;
        upgradeCount++;
      });
    });

    await new Promise<void>((res) => rawSrv.listen(0, "127.0.0.1", () => res()));
    const rawPort = (rawSrv.address() as net.AddressInfo).port;
    wsUrlOverride = `ws://127.0.0.1:${rawPort}/ws`;
    const sess = spawnWorkerSession("sess-b1-partial-ws", { RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS: "2000" });

    try {
      expect((await sess.rpc("ping", {})).ok).toBe("pong");
      const beforeUpgrades = upgradeCount;
      const recon = await sess.rpc("zalo.reconnect", { imei: "imei-rs729" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => upgradeCount > beforeUpgrades && rawClientSock !== null, 5000, "raw TCP WS upgraded");

      // Send ONLY the first 4 bytes of a 1024-byte binary WS frame (FIN=1, op=2, len=126 -> 0x0400)
      rawClientSock!.write(Buffer.from([0x82, 0x7e, 0x04, 0x00]));
      // Give the worker a moment to read those 4 bytes into ws.rx (WS_ST_RX_LEN == 4)
      await new Promise((r) => setTimeout(r, 120));

      const pid = sess.proc.pid!;
      const ticks0 = readCpuTicks(pid);
      await new Promise((r) => setTimeout(r, 1000));
      const ticks1 = readCpuTicks(pid);
      const deltaTicks = ticks1 - ticks0;
      console.log(`[RS #729 B1] partial 4/1028 B WS frame CPU ticks over 1.0s: ${deltaTicks}`);
      expect(deltaTicks).toBeLessThan(15);

      // Worker remains responsive
      expect((await sess.rpc("ping", {})).ok).toBe("pong");
    } finally {
      wsUrlOverride = null;
      try {
        rawClientSock?.destroy();
      } catch {
        /* ignore */
      }
      rawSrv.close();
      await sess.close();
    }
  }, 30000);

  test("B2.1/B2.2/B2.3 security regressions: reject control/NUL/space/javascript URLs, >2048 B stringified data URLs, and non-file_done cmd=601", async () => {
    wsUrlOverride = null;
    const sess = spawnWorkerSession("sess-b2-sec", { RSALE_ZALO_UPLOAD_WS_TIMEOUT_MS: "350" });
    try {
      expect((await sess.rpc("ping", {})).ok).toBe("pong");
      activeWs = null;
      const recon = await sess.rpc("zalo.reconnect", { imei: "imei-rs729" });
      expect(recon.err).toBeUndefined();
      await waitUntil(() => activeWs !== null, 5000, "WS connected (B2 security)");
      await new Promise((r) => setTimeout(r, 150));

      const vidBytes = Buffer.from("synthetic-b2-security-payload", "utf8");
      const vidPath = path.join(sess.spool, "sec_clip.mp4");
      fs.writeFileSync(vidPath, vidBytes, { mode: 0o600 });

      // ---- B2.1a: CRLF, NUL, space, javascript: URLs all rejected -> timeout, 0 asyncfile/msg ----
      sess.stage(10, "st-b21-reject", "video", "video/mp4", "sec_clip.mp4", vidPath, vidBytes.length);
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame("729201", "https://f64.mock.zalo.local/a.mp4\r\nX-Evil: 1"));
          pushWs(makeFileDoneFrame("729201", "https://f64.mock.zalo.local/a\x00.mp4"));
          pushWs(makeFileDoneFrame("729201", "https://f64.mock.zalo.local/has space.mp4"));
          pushWs(makeFileDoneFrame("729201", "javascript:alert(1)"));
        }, 25);
        return { fileId: "729201", finished: 1, clientFileId: params.clientId };
      };
      const sendsBeforeB21a = sendCalls.length;
      const rB21a = await sess.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-b21-reject",
      });
      expect(rB21a.err).toBeTruthy();
      expect(rB21a.err.code).toBe(-314);
      expect(sendCalls.length).toBe(sendsBeforeB21a);

      // ---- B2.1b: malicious frames ignored; subsequent valid https:// URL succeeds ----
      sess.stage(10, "st-b21-recover", "video", "video/mp4", "sec_clip.mp4", vidPath, vidBytes.length);
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          pushWs(makeFileDoneFrame("729202", "javascript:alert(1)"));
          pushWs(makeFileDoneFrame("729202", "https://f64.mock.zalo.local/bad\r\nurl"));
        }, 20);
        setTimeout(() => {
          pushWs(makeFileDoneFrame("729202", "https://f64.mock.zalo.local/clean_729202.mp4"));
        }, 70);
        return { fileId: "729202", finished: 1, clientFileId: params.clientId };
      };
      const rB21b = await sess.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-b21-recover",
      });
      expect(rB21b.err).toBeUndefined();
      expect(sendCalls[sendCalls.length - 1]!.params.fileUrl).toBe("https://f64.mock.zalo.local/clean_729202.mp4");

      // ---- B2.2: stringified JSON data with >2048 B URL (plus escaped \n / truncated escape) rejected (no silent truncation!) ----
      sess.stage(10, "st-b22-overlen", "video", "video/mp4", "sec_clip.mp4", vidPath, vidBytes.length);
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          const overlongUrl = "https://f64.mock.zalo.local/" + "z".repeat(2600);
          const fOverlong = encodeWsFrame(
            601,
            0,
            encryptedWsPayload(2, WS_CIPHER_KEY_RAW, {
              error_code: 0,
              data: {
                controls: [
                  {
                    content: {
                      act_type: "file_done",
                      fileId: "729203",
                      data: JSON.stringify({ url: overlongUrl }),
                    },
                  },
                ],
              },
            }),
          );
          const fEscCtrl = encodeWsFrame(
            601,
            0,
            encryptedWsPayload(2, WS_CIPHER_KEY_RAW, {
              error_code: 0,
              data: {
                controls: [
                  {
                    content: {
                      act_type: "file_done",
                      fileId: "729203",
                      data: '{"url":"https://f64.mock.zalo.local/a\\nb.mp4"}',
                    },
                  },
                ],
              },
            }),
          );
          const fTruncEsc = encodeWsFrame(
            601,
            0,
            encryptedWsPayload(2, WS_CIPHER_KEY_RAW, {
              error_code: 0,
              data: {
                controls: [
                  {
                    content: {
                      act_type: "file_done",
                      fileId: "729203",
                      data: '{"url":"https://f64.mock.zalo.local/trunc\\',
                    },
                  },
                ],
              },
            }),
          );
          pushWs(fOverlong);
          pushWs(fEscCtrl);
          pushWs(fTruncEsc);
        }, 25);
        return { fileId: "729203", finished: 1, clientFileId: params.clientId };
      };
      const sendsBeforeB22 = sendCalls.length;
      const rB22 = await sess.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-b22-overlen",
      });
      expect(rB22.err).toBeTruthy();
      expect(rB22.err.code).toBe(-314);
      expect(sendCalls.length).toBe(sendsBeforeB22);

      // ---- B2.3: cmd=601 without controls[] with act_type="not_file_done" or missing act_type rejected ----
      sess.stage(10, "st-b23-noctrl", "video", "video/mp4", "sec_clip.mp4", vidPath, vidBytes.length);
      uploadBehavior = async ({ params, pushWs }) => {
        setTimeout(() => {
          const fWrongAct = encodeWsFrame(
            601,
            0,
            encryptedWsPayload(2, WS_CIPHER_KEY_RAW, {
              error_code: 0,
              data: {
                act_type: "not_file_done",
                fileId: "729204",
                url: "https://f64.mock.zalo.local/spoof_wrong_act.mp4",
              },
            }),
          );
          const fMissingAct = encodeWsFrame(
            601,
            0,
            encryptedWsPayload(2, WS_CIPHER_KEY_RAW, {
              error_code: 0,
              data: {
                fileId: "729204",
                url: "https://f64.mock.zalo.local/spoof_no_act.mp4",
              },
            }),
          );
          pushWs(fWrongAct);
          pushWs(fMissingAct);
        }, 25);
        return { fileId: "729204", finished: 1, clientFileId: params.clientId };
      };
      const sendsBeforeB23 = sendCalls.length;
      const rB23 = await sess.rpc("conversationActions.sendMessage", {
        conversationId: 10,
        stagedAttachmentId: "st-b23-noctrl",
      });
      expect(rB23.err).toBeTruthy();
      expect(rB23.err.code).toBe(-314);
      expect(sendCalls.length).toBe(sendsBeforeB23);
    } finally {
      await sess.close();
    }
  }, 30000);
});
