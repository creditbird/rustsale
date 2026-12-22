/**
 * RS #541 regression & E2E tests for rsale-tg-worker:
 *   1. 512 KiB download chunks (SUP_CHUNK=524288), multi-chunk > 1 MiB, thumbnail download (tg_thumb_locator + variant:"thumb" jpg/webp + legacy refresh + no-thumb error), .webm/.tgs/.gif extensions.
 *   2. Cross-DC (DC1/DC4) download after sup_trim_mem(), 401 AUTH_KEY_UNREGISTERED retry on foreign DC without killing home session, FILE_REFERENCE_EXPIRED auto-refresh via messages/channels.getMessages, Vietnamese domain errors, go_home return.
 *   3. QT_DEL preserves text_content & emits conversation-invalidated; folder_id=1 maps to status='archived'; QT_DLG never mirrors Telegram pinned flag or overwrites local RSale CRM is_pinned/pinned_at.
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-541-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// ---- Layer-198 TL constructors ----
const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerChannel = (cid: bigint) => Buffer.concat([le32(0xa2a5371e), le64(cid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const chatPhotoEmpty = () => le32(0x37c1011c);

const tlUser = (uid: bigint, hash: bigint, first: string, username = "", phone = "") => {
  let flags = 1;
  const parts: Buffer[] = [le64(uid), le64(hash)];
  if (first) { flags |= 2; parts.push(tlstr(first)); }
  if (username) { flags |= 8; parts.push(tlstr(username)); }
  if (phone) { flags |= 16; parts.push(tlstr(phone)); }
  return Buffer.concat([le32(0x4b46c37e), le32(flags), le32(0), ...parts]);
};

const tlChannel = (cid: bigint, hash: bigint, title: string, megagroup = true) => {
  // channel#e00998b7: flags(megagroup=1<<8, access_hash=1<<13), flags2=0, id, access_hash, title, photo, date
  const flags = (megagroup ? (1 << 8) : (1 << 5)) | (1 << 13);
  return Buffer.concat([le32(0xe00998b7), le32(flags), le32(0), le64(cid), le64(hash), tlstr(title), chatPhotoEmpty(), le32(1_800_000_000)]);
};

const tlPhotoSize = (type: string, w: number, h: number, size: number) =>
  Buffer.concat([le32(0x75c78e60), tlstr(type), le32(w), le32(h), le32(size)]);

const tlPhoto = (id: bigint, hash: bigint, dc: number, fref: string, w: number, h: number, size: number, withThumb = true) => {
  const sizes = withThumb ? [tlPhotoSize("m", 320, 240, 8192), tlPhotoSize("x", w, h, size)] : [tlPhotoSize("x", w, h, size)];
  return Buffer.concat([le32(0xfb197a65), le32(0), le64(id), le64(hash), tlstr(fref), le32(1_800_000_000), vec(sizes), le32(dc)]);
};
const tlMediaPhoto = (photo: Buffer) => Buffer.concat([le32(0x695150d7), le32(1), photo]);

const tlAttrFilename = (name: string) => Buffer.concat([le32(0x15590068), tlstr(name)]);
const tlAttrVideo = (durSec: number, w: number, h: number) => {
  const db = Buffer.alloc(8);
  db.writeDoubleLE(durSec, 0);
  return Buffer.concat([le32(0x43c57c48), le32(2), db, le32(w), le32(h)]);
};
const tlAttrSticker = () => Buffer.concat([le32(0x6319d612), le32(0), tlstr(""), le32(0xffb62b95)]); // inputStickerSetEmpty

const tlDocument = (opts: {
  id: bigint; hash: bigint; dc: number; fref: string; mime: string; size: bigint;
  attrs: Buffer[]; thumbs?: Buffer[];
}) => {
  const flags = opts.thumbs && opts.thumbs.length > 0 ? 1 : 0;
  const parts: Buffer[] = [
    le32(0x8fd4c4d8), le32(flags), le64(opts.id), le64(opts.hash),
    tlstr(opts.fref), le32(1_800_000_000), tlstr(opts.mime), le64(opts.size),
  ];
  if (flags & 1) parts.push(vec(opts.thumbs!));
  parts.push(le32(opts.dc), vec(opts.attrs));
  return Buffer.concat(parts);
};
const tlMediaDoc = (doc: Buffer) => Buffer.concat([le32(0x52d8ccd9), le32(1), doc]);

const tlMessage = (opts: { id: number; peer: Buffer; from?: Buffer; out?: boolean; date?: number; text: string; media?: Buffer }) => {
  let flags = 0;
  if (opts.out) flags |= 1 << 1;
  if (opts.from) flags |= 1 << 8;
  if (opts.media) flags |= 1 << 9;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from) parts.push(opts.from);
  parts.push(opts.peer, le32(opts.date ?? 1_800_000_100), tlstr(opts.text));
  if (opts.media) parts.push(opts.media);
  return Buffer.concat(parts);
};

const tlDialog = (peer: Buffer, topMsg: number, opts: { unread?: number; pinned?: boolean; folderId?: number; pts?: number } = {}) => {
  let flags = 0;
  if (opts.pts !== undefined) flags |= 1 << 0;
  if (opts.pinned) flags |= 1 << 2;
  if (opts.folderId !== undefined) flags |= 1 << 4;
  const parts: Buffer[] = [
    le32(0xd58a08c6), le32(flags), peer,
    le32(topMsg), le32(0), le32(0), le32(opts.unread ?? 1), le32(0), le32(0), peerNotifySettings(),
  ];
  if (opts.pts !== undefined) parts.push(le32(opts.pts));
  if (opts.folderId !== undefined) parts.push(le32(opts.folderId));
  return Buffer.concat(parts);
};

const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlMessages = (messages: Buffer[], chats: Buffer[] = [], users: Buffer[] = []) =>
  Buffer.concat([le32(0x8c718e87), vec(messages), vec(chats), vec(users)]);
const tlChannelMessages = (pts: number, messages: Buffer[], chats: Buffer[] = [], users: Buffer[] = []) =>
  Buffer.concat([le32(0xc776ba4e), le32(0), le32(pts), le32(messages.length), vec(messages), vec([]), vec(chats), vec(users)]);
const tlState = (pts: number, seq = 1) =>
  Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
const tlDiffEmpty = (seq = 1) => Buffer.concat([le32(0x5d75a138), le32(1_800_000_200), le32(seq)]);
const tlUpdates = (updates: Buffer[], users: Buffer[] = [], chats: Buffer[] = [], seq = 0) =>
  Buffer.concat([le32(0x74ae4240), vec(updates), vec(users), vec(chats), le32(1_800_000_200), le32(seq)]);
const tlUpdDeleteMessages = (ids: number[], pts: number, ptsCount = 1) =>
  Buffer.concat([le32(0xa20db0e5), vec(ids.map((x) => le32(x))), le32(pts), le32(ptsCount)]);
const tlUploadFile = (bytes: Buffer) =>
  Buffer.concat([le32(0x096a18d5), le32(0x007efe0e), le32(1_800_000_100), tlstr(bytes)]);
const tlExportedAuth = (id: bigint, bytes: Buffer) =>
  Buffer.concat([le32(0xb434e2b8), le64(id), tlstr(bytes)]);

const M = {
  getDialogs: 0xa0f4cb4f,
  getState: 0xedd4882a,
  getDifference: 0x19c2f763,
  getMessages: 0x63c66506,
  channelsGetMessages: 0xad8c9a23,
  getFile: 0xbe5335be,
  exportAuth: 0xe5bfffcd,
  importAuth: 0xa57a7dad,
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
      env: { PATH: process.env.PATH ?? "", RSALE_TG_API_ID: API_ID, RSALE_TG_API_HASH: API_HASH, ...env },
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
const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({
  RUSTSALE_TG_EDGE_HOST: "127.0.0.1", RUSTSALE_TG_EDGE_PORT: String(port), RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
});

function parseGetFile(q: Buffer) {
  const rd = new Rd(q, 4);
  const flags = rd.u32();
  const locCtor = rd.u32();
  const id = rd.i64();
  const hash = rd.i64();
  const fref = rd.str().toString("utf8");
  const thumbSize = rd.str().toString("utf8");
  const offset = Number(rd.i64());
  const limit = rd.u32();
  return { flags, locCtor, id, hash, fref, thumbSize, offset, limit };
}

describe("RS #541: Telegram media 512 KiB, cross-DC auth/refresh, thumbs, .webm/.tgs/.gif, recall & pin/archived", () => {
  test("512 KiB chunks, variant:'thumb' (jpg/webp + legacy refresh + no-thumb error), and .webm/.tgs/.gif extensions", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "thumb-512k-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777541n;
    const p1 = 888501n;
    const p2 = 888502n;
    const p3 = 888503n;
    const p4 = 888504n;

    // 1.1 MiB video payload (> 2 * 512 KiB chunks)
    const videoPayload = crypto.randomBytes(524288 * 2 + 12345);
    const videoThumbJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2048)]);
    const webmPayload = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(4096)]);
    // WebP RIFF....WEBP magic header
    const webmThumbWebp = Buffer.concat([Buffer.from("RIFF\x24\x08\x00\x00WEBP", "latin1"), crypto.randomBytes(1024)]);
    const tgsPayload = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), crypto.randomBytes(1024)]);
    const gifPayload = Buffer.concat([Buffer.from("GIF89a", "ascii"), crypto.randomBytes(1024)]);

    const getFileCalls: ReturnType<typeof parseGetFile>[] = [];
    let getMessagesCalls = 0;
    let qrExports = 0;

    const vidDoc = tlDocument({
      id: 1001n, hash: 2001n, dc: 2, fref: "vid-ref-1", mime: "video/mp4", size: BigInt(videoPayload.length),
      attrs: [tlAttrVideo(12, 1280, 720), tlAttrFilename("demo.mp4")],
      thumbs: [tlPhotoSize("m", 320, 180, videoThumbJpg.length)],
    });
    const webmDoc = tlDocument({
      id: 1002n, hash: 2002n, dc: 2, fref: "webm-ref-1", mime: "video/webm", size: BigInt(webmPayload.length),
      attrs: [tlAttrSticker(), tlAttrFilename("sticker.webm")],
      thumbs: [tlPhotoSize("m", 128, 128, webmThumbWebp.length)],
    });
    const tgsDoc = tlDocument({
      id: 1003n, hash: 2003n, dc: 2, fref: "tgs-ref-1", mime: "application/x-tgsticker", size: BigInt(tgsPayload.length),
      attrs: [tlAttrSticker(), tlAttrFilename("anim.tgs")],
    });
    const gifDoc = tlDocument({
      id: 1004n, hash: 2004n, dc: 2, fref: "gif-ref-1", mime: "image/gif", size: BigInt(gifPayload.length),
      attrs: [tlAttrFilename("party.gif")],
    });

    const mVid = tlMessage({ id: 201, peer: peerUser(p1), from: peerUser(p1), text: "Video 1.1MB", media: tlMediaDoc(vidDoc) });
    const mWebm = tlMessage({ id: 202, peer: peerUser(p2), from: peerUser(p2), text: "", media: tlMediaDoc(webmDoc) });
    const mTgs = tlMessage({ id: 203, peer: peerUser(p3), from: peerUser(p3), text: "", media: tlMediaDoc(tgsDoc) });
    const mGif = tlMessage({ id: 204, peer: peerUser(p4), from: peerUser(p4), text: "", media: tlMediaDoc(gifDoc) });

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        return [rpcResult(r.mid, tlDialogs(
          [tlDialog(peerUser(p1), 201), tlDialog(peerUser(p2), 202), tlDialog(peerUser(p3), 203), tlDialog(peerUser(p4), 204)],
          [mVid, mWebm, mTgs, mGif],
          [],
          [tlUser(p1, 11n, "U1"), tlUser(p2, 12n, "U2"), tlUser(p3, 13n, "U3"), tlUser(p4, 14n, "U4")],
        ))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(5, 1))];
      if (id === M.getDifference) return [rpcResult(r.mid, tlDiffEmpty(1))];
      if (id === M.getMessages) {
        getMessagesCalls++;
        // Parse first inputMessageID
        const rd = new Rd(q, 4);
        rd.u32(); // vec ctor
        rd.u32(); // count
        rd.u32(); // inputMessageID ctor
        const reqMid = rd.u32();
        if (reqMid === 201) return [rpcResult(r.mid, tlMessages([mVid]))];
        if (reqMid === 204) return [rpcResult(r.mid, tlMessages([mGif]))];
        return [rpcResult(r.mid, tlMessages([]))];
      }
      if (id === M.getFile) {
        const gf = parseGetFile(q);
        getFileCalls.push(gf);
        let src: Buffer = Buffer.alloc(0);
        if (gf.id === 1001n) src = gf.thumbSize === "m" ? videoThumbJpg : videoPayload;
        else if (gf.id === 1002n) src = gf.thumbSize === "m" ? webmThumbWebp : webmPayload;
        else if (gf.id === 1003n) src = tgsPayload;
        else if (gf.id === 1004n) src = gifPayload;
        return [rpcResult(r.mid, tlUploadFile(src.subarray(gf.offset, gf.offset + gf.limit)))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "t541a" });
        await w.event("telegram-login-success");
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        db.exec("PRAGMA busy_timeout = 5000;");
        try {
          const atts = db.query("SELECT id, attachment_type, mime_type, file_name, local_path, metadata_json FROM message_attachments ORDER BY id ASC").all() as any[];
          expect(atts.length).toBe(4);
          const [vidAtt, webmAtt, tgsAtt, gifAtt] = atts;

          // Verify tg_thumb_locator saved for video & webm sticker, absent for tgs/gif without thumbs
          expect(JSON.parse(vidAtt.metadata_json).tg_thumb_locator).toBeTruthy();
          expect(JSON.parse(webmAtt.metadata_json).tg_thumb_locator).toBeTruthy();
          expect(JSON.parse(tgsAtt.metadata_json).tg_thumb_locator).toBeUndefined();
          expect(JSON.parse(gifAtt.metadata_json).tg_thumb_locator).toBeUndefined();

          // 1. Download 1.1 MiB video -> MUST use 512 KiB chunks (limit=524288) -> 3 chunks total, content-addressed SHA-256 (#562)
          const vidSha = crypto.createHash("sha256").update(videoPayload).digest("hex");
          const vidDl = await w.rpc("telegram.downloadMedia", { attachmentId: vidAtt.id });
          expect(vidDl.err).toBeUndefined();
          expect(vidDl.ok).toEqual({
            attachmentId: vidAtt.id,
            localPath: path.join(dir, "attachments-spool", `${vidSha}.mp4`),
            mimeType: "video/mp4",
            fileName: "demo.mp4",
            sizeBytes: videoPayload.length,
          });
          expect(fs.readFileSync(vidDl.ok.localPath).equals(videoPayload)).toBe(true);
          const vidChunks = getFileCalls.filter((c) => c.id === 1001n && c.thumbSize === "");
          expect(vidChunks.map((c) => [c.offset, c.limit])).toEqual([
            [0, 524288],
            [524288, 524288],
            [1048576, 524288],
          ]);

          // 2. Download video thumbnail (variant:"thumb") -> saves thumbs/tg_thumb_<id>.jpg (0600, #562), does NOT overwrite DB local_path
          const vidTh = await w.rpc("telegram.downloadMedia", { attachmentId: vidAtt.id, variant: "thumb" });
          expect(vidTh.err).toBeUndefined();
          expect(vidTh.ok).toEqual({
            attachmentId: vidAtt.id,
            localPath: path.join(dir, "thumbs", `tg_thumb_${vidAtt.id}.jpg`),
            mimeType: "image/jpeg",
            fileName: `tg_thumb_${vidAtt.id}.jpg`,
            sizeBytes: videoThumbJpg.length,
          });
          expect(fs.readFileSync(vidTh.ok.localPath).equals(videoThumbJpg)).toBe(true);
          expect(fs.statSync(vidTh.ok.localPath).mode & 0o777).toBe(0o600);
          const vidDbRow = db.query("SELECT local_path FROM message_attachments WHERE id = ?").get(vidAtt.id) as any;
          expect(vidDbRow.local_path).toBe(`attachments-spool/${vidSha}.mp4`);

          // 3. Legacy record missing tg_thumb_locator -> delete cached thumb + strip tg_thumb_locator from DB -> must refresh via ap_get_messages once & succeed!
          fs.unlinkSync(vidTh.ok.localPath);
          const strippedMeta = JSON.parse(vidAtt.metadata_json);
          delete strippedMeta.tg_thumb_locator;
          db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(strippedMeta), vidAtt.id);
          const gmBefore = getMessagesCalls;
          const vidTh2 = await w.rpc("telegram.downloadMedia", { attachmentId: vidAtt.id, variant: "thumb" });
          expect(vidTh2.err).toBeUndefined();
          expect(getMessagesCalls).toBe(gmBefore + 1);
          expect(fs.readFileSync(vidTh2.ok.localPath).equals(videoThumbJpg)).toBe(true);

          // 4. WebM sticker thumbnail (RIFF....WEBP magic -> thumbs/.webp + image/webp) & full .webm extension
          const webmTh = await w.rpc("telegram.downloadMedia", { attachmentId: webmAtt.id, variant: "thumb" });
          expect(webmTh.err).toBeUndefined();
          expect(webmTh.ok.localPath).toBe(path.join(dir, "thumbs", `tg_thumb_${webmAtt.id}.webp`));
          expect(webmTh.ok.mimeType).toBe("image/webp");
          expect(fs.readFileSync(webmTh.ok.localPath).equals(webmThumbWebp)).toBe(true);

          const webmSha = crypto.createHash("sha256").update(webmPayload).digest("hex");
          const webmFull = await w.rpc("telegram.downloadMedia", { attachmentId: webmAtt.id, variant: "full" });
          expect(webmFull.err).toBeUndefined();
          expect(webmFull.ok.localPath).toBe(path.join(dir, "attachments-spool", `${webmSha}.webm`));
          expect(fs.readFileSync(webmFull.ok.localPath).equals(webmPayload)).toBe(true);

          // 5. .tgs & .gif extensions (no longer saved as .bin!)
          const tgsSha = crypto.createHash("sha256").update(tgsPayload).digest("hex");
          const tgsFull = await w.rpc("telegram.downloadMedia", { attachmentId: tgsAtt.id });
          expect(tgsFull.err).toBeUndefined();
          expect(tgsFull.ok.localPath).toBe(path.join(dir, "attachments-spool", `${tgsSha}.tgs`));

          // 6. Attachment with genuinely NO thumbnail: variant:"thumb" MUST return domain error and MUST NOT download the full file!
          const gifCallsBefore = getFileCalls.filter((c) => c.id === 1004n).length;
          const gifNoTh = await w.rpc("telegram.downloadMedia", { attachmentId: gifAtt.id, variant: "thumb" });
          expect(gifNoTh.err).toBe("Tệp này không có ảnh thu nhỏ.");
          expect(getFileCalls.filter((c) => c.id === 1004n).length).toBe(gifCallsBefore);

          // Now download full GIF -> .gif
          const gifSha = crypto.createHash("sha256").update(gifPayload).digest("hex");
          const gifFull = await w.rpc("telegram.downloadMedia", { attachmentId: gifAtt.id });
          expect(gifFull.err).toBeUndefined();
          expect(gifFull.ok.localPath).toBe(path.join(dir, "attachments-spool", `${gifSha}.gif`));

          // 7. Invalid variant rejected with ERR_INVALID
          const badVar = await w.rpc("telegram.downloadMedia", { attachmentId: gifAtt.id, variant: "preview" });
          expect(badVar.err?.code).toBe(-100);
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);

  test("cross-DC (DC1/DC4) after sup_trim_mem, 401 AUTH_KEY_UNREGISTERED retry, FILE_REFERENCE_EXPIRED auto-refresh & Vietnamese errors", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "xdc-fref-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777542n;
    const botUid = 8208337039n;
    const chId = 1555447901n;
    const chHash = 9988776655n;

    const dc4ImgPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(4096)]);
    const dc1VidPayload = crypto.randomBytes(8192);

    let qrExports = 0;
    let exportCalls: number[] = [];
    let importCalls = 0;
    let dc4UnregOnce = true;
    let dc1FrefRefreshed = false;
    let chGetMsgsCalls = 0;
    let dc4AlwaysFail401 = false;

    const dc4Photo = tlPhoto(5836972n, 5308543n, 4, "dc4-fref-ok", 800, 600, dc4ImgPayload.length);
    const dc1DocOld = tlDocument({
      id: 5122934n, hash: 3542732n, dc: 1, fref: "dc1-fref-EXPIRED", mime: "video/mp4", size: BigInt(dc1VidPayload.length),
      attrs: [tlAttrVideo(1, 496, 496), tlAttrFilename("bitgert.mp4")],
    });
    const dc1DocFresh = tlDocument({
      id: 5122934n, hash: 3542732n, dc: 1, fref: "dc1-fref-FRESH", mime: "video/mp4", size: BigInt(dc1VidPayload.length),
      attrs: [tlAttrVideo(1, 496, 496), tlAttrFilename("bitgert.mp4")],
    });
    const dc4FailPhoto = tlPhoto(9999999n, 8888888n, 4, "dc4-always-401", 400, 400, 1024);

    const mDc4 = tlMessage({ id: 198996, peer: peerUser(botUid), from: peerUser(botUid), text: "Verifier Bot", media: tlMediaPhoto(dc4Photo) });
    const mDc1Old = tlMessage({ id: 3568666, peer: peerChannel(chId), from: peerUser(botUid), text: "Bitgert", media: tlMediaDoc(dc1DocOld) });
    const mDc1Fresh = tlMessage({ id: 3568666, peer: peerChannel(chId), from: peerUser(botUid), text: "Bitgert", media: tlMediaDoc(dc1DocFresh) });
    const mDc4Fail = tlMessage({ id: 198997, peer: peerUser(botUid), from: peerUser(botUid), text: "Always 401", media: tlMediaPhoto(dc4FailPhoto) });

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        return [rpcResult(r.mid, tlDialogs(
          [
            tlDialog(peerUser(botUid), 198996),
            tlDialog(peerChannel(chId), 3568666, { pts: 10 }),
          ],
          [mDc4, mDc1Old],
          [tlChannel(chId, chHash, "Bitgert (BRISE)")],
          [tlUser(botUid, 111222n, "Verifier Bot")],
        ))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(20, 1))];
      if (id === M.getDifference) return [rpcResult(r.mid, tlDiffEmpty(1))];
      if (id === M.exportAuth) {
        const dcId = q.readUInt32LE(4);
        exportCalls.push(dcId);
        return [rpcResult(r.mid, tlExportedAuth(selfUid, Buffer.from(`exp-dc-${dcId}`)))];
      }
      if (id === M.importAuth) {
        importCalls++;
        return [rpcResult(r.mid, authorization(selfUid))];
      }
      if (id === M.channelsGetMessages) {
        chGetMsgsCalls++;
        dc1FrefRefreshed = true;
        return [rpcResult(r.mid, tlChannelMessages(10, [mDc1Fresh], [tlChannel(chId, chHash, "Bitgert (BRISE)")], [tlUser(botUid, 111222n, "Verifier Bot")]))];
      }
      if (id === M.getFile) {
        const gf = parseGetFile(q);
        if (gf.id === 5836972n) {
          if (dc4UnregOnce) {
            dc4UnregOnce = false;
            return [rpcError(r.mid, 401, "AUTH_KEY_UNREGISTERED")];
          }
          return [rpcResult(r.mid, tlUploadFile(dc4ImgPayload.subarray(gf.offset, gf.offset + gf.limit)))];
        }
        if (gf.id === 5122934n) {
          if (gf.fref === "dc1-fref-EXPIRED") {
            return [rpcError(r.mid, 400, "FILE_REFERENCE_EXPIRED")];
          }
          return [rpcResult(r.mid, tlUploadFile(dc1VidPayload.subarray(gf.offset, gf.offset + gf.limit)))];
        }
        if (gf.id === 9999999n && dc4AlwaysFail401) {
          return [rpcError(r.mid, 401, "AUTH_KEY_UNREGISTERED")];
        }
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "t541b" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        db.exec("PRAGMA busy_timeout = 5000;");
        try {
          const attDc4 = db.query("SELECT a.id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.provider_message_id = '198996'").get() as any;
          const attDc1 = db.query("SELECT a.id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.provider_message_id = '3568666'").get() as any;

          // 1. DC4 download: hits 401 AUTH_KEY_UNREGISTERED once -> clears AP_DCAUTH[4], re-exports & re-imports auth -> SUCCEEDS!
          const rDc4 = await w.rpc("telegram.downloadMedia", { attachmentId: attDc4.id });
          expect(rDc4.err, JSON.stringify(rDc4)).toBeUndefined();
          expect(fs.readFileSync(rDc4.ok.localPath).equals(dc4ImgPayload)).toBe(true);
          // Exported for DC4 twice (initial + 401 retry)
          expect(exportCalls.filter((d) => d === 4).length).toBe(2);
          expect(importCalls).toBeGreaterThanOrEqual(2);

          // 2. DC1 download: hits 400 FILE_REFERENCE_EXPIRED -> calls channels.getMessages -> updates DB -> retries on DC1 -> SUCCEEDS!
          const rDc1 = await w.rpc("telegram.downloadMedia", { attachmentId: attDc1.id });
          expect(rDc1.err, JSON.stringify(rDc1)).toBeUndefined();
          expect(fs.readFileSync(rDc1.ok.localPath).equals(dc1VidPayload)).toBe(true);
          expect(chGetMsgsCalls).toBe(1);
          expect(dc1FrefRefreshed).toBe(true);
          expect(exportCalls.filter((d) => d === 1).length).toBe(1);
          // Verify DB metadata_json was updated with the fresh file_reference hex ("dc1-fref-FRESH")
          const freshMeta = JSON.parse((db.query("SELECT metadata_json FROM message_attachments WHERE id = ?").get(attDc1.id) as any).metadata_json);
          expect(Buffer.from(freshMeta.tg_locator, "hex").toString("utf8")).toContain("dc1-fref-FRESH");

          // 3. Verify go_home returned cleanly to home DC: telegram.syncNow succeeds immediately
          const syncRep = await w.rpc("telegram.syncNow");
          expect(syncRep.err).toBeUndefined();
          expect((await w.rpc("telegram.status")).ok.connected).toBe(true);

          // 4. Persistent 401 AUTH_KEY_UNREGISTERED on foreign DC4 MUST NOT mark the Telegram account invalid!
          // Insert a synthetic attachment on DC4 that always fails 401
          const convBot = db.query("SELECT id FROM channel_conversations WHERE external_thread_id = ?").get(String(botUid)) as any;
          const nowIso = new Date().toISOString();
          const mIns = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, raw_payload_json, provider_message_id, ingested_at, status) VALUES (?, 'inbound', 'image', 'fail401', '{}', '{}', '198997', ?, 'received')").run(convBot.id, nowIso);
          const locFail = Buffer.alloc(24 + 8);
          locFail[0] = 1; locFail[1] = 4; locFail[2] = 1; locFail[3] = "x".charCodeAt(0); locFail[7] = 8;
          locFail.writeBigInt64LE(9999999n, 8); locFail.writeBigInt64LE(8888888n, 16); Buffer.from("bad-fref").copy(locFail, 24);
          const aIns = db.query("INSERT INTO message_attachments (message_id, attachment_type, mime_type, size_bytes, metadata_json, created_at) VALUES (?, 'image', 'image/jpeg', 1024, ?, ?)").run(mIns.lastInsertRowid, JSON.stringify({ tg_locator: locFail.toString("hex") }), nowIso);
          dc4AlwaysFail401 = true;
          const r401 = await w.rpc("telegram.downloadMedia", { attachmentId: Number(aIns.lastInsertRowid) });
          expect(r401.err).toContain("xác thực");
          const acctAfter = db.query("SELECT connection_status FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(acctAfter.connection_status).toBe("connected");
          expect((await w.rpc("telegram.status")).ok.connected).toBe(true);

          // 5. Missing attachment ID -> specific Vietnamese error
          const rMiss = await w.rpc("telegram.downloadMedia", { attachmentId: 999999 });
          expect(rMiss.err).toBe("Không tìm thấy tệp đính kèm Telegram trong cơ sở dữ liệu.");
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);

  test("QT_DEL preserves text_content & emits conversation-invalidated; folder_id=1 -> archived; local pin untouched on resync", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "del-pin-arch-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777543n;
    const uActive = 888601n;
    const uArch = 888602n;
    const chArch = 1600000003n;
    let qrExports = 0;
    let pushedDel = false;

    const mActive = tlMessage({ id: 301, peer: peerUser(uActive), from: peerUser(uActive), text: "Nội dung gốc cần giữ lại" });
    const mArchU = tlMessage({ id: 302, peer: peerUser(uArch), from: peerUser(uArch), text: "Tin lưu trữ cá nhân" });
    const mArchCh = tlMessage({ id: 303, peer: peerChannel(chArch), from: peerUser(uArch), text: "Tin lưu trữ nhóm" });

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const res = rpcResult(r.mid, tlDialogs(
          [
            tlDialog(peerUser(uActive), 301, { pinned: true, folderId: 0 }),
            tlDialog(peerUser(uArch), 302, { pinned: true, folderId: 1 }),
            tlDialog(peerChannel(chArch), 303, { pinned: true, folderId: 1, pts: 5 }),
          ],
          [mActive, mArchU, mArchCh],
          [tlChannel(chArch, 445566n, "Archived Supergroup")],
          [tlUser(uActive, 101n, "Khách Chính"), tlUser(uArch, 102n, "Khách Lưu Trữ")],
        ));
        return [res];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(50, 1))];
      if (id === M.getDifference) {
        if (!pushedDel) {
          pushedDel = true;
          return [rpcResult(r.mid, tlDiffEmpty(1)), tlUpdates([tlUpdDeleteMessages([301], 51, 1)], [], [], 2)];
        }
        return [rpcResult(r.mid, tlDiffEmpty(2))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "t541c" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        db.exec("PRAGMA busy_timeout = 5000;");
        try {
          // Snapshot session file right after initial connect+sync (after sup_trim_mem() has run!)
          const sessPath = path.join(dir, "telegram-sessions", okEv.data.sessionFile);
          const sessBefore = crypto.createHash("sha256").update(fs.readFileSync(sessPath)).digest("hex");

          const cActive = db.query("SELECT id, status, is_pinned, pinned_at FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?").get(accId, String(uActive)) as any;
          const cArchU = db.query("SELECT id, status, is_pinned, pinned_at FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?").get(accId, String(uArch)) as any;
          const cArchCh = db.query("SELECT id, status, is_pinned, pinned_at FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?").get(accId, String(-(1000000000000n + chArch))) as any;

          // Active dialog starts unpinned in CRM even though Telegram reported pinned=true
          expect(cActive).toMatchObject({ status: "active", is_pinned: 0, pinned_at: null });
          // Archived folder_id=1 dialogs (both direct and channel/group!) have status='archived' and is_pinned=0
          expect(cArchU).toMatchObject({ status: "archived", is_pinned: 0, pinned_at: null });
          expect(cArchCh).toMatchObject({ status: "archived", is_pinned: 0, pinned_at: null });

          // Local CRM pin MUST survive telegram.syncNow
          const pinTs = "2026-12-22T01:23:45.000Z";
          db.query("UPDATE channel_conversations SET is_pinned = 1, pinned_at = ? WHERE id = ?").run(pinTs, cActive.id);
          expect((await w.rpc("telegram.syncNow")).err).toBeUndefined();
          const afterPinSync = db.query("SELECT is_pinned, pinned_at FROM channel_conversations WHERE id = ?").get(cActive.id) as any;
          expect(afterPinSync).toEqual({ is_pinned: 1, pinned_at: pinTs });

          // Local CRM unpin MUST NOT be re-pinned by telegram.syncNow (even though Telegram still sends pinned=true!)
          db.query("UPDATE channel_conversations SET is_pinned = 0, pinned_at = NULL WHERE id = ?").run(cActive.id);
          expect((await w.rpc("telegram.syncNow")).err).toBeUndefined();
          const afterUnpinSync = db.query("SELECT is_pinned, pinned_at FROM channel_conversations WHERE id = ?").get(cActive.id) as any;
          expect(afterUnpinSync).toEqual({ is_pinned: 0, pinned_at: null });

          // Trigger delete update (pushed by getDifference on syncNow) and verify QT_DEL preserves text_content + emits conversation-invalidated
          await w.until(() => {
            const m = db.query("SELECT status, removed_at, text_content FROM messages WHERE conversation_id = ? AND provider_message_id = '301'").get(cActive.id) as any;
            return m?.status === "removed" ? m : undefined;
          }, 10000);
          const delMsg = db.query("SELECT status, removed_at, text_content FROM messages WHERE conversation_id = ? AND provider_message_id = '301'").get(cActive.id) as any;
          expect(delMsg.status).toBe("removed");
          expect(delMsg.removed_at).toBeTruthy();
          expect(delMsg.text_content).toBe("Nội dung gốc cần giữ lại");
          expect(w.lines.some((l) => l.event === "conversation-invalidated" && l.data?.conversationId === cActive.id && l.data?.channel === "telegram")).toBe(true);

          // Because pts advanced (50 -> 51) after sup_trim_mem(), ap_poll -> save_if_dirty() -> cl_save() -> ss_save() MUST have succeeded and rewritten the encrypted session file with a fresh IV!
          // (Root cause of DC1/DC4 failure: sup_trim_mem previously madvise(MADV_DONTNEED)'d CL_SSW, zeroing W_TMP/W_PATH so cl_save() failed with -10.)
          const sessAfter = crypto.createHash("sha256").update(fs.readFileSync(sessPath)).digest("hex");
          expect(sessAfter).not.toBe(sessBefore);
        } finally { db.close(); }
      } finally { await w.stop(); }
    });
  }, 60000);

  test("daemon_children.rul raises read_line_kfd timeout to 180000 ms for media download ops and restores default", () => {
    const src = fs.readFileSync(path.join(REPO, "rul-core/daemon/daemon_children.rul"), "utf8");
    const m = src.match(/data seg 0 "(.*)"/);
    expect(m).toBeTruthy();
    // Unescape \0 and \" and \n in data seg 0
    const raw = m![1].replace(/\\0/g, "\0").replace(/\\n/g, "\n").replace(/\\"/g, "\"");
    expect(raw.slice(1548, 1548 + 38)).toBe("conversationNetwork.downloadAttachment");
    expect(raw.slice(2748, 2748 + 22)).toBe("telegram.downloadMedia");
    expect(raw.slice(2770, 2770 + 41)).toBe("conversationNetwork.downloadWhatsappMedia");
    // Verify Func 35 checks all three ops and all 4 child-call loops raise/restore dch.meta[111] to 180000
    expect(src).toContain("# func 35: is_long_media_op(i64) -> i64");
    const raises = src.match(/RegionStore 0 111 180000/g) ?? [];
    const restores = src.match(/RegionStore 0 111 \$lm_prev/g) ?? [];
    expect(raises.length).toBe(4);
    expect(restores.length).toBe(4);
  });

  test("Security QA regression: B1 symlink .tmp & symlink/outside cache hit rejected, B2 att_id >= 2^48 rejected (-100), N2 FILE_MIGRATE_4 OB_DL_DC, N3 >4096 path, N4 truncated file_reference", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "sec-b1b2-"));
    const outsideDir = fs.mkdtempSync(path.join(TMP, "sec-outside-"));
    const dbPath = createLegacyDb(dir);
    const tok = crypto.randomBytes(32);
    const selfUid = 777549n;
    const peerUid = 888549n;
    const thumbPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(512)]);
    const fullPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(1024)]);
    let qrExports = 0;
    let migOnce = true;

    const photo = tlPhoto(771122n, 334455n, 2, "sec-fref-1", 800, 600, fullPayload.length, true);
    const m1 = tlMessage({ id: 901, peer: peerUser(peerUid), from: peerUser(peerUid), text: "Sec photo", media: tlMediaPhoto(photo) });

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        return [rpcResult(r.mid, tlDialogs([tlDialog(peerUser(peerUid), 901)], [m1], [], [tlUser(peerUid, 555n, "SecPeer")]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(1, 1))];
      if (id === M.getDifference) return [rpcResult(r.mid, tlDiffEmpty(1))];
      if (id === M.exportAuth) {
        const dcId = q.readUInt32LE(4);
        return [rpcResult(r.mid, tlExportedAuth(selfUid, Buffer.from(`exp-dc-${dcId}`)))];
      }
      if (id === M.importAuth) return [rpcResult(r.mid, authorization(selfUid))];
      if (id === M.getFile) {
        const gf = parseGetFile(q);
        // N2: locator starts at DC2 (home), server replies 303 FILE_MIGRATE_4, then DC4 returns persistent 401 AUTH_KEY_UNREGISTERED
        if (gf.id === 999888n) {
          if (migOnce) { migOnce = false; return [rpcError(r.mid, 303, "FILE_MIGRATE_4")]; }
          return [rpcError(r.mid, 401, "AUTH_KEY_UNREGISTERED")];
        }
        const src = gf.thumbSize === "m" ? thumbPayload : fullPayload;
        return [rpcResult(r.mid, tlUploadFile(src.subarray(gf.offset, gf.offset + gf.limit)))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "sec541" });
        const okEv = (await w.event("telegram-login-success")).ev;
        const accId: number = okEv.data.accountId;
        await w.until(async () => ((await w.rpc("telegram.status")).ok?.connected ? true : undefined), 10000);

        const db = new Database(dbPath);
        db.exec("PRAGMA busy_timeout = 5000;");
        try {
          const att = db.query("SELECT id FROM message_attachments ORDER BY id ASC LIMIT 1").get() as any;
          const attId: number = att.id;
          const spoolDir = path.join(dir, "attachments-spool");
          const thumbsDir = path.join(dir, "thumbs");

          // B2: attachmentId >= 2^48 (e.g. (1<<48)+attId = 281474976710657) MUST be rejected with -100, never coerced to variant="thumb"
          const b2a = await w.rpc("telegram.downloadMedia", { attachmentId: 281474976710656 + attId });
          expect(b2a.err?.code).toBe(-100);
          const b2b = await w.rpc("telegram.downloadMedia", { attachmentId: 281474976710656 });
          expect(b2b.err?.code).toBe(-100);

          // B1a: pre-planted symlink at thumbs/.tg_thumb_<id>.tmp -> outside victim file MUST be rejected and victim untouched
          const victimTmp = path.join(outsideDir, "victim-tmp.txt");
          fs.writeFileSync(victimTmp, "DO_NOT_OVERWRITE_TMP");
          const tmpLink = path.join(thumbsDir, `.tg_thumb_${attId}.tmp`);
          fs.symlinkSync(victimTmp, tmpLink);
          const rSymTmp = await w.rpc("telegram.downloadMedia", { attachmentId: attId, variant: "thumb" });
          expect(rSymTmp.err).toBeDefined();
          expect(fs.readFileSync(victimTmp, "utf8")).toBe("DO_NOT_OVERWRITE_TMP");
          fs.unlinkSync(tmpLink);

          // B1b: pre-planted symlink at thumbs/tg_thumb_<id>.jpg (cache hit path) MUST be rejected and victim untouched
          const victimCache = path.join(outsideDir, "victim-cache.txt");
          fs.writeFileSync(victimCache, "DO_NOT_LEAK_OUTSIDE");
          const jpgLink = path.join(thumbsDir, `tg_thumb_${attId}.jpg`);
          fs.symlinkSync(victimCache, jpgLink);
          const rSymCache = await w.rpc("telegram.downloadMedia", { attachmentId: attId, variant: "thumb" });
          expect(rSymCache.err).toBeDefined();
          expect(fs.readFileSync(victimCache, "utf8")).toBe("DO_NOT_LEAK_OUTSIDE");
          fs.unlinkSync(jpgLink);

          // B1c: stale REGULAR .tmp file (non-symlink) recovers cleanly and downloads thumb into thumbs/ with mode 0600
          fs.writeFileSync(tmpLink, "stale-regular-tmp");
          const rStaleOk = await w.rpc("telegram.downloadMedia", { attachmentId: attId, variant: "thumb" });
          expect(rStaleOk.err, JSON.stringify(rStaleOk)).toBeUndefined();
          expect(rStaleOk.ok.localPath).toBe(path.join(thumbsDir, `tg_thumb_${attId}.jpg`));
          expect(fs.readFileSync(rStaleOk.ok.localPath).equals(thumbPayload)).toBe(true);
          expect(fs.statSync(rStaleOk.ok.localPath).mode & 0o777).toBe(0o600);

          // B1d + N3: full download cache hit rejects symlink, outside-spool path, and >4096-byte local_path
          const victimFull = path.join(outsideDir, "victim-full.txt");
          fs.writeFileSync(victimFull, "OUTSIDE_SECRET");
          const fullLink = path.join(spoolDir, `tg_att_${attId}.jpg`);
          fs.symlinkSync(victimFull, fullLink);
          db.query("UPDATE message_attachments SET local_path = ? WHERE id = ?").run(fullLink, attId);
          const rFullSym = await w.rpc("telegram.downloadMedia", { attachmentId: attId });
          expect(rFullSym.err).toBeDefined();
          fs.unlinkSync(fullLink);

          db.query("UPDATE message_attachments SET local_path = ? WHERE id = ?").run(victimFull, attId);
          const rFullOut = await w.rpc("telegram.downloadMedia", { attachmentId: attId });
          expect(rFullOut.err).toBeDefined();

          db.query("UPDATE message_attachments SET local_path = ? WHERE id = ?").run("/" + "a".repeat(4200), attId);
          const rFullLong = await w.rpc("telegram.downloadMedia", { attachmentId: attId });
          expect(rFullLong.err).toBeDefined();
          db.query("UPDATE message_attachments SET local_path = NULL WHERE id = ?").run(attId);

          // N2: 303 FILE_MIGRATE_4 from DC2 (home) -> DC4 persistent 401 MUST update OB_DL_DC=4 so home session stays connected!
          const conv = db.query("SELECT id FROM channel_conversations WHERE channel_account_id = ? LIMIT 1").get(accId) as any;
          const nowIso = new Date().toISOString();
          const mMig = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, raw_payload_json, provider_message_id, ingested_at, status) VALUES (?, 'inbound', 'image', 'mig', '{}', '{}', '902', ?, 'received')").run(conv.id, nowIso);
          const locMig = Buffer.alloc(24 + 4);
          locMig[0] = 1; locMig[1] = 2; locMig[2] = 1; locMig[3] = "x".charCodeAt(0); locMig[7] = 4;
          locMig.writeBigInt64LE(999888n, 8); locMig.writeBigInt64LE(12345n, 16); Buffer.from("fref").copy(locMig, 24);
          const aMig = db.query("INSERT INTO message_attachments (message_id, attachment_type, mime_type, size_bytes, metadata_json, created_at) VALUES (?, 'image', 'image/jpeg', 100, ?, ?)").run(mMig.lastInsertRowid, JSON.stringify({ tg_locator: locMig.toString("hex") }), nowIso);
          const rMig = await w.rpc("telegram.downloadMedia", { attachmentId: Number(aMig.lastInsertRowid) });
          expect(rMig.err).toContain("xác thực");
          const acctRow = db.query("SELECT connection_status FROM channel_accounts WHERE id = ?").get(accId) as any;
          expect(acctRow.connection_status).toBe("connected");
          expect((await w.rpc("telegram.status")).ok.connected).toBe(true);

          // N4: truncated tg_locator where file_reference length byte (50) > loc_len - 24 (0) -> rejected cleanly with TG_ERR_ARG
          const mBadLoc = db.query("INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, raw_payload_json, provider_message_id, ingested_at, status) VALUES (?, 'inbound', 'image', 'badloc', '{}', '{}', '903', ?, 'received')").run(conv.id, nowIso);
          const locBad = Buffer.alloc(24);
          locBad[0] = 1; locBad[1] = 2; locBad[2] = 1; locBad[3] = "x".charCodeAt(0); locBad[7] = 50; // claims 50 bytes, buffer is only 24 bytes!
          locBad.writeBigInt64LE(111111n, 8); locBad.writeBigInt64LE(222222n, 16);
          const aBad = db.query("INSERT INTO message_attachments (message_id, attachment_type, mime_type, size_bytes, metadata_json, created_at) VALUES (?, 'image', 'image/jpeg', 100, ?, ?)").run(mBadLoc.lastInsertRowid, JSON.stringify({ tg_locator: locBad.toString("hex") }), nowIso);
          const rBad = await w.rpc("telegram.downloadMedia", { attachmentId: Number(aBad.lastInsertRowid) });
          expect(rBad.err).toBeDefined();
          expect((await w.rpc("telegram.status")).ok.connected).toBe(true);
        } finally { db.close(); }
      } finally {
        await w.stop();
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  }, 60000);
});
