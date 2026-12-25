/**
 * RS #499 M4: end-to-end tests for rsale-tg-worker DB sync, outbox send (text, photo, multi-chunk file, Saved Messages),
 * FLOOD_WAIT retry, media download, reconnect on drop, AUTH_KEY_DUPLICATED safety, disconnect, lock coexistence, and RSS < 20 MiB.
 * Uses a scripted mock Telegram DC (layer 198, no real network, fake api_id/api_hash).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BOOL_TRUE, keyBlob, le32, le64, Rd, rpcError, rpcResult, tlstr, unwrapInit, withDc, type Handler, type Req } from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-sync-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// ---- minimal Layer-198 TL constructors ----
const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const tlUser = (uid: bigint, hash: bigint, first: string, username = "", phone = "") => {
  let flags = 1; // access_hash
  const parts: Buffer[] = [];
  parts.push(le64(uid), le64(hash));
  if (first) { flags |= 2; parts.push(tlstr(first)); }
  if (username) { flags |= 8; parts.push(tlstr(username)); }
  if (phone) { flags |= 16; parts.push(tlstr(phone)); }
  return Buffer.concat([le32(0x4b46c37e), le32(flags), le32(0), ...parts]);
};
const tlPhoto = (id: bigint, hash: bigint, dc: number, fref: string, w: number, h: number, size: number) =>
  Buffer.concat([
    le32(0xfb197a65), le32(0), le64(id), le64(hash), tlstr(fref), le32(1_800_000_000),
    vec([Buffer.concat([le32(0x75c78e60), tlstr("x"), le32(w), le32(h), le32(size)])]),
    le32(dc),
  ]);
const tlMediaPhoto = (photo: Buffer) => Buffer.concat([le32(0x695150d7), le32(1), photo]);
const tlMessage = (opts: { id: number; peer: bigint; from?: bigint; out?: boolean; date?: number; text: string; media?: Buffer }) => {
  let flags = 0;
  if (opts.out) flags |= 1 << 1;
  if (opts.from !== undefined) flags |= 1 << 8;
  if (opts.media) flags |= 1 << 9;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from !== undefined) parts.push(peerUser(opts.from));
  parts.push(peerUser(opts.peer));
  parts.push(le32(opts.date ?? 1_800_000_100));
  parts.push(tlstr(opts.text));
  if (opts.media) parts.push(opts.media);
  return Buffer.concat(parts);
};
const tlDialog = (peer: bigint, topMsg: number, unread = 1, pinned = false) =>
  Buffer.concat([
    le32(0xd58a08c6), le32(pinned ? 4 : 0), peerUser(peer),
    le32(topMsg), le32(0), le32(0), le32(unread), le32(0), le32(0), peerNotifySettings(),
  ]);
const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlState = (pts: number, seq = 1) =>
  Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
const tlDiffEmpty = (seq = 1) => Buffer.concat([le32(0x5d75a138), le32(1_800_000_200), le32(seq)]);
const tlUpdates = (updates: Buffer[], users: Buffer[] = [], chats: Buffer[] = [], seq = 0) =>
  Buffer.concat([le32(0x74ae4240), vec(updates), vec(users), vec(chats), le32(1_800_000_200), le32(seq)]);
const tlUpdNewMsg = (msg: Buffer, pts: number, ptsCount = 1) =>
  Buffer.concat([le32(0x1f2b0afd), msg, le32(pts), le32(ptsCount)]);
const tlUpdMsgId = (id: number, rid: bigint) =>
  Buffer.concat([le32(0x4e90bfd6), le32(id), le64(rid)]);
const tlUploadFile = (bytes: Buffer) =>
  Buffer.concat([le32(0x096a18d5), le32(0x007efe0e), le32(1_800_000_100), tlstr(bytes)]);

const M = {
  getDialogs: 0xa0f4cb4f,
  getState: 0xedd4882a,
  getDifference: 0x19c2f763,
  sendMessage: 0x983f9745,
  sendMedia: 0x7852834e,
  saveFilePart: 0xb304a621,
  saveBigFilePart: 0xde7b673d,
  getFile: 0xbe5335be,
};

function createLegacyDb(dir: string): string {
  const dbPath = path.join(dir, "rustsale.db");
  const db = new Database(dbPath);
  for (const stmt of SCHEMA_SQL.split("-- @@")) {
    const s = stmt.trim();
    if (s) db.exec(s);
  }
  db.close();
  return dbPath;
}

type Msg = Record<string, any>;
class Worker {
  lines: Msg[] = [];
  waiters: (() => void)[] = [];
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  constructor(public dir: string, env: Record<string, string>) {
    this.proc = Bun.spawn([BIN, "--data-dir", dir], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", RUSTSALE_TG_API_ID: API_ID, RUSTSALE_TG_API_HASH: API_HASH, ...env },
    });
    void this.pump();
  }
  async pump() {
    const rd = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        try { this.lines.push(JSON.parse(l)); } catch { this.lines.push({ _bad: l }); }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  write(s: string) { (this.proc.stdin as any).write(s); (this.proc.stdin as any).flush(); }
  call(op: string, args?: Msg) { const id = this.nextId++; this.write(JSON.stringify({ id, op, args }) + "\n"); return id; }
  async until<T>(f: () => T | undefined | Promise<T | undefined>, ms = 20000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = await f(); if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error("timeout; lines=" + JSON.stringify(this.lines.slice(-15)));
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 50); });
    }
  }
  reply(id: number, ms?: number) { return this.until(() => this.lines.find((l) => l.id === id), ms); }
  async rpc(op: string, args?: Msg) { return this.reply(this.call(op, args)); }
  event(name: string, from = 0, ms?: number) {
    return this.until(() => { const i = this.lines.findIndex((l, k) => k >= from && l.event === name); return i >= 0 ? { ev: this.lines[i], idx: i } : undefined; }, ms);
  }
  async stop() { try { (this.proc.stdin as any).end(); } catch {} await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 5000))]); this.proc.kill(); }
}

const query = (r: Req) => (unwrapInit(r.body)?.query ?? r.body);
const cid = (r: Req) => query(r).readUInt32LE(0);
const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({
  RUSTSALE_TG_EDGE_HOST: "127.0.0.1", RUSTSALE_TG_EDGE_PORT: String(port), RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
});

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

describe("rsale-tg-worker M4 full backend (sync, outbox, media, flood, reconnect, RSS)", () => {
  test("login -> auto-migrate -> dialog sync -> realtime inbound -> text/Saved Messages/photo/file send -> FLOOD_WAIT -> downloadMedia -> RSS < 20 MiB", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "full-"));
    const dbPath = createLegacyDb(dir);
    // Verify lock coexistence: holding engine.lock (rsale-wa-worker) must NOT block rsale-tg-worker!
    fs.writeFileSync(path.join(dir, "engine.lock"), "wa-worker-lock");

    const tok = crypto.randomBytes(32);
    const selfUid = 777001n;
    const peerUid = 888002n;
    const inboundPhotoPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(4096)]);
    const sentTexts: { peerCtor: number; text: string; rid: bigint }[] = [];
    const uploadedParts = new Map<string, Map<number, Buffer>>();
    const sentMedia: { kind: number; caption: string; parts: number; fileId: bigint }[] = [];
    let qrExports = 0;
    let nextMsgId = 500;
    let floodOnce = true;
    let pushedRealtime = false;

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const photo = tlPhoto(99001n, 55001n, 2, "fref-abc", 800, 600, inboundPhotoPayload.length);
        const m1 = tlMessage({ id: 101, peer: peerUid, from: peerUid, text: "Chào từ Telegram!", media: tlMediaPhoto(photo) });
        const d1 = tlDialog(peerUid, 101, 1, true);
        const u1 = tlUser(peerUid, 123456n, "Minh", "minh_tg", "84901234567");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) {
        return [rpcResult(r.mid, tlState(10, 1))];
      }
      if (id === M.sendMessage) {
        const rd = new Rd(q, 4);
        const flags = rd.u32();
        const peerCtor = rd.u32();
        if (peerCtor === 0xdde8a54c) { rd.i64(); rd.i64(); } // inputPeerUser
        else if (peerCtor === 0x7da07ec9) { /* inputPeerSelf */ }
        if ((flags & 1) !== 0) { rd.u32(); rd.u32(); rd.u32(); } // inputReplyToMessage
        const text = rd.str().toString("utf8");
        const rid = rd.i64();
        if (floodOnce && text === "trigger-flood") {
          floodOnce = false;
          return [rpcError(r.mid, 420, "FLOOD_WAIT_1")];
        }
        sentTexts.push({ peerCtor, text, rid });
        const mid = nextMsgId++;
        const reps: Buffer[] = [rpcResult(r.mid, tlUpdates([tlUpdMsgId(mid, rid)]))];
        // Also push a realtime inbound message from peerUid after first send!
        if (!pushedRealtime) {
          pushedRealtime = true;
          const rtMsg = tlMessage({ id: 102, peer: peerUid, from: peerUid, text: "Tin nhắn realtime mới!" });
          reps.push(tlUpdates([tlUpdNewMsg(rtMsg, 11, 1)], [tlUser(peerUid, 123456n, "Minh", "minh_tg")]));
        }
        return reps;
      }
      if (id === M.saveFilePart) {
        const rd = new Rd(q, 4);
        const fid = rd.i64();
        const part = rd.u32();
        const bytes = Buffer.from(rd.str());
        const k = fid.toString();
        if (!uploadedParts.has(k)) uploadedParts.set(k, new Map());
        uploadedParts.get(k)!.set(part, bytes);
        return [rpcResult(r.mid, BOOL_TRUE)];
      }
      if (id === M.sendMedia) {
        const rd = new Rd(q, 4);
        const flags = rd.u32();
        const peerCtor = rd.u32();
        if (peerCtor === 0xdde8a54c) { rd.i64(); rd.i64(); }
        if ((flags & 1) !== 0) { rd.u32(); rd.u32(); rd.u32(); }
        const mediaCtor = rd.u32();
        rd.u32(); // media flags
        const fileCtor = rd.u32();
        const fid = rd.i64();
        const parts = rd.u32();
        rd.str(); // name
        if (fileCtor === 0xf52ff27f) rd.str(); // md5_checksum for inputFile
        if (mediaCtor === 0x037c9330) { // inputMediaUploadedDocument (layer 198)
          rd.str(); // mime
          const vecCtor = rd.u32();
          expect(vecCtor).toBe(0x1cb5c415);
          const cnt = rd.u32();
          for (let i = 0; i < cnt; i++) {
            const ac = rd.u32();
            if (ac === 0x15590068) rd.str(); // filename
          }
        }
        const caption = rd.str().toString("utf8");
        const rid = rd.i64();
        sentMedia.push({ kind: mediaCtor, caption, parts, fileId: fid });
        const mid = nextMsgId++;
        return [rpcResult(r.mid, tlUpdates([tlUpdMsgId(mid, rid)]))];
      }
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); // flags
        rd.u32(); // inputPhotoFileLocation
        rd.i64(); rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        const slice = inboundPhotoPayload.subarray(offset, offset + limit);
        return [rpcResult(r.mid, tlUploadFile(slice))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        // 1. Login via QR -> auto-migrates DB, persists account, boots supervisor, syncs dialogs
        const startRep = await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "m4a" });
        expect(startRep.ok.phase).toBe("connecting");
        const okEv = (await w.event("telegram-login-success")).ev;
        expect(okEv.data.userId).toBe(777001);
        expect(okEv.data.accountId).toBeGreaterThan(0);
        const accId: number = okEv.data.accountId;

        // Wait until supervisor connects & syncs initial dialog
        await w.until(async () => {
          const st = await w.rpc("telegram.status");
          return st.ok?.connected === true ? st : undefined;
        }, 10000);

        const db = new Database(dbPath);
        try {
          // Verify DB rows from initial dialog sync
          const acct = db.query("SELECT id, channel, provider_account_key, connection_status, self_external_id FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(acct).toMatchObject({ channel: "telegram", provider_account_key: "tg_777001", connection_status: "connected", self_external_id: "777001" });

          const acctsRep = await w.rpc("conversationNetwork.telegramAccounts");
          expect(acctsRep.ok.length).toBe(1);
          expect(acctsRep.ok[0].id).toBe(accId);

          const conv = db.query("SELECT id, external_thread_id, kind, title, is_pinned FROM channel_conversations WHERE channel_account_id = ?").get(accId) as any;
          expect(conv).toMatchObject({ external_thread_id: "888002", kind: "direct", title: "Minh", is_pinned: 0 });

          const ident = db.query("SELECT channel, identity_namespace, external_id, display_name, normalized_address FROM channel_identities WHERE channel_account_id = ?").get(accId) as any;
          expect(ident).toMatchObject({ channel: "telegram", identity_namespace: "telegram_user", external_id: "888002", display_name: "Minh", normalized_address: "84901234567" });

          const inMsg = db.query("SELECT id, provider_message_id, content_type, text_content, direction FROM messages WHERE conversation_id = ? AND provider_message_id = '101'").get(conv.id) as any;
          expect(inMsg).toMatchObject({ content_type: "image", text_content: "Chào từ Telegram!", direction: "inbound" });

          const inAtt = db.query("SELECT id, attachment_type, mime_type, size_bytes, metadata_json FROM message_attachments WHERE message_id = ?").get(inMsg.id) as any;
          expect(inAtt.attachment_type).toBe("image");
          expect(JSON.parse(inAtt.metadata_json).tg_locator).toBeTruthy();

          // 2. Download inbound media via telegram.downloadMedia (0 bytes through JS) -> saved in attachments-spool/<sha256>.jpg (#562)
          const dlRep = await w.rpc("telegram.downloadMedia", { attachmentId: inAtt.id });
          expect(dlRep.ok.attachmentId).toBe(inAtt.id);
          const photoSha = crypto.createHash("sha256").update(inboundPhotoPayload).digest("hex");
          expect(dlRep.ok.localPath).toBe(path.join(dir, "attachments-spool", `${photoSha}.jpg`));
          expect(fs.existsSync(dlRep.ok.localPath)).toBe(true);
          expect(fs.readFileSync(dlRep.ok.localPath).equals(inboundPhotoPayload)).toBe(true);
          expect(fs.statSync(dlRep.ok.localPath).mode & 0o777).toBe(0o600);
          const attRowAfter = db.query("SELECT local_path FROM message_attachments WHERE id = ?").get(inAtt.id) as any;
          expect(attRowAfter.local_path).toBe(`attachments-spool/${photoSha}.jpg`);

          // 3. Enqueue outbound text to peerUid + Saved Messages + photo + multi-chunk 140 KiB file + FLOOD_WAIT test
          const nowIso = new Date().toISOString();
          const spoolDir = path.join(dir, "attachments-spool");
          fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
          // 3a. Text message to peerUid (triggers realtime push too!)
          const r1 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'Xin chào Minh!', '{}', ?, 'queued')").run(conv.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-j1', ?, ?, 'pending', 0, ?, ?, ?)").run(r1.lastInsertRowid, accId, nowIso, nowIso, nowIso);

          // 3b. Saved Messages ("me")
          const smConv = db.query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, 'me', 'direct', 'Saved Messages', 'active', ?, ?)").run(accId, nowIso, nowIso);
          const r2 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'Note to Saved Messages', '{}', ?, 'queued')").run(smConv.lastInsertRowid, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-j2', ?, ?, 'pending', 0, ?, ?, ?)").run(r2.lastInsertRowid, accId, nowIso, nowIso, nowIso);

          // 3c. Photo attachment (12 KiB) inside attachments-spool
          const photoFile = path.join(spoolDir, "send-photo.jpg");
          const photoData = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(12000)]);
          fs.writeFileSync(photoFile, photoData);
          const r3 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'image', 'Ảnh báo giá', '{}', ?, 'queued')").run(conv.id, nowIso);
          db.query("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'image', 'send-photo.jpg', 'image/jpeg', ?, ?, '{}', ?)").run(r3.lastInsertRowid, photoData.length, photoFile, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-j3', ?, ?, 'pending', 0, ?, ?, ?)").run(r3.lastInsertRowid, accId, nowIso, nowIso, nowIso);

          // 3d. Multi-chunk file attachment (140 KiB = 3 parts of 64+64+12 KiB) inside attachments-spool
          const docFile = path.join(spoolDir, "bao-gia.pdf");
          const docData = crypto.randomBytes(140000);
          fs.writeFileSync(docFile, docData);
          const r4 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'file', 'Tệp đính kèm', '{}', ?, 'queued')").run(conv.id, nowIso);
          db.query("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'file', 'bao-gia.pdf', 'application/pdf', ?, ?, '{}', ?)").run(r4.lastInsertRowid, docData.length, docFile, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-j4', ?, ?, 'pending', 0, ?, ?, ?)").run(r4.lastInsertRowid, accId, nowIso, nowIso, nowIso);

          // 3e. FLOOD_WAIT_1 message -> must go retry_wait then succeed
          const r5 = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'trigger-flood', '{}', ?, 'queued')").run(conv.id, nowIso);
          db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('tg-j5', ?, ?, 'pending', 0, ?, ?, ?)").run(r5.lastInsertRowid, accId, nowIso, nowIso, nowIso);

          // Wait for all 5 outbox jobs to complete
          try {
            await w.until(() => {
              const done = db.query("SELECT COUNT(*) AS n FROM message_outbox_jobs WHERE status = 'completed'").get() as any;
              return done.n === 5 ? true : undefined;
            }, 15000);
          } catch (e) {
            const jobs = db.query("SELECT id, status, attempt_count, last_error, next_attempt_at FROM message_outbox_jobs").all();
            throw new Error(String(e) + "\njobs=" + JSON.stringify(jobs) + "\nsentTexts=" + JSON.stringify(sentTexts.map((t) => t.text)) + "\nsentMedia=" + JSON.stringify(sentMedia.length));
          }

          // Verify text + Saved Messages (`inputPeerSelf` = 0x7da07ec9) + FLOOD_WAIT retry succeeded
          expect(sentTexts.map((t) => t.text)).toEqual(["Xin chào Minh!", "Note to Saved Messages", "trigger-flood"]);
          expect(sentTexts[1].peerCtor).toBe(0x7da07ec9);

          // Verify photo & multi-chunk file upload bytes match bit-for-bit!
          expect(sentMedia.length).toBe(2);
          expect(sentMedia[0].kind).toBe(0x1e287d04); // inputMediaUploadedPhoto
          expect(sentMedia[0].caption).toBe("Ảnh báo giá");
          expect(sentMedia[0].parts).toBe(1);
          const upPhoto = uploadedParts.get(sentMedia[0].fileId.toString())!;
          expect(upPhoto.get(0)!.equals(photoData)).toBe(true);

          expect(sentMedia[1].kind).toBe(0x037c9330); // inputMediaUploadedDocument (layer 198)
          expect(sentMedia[1].caption).toBe("Tệp đính kèm");
          expect(sentMedia[1].parts).toBe(3);
          const upDocMap = uploadedParts.get(sentMedia[1].fileId.toString())!;
          const reassembled = Buffer.concat([upDocMap.get(0)!, upDocMap.get(1)!, upDocMap.get(2)!]);
          expect(reassembled.equals(docData)).toBe(true);

          // Verify realtime inbound message & conversation_deltas were persisted + emitted!
          const rtRow = db.query("SELECT id, text_content, direction FROM messages WHERE conversation_id = ? AND provider_message_id = '102'").get(conv.id) as any;
          expect(rtRow).toMatchObject({ text_content: "Tin nhắn realtime mới!", direction: "inbound" });
          const delta = db.query("SELECT channel, payload_json FROM conversation_deltas WHERE message_id = ?").get(rtRow.id) as any;
          expect(delta.channel).toBe("telegram");
          const deltaObj = JSON.parse(delta.payload_json);
          expect(deltaObj.channel).toBe("telegram");
          expect(deltaObj.message.textContent).toBe("Tin nhắn realtime mới!");
          expect(w.lines.some((l) => l.event === "conversation-message-delta" && l.data?.channel === "telegram")).toBe(true);

          // 4. RSS check: strictly < 20 MiB (20480 kB) while active!
          const rssKb = readRssKb(w.proc.pid);
          console.log(`[rsale-tg-worker] active VmRSS = ${rssKb} kB (${(rssKb / 1024).toFixed(2)} MiB)`);
          expect(rssKb).toBeGreaterThan(0);
          expect(rssKb).toBeLessThan(20480);

          // 5. Disconnect removes session file & marks account disconnected
          const discRep = await w.rpc("conversationNetwork.disconnectTelegramAccount", { channelAccountId: accId });
          expect(discRep.ok).toEqual({ disconnected: true });
          const acctAfter = db.query("SELECT enabled, connection_status FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(acctAfter).toEqual({ enabled: 0, connection_status: "disconnected" });
          expect(fs.existsSync(path.join(dir, "telegram-sessions", okEv.data.sessionFile))).toBe(false);
        } finally {
          db.close();
        }
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("reconnect on TCP drop & AUTH_KEY_DUPLICATED preserves session file", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "recon-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    let qrExports = 0;
    let dialogsCount = 0;
    let sendDup = false;

    const handler: Handler = (r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(777009n)]))];
      }
      if (id === M.getDialogs) {
        dialogsCount++;
        if (sendDup) return [rpcError(r.mid, 406, "AUTH_KEY_DUPLICATED")];
        if (dialogsCount === 1) return "close"; // drop connection on first sync -> must reconnect!
        return [rpcResult(r.mid, tlDialogs([], [], [], []))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "rc1" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        const sessFile = path.join(dir, "telegram-sessions", okEv.data.sessionFile);

        // First getDialogs drops TCP -> supervisor schedules reconnect and succeeds on attempt 2!
        await w.until(() => (dialogsCount >= 2 ? true : undefined), 15000);
        const st1 = await w.rpc("telegram.status");
        expect(st1.ok.connected).toBe(true);

        // Now trigger AUTH_KEY_DUPLICATED via syncNow -> account marked invalid, session file KEPT!
        sendDup = true;
        await w.rpc("telegram.syncNow");
        const db = new Database(dbPath);
        try {
          const row = db.query("SELECT connection_status, last_error FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(row.connection_status).toBe("invalid");
          expect(fs.existsSync(sessFile)).toBe(true);
        } finally { db.close(); }
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("B2 security: sup_send_media_job rejects file outside attachments-spool, symlink escaping spool, and FIFO without hanging", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "b2-sec-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777102n;
    const peerUid = 888102n;
    let qrExports = 0;
    let uploadCalls = 0;
    let sendMediaCalls = 0;

    const handler: Handler = (r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const m1 = tlMessage({ id: 201, peer: peerUid, from: peerUid, text: "hi" });
        const d1 = tlDialog(peerUid, 201, 1, false);
        const u1 = tlUser(peerUid, 999111n, "SecPeer");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.saveFilePart || id === M.saveBigFilePart) { uploadCalls++; return [rpcResult(r.mid, BOOL_TRUE)]; }
      if (id === M.sendMedia) { sendMediaCalls++; return [rpcResult(r.mid, BOOL_TRUE)]; }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "b2" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const spoolDir = path.join(dir, "attachments-spool");
        fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
        // 1. Outside file
        const outsideFile = path.join(dir, "outside-secret.txt");
        fs.writeFileSync(outsideFile, "TOP-SECRET-OUTSIDE-DATA");
        // 2. Symlink inside spool pointing outside
        const symEscape = path.join(spoolDir, "escape-link.jpg");
        fs.symlinkSync(outsideFile, symEscape);
        // 3. FIFO inside spool (would hang open() without O_NONBLOCK or pass without fstat S_ISREG)
        const fifoPath = path.join(spoolDir, "trap.fifo");
        const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
        expect(mk.status, mk.stderr).toBe(0);

        const db = new Database(dbPath);
        try {
          const conv = db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ?").get(accId) as any;
          const nowIso = new Date().toISOString();
          const cases = [
            { jid: "b2-outside", fpath: outsideFile, fname: "outside-secret.txt" },
            { jid: "b2-symlink", fpath: symEscape, fname: "escape-link.jpg" },
            { jid: "b2-fifo", fpath: fifoPath, fname: "trap.fifo" },
          ];
          for (const c of cases) {
            const mr = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'file', '', '{}', ?, 'queued')").run(conv.id, nowIso);
            db.query("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'file', ?, 'application/octet-stream', 100, ?, '{}', ?)").run(mr.lastInsertRowid, c.fname, c.fpath, nowIso);
            db.query("INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)").run(c.jid, mr.lastInsertRowid, accId, nowIso, nowIso, nowIso);
          }

          await w.until(() => {
            const cnt = db.query("SELECT COUNT(*) AS n FROM message_outbox_jobs WHERE status = 'failed'").get() as any;
            return cnt.n === 3 ? true : undefined;
          }, 10000);

          const rows = db.query("SELECT id, status, last_error FROM message_outbox_jobs ORDER BY id").all() as any[];
          expect(rows.length).toBe(3);
          for (const row of rows) {
            expect(row.status).toBe("failed");
            expect(row.last_error).toBe("attachment path missing or invalid");
          }
          expect(uploadCalls).toBe(0);
          expect(sendMediaCalls).toBe(0);
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);

  test("B3 security: path traversal in channel_sync_checkpoints.cursor ('../victim-outside-sessions.txt') is rejected and outside file survives", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "b3-trav-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    let qrExports = 0;

    const handler: Handler = (r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(777103n)]))];
      }
      if (id === M.getDialogs) return [rpcResult(r.mid, tlDialogs([], [], [], []))];
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    const victimPath = path.join(dir, "victim-outside-sessions.txt");
    fs.writeFileSync(victimPath, "DO-NOT-DELETE");
    let accId = 0;

    await withDc(handler, async (port, key, salt) => {
      // 1. Login to create a real Telegram account + migrated DB
      const w1 = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w1.rpc("conversationNetwork.startTelegramQr", { attemptId: "b3" });
        const okEv = (await w1.event("telegram-login-success")).ev;
        accId = okEv.data.accountId;
        await w1.until(async () => ((await w1.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        // Poison channel_sync_checkpoints.cursor with path traversal outside telegram-sessions/
        const db = new Database(dbPath);
        try {
          db.query("UPDATE channel_sync_checkpoints SET cursor = '../victim-outside-sessions.txt' WHERE channel_account_id = ? AND scope = 'telegram_session'").run(accId);
        } finally { db.close(); }

        // disconnectTelegramAccount MUST reject and leave victim file untouched!
        const disc = await w1.rpc("conversationNetwork.disconnectTelegramAccount", { channelAccountId: accId });
        expect(disc.err).toBeDefined();
        expect(fs.existsSync(victimPath)).toBe(true);
        expect(fs.readFileSync(victimPath, "utf8")).toBe("DO-NOT-DELETE");
      } finally { await w1.stop(); }

      // 2. Restart worker with poisoned cursor: sup_boot / sup_sess_path MUST reject and NOT open outside file
      const w2 = new Worker(dir, edgeEnv(port, key, salt));
      try {
        expect((await w2.rpc("ping")).ok).toBe("pong");
        await new Promise((r) => setTimeout(r, 400));
        const st = await w2.rpc("telegram.status");
        expect(st.ok.connected).toBe(false);
        expect(fs.existsSync(victimPath)).toBe(true);
        expect(fs.readFileSync(victimPath, "utf8")).toBe("DO-NOT-DELETE");
      } finally { await w2.stop(); }
    });
  }, 60000);

  test("B4 resilience: TCP drop right after accept backs off exponentially (no 1s retry storm) and transient boot failure recovers", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "b4-bo-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    let qrExports = 0;

    // Step 1: Login cleanly so we have a persisted valid session file in telegram-sessions/
    await withDc((r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(777104n)]))];
      }
      if (id === M.getDialogs) return [rpcResult(r.mid, tlDialogs([], [], [], []))];
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    }, async (port, key, salt) => {
      const w0 = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w0.rpc("conversationNetwork.startTelegramQr", { attemptId: "b4init" });
        await w0.event("telegram-login-success");
        await w0.until(async () => ((await w0.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);
      } finally { await w0.stop(); }
    });

    // Step 2: Start a TCP server that accepts and immediately closes every connection (simulating drop right after accept).
    // Before B4 fix, SUP_BO was reset to 1000ms right after cl_connect -> 1s retry storm forever.
    // After B4 fix, gaps must grow exponentially: ~1s -> ~2s -> ~4s.
    const acceptTimes: number[] = [];
    const dropKey = crypto.randomBytes(256);
    const dropSalt = crypto.randomBytes(8);
    const dropServer = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(sock) {
          acceptTimes.push(Date.now());
          sock.end();
        },
        data() {},
      },
    });
    const w1 = new Worker(dir, edgeEnv(dropServer.port, dropKey, dropSalt));
    try {
      await w1.until(() => (acceptTimes.length >= 3 ? true : undefined), 12000);
      const gap1 = acceptTimes[1] - acceptTimes[0];
      const gap2 = acceptTimes[2] - acceptTimes[1];
      // Attempt 1->2 ~1000ms, Attempt 2->3 ~2000ms (strictly growing, NOT flat ~1000ms storm!)
      expect(gap1).toBeGreaterThanOrEqual(800);
      expect(gap2).toBeGreaterThanOrEqual(1650);
      expect(gap2).toBeGreaterThan(gap1 + 400);
      const st = await w1.rpc("telegram.status");
      expect(st.ok.connected).toBe(false);
    } finally {
      await w1.stop();
      dropServer.stop(true);
    }

    // Step 3: Verify sup_boot recovers from a transient failure (server initially returns EOF on getDialogs, then succeeds)
    let bootAttempts = 0;
    await withDc((r) => {
      const id = cid(r);
      if (id === M.getDialogs) {
        bootAttempts++;
        if (bootAttempts === 1) return "close";
        return [rpcResult(r.mid, tlDialogs([], [], [], []))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getDifference) return [rpcResult(r.mid, tlDiffEmpty(1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    }, async (port, key, salt) => {
      const w2 = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w2.until(async () => ((await w2.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);
        expect(bootAttempts).toBeGreaterThanOrEqual(2);
      } finally { await w2.stop(); }
    });
  }, 60000);

  test("N1 & N2: downloadMedia > 500 MiB fails closed fast (0 RPC, no .tmp, no DB update), FLOOD_WAIT & AUTH_KEY_DUPLICATED handled via sup_check_rpc_fatal", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "n1n2-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777105n;
    const peerUid = 888105n;
    let qrExports = 0;
    let getFileCalls = 0;
    let dlMode: "oversize" | "flood" | "dup" = "oversize";

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const photo = tlPhoto(99501n, 55501n, 2, "fref-n1", 640, 480, 524288000 + 4096);
        const m1 = tlMessage({ id: 501, peer: peerUid, from: peerUid, text: "Big photo", media: tlMediaPhoto(photo) });
        const d1 = tlDialog(peerUid, 501, 1, false);
        const u1 = tlUser(peerUid, 555123n, "N1Peer");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getFile) {
        getFileCalls++;
        if (dlMode === "flood") return [rpcError(r.mid, 420, "FLOOD_WAIT_5")];
        if (dlMode === "dup") return [rpcError(r.mid, 406, "AUTH_KEY_DUPLICATED")];
        return [rpcResult(r.mid, tlUploadFile(Buffer.alloc(4096, 0x42)))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "n1n2" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        const sessFile = path.join(dir, "telegram-sessions", okEv.data.sessionFile);
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        try {
          const att = db.query("SELECT id, local_path FROM message_attachments ORDER BY id DESC LIMIT 1").get() as any;
          expect(att.local_path).toBeNull();

          // N1: > 500 MiB download MUST fail closed immediately (0 getFile RPCs), clean up .tmp, leave DB local_path NULL
          dlMode = "oversize";
          const t0 = Date.now();
          const rBig = await w.rpc("telegram.downloadMedia", { attachmentId: att.id });
          expect(rBig.err).toContain("500 MiB");
          expect(Date.now() - t0).toBeLessThan(1000);
          expect(getFileCalls).toBe(0);
          const spoolFiles = fs.readdirSync(path.join(dir, "attachments-spool"));
          expect(spoolFiles.filter((f) => f.includes(`tg_att_${att.id}`))).toEqual([]);
          const attAfterBig = db.query("SELECT local_path FROM message_attachments WHERE id = ?").get(att.id) as any;
          expect(attAfterBig.local_path).toBeNull();

          // Lower size_bytes in DB to test FLOOD_WAIT & AUTH_KEY_DUPLICATED RPC paths
          db.run("UPDATE message_attachments SET size_bytes = 65536 WHERE id = ?", [att.id]);

          // N2a: FLOOD_WAIT during downloadMedia sets account floodWaitSec via sup_check_rpc_fatal
          dlMode = "flood";
          const rFl = await w.rpc("telegram.downloadMedia", { attachmentId: att.id });
          expect(rFl.err).toBeDefined();
          const stFl = await w.rpc("telegram.status");
          expect(stFl.ok.connected).toBe(true);
          expect(stFl.ok.floodWaitSec).toBeGreaterThanOrEqual(1);

          // N2b: AUTH_KEY_DUPLICATED during downloadMedia marks account invalid & preserves session file
          dlMode = "dup";
          const rDup = await w.rpc("telegram.downloadMedia", { attachmentId: att.id });
          expect(rDup.err).toBeDefined();
          const stDup = await w.rpc("telegram.status");
          expect(stDup.ok.connected).toBe(false);
          const acctRow = db.query("SELECT connection_status FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(acctRow.connection_status).toBe("invalid");
          expect(fs.existsSync(sessFile)).toBe(true);
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 90000);

  test("B5 integration: rsale-rul-worker directChatAccounts & contactTimeline(channels:['telegram']) + rsale-media-worker attachmentThumbnail & stageFromAttachment on attachments-spool/tg_att_*", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "b5-int-"));
    const dbPath = createLegacyDb(dir);

    // Build/locate rsale-rul-worker and rsale-media-worker
    let rulWorkerBin = process.env.RUSTSALE_WORKER_BIN || "";
    if (!rulWorkerBin) {
      const out = path.join(TMP, "rul-worker-bin");
      const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-worker.sh"), [out], { encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) throw new Error("build-rul-worker.sh failed:\n" + r.stdout + r.stderr);
      rulWorkerBin = path.join(out, "rsale-rul-worker");
    }
    let mediaWorkerBin = process.env.RUSTSALE_MEDIA_WORKER_BIN || "";
    if (!mediaWorkerBin) {
      const out = path.join(TMP, "media-worker-bin");
      const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-media-worker.sh"), [out], { encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) throw new Error("build-rul-media-worker.sh failed:\n" + r.stdout + r.stderr);
      mediaWorkerBin = path.join(out, "rsale-media-worker");
    }

    // Valid 16x16 RGB PNG built with exact CRC32 + zlib so gdk-pixbuf decodes and thumbnails it cleanly
    const makePng = (w: number, h: number): Buffer => {
      const crcTab = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTab[i] = c >>> 0;
      }
      const crc32 = (b: Buffer) => {
        let c = 0xffffffff;
        for (let i = 0; i < b.length; i++) c = crcTab[(c ^ b[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
        return Buffer.concat([len, body, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      const raw = Buffer.alloc(h * (1 + w * 3));
      for (let y = 0; y < h; y++) {
        const off = y * (1 + w * 3); raw[off] = 0;
        for (let x = 0; x < w; x++) { raw[off + 1 + x * 3] = 0x22; raw[off + 2 + x * 3] = 0x88; raw[off + 3 + x * 3] = 0xee; }
      }
      const idat = Buffer.from(Bun.deflateSync(raw));
      // zlib wrapper: CMF=0x78 FLG=0x9c + raw deflate + adler32
      let s1 = 1, s2 = 0;
      for (let i = 0; i < raw.length; i++) { s1 = (s1 + raw[i]) % 65521; s2 = (s2 + s1) % 65521; }
      const adler = Buffer.alloc(4); adler.writeUInt32BE(((s2 << 16) | s1) >>> 0, 0);
      const zdata = Buffer.concat([Buffer.from([0x78, 0x9c]), idat, adler]);
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zdata), chunk("IEND", Buffer.alloc(0))]);
    };
    const validPng = makePng(16, 16);
    const tok = crypto.randomBytes(32);
    const selfUid = 777205n;
    const peerUid = 888205n;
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
        const photo = tlPhoto(99601n, 55601n, 2, "fref-b5", 1, 1, validPng.length);
        const m1 = tlMessage({ id: 601, peer: peerUid, from: peerUid, text: "Ảnh Telegram B5", media: tlMediaPhoto(photo) });
        const d1 = tlDialog(peerUid, 601, 1, false);
        const u1 = tlUser(peerUid, 666123n, "Khách TG B5");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); rd.u32(); rd.i64(); rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        return [rpcResult(r.mid, tlUploadFile(validPng.subarray(offset, offset + limit)))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    let attId = 0;
    let convId = 0;
    let accId = 0;
    let localPath = "";

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "b5int" });
        const okEv = (await w.event("telegram-login-success")).ev;
        accId = okEv.data.accountId;
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        try {
          const conv = db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ?").get(accId) as any;
          convId = conv.id;
          const att = db.query("SELECT id FROM message_attachments ORDER BY id DESC LIMIT 1").get() as any;
          attId = att.id;
          // Set mime_type = 'image/png' so downloaded filename is tg_att_<id>.png matching PNG magic
          db.query("UPDATE message_attachments SET mime_type = 'image/png' WHERE id = ?").run(attId);
        } finally { db.close(); }

        const dl = await w.rpc("telegram.downloadMedia", { attachmentId: attId });
        expect(dl.err, JSON.stringify(dl)).toBeUndefined();
        localPath = dl.ok.localPath;
        const pngSha = crypto.createHash("sha256").update(validPng).digest("hex");
        expect(localPath).toBe(path.join(dir, "attachments-spool", `${pngSha}.png`));
        expect(fs.statSync(localPath).mode & 0o777).toBe(0o600);
      } finally { await w.stop(); }
    });

    // Link Telegram identity to a Lead and add a Zalo message on the same Lead to verify channel filtering
    const db = new Database(dbPath);
    let leadId = 0;
    try {
      const nowIso = new Date().toISOString();
      const lr = db.query("INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES ('Lead B5', 'Co', 'new', 0, ?, 'me', '', '')").run(nowIso);
      leadId = Number(lr.lastInsertRowid);
      db.query("UPDATE channel_identities SET lead_id = ? WHERE channel = 'telegram'").run(leadId);
      const za = db.query("INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES ('zalo', 'za-b5', 'Zalo B5', 1, 'connected', ?, ?)").run(nowIso, nowIso);
      const zc = db.query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, 'z-thr-1', 'direct', 'Zalo B5', 'active', ?, ?)").run(za.lastInsertRowid, nowIso, nowIso);
      const zi = db.query("INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, lead_id, created_at, updated_at) VALUES ('zalo', ?, 'zalo_uid', 'z-u-1', 'Lead B5', ?, ?, ?)").run(za.lastInsertRowid, leadId, nowIso, nowIso);
      db.query("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'customer', ?)").run(zc.lastInsertRowid, zi.lastInsertRowid, nowIso);
      db.query("INSERT INTO messages (conversation_id, provider_message_id, direction, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (?, 'z-m1', 'inbound', 'text', 'Tin Zalo B5', '{}', ?, ?, 'received')").run(zc.lastInsertRowid, nowIso, nowIso);
    } finally { db.close(); }

    // Helper for JSON-RPC over stdio on rsale-rul-worker & rsale-media-worker
    async function runRpc(bin: string, argv: string[], cwd: string, fn: (call: (op: string, args?: Msg) => Promise<Msg>) => Promise<void>) {
      const proc = Bun.spawn([bin, ...argv], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: os.homedir() } });
      const rd = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      let buf = ""; let nid = 1;
      const call = async (op: string, args: Msg = {}) => {
        const id = nid++;
        (proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n"); (proc.stdin as any).flush();
        for (;;) {
          let i: number;
          while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(l); if (m.id === id) return m; }
          const r = await Promise.race([rd.read(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout ${op}`)), 15000))]);
          if (r.done) throw new Error(`${bin} exited early`);
          buf += Buffer.from(r.value).toString("utf8");
        }
      };
      try { await fn(call); } finally { try { (proc.stdin as any).end(); } catch {} await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 3000))]); proc.kill(); }
    }

    // 1. rsale-rul-worker: directChatAccounts returns Telegram account; contactTimeline filters channels:["telegram"]
    await runRpc(rulWorkerBin, [], dir, async (call) => {
      const openR = await call("db.open", { path: "rustsale.db", mode: "rw" });
      expect(openR.err, JSON.stringify(openR)).toBeUndefined();
      const h = openR.ok.h;

      const dca = await call("conversations.directChatAccounts", { h });
      expect(dca.err, JSON.stringify(dca)).toBeUndefined();
      const tgAcc = (dca.ok as any[]).find((a) => a.channel === "telegram");
      expect(tgAcc).toBeDefined();
      expect(tgAcc.id).toBe(accId);
      expect((dca.ok as any[]).some((a) => a.channel === "zalo")).toBe(true);

      const tlTg = await call("conversationActions.contactTimeline", { h, leadId, channels: ["telegram"], limit: 20 });
      expect(tlTg.err, JSON.stringify(tlTg)).toBeUndefined();
      expect(tlTg.ok.items.length).toBe(1);
      expect(tlTg.ok.items[0].channel).toBe("telegram");
      expect(tlTg.ok.items[0].textContent).toBe("Ảnh Telegram B5");
      expect(tlTg.ok.snapshotSequence).toBeGreaterThanOrEqual(0);

      const tlBoth = await call("conversationActions.contactTimeline", { h, leadId, channels: ["zalo", "telegram"], limit: 20 });
      expect(tlBoth.err, JSON.stringify(tlBoth)).toBeUndefined();
      expect(tlBoth.ok.items.length).toBe(2);
      expect(new Set((tlBoth.ok.items as any[]).map((x) => x.channel))).toEqual(new Set(["zalo", "telegram"]));

      await call("db.close", { h });
    });

    // 2. rsale-media-worker: attachmentThumbnail & stageFromAttachment work directly on attachments-spool/tg_att_<id>.png
    await runRpc(mediaWorkerBin, ["--stdio", "--data-dir", dir, "--secret-store", "env"], dir, async (call) => {
      const th = await call("conversationNetwork.attachmentThumbnail", { localPath });
      expect(th.err, JSON.stringify(th)).toBeUndefined();
      expect(fs.existsSync(th.ok.thumbPath)).toBe(true);
      expect(th.ok.bytes).toBeGreaterThan(0);

      const st = await call("conversationNetwork.stageFromAttachment", { conversationId: convId, attachmentId: attId });
      expect(st.err, JSON.stringify(st)).toBeUndefined();
      expect(Array.isArray(st.ok)).toBe(true);
      expect(st.ok.length).toBe(1);
      expect(st.ok[0].fileSizeBytes).toBe(validPng.length);
    });
  }, 90000);
});

// RS #667: byte caps must not split a UTF-8 character.
describe("rsale-tg-worker UTF-8 safe caps (RS #667)", () => {
  test("long 2/3/4-byte peer names are stored as valid UTF-8", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "utf8-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    // The peer record caps names at 140 bytes; each name has one character straddling that byte.
    const names = ["a" + "é".repeat(150), "ab" + "ạ".repeat(100), "abc" + "😀".repeat(80)];
    const expected = ["a" + "é".repeat(69), "ab" + "ạ".repeat(46), "abc" + "😀".repeat(34)];
    let qr = 0;
    const handler: Handler = (r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        if (++qr === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(777002n)]))];
      }
      if (id === M.getDialogs) {
        const uids = names.map((_, i) => BigInt(900001 + i));
        return [rpcResult(r.mid, tlDialogs(
          uids.map((u, i) => tlDialog(u, 201 + i)),
          uids.map((u, i) => tlMessage({ id: 201 + i, peer: u, from: u, text: "xin chào" })),
          [],
          uids.map((u, i) => tlUser(u, 5n, names[i])),
        ))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(10, 1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    };
    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "u8" });
        await w.event("telegram-login-success");
        const db = new Database(dbPath);
        try {
          const rows = await w.until(() => {
            const x = db.query("SELECT external_id AS id, CAST(display_name AS BLOB) AS b FROM channel_identities WHERE external_id LIKE '9000%' ORDER BY 1").all() as { b: Uint8Array }[];
            return x.length === 3 ? x : undefined;
          }, 10000);
          const got = rows.map((x) => new TextDecoder("utf-8", { fatal: true }).decode(x.b));
          expect(got).toEqual(expected);
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);

  // the 140-byte cap applies to the first name before the last name is appended, so the broken character is mid-string
  test("long first name followed by a last name is stored as valid UTF-8", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "utf8-last-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const first = "a" + "ạ".repeat(61);
    const uid = 900009n;
    const user = Buffer.concat([le32(0x4b46c37e), le32(7), le32(0), le64(uid), le64(5n), tlstr(first), tlstr("Nguyễn")]);
    let qr = 0;
    const handler: Handler = (r) => {
      const id = cid(r);
      if (id === ID.exportLoginToken) {
        if (++qr === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(777002n)]))];
      }
      if (id === M.getDialogs) return [rpcResult(r.mid, tlDialogs([tlDialog(uid, 301)], [tlMessage({ id: 301, peer: uid, from: uid, text: "xin chào" })], [], [user]))];
      if (id === M.getState) return [rpcResult(r.mid, tlState(10, 1))];
      return [rpcResult(r.mid, BOOL_TRUE)];
    };
    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "u8l" });
        await w.event("telegram-login-success");
        const db = new Database(dbPath);
        try {
          const row = await w.until(() => db.query("SELECT CAST(display_name AS BLOB) AS b FROM channel_identities WHERE external_id='900009'").get() as { b: Uint8Array } | undefined ?? undefined, 10000);
          expect(new TextDecoder("utf-8", { fatal: true }).decode(row.b)).toBe("a" + "ạ".repeat(46) + " Nguyễn");
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);
});
