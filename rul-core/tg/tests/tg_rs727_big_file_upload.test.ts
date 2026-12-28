/**
 * RS #727 Track 1 (Telegram): 512 KiB saveBigFilePart upload (up to 2,000 MiB = 4,000 x 512 KiB),
 * > 10 MiB photo auto-demotion to document, > 2,097,152,000 byte rejection, capabilities_json update,
 * and VmRSS <= 30 MiB verification against a scripted mock MTProto 2.0 DC.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  BOOL_TRUE,
  keyBlob,
  le32,
  le64,
  Rd,
  rpcResult,
  tlstr,
  unwrapInit,
  withDc,
  type Handler,
  type Req,
} from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rs727-tg-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], {
    encoding: "utf8",
    timeout: 240000,
  });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const tlUser = (uid: bigint, hash: bigint, first: string, username = "", phone = "") => {
  let flags = 1;
  const parts: Buffer[] = [le64(uid), le64(hash)];
  if (first) {
    flags |= 2;
    parts.push(tlstr(first));
  }
  if (username) {
    flags |= 8;
    parts.push(tlstr(username));
  }
  if (phone) {
    flags |= 16;
    parts.push(tlstr(phone));
  }
  return Buffer.concat([le32(0x4b46c37e), le32(flags), le32(0), ...parts]);
};
const tlMessage = (opts: { id: number; peer: bigint; from?: bigint; text: string }) => {
  let flags = opts.from !== undefined ? 1 << 8 : 0;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from !== undefined) parts.push(peerUser(opts.from));
  parts.push(peerUser(opts.peer), le32(1_800_000_100), tlstr(opts.text));
  return Buffer.concat(parts);
};
const tlDialog = (peer: bigint, topMsg: number) =>
  Buffer.concat([
    le32(0xd58a08c6),
    le32(0),
    peerUser(peer),
    le32(topMsg),
    le32(0),
    le32(0),
    le32(0),
    le32(0),
    le32(0),
    peerNotifySettings(),
  ]);
const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlState = (pts: number, seq = 1) =>
  Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
const tlUpdates = (updates: Buffer[]) =>
  Buffer.concat([le32(0x74ae4240), vec(updates), vec([]), vec([]), le32(1_800_000_200), le32(0)]);
const tlUpdMsgId = (id: number, rid: bigint) => Buffer.concat([le32(0x4e90bfd6), le32(id), le64(rid)]);

const M = {
  getDialogs: 0xa0f4cb4f,
  getState: 0xedd4882a,
  sendMedia: 0x7852834e,
  saveFilePart: 0xb304a621,
  saveBigFilePart: 0xde7b673d,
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
class TgWorker {
  lines: Msg[] = [];
  waiters: (() => void)[] = [];
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  constructor(dir: string, env: Record<string, string>) {
    this.proc = Bun.spawn([BIN, "--data-dir", dir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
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
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          this.lines.push(JSON.parse(l));
        } catch {
          this.lines.push({ _bad: l });
        }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  write(s: string) {
    (this.proc.stdin as any).write(s);
    (this.proc.stdin as any).flush();
  }
  call(op: string, args?: Msg) {
    const id = this.nextId++;
    this.write(JSON.stringify({ id, op, args }) + "\n");
    return id;
  }
  async until<T>(f: () => T | undefined | Promise<T | undefined>, ms = 30000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error("timeout; lines=" + JSON.stringify(this.lines.slice(-15)));
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(res, 50);
      });
    }
  }
  reply(id: number, ms?: number) {
    return this.until(() => this.lines.find((l) => l.id === id), ms);
  }
  rpc(op: string, args?: Msg) {
    return this.reply(this.call(op, args));
  }
  event(name: string, ms?: number) {
    return this.until(() => this.lines.find((l) => l.event === name), ms);
  }
  async stop() {
    try {
      (this.proc.stdin as any).end();
    } catch {
      /* ignore */
    }
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 5000))]);
    this.proc.kill();
  }
}

const query = (r: Req) => unwrapInit(r.body)?.query ?? r.body;
const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({
  RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
  RUSTSALE_TG_EDGE_PORT: String(port),
  RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
});

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

