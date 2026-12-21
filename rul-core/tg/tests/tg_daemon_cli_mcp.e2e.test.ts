/**
 * RS #499 M4: 6-binary end-to-end integration test:
 *   rsale-daemon + rsale-rul-worker + rsale-media-worker + rsale-tg-worker + rsale-cli + rsale-mcp
 * against a scripted mock Telegram DC (layer 198, no real network, fake api_id/api_hash).
 *
 * Verifies:
 * 1. `rsale-cli auth telegram-qr` -> QR URL + ASCII QR -> login -> auto-migrate + dialog sync -> `rsale-cli status` (`accounts.telegram`),
 *    `auth telegram-accounts`, `auth telegram-status`, `auth telegram-sync`.
 * 2. `rsale-mcp --stdio`: `inbox_unread`, `read_timeline`, `read_attachment` (routed to rsale-tg-worker -> MTProto `upload.getFile` -> MCP image block),
 *    `send_message` (daemon -> media-worker outbox -> tg-worker -> mock DC), `send_image` (PNG upload via MTProto -> mock DC), `mark_read`.
 * 3. Headless daemon restart auto-starts `rsale-tg-worker` when an enabled Telegram account exists in DB, and ingests realtime inbound messages.
 * 4. `rsale-cli auth disconnect-telegram --account-id <id>` disconnects account and removes `.tgs` session.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { BOOL_TRUE, keyBlob, le32, le64, Rd, rpcResult, tlstr, unwrapInit, withDc, type Handler, type Req } from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tg-e2e-"));

const BINS: Record<string, string> = {};

function ensureBin(envName: string, scriptRel: string, binName: string): string {
  const fromEnv = process.env[envName];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const out = path.join(TMP, "bins", binName);
  fs.mkdirSync(out, { recursive: true });
  const r = spawnSync(path.join(REPO, scriptRel), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error(`${scriptRel} failed:\n${r.stdout}\n${r.stderr}`);
  const lines = r.stdout.trim().split("\n");
  const last = lines[lines.length - 1] ?? "";
  if (last && fs.existsSync(last)) return last;
  return path.join(out, binName);
}

beforeAll(() => {
  BINS.tg = ensureBin("RUSTSALE_TG_WORKER_BIN", "scripts/v4/build-rul-tg-worker.sh", "rsale-tg-worker");
  BINS.daemon = ensureBin("RUSTSALE_DAEMON_BIN", "scripts/v4/build-rul-daemon.sh", "rsale-daemon");
  BINS.worker = ensureBin("RUSTSALE_WORKER_BIN", "scripts/v4/build-rul-worker.sh", "rsale-rul-worker");
  BINS.media = ensureBin("RUSTSALE_MEDIA_WORKER_BIN", "scripts/v4/build-rul-media-worker.sh", "rsale-media-worker");
  BINS.cli = ensureBin("RUSTSALE_CLI_BIN", "scripts/v4/build-rul-cli.sh", "rsale-cli");
  BINS.mcp = ensureBin("RUSTSALE_MCP_BIN", "scripts/v4/build-rul-mcp.sh", "rsale-mcp");
  // Minimal mock WA engine so daemon starts quickly without WA overhead
  const fakeWa = path.join(TMP, "fake-wa-engine.sh");
  fs.writeFileSync(
    fakeWa,
    `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([^,}]*\\).*/\\1/p')
  [ -z "$id" ] && id=null
  case "$line" in
    *'"op":"ping"'*) printf '{"id":%s,"ok":"pong"}\\n' "$id" ;;
    *'"op":"engine.info"'*) printf '{"id":%s,"ok":{"name":"fake-wa","version":"0.1.0"}}\\n' "$id" ;;
    *'"op":"conversationNetwork.whatsappAccounts"'*) printf '{"id":%s,"ok":[]}\\n' "$id" ;;
    *) printf '{"id":%s,"ok":null}\\n' "$id" ;;
  esac