function writePatternFile(filePath: string, sizeBytes: number): string {
  const blk = Buffer.alloc(65536);
  for (let i = 0; i < blk.length; i++) blk[i] = (i * 29 + (i >> 8) * 13 + 0x3c) & 0xff;
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    let rem = sizeBytes;
    let idx = 0;
    while (rem > 0) {
      const n = Math.min(rem, blk.length);
      blk.writeUInt32LE(idx++, 0);
      const slice = n === blk.length ? blk : blk.subarray(0, n);
      fs.writeSync(fd, slice);
      h.update(slice);
      rem -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

describe("RS #727 Telegram 512 KiB saveBigFilePart (2,000 MiB cap), >10 MiB photo->document, VmRSS <= 30 MiB", () => {
  test("small saveFilePart (64 KiB) + 12 MiB saveBigFilePart (512 KiB) + >10 MiB photo->document + >2000 MiB reject + VmRSS <= 30 MiB", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "run-"));
    const dbPath = createLegacyDb(dir);
    const spool = path.join(dir, "attachments-spool");
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });

    const tok = crypto.randomBytes(32);
    const selfUid = 777727n;
    const peerUid = 888727n;
    let qrExports = 0;
    let nextMsgId = 900;

    const smallPartCalls: Array<{ fileId: string; part: number; size: number }> = [];
    const bigPartCalls: Array<{ fileId: string; part: number; totalParts: number; size: number }> = [];
    const uploadedHashes = new Map<string, crypto.Hash>();
    const uploadedPartsCount = new Map<string, number>();
    const sentMedia: Array<{
      mediaCtor: number;
      mediaFlags: number;
      fileCtor: number;
      fileId: string;
      parts: number;
      fileName: string;
    }> = [];

    const handler: Handler = (r) => {
      const q = query(r);
      const id = q.readUInt32LE(0);
      if (id === ID.exportLoginToken) {
        qrExports++;
        if (qrExports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
        return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(selfUid)]))];
      }
      if (id === M.getDialogs) {
        const m1 = tlMessage({ id: 101, peer: peerUid, from: peerUid, text: "hello tg 727" });
        const d1 = tlDialog(peerUid, 101);
        const u1 = tlUser(peerUid, 123456n, "Peer 727", "peer_727", "84900000003");
        return [rpcResult(r.mid, tlDialogs([d1], [m1], [], [u1]))];
      }
      if (id === M.getState) return [rpcResult(r.mid, tlState(10, 1))];
      if (id === M.saveFilePart) {
        const rd = new Rd(q, 4);
        const fid = rd.i64().toString();
        const part = rd.u32();
        const bytes = rd.str();
        smallPartCalls.push({ fileId: fid, part, size: bytes.length });
        if (!uploadedHashes.has(fid)) uploadedHashes.set(fid, crypto.createHash("sha256"));
        uploadedHashes.get(fid)!.update(bytes);
        uploadedPartsCount.set(fid, (uploadedPartsCount.get(fid) ?? 0) + 1);
        return [rpcResult(r.mid, BOOL_TRUE)];
      }
      if (id === M.saveBigFilePart) {
        const rd = new Rd(q, 4);
        const fid = rd.i64().toString();
        const part = rd.u32();
        const totalParts = rd.u32();
        const bytes = rd.str();
        bigPartCalls.push({ fileId: fid, part, totalParts, size: bytes.length });
        if (!uploadedHashes.has(fid)) uploadedHashes.set(fid, crypto.createHash("sha256"));
        uploadedHashes.get(fid)!.update(bytes);
        uploadedPartsCount.set(fid, (uploadedPartsCount.get(fid) ?? 0) + 1);
        return [rpcResult(r.mid, BOOL_TRUE)];
      }
      if (id === M.sendMedia) {
        const rd = new Rd(q, 4);
        const flags = rd.u32();
        const peerCtor = rd.u32();
        if (peerCtor === 0xdde8a54c) {
          rd.i64();
          rd.i64();
        }
        if ((flags & 1) !== 0) {
          rd.u32();
          rd.u32();
          rd.u32();
        }
        const mediaCtor = rd.u32();
        const mediaFlags = rd.u32();
        const fileCtor = rd.u32();
        const fid = rd.i64().toString();
        const parts = rd.u32();
        const fileName = rd.str().toString("utf8");
        if (fileCtor === 0xf52ff27f) rd.str(); // md5_checksum on inputFile
        if (mediaCtor === 0x037c9330) {
          rd.str(); // mime
          const vecCtor = rd.u32();
          expect(vecCtor).toBe(0x1cb5c415);
          const cnt = rd.u32();
          for (let i = 0; i < cnt; i++) {
            const ac = rd.u32();
            if (ac === 0x15590068) rd.str(); // documentAttributeFilename
          }
        }
        rd.str(); // caption
        const rid = rd.i64();
        sentMedia.push({ mediaCtor, mediaFlags, fileCtor, fileId: fid, parts, fileName });
        return [rpcResult(r.mid, tlUpdates([tlUpdMsgId(nextMsgId++, rid)]))];
      }
      return [rpcResult(r.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (port, key, salt) => {
      const w = new TgWorker(dir, edgeEnv(port, key, salt));
      const db = new Database(dbPath);
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "rs727" });
        const okEv = await w.event("telegram-login-success");
        const accId: number = okEv.data.accountId;

        await w.until(async () => {
          const st = await w.rpc("telegram.status");
          return st.ok?.connected === true ? st : undefined;
        }, 10000);

        // 0. Capabilities check: maxFileSizeBytes = 2097152000 (2,000 MiB)
        const capRow = db.query("SELECT capabilities_json FROM channel_accounts WHERE id = ?").get(accId) as {
          capabilities_json: string;
        };
        expect(JSON.parse(capRow.capabilities_json).maxFileSizeBytes).toBe(2097152000);

        const conv = db
          .query("SELECT id FROM channel_conversations WHERE channel_account_id = ?")
          .get(accId) as { id: number };

        const enqueue = (jobId: string, attType: string, fileName: string, mime: string, filePath: string, size: number) => {
          const now = new Date().toISOString();
          const mid = Number(
            db
              .query(
                `INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status)
                 VALUES (?, 'outbound', ?, 'rs727', '{}', ?, 'queued')`,
              )
              .run(conv.id, attType, now).lastInsertRowid,
          );
          db.query(
            `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`,
          ).run(mid, attType, fileName, mime, size, filePath, now);
          db.query(
            `INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at)
             VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
          ).run(jobId, mid, accId, now, now);
        };

        const waitJob = (jobId: string, expectedStatus: string) =>
          w.until(() => {
            const row = db
              .query("SELECT status, last_error FROM message_outbox_jobs WHERE id = ?")
              .get(jobId) as { status: string; last_error: string | null } | null;
            return row?.status === expectedStatus ? row : undefined;
          }, 30000);

        // 1. Small file (200 KiB <= 10 MiB): uses saveFilePart with 64 KiB chunks + inputFile (0xf52ff27f)
        const smallPath = path.join(spool, "small_200k.bin");
        const smallSize = 200 * 1024;
        const smallSha = writePatternFile(smallPath, smallSize);
        enqueue("tg-727-small", "document", "small_200k.bin", "application/octet-stream", smallPath, smallSize);
        await waitJob("tg-727-small", "completed");

        expect(sentMedia.length).toBe(1);
        expect(sentMedia[0]!.fileCtor).toBe(0xf52ff27f); // inputFile
        expect(sentMedia[0]!.mediaCtor).toBe(0x037c9330); // inputMediaUploadedDocument
        expect(sentMedia[0]!.parts).toBe(4); // ceil(200K / 64K) = 4
        expect(smallPartCalls.length).toBe(4);
        expect(smallPartCalls[0]!.size).toBe(65536);
        expect(bigPartCalls.length).toBe(0);
        expect(uploadedHashes.get(sentMedia[0]!.fileId)!.digest("hex")).toBe(smallSha);
        fs.unlinkSync(smallPath);

        // 2. Big file (12 MiB > 10 MiB): uses saveBigFilePart with 512 KiB chunks + inputFileBig (0xfa4f0bb5) + VmRSS <= 30 MiB
        const pid = w.proc.pid!;
        const rssBefore = readRssKb(pid);
        let peakRssKb = rssBefore;
        const sampler = setInterval(() => {
          const cur = readRssKb(pid);
          if (cur > peakRssKb) peakRssKb = cur;
        }, 20);

        const bigPath = path.join(spool, "big_12m.bin");
        const bigSize = 12 * 1024 * 1024; // 24 exact 512 KiB parts
        const bigSha = writePatternFile(bigPath, bigSize);
        enqueue("tg-727-big12", "document", "big_12m.bin", "application/octet-stream", bigPath, bigSize);
        await waitJob("tg-727-big12", "completed");
        clearInterval(sampler);

        const rssAfter = readRssKb(pid);
        console.log(
          `[RS #727 TG] 12 MiB 512 KiB saveBigFilePart VmRSS: before=${(rssBefore / 1024).toFixed(2)} MiB, peak=${(peakRssKb / 1024).toFixed(2)} MiB, after=${(rssAfter / 1024).toFixed(2)} MiB`,
        );
        expect(peakRssKb).toBeLessThanOrEqual(30 * 1024);
        expect(rssAfter).toBeLessThanOrEqual(30 * 1024);

        expect(sentMedia.length).toBe(2);
        const mBig = sentMedia[1]!;
        expect(mBig.fileCtor).toBe(0xfa4f0bb5); // inputFileBig
        expect(mBig.mediaCtor).toBe(0x037c9330); // inputMediaUploadedDocument
        expect(mBig.parts).toBe(24);
        const bigPartsForFile = bigPartCalls.filter((c) => c.fileId === mBig.fileId);
        expect(bigPartsForFile.length).toBe(24);
        for (let i = 0; i < 24; i++) {
          expect(bigPartsForFile[i]!.part).toBe(i);
          expect(bigPartsForFile[i]!.totalParts).toBe(24);
          expect(bigPartsForFile[i]!.size).toBe(524288); // 512 KiB!
        }
        expect(uploadedHashes.get(mBig.fileId)!.digest("hex")).toBe(bigSha);
        fs.unlinkSync(bigPath);

        // 3. > 10 MiB image auto-demotes from inputMediaUploadedPhoto (0x1e287d04) to inputMediaUploadedDocument (0x037c9330)
        const bigPhotoPath = path.join(spool, "huge_photo.jpg");
        const bigPhotoSize = 10 * 1024 * 1024 + 65536; // 10 MiB + 64 KiB -> 21 parts (20 x 512 KiB + 1 x 64 KiB)
        const bigPhotoSha = writePatternFile(bigPhotoPath, bigPhotoSize);
        enqueue("tg-727-bigphoto", "image", "huge_photo.jpg", "image/jpeg", bigPhotoPath, bigPhotoSize);
        await waitJob("tg-727-bigphoto", "completed");

        expect(sentMedia.length).toBe(3);
        const mPhoto = sentMedia[2]!;
        expect(mPhoto.fileCtor).toBe(0xfa4f0bb5); // inputFileBig
        expect(mPhoto.mediaCtor).toBe(0x037c9330); // auto-demoted to inputMediaUploadedDocument (NOT 0x1e287d04!)
        expect((mPhoto.mediaFlags & 16) !== 0).toBe(true); // force_file set (kind=2)
        expect(mPhoto.parts).toBe(21);
        const photoParts = bigPartCalls.filter((c) => c.fileId === mPhoto.fileId);
        expect(photoParts.length).toBe(21);
        expect(photoParts[0]!.size).toBe(524288);
        expect(photoParts[20]!.size).toBe(65536);
        expect(uploadedHashes.get(mPhoto.fileId)!.digest("hex")).toBe(bigPhotoSha);
        fs.unlinkSync(bigPhotoPath);

        // 4. Hard cap > 2,097,152,000 bytes (2,000 MiB + 1, sparse file) rejected immediately with 0 RPCs
        const partsBeforeReject = bigPartCalls.length;
        const overCapPath = path.join(spool, "over_2000m.bin");
        const fd = fs.openSync(overCapPath, "w", 0o600);
        fs.ftruncateSync(fd, 2_097_152_001);
        fs.closeSync(fd);
        enqueue("tg-727-overcap", "document", "over_2000m.bin", "application/octet-stream", overCapPath, 2_097_152_001);
        const failRow = await waitJob("tg-727-overcap", "failed");
        expect(failRow.last_error ?? "").toContain("attachment too large");
        expect(bigPartCalls.length).toBe(partsBeforeReject);
        fs.unlinkSync(overCapPath);

        const rssFinal = readRssKb(pid);
        expect(rssFinal).toBeLessThanOrEqual(30 * 1024);
      } finally {
        db.close();
        await w.stop();
      }
    });
  }, 90000);
});