done
`,
    { mode: 0o755 },
  );
  BINS.wa = fakeWa;
}, 300000);

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---- Minimal valid 1x1 JPEG (160 B) & 1x1 PNG (67 B) ----
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

// ---- Minimal Layer-198 TL helpers ----
const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const peerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const peerNotifySettings = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const tlUser = (uid: bigint, hash: bigint, first: string, username = "", phone = "") => {
  let flags = 1;
  const parts: Buffer[] = [le64(uid), le64(hash)];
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
const tlDialog = (peer: bigint, topMsg: number, unread = 1) =>
  Buffer.concat([
    le32(0xd58a08c6), le32(0), peerUser(peer),
    le32(topMsg), le32(0), le32(0), le32(unread), le32(0), le32(0), peerNotifySettings(),
  ]);
const tlDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), vec(dialogs), vec(messages), vec(chats), vec(users)]);
const tlState = (pts: number, seq = 1) =>
  Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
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

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, ms = 12000): Promise<T> {
  const dl = Date.now() + ms;
  let last!: T;
  while (Date.now() < dl) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(60);
  }
  throw new Error(`waitFor timeout; last=${JSON.stringify(last)}`);
}

async function runCli(args: string[], env: Record<string, string>) {
  const p = Bun.spawn([BINS.cli, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { PATH: process.env.PATH ?? "", ...env } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function startDaemon(dir: string, port: number, extraEnv: Record<string, string>) {
  const proc = spawn(
    BINS.daemon,
    [
      "--data-dir", dir,
      "--port", String(port),
      "--worker-bin", BINS.worker,
      "--wa-worker-bin", BINS.wa,
      "--media-worker-bin", BINS.media,
      "--tg-worker-bin", BINS.tg,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    },
  );
  let stderr = "";
  proc.stderr?.on("data", (d) => { stderr += d.toString(); });
  await waitFor(
    async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/healthz`);
        return r.status;
      } catch {
        return 0;
      }
    },
    (st) => st === 200,
    10000,
  );
  return {
    proc,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise<void>((res) => {
        const t = setTimeout(() => { proc.kill("SIGKILL"); res(); }, 3000);
        proc.once("exit", () => { clearTimeout(t); res(); });
      });
    },
    stderr: () => stderr,
  };
}

class McpClient {
  private proc: ReturnType<typeof spawn>;
  private buf = "";
  private lines: string[] = [];
  private waiters: Array<(line: string) => void> = [];
  private nextId = 1;

  constructor(url: string, tokenFile: string) {
    this.proc = spawn(BINS.mcp, ["--stdio", "--api-url", url], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", RSALE_TOKEN_FILE: tokenFile },
    });
    this.proc.stdout!.on("data", (c: Buffer) => {
      this.buf += c.toString("utf8");
      for (;;) {
        const i = this.buf.indexOf("\n");
        if (i < 0) break;
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        const w = this.waiters.shift();
        if (w) w(line);
        else this.lines.push(line);
      }
    });
  }

  private readLine(ms = 8000): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("mcp timeout")), ms);
      this.waiters.push((l) => { clearTimeout(t); res(l); });
    });
  }

  async rpc(method: string, params: unknown = {}) {
    const id = this.nextId++;
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const line = await this.readLine();
    return JSON.parse(line);
  }

  async tool(name: string, args: Record<string, unknown> = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) throw new Error(`MCP error for ${name}: ${JSON.stringify(r.error)}`);
    return r.result;
  }

  async close() {
    this.proc.stdin?.end();
    await new Promise<void>((res) => {
      const t = setTimeout(() => { this.proc.kill("SIGKILL"); res(); }, 2000);
      this.proc.once("exit", () => { clearTimeout(t); res(); });
    });
  }
}

describe("RS #499 M4: daemon + CLI + MCP + rsale-tg-worker full E2E", () => {
  test("QR CLI login -> status -> MCP inbox/timeline/read_attachment/send_message/send_image/mark_read -> headless restart auto-boot -> CLI disconnect", async () => {
    const dir = fs.mkdtempSync(path.join(TMP, "data-"));
    fs.chmodSync(dir, 0o700);
    const dbPath = createLegacyDb(dir);
    const allowedDir = path.join(dir, "allowed-images");
    fs.mkdirSync(allowedDir, { recursive: true, mode: 0o700 });
    const imgToSend = path.join(allowedDir, "quote.png");
    fs.writeFileSync(imgToSend, TINY_PNG);

    // Create bearer token via real rsale-cli!
    const tokRes = await runCli(
      ["token", "create", "--name", "e2e", "--scopes", "inbox,timeline,read,crm_write,send", "--data-dir", dir],
      {},
    );
    expect(tokRes.code).toBe(0);
    const tokObj = JSON.parse(tokRes.out);
    expect(tokObj.ok).toBe(true);
    const tokenFile = path.join(TMP, "e2e.token");
    fs.writeFileSync(tokenFile, tokObj.token + "\n", { mode: 0o600 });

    const PEER_UID = 777001n;
    const PEER_HASH = 0x33445566778899aan;
    const PHOTO_ID = 9001122n;
    const PHOTO_HASH = 0x1111222233334444n;
    let exportCalls = 0;
    let nextMsgId = 200;
    const sentTexts: string[] = [];
    const sentMediaCaptions: string[] = [];
    const uploadedParts = new Map<string, Map<number, Buffer>>();
    let dialogsServed = 0;
    let pushAfterReboot = false;

    const handler: Handler = (req) => {
      const q = unwrapInit(req.body)?.query ?? req.body;
      const cid = q.readUInt32LE(0);

      if (cid === ID.exportLoginToken) {
        exportCalls++;
        if (exportCalls === 1) {
          return [
            rpcResult(req.mid, loginToken(Math.floor(Date.now() / 1000) + 30, crypto.randomBytes(32))),
            loginUpdate(),
          ];
        }
        return [rpcResult(req.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(888001n)]))];
      }

      if (cid === M.getDialogs) {
        dialogsServed++;
        const p = tlPhoto(PHOTO_ID, PHOTO_HASH, 2, "ref-e2e-1", 1, 1, TINY_JPEG.length);
        const m1 = tlMessage({ id: 21, peer: PEER_UID, from: PEER_UID, date: 1_800_000_120, text: "Chào shop, gửi báo giá nhé", media: tlMediaPhoto(p) });
        const d1 = tlDialog(PEER_UID, 21, 1);
        const u1 = tlUser(PEER_UID, PEER_HASH, "Minh", "minh_tg", "84901112233");
        const reps: Buffer[] = [rpcResult(req.mid, tlDialogs([d1], [m1], [], [u1]))];
        if (pushAfterReboot) {
          pushAfterReboot = false;
          const rtMsg = tlMessage({ id: 99, peer: PEER_UID, from: PEER_UID, date: 1_800_000_500, text: "Tin nhắn realtime sau khi khởi động lại" });
          reps.push(tlUpdates([tlUpdNewMsg(rtMsg, 22, 1)], [u1]));
        }
        return reps;
      }

      if (cid === M.getState) {
        return [rpcResult(req.mid, tlState(21, 1))];
      }

      if (cid === M.getDifference) {
        return [rpcResult(req.mid, Buffer.concat([le32(0x5d75a138), le32(1_800_000_120), le32(1)]))];
      }

      if (cid === M.getFile) {
        const rd = new Rd(q, 4);
        rd.u32(); // flags
        rd.u32(); // location ctor
        rd.i64(); rd.i64(); rd.str(); rd.str();
        const offset = Number(rd.i64());
        const limit = rd.u32();
        return [rpcResult(req.mid, tlUploadFile(TINY_JPEG.subarray(offset, offset + limit)))];
      }

      if (cid === M.saveFilePart) {
        const rd = new Rd(q, 4);
        const fid = rd.i64().toString();
        const part = rd.u32();
        const bytes = Buffer.from(rd.str());
        if (!uploadedParts.has(fid)) uploadedParts.set(fid, new Map());
        uploadedParts.get(fid)!.set(part, bytes);
        return [rpcResult(req.mid, BOOL_TRUE)];
      }

      if (cid === M.sendMessage) {
        const rd = new Rd(q, 4);
        const flags = rd.u32();
        const peerCtor = rd.u32();
        if (peerCtor === 0xdde8a54c) { rd.i64(); rd.i64(); }
        else if (peerCtor === 0x35a95cb9) { rd.i64(); }
        else if (peerCtor === 0x27bcbbfc) { rd.i64(); rd.i64(); }
        if ((flags & 1) !== 0) { rd.u32(); rd.u32(); rd.u32(); }
        const text = rd.str().toString("utf8");
        const rid = rd.i64();
        sentTexts.push(text);
        const mid = ++nextMsgId;
        return [rpcResult(req.mid, tlUpdates([tlUpdMsgId(mid, rid)]))];
      }

      if (cid === M.sendMedia) {
        const rd = new Rd(q, 4);
        const flags = rd.u32();
        const peerCtor = rd.u32();
        if (peerCtor === 0xdde8a54c) { rd.i64(); rd.i64(); }
        else if (peerCtor === 0x35a95cb9) { rd.i64(); }
        if ((flags & 1) !== 0) { rd.u32(); rd.u32(); rd.u32(); }
        const mediaCtor = rd.u32();
        rd.u32(); // media flags
        const fctor = rd.u32();
        rd.i64(); rd.u32(); rd.str();
        if (fctor === 0xf52ff27f) rd.str();
        if (mediaCtor === 0x037c9330) {
          rd.str();
          rd.u32();
          const cnt = rd.u32();
          for (let i = 0; i < cnt; i++) {
            const ac = rd.u32();
            if (ac === 0x15590068) rd.str();
          }
        }
        const caption = rd.str().toString("utf8");
        const rid = rd.i64();
        sentMediaCaptions.push(caption);
        const mid = ++nextMsgId;
        return [rpcResult(req.mid, tlUpdates([tlUpdMsgId(mid, rid)]))];
      }

      return [rpcResult(req.mid, BOOL_TRUE)];
    };

    await withDc(handler, async (dcPort, key, salt) => {
      const tgEnv = {
        RUSTSALE_TG_API_ID: API_ID,
        RUSTSALE_TG_API_HASH: API_HASH,
        RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
        RUSTSALE_TG_EDGE_PORT: String(dcPort),
        RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
      };

      const port1 = await freePort();
      const apiUrl1 = `http://127.0.0.1:${port1}`;
      const cliEnv1 = { RSALE_API_URL: apiUrl1, RSALE_TOKEN_FILE: tokenFile };

      const d1 = await startDaemon(dir, port1, tgEnv);
      try {
        // 1. CLI `auth telegram-qr`
        const qrRes = await runCli(["auth", "telegram-qr", "--attempt-id", "cli-tg-1", "--wait-sec", "10"], cliEnv1);
        expect(qrRes.code).toBe(0);
        const qrJson = JSON.parse(qrRes.out);
        expect(qrJson.ok).toBe(true);
        expect(qrJson.channel).toBe("telegram");
        expect(qrJson.attempt_id).toBe("cli-tg-1");
        expect(qrJson.qr_raw).toMatch(/^tg:\/\/login\?token=/);
        expect(qrJson.ascii_qr).toContain("█");

        // Wait for login + auto-migrate + initial dialog sync
        await waitFor(
          () => {
            const db = new Database(dbPath, { readonly: true });
            const c = db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
            db.close();
            return c.n;
          },
          (n) => n >= 1,
          10000,
        );

        // 2. CLI `status` includes accounts.telegram, plus telegram-accounts / telegram-status / telegram-sync
        const stRes = await runCli(["status"], cliEnv1);
        expect(stRes.code).toBe(0);
        const stJson = JSON.parse(stRes.out);
        expect(stJson.ok).toBe(true);
        expect(stJson.daemon.result.accounts.telegram.length).toBe(1);
        expect(stJson.daemon.result.accounts.telegram[0].connection_status).toBe("connected");
        const acctId: number = stJson.daemon.result.accounts.telegram[0].id;

        const accRes = await runCli(["auth", "telegram-accounts"], cliEnv1);
        expect(accRes.code).toBe(0);
        expect(JSON.parse(accRes.out).result.length).toBe(1);

        const tgSt = await runCli(["auth", "telegram-status"], cliEnv1);
        expect(tgSt.code).toBe(0);
        expect(JSON.parse(tgSt.out).result.connected).toBe(true);

        const tgSync = await runCli(["auth", "telegram-sync"], cliEnv1);
        expect(tgSync.code).toBe(0);
        expect(JSON.parse(tgSync.out).ok).toBe(true);

        // 3. Real rsale-mcp (--stdio) full Telegram round-trip
        const mcp = new McpClient(apiUrl1, tokenFile);
        try {
          const init = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
          expect(init.result.protocolVersion).toBe("2025-06-18");

          // inbox_unread
          const unread = await mcp.tool("inbox_unread", { limit: 10 });
          expect(unread.isError).toBe(false);
          const unreadData = JSON.parse(unread.content[0].text);
          const tgConv = unreadData.items.find(
            (it: any) => Array.isArray(it.channels) && it.channels.some((c: any) => c.channel === "telegram"),
          );
          expect(tgConv).toBeTruthy();
          expect(tgConv.title).toBe("Minh");
          expect(tgConv.unreadCount).toBe(1);
          const convId: number = tgConv.replyTargets[0].conversationId;

          // read_timeline
          const tl = await mcp.tool("read_timeline", { id: convId, limit: 20 });
          expect(tl.isError).toBe(false);
          const tlData = JSON.parse(tl.content[0].text);
          const tlMsgs = tlData.items ?? tlData.messages ?? [];
          expect(tlMsgs.some((m: any) => (m.text ?? m.textContent ?? m.bodyText) === "Chào shop, gửi báo giá nhé")).toBe(true);
          const msgWithAtt = tlMsgs.find((m: any) => (m.atts ?? m.attachments ?? []).length > 0);
          const attId: number = (msgWithAtt.atts ?? msgWithAtt.attachments)[0].id;
          expect(attId).toBeGreaterThan(0);

          // read_attachment -> routes conversationNetwork.downloadAttachment to rsale-tg-worker -> returns MCP image block!
          const attRes = await mcp.tool("read_attachment", { attachment_id: attId });
          expect(attRes.isError).not.toBe(true);
          const imgBlock = attRes.content.find((c: any) => c.type === "image");
          expect(imgBlock).toBeTruthy();
          expect(imgBlock.mimeType).toBe("image/jpeg");
          expect(Buffer.from(imgBlock.data, "base64").equals(TINY_JPEG)).toBe(true);

          // send_message -> daemon -> media-worker outbox -> tg-worker -> mock DC
          const smRes = await mcp.tool("send_message", { id: convId, text: "Báo giá gói Pro 5tr ạ" });
          expect(smRes.isError).not.toBe(true);
          await waitFor(() => sentTexts.slice(), (arr) => arr.includes("Báo giá gói Pro 5tr ạ"), 8000);

          // send_image -> daemon -> media-worker spool+outbox -> tg-worker upload -> mock DC
          const siRes = await mcp.tool("send_image", { id: convId, paths: [imgToSend], caption: "Ảnh bảng giá" });
          expect(siRes.isError).not.toBe(true);
          await waitFor(
            () => ({ media: sentMediaCaptions.length, hasCap: sentMediaCaptions.includes("Ảnh bảng giá") || sentTexts.includes("Ảnh bảng giá") }),
            (v) => v.media >= 1 && v.hasCap,
            8000,
          );
          const allUploaded = Array.from(uploadedParts.values()).map((m) =>
            Buffer.concat(Array.from(m.entries()).sort((a, b) => a[0] - b[0]).map((e) => e[1])),
          );
          expect(allUploaded.some((b) => b.equals(TINY_PNG))).toBe(true);

          // mark_read
          const mrRes = await mcp.tool("mark_read", { id: convId });
          expect(mrRes.isError).not.toBe(true);
        } finally {
          await mcp.close();
        }
      } finally {
        await d1.stop();
      }

      // 4. Headless restart: daemon boots with NO Telegram RPC sent — rsale-tg-worker must auto-start & receive realtime push!
      const prevDialogs = dialogsServed;
      pushAfterReboot = true;
      const port2 = await freePort();
      const apiUrl2 = `http://127.0.0.1:${port2}`;
      const cliEnv2 = { RSALE_API_URL: apiUrl2, RSALE_TOKEN_FILE: tokenFile };
      const d2 = await startDaemon(dir, port2, tgEnv);
      try {
        await waitFor(() => dialogsServed, (n) => n > prevDialogs, 10000);
        await waitFor(
          () => {
            const db = new Database(dbPath, { readonly: true });
            const row = db.query("SELECT text_content FROM messages WHERE provider_message_id = '99'").get() as { text_content: string } | null;
            db.close();
            return row?.text_content ?? "";
          },
          (t) => t === "Tin nhắn realtime sau khi khởi động lại",
          8000,
        );

        // 5. CLI `auth disconnect-telegram --account-id <acctId>`
        const dbPre = new Database(dbPath, { readonly: true });
        const acctRow = dbPre.query("SELECT id FROM channel_accounts WHERE channel = 'telegram' LIMIT 1").get() as { id: number };
        dbPre.close();
        const discRes = await runCli(["auth", "disconnect-telegram", "--account-id", String(acctRow.id)], cliEnv2);
        expect(discRes.code).toBe(0);
        expect(JSON.parse(discRes.out).result.disconnected).toBe(true);

        const dbPost = new Database(dbPath, { readonly: true });
        const accAfter = dbPost.query("SELECT enabled, connection_status FROM channel_accounts WHERE id = ?").get(acctRow.id) as any;
        dbPost.close();
        expect(accAfter.enabled).toBe(0);
        expect(accAfter.connection_status).toBe("disconnected");
        const sessFiles = fs.readdirSync(path.join(dir, "telegram-sessions")).filter((f) => f.endsWith(".tgs"));
        expect(sessFiles.length).toBe(0);
      } finally {
        await d2.stop();
      }
    });
  }, 60000);
});
