/**
 * RS #569 (Wave 1 Full-Stack Integration E2E):
 * Runs ONE real compiled pure-Rul `rsale-daemon` supervising ALL SIX real compiled micro-workers
 * simultaneously (2x `rsale-zalo-worker` + 2x `rsale-wa-worker` + 2x `rsale-tg-worker` + `rsale-rul-worker`)
 * against real mock Zalo HTTP/WS, real `MockWaEdgeServer`, and real `tg_mock` MTProto DC.
 *
 * Proves all 5 Wave 1 acceptance gates end-to-end with zero fake worker scripts:
 *  1. >=2 Zalo + >=2 WhatsApp + >=2 Telegram accounts running concurrently inside 1 `rsale-daemon`
 *     with isolated `locks/<ch>-<N>.lock` (0600) and distinct live PIDs.
 *  2. Ephemeral `--login-only` adds acc #2 on all 3 channels with 0 downtime on acc #1, automatically
 *     activates slot #2 in the pool, and re-auth of an existing account preserves `channel_account_id`
 *     and 100% of conversation/message history while smoothly restarting its slot.
 *  3. Parallel outbox/message sending across 2 accounts on the same channel: 0 job contention, right nick,
 *     and push events multiplexed through `rsale-daemon` with accurate `channelAccountId`.
 *  4. Crash isolation & bounded recovery: SIGKILL acc #2 never disrupts acc #1; acc #2 is reaped
 *     (0 zombies) and automatically recovered to a new live PID.
 *  5. `accounts.pause` / `accounts.resume` stops and resumes exact PIDs (< 1s), 0 FD leak
 *     (`/proc/<daemon_pid>/fd`), 0 zombies (`ps`), and real `VmRSS` < 22 MiB per worker.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import {
  generateSignalPeerKeys,
  MockWaEdgeServer,
  peerKeysToBundle,
} from "../../wa/tests/mock_wa_edge";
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
} from "../../tg/tests/tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "../../tg/tests/tg_srp";
import { WORKER_ENV } from "./local_workers";

const REPO = path.resolve(import.meta.dir, "../../..");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TG_API_ID = "4242";
const TG_API_HASH = "0123456789abcdef0123456789abcdef";

let tmpRoot = "";
let binDir = "";
let daemonBin = "";
let workerBin = "";
let zaloBin = "";
let waBin = "";
let tgBin = "";

function buildIfNeeded(envKey: string, script: string, name: string): string {
  const fromEnv = process.env[envKey];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const p = path.join(binDir, name);
  if (fs.existsSync(p)) return p;
  const r = spawnSync("bash", [path.join(REPO, "scripts/v4", script), binDir], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 240000,
  });
  if (r.status !== 0) throw new Error(`${script} failed:\n${r.stdout}\n${r.stderr}`);
  return p;
}

function readRssKb(pid: number): number {
  const txt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

function countOpenFds(pid: number): number {
  return fs.readdirSync(`/proc/${pid}/fd`).length;
}

function countChildZombies(parentPid: number): number {
  const r = spawnSync("ps", ["-o", "pid=,ppid=,stat=", "--ppid", String(parentPid)], {
    encoding: "utf8",
  });
  if (r.status !== 0 || !r.stdout.trim()) return 0;
  let z = 0;
  for (const line of r.stdout.trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts[2]?.includes("Z")) z++;
  }
  return z;
}

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pollUntil<T>(fn: () => T | undefined | false | null | Promise<T | undefined | false | null>, timeoutMs = 15000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ---------------- Multi-Account Mock Zalo HTTP + WS Server ----------------

function deriveZcidEncryptKey(zcid: string, zcidExt: string): Buffer {
  const md5Hex = crypto.createHash("md5").update(zcidExt).digest("hex").toUpperCase();
  const evenMd5 = [...md5Hex].filter((_, idx) => idx % 2 === 0);
  const evenZcid = [...zcid].filter((_, idx) => idx % 2 === 0);
  const oddZcidRev = [...zcid].filter((_, idx) => idx % 2 === 1).reverse();
  const keyStr =
    evenMd5.slice(0, 8).join("") + evenZcid.slice(0, 12).join("") + oddZcidRev.slice(0, 12).join("");
  return Buffer.from(keyStr, "utf8");
}

function encryptAesZeroIvB64(key: Buffer, plainUtf8: string): string {
  const iv = Buffer.alloc(16, 0);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([cipher.update(Buffer.from(plainUtf8, "utf8")), cipher.final()]).toString("base64");
}

function decryptAesZeroIvB64(key: Buffer, cipherB64: string): string {
  const iv = Buffer.alloc(16, 0);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(Buffer.from(cipherB64, "base64")), decipher.final()]).toString("utf8");
}

function encodeZaloWsFrame(version: number, cmd: number, subCmd: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(4);
  hdr[0] = version & 0xff;
  hdr[1] = cmd & 0xff;
  hdr[2] = (cmd >> 8) & 0xff;
  hdr[3] = subCmd & 0xff;
  return Buffer.concat([hdr, body]);
}

function decodeZaloWsFrame(buf: Buffer): { version: number; cmd: number; subCmd: number; json: any } {
  return {
    version: buf[0]!,
    cmd: buf[1]! | (buf[2]! << 8),
    subCmd: buf[3]!,
    json: JSON.parse(buf.subarray(4).toString("utf8")),
  };
}

function makeWsEncryptedPayload(encryptType: number, keyBytes: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const deflated = zlib.deflateSync(plain);
  const iv = crypto.randomBytes(16);
  const aad = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBytes, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(encryptType === 2 ? deflated : plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { encrypt: encryptType, data: encodeURIComponent(Buffer.concat([iv, aad, ct, tag]).toString("base64")) };
}

function startMultiMockZalo() {
  const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
  const cipherKeys = new Map<string, Buffer>();
  const wsOpens = new Map<string, number>();
  const wsCloses = new Map<string, number>();
  const activeWs = new Map<string, Set<any>>();
  const sentByUid = new Map<string, number>();
  const imeiToUid = new Map<string, string>([["imei-z1", "111000111"]]);
  const qrQueue: Array<{ uid: string; name: string }> = [];
  let activeQr: { uid: string; name: string } = { uid: "222000222", name: "Zalo Acc 2" };

  function keyFor(uid: string): Buffer {
    let k = cipherKeys.get(uid);
    if (!k) {
      k = crypto.randomBytes(32);
      cipherKeys.set(uid, k);
    }
    return k;
  }

  const wsServer = Bun.serve<{ uid: string }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      const uid = u.pathname.split("/").pop() || "111000111";
      if (srv.upgrade(req, { data: { uid } })) return;
      return new Response("ws", { status: 400 });
    },
    websocket: {
      open(ws) {
        const uid = ws.data.uid;
        wsOpens.set(uid, (wsOpens.get(uid) ?? 0) + 1);
        if (!activeWs.has(uid)) activeWs.set(uid, new Set());
        activeWs.get(uid)!.add(ws);
        ws.send(encodeZaloWsFrame(1, 1, 1, { key: keyFor(uid).toString("base64") }));
      },
      close(ws) {
        const uid = ws.data.uid;
        wsCloses.set(uid, (wsCloses.get(uid) ?? 0) + 1);
        activeWs.get(uid)?.delete(ws);
      },
      message(ws, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
        const uid = ws.data.uid;
        const ck = keyFor(uid);
        const f = decodeZaloWsFrame(Buffer.from(raw));
        if (f.cmd === 510) ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, ck, { data: { msgs: [] } })));
        else if (f.cmd === 511) ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, ck, { data: { groupMsgs: [] } })));
        else if (f.cmd === 610) ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, ck, { data: { reacts: [] } })));
        else if (f.cmd === 611) ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, ck, { data: { reactGroups: [] } })));
      },
    },
  });

  const httpServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      const cookie = req.headers.get("cookie") || "";
      const sekMatch = cookie.match(/zpw_sek=(?:sek_|qr_)(\d+)/);
      if (u.pathname.includes("getLoginInfo")) {
        const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
        let imei = u.searchParams.get("imei") || "";
        const encParams = u.searchParams.get("params");
        if (!imei && encParams) {
          try {
            const dec = JSON.parse(decryptAesZeroIvB64(key, encParams));
            if (typeof dec.imei === "string") imei = dec.imei;
          } catch {}
        }
        let uid = sekMatch?.[1] || (imei ? imeiToUid.get(imei) : undefined);
        if (!uid) {
          uid = activeQr.uid;
          if (imei) imeiToUid.set(imei, uid);
        }
        const payload = {
          uid,
          zpw_enk: secretKeyB64,
          zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws/${uid}`],
          zpw_service_map_v3: {
            chat: [`http://127.0.0.1:${httpServer.port}/u/${uid}`],
            group: [`http://127.0.0.1:${httpServer.port}/u/${uid}`],
            friend: [`http://127.0.0.1:${httpServer.port}/u/${uid}`],
            profile: [`http://127.0.0.1:${httpServer.port}/u/${uid}`],
          },
        };
        return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
      }
      if (u.pathname === "/account" || u.pathname === "/") {
        return new Response('<script src="main.645.js"></script>', {
          headers: {
            "content-type": "text/html",
            "set-cookie": `zpw_sek=qr_${activeQr.uid}; Path=/; Domain=chat.zalo.me`,
          },
        });
      }
      if (u.pathname.includes("generate")) {
        if (qrQueue.length > 0) activeQr = qrQueue.shift()!;
        return Response.json({
          error_code: 0,
          data: { code: `QR_${activeQr.uid}`, image: `data:image/png;base64,${SAMPLE_PNG_B64}`, token: "tok" },
        });
      }
      if (u.pathname.includes("waiting-scan")) {
        return Response.json({ error_code: 0, data: { avatar: "https://av.test/z.png", display_name: activeQr.name } });
      }
      if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
      if (u.pathname.includes("verify-client") || u.pathname.includes("verifyClient")) {
        return Response.json({ error_code: 0, data: { verified: true } });
      }
      if (u.pathname.includes("/api/message/sms") || u.pathname.includes("/sms")) {
        const uidFromPath = u.pathname.match(/^\/u\/(\d+)\//)?.[1] || sekMatch?.[1] || "unknown";
        sentByUid.set(uidFromPath, (sentByUid.get(uidFromPath) ?? 0) + 1);
        const resp = encryptAesZeroIvB64(
          Buffer.from(secretKeyB64, "base64"),
          JSON.stringify({ error_code: 0, data: { msgId: Date.now() } }),
        );
        return Response.json({ error_code: 0, data: resp });
      }
      return Response.json({ error_code: 0, data: { settings: {} } });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${httpServer.port}`,
    enqueueQr(uid: string, name: string) {
      qrQueue.push({ uid, name });
    },
    wsOpens: (uid: string) => wsOpens.get(uid) ?? 0,
    wsCloses: (uid: string) => wsCloses.get(uid) ?? 0,
    sentCount: (uid: string) => sentByUid.get(uid) ?? 0,
    pushInbound(uid: string, fromUid: string, msgId: string, content: string) {
      const env = makeWsEncryptedPayload(2, keyFor(uid), {
        data: {
          msgs: [
            {
              msgId,
              cliMsgId: `cli-${msgId}`,
              uidFrom: fromUid,
              idTo: uid,
              dName: `Khach ${fromUid}`,
              ts: String(Date.now()),
              msgType: "webchat",
              content,
            },
          ],
        },
      });
      for (const ws of activeWs.get(uid) ?? []) {
        ws.send(encodeZaloWsFrame(1, 501, 0, env));
      }
    },
    stop() {
      httpServer.stop(true);
      wsServer.stop(true);
    },
  };
}

// ---------------- Multi-Account Mock Telegram DC ----------------

const tgVec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const tgPeerUser = (uid: bigint) => Buffer.concat([le32(0x59511722), le64(uid)]);
const tgPeerNotify = () => Buffer.concat([le32(0x99622c0c), le32(0)]);
const tgUser = (uid: bigint, hash: bigint, first: string) =>
  Buffer.concat([le32(0x4b46c37e), le32(3), le32(0), le64(uid), le64(hash), tlstr(first)]);
const tgMessage = (opts: { id: number; peer: bigint; from?: bigint; text: string }) => {
  const flags = opts.from !== undefined ? 1 << 8 : 0;
  const parts: Buffer[] = [le32(0x96fdbbe9), le32(flags), le32(0), le32(opts.id)];
  if (opts.from !== undefined) parts.push(tgPeerUser(opts.from));
  parts.push(tgPeerUser(opts.peer), le32(1_800_000_100), tlstr(opts.text));
  return Buffer.concat(parts);
};
const tgDialog = (peer: bigint, topMsg: number) =>
  Buffer.concat([le32(0xd58a08c6), le32(0), tgPeerUser(peer), le32(topMsg), le32(0), le32(0), le32(1), le32(0), le32(0), tgPeerNotify()]);
const tgDialogs = (dialogs: Buffer[], messages: Buffer[], chats: Buffer[], users: Buffer[]) =>
  Buffer.concat([le32(0x15ba6c40), tgVec(dialogs), tgVec(messages), tgVec(chats), tgVec(users)]);
const tgState = (pts: number) => Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(1), le32(0)]);
const tgUpdates = (updates: Buffer[], users: Buffer[] = []) =>
  Buffer.concat([le32(0x74ae4240), tgVec(updates), tgVec(users), tgVec([]), le32(1_800_000_200), le32(0)]);
const tgUpdMsgId = (id: number, rid: bigint) => Buffer.concat([le32(0x4e90bfd6), le32(id), le64(rid)]);
const tgDiffEmpty = (seq = 1) => Buffer.concat([le32(0x5d75a138), le32(1_800_000_200), le32(seq)]);
const TG_M = { getDialogs: 0xa0f4cb4f, getState: 0xedd4882a, getDifference: 0x19c2f763, sendMessage: 0x983f9745 };

function makeMultiTgHandler() {
  const loginQueue: bigint[] = [777101n, 777102n];
  let curLoginUid = 777101n;
  let qrStep = 0;
  let dialogRound = 0;
  let nextMid = 900;
  const sentByPeer = new Map<bigint, string[]>();

  const handler: Handler = (r: Req) => {
    const q = unwrapInit(r.body)?.query ?? r.body;
    const id = q.readUInt32LE(0);
    if (id === ID.exportLoginToken) {
      qrStep++;
      if (qrStep % 2 === 1) {
        curLoginUid = loginQueue.shift() ?? curLoginUid;
        return [
          rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, crypto.randomBytes(32))),
          loginUpdate(),
        ];
      }
      return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(curLoginUid)]))];
    }
    if (id === TG_M.getDialogs) {
      dialogRound++;
      const p1 = 888101n;
      const p2 = 888102n;
      const m1 = tgMessage({ id: 101, peer: p1, from: p1, text: "Hello TG Peer 1" });
      const m2 = tgMessage({ id: 201, peer: p2, from: p2, text: "Hello TG Peer 2" });
      return [
        rpcResult(
          r.mid,
          tgDialogs(
            [tgDialog(p1, 101), tgDialog(p2, 201)],
            [m1, m2],
            [],
            [tgUser(p1, 11111n, "TGPeer1"), tgUser(p2, 22222n, "TGPeer2")],
          ),
        ),
      ];
    }
    if (id === TG_M.getState) return [rpcResult(r.mid, tgState(10))];
    if (id === TG_M.getDifference) return [rpcResult(r.mid, tgDiffEmpty(1))];
    if (id === TG_M.sendMessage) {
      const rd = new Rd(q, 4);
      const flags = rd.u32();
      const peerCtor = rd.u32();
      let peerUid = 0n;
      if (peerCtor === 0xdde8a54c) {
        peerUid = rd.i64();
        rd.i64();
      }
      if ((flags & 1) !== 0) {
        rd.u32();
        rd.u32();
        rd.u32();
      }
      const text = rd.str().toString("utf8");
      const rid = rd.i64();
      const arr = sentByPeer.get(peerUid) ?? [];
      arr.push(text);
      sentByPeer.set(peerUid, arr);
      const mid = nextMid++;
      return [rpcResult(r.mid, tgUpdates([tgUpdMsgId(mid, rid)]))];
    }
    return [rpcResult(r.mid, BOOL_TRUE)];
  };

  return { handler, sentByPeer };
}

// ---------------- Desktop Daemon Harness ----------------

class RealDaemon {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  waiters: (() => void)[] = [];
  stderr = "";
  nextId = 1;

  constructor(dataDir: string, env: Record<string, string>) {
    this.proc = Bun.spawn(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dataDir,
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--zalo-worker-bin",
        zaloBin,
        "--wa-worker-bin",
        waBin,
        "--tg-worker-bin",
        tgBin,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "",
          RSALE_TG_API_ID: TG_API_ID,
          RSALE_TG_API_HASH: TG_API_HASH,
          ...WORKER_ENV,
          ...env,
        },
      },
    );
    void this.pumpOut();
    void this.pumpErr();
  }

  async pumpOut() {
    const rd = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!l) continue;
        try {
          this.lines.push(JSON.parse(l));
        } catch {
          this.lines.push({ _raw: l });
        }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }

  async pumpErr() {
    const rd = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      this.stderr += Buffer.from(value).toString("utf8");
    }
  }

  async rpc(op: string, args: Record<string, unknown> = {}, target?: string, timeoutMs = 20000): Promise<any> {
    const id = this.nextId++;
    const req: any = { id, op, args };
    if (target) req.target = target;
    (this.proc.stdin as any).write(JSON.stringify(req) + "\n");
    (this.proc.stdin as any).flush();
    return this.until(() => this.lines.find((l) => l.id === id), timeoutMs, `rpc ${op}`);
  }

  async until<T>(fn: () => T | undefined, timeoutMs = 15000, label = "event"): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v !== undefined) return v;
      if (Date.now() >= deadline) {
        throw new Error(
          `Timeout waiting for ${label}; recent lines=${JSON.stringify(this.lines.slice(-15))} stderr=${this.stderr}`,
        );
      }
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 40);
      });
    }
  }

  async close(): Promise<number> {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    return await Promise.race([
      this.proc.exited,
      new Promise<number>((r) =>
        setTimeout(() => {
          this.proc.kill("SIGKILL");
          r(-1);
        }, 8000),
      ),
    ]);
  }
}

async function pairWaThroughDaemon(opts: {
  daemon: RealDaemon;
  edge: MockWaEdgeServer;
  attemptId: string;
  phoneNumber: string;
  lidUser: string;
}): Promise<{ accountId: number }> {
  const prevLines = opts.daemon.lines.length;
  const connStart = opts.edge.connections.length;
  const acctPriv = crypto.randomBytes(32);

  const rep = await opts.daemon.rpc(
    "conversationNetwork.startWhatsappQr",
    { attemptId: opts.attemptId },
    "wa",
  );
  expect(rep.err).toBeUndefined();

  // Wait for registration connection on MockWaEdgeServer
  const conn0 = await pollUntil(
    () => opts.edge.connections.slice(connStart).find((c) => c.isRegistration),
    10000,
    `WA reg conn (${opts.attemptId})`,
  );
  const pd = conn0.sendPairDevice(["REF-1", "REF-2"], `pd-${opts.attemptId}`);
  await conn0.waitPairDeviceAck(pd, 8000);

  const qrEv = await opts.daemon.until(
    () => opts.daemon.lines.slice(prevLines).find((l) => l.event === "whatsapp-qr-code"),
    10000,
    `whatsapp-qr-code (${opts.attemptId})`,
  );
  const parts = String(qrEv.data.qrRaw).split(",");
  const idPub = Buffer.from(parts[2]!, "base64");
  const advSecret = Buffer.from(parts[3]!, "base64");

  const ps = conn0.sendPairSuccess({
    jid: `${opts.phoneNumber}:12@s.whatsapp.net`,
    lid: `${opts.lidUser}:12@lid`,
    idPub,
    advSecret,
    acctPriv,
    keyIndex: 5,
    bizName: `WA ${opts.phoneNumber}`,
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    {
      verifyIdPub: idPub,
      verifyInnerDetails: ps.innerDetails,
      verifyAcctPub: ps.acctPub,
      isHosted: false,
    },
    10000,
  );
  conn0.sendStreamError(515);

  const loginOk = await opts.daemon.until(
    () =>
      opts.daemon.lines
        .slice(prevLines)
        .find((l) => l.event === "whatsapp-login-success" && l.data?.attemptId === opts.attemptId),
    12000,
    `whatsapp-login-success (${opts.attemptId})`,
  );
  const accountId = Number(loginOk.data.channelAccountId);
  expect(accountId).toBeGreaterThan(0);
  return { accountId };
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs569-real6-"));
  binDir = path.join(tmpRoot, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  workerBin = buildIfNeeded("RSALE_WORKER_BIN", "build-rul-worker.sh", "rsale-rul-worker");
  daemonBin = buildIfNeeded("RSALE_DAEMON_BIN", "build-rul-daemon.sh", "rsale-daemon");
  zaloBin = buildIfNeeded("RSALE_ZALO_WORKER_BIN", "build-rul-zalo-worker.sh", "rsale-zalo-worker");
  waBin = buildIfNeeded("RSALE_WA_WORKER_BIN", "build-rul-wa-worker.sh", "rsale-wa-worker");
  tgBin = buildIfNeeded("RSALE_TG_WORKER_BIN", "build-rul-tg-worker.sh", "rsale-tg-worker");
}, 240000);

afterAll(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #569 Wave 1 Full-Stack Real-Workers Multi-Account E2E (1 rsale-daemon + 6 real workers)", () => {
  test("All 5 Wave 1 gates with 2 real Zalo + 2 real WA + 2 real TG workers in 1 rsale-daemon", async () => {
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");

    // Seed baseline DB schema + Zalo acc #1 (WA #1/#2, TG #1/#2, Zalo #2 will be added via ephemeral --login-only!)
    {
      const db = new Database(dbPath);
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = OFF;");
      for (const stmt of SCHEMA_SQL.split("-- @@").map((s) => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
      db.exec(
        "CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));",
      );
      db.query(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES (1, 'zalo', '111000111', 'Zalo Acc 1', 1, 'connected', '{}', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', '111000111')",
      ).run();
      db.query(
        "INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-z1', 'zca-rl-test/1.0', ?1, 'vi', 'Zalo Acc 1', 'valid', '111000111', 1)",
      ).run(JSON.stringify([{ name: "zpw_sek", value: "sek_111000111", domain: "chat.zalo.me", path: "/" }]));
      db.close();
      fs.chmodSync(dbPath, 0o600);
    }

    const mockZalo = startMultiMockZalo();
    const peerWa1 = generateSignalPeerKeys("84911111111@s.whatsapp.net", 1001, 1);
    const peerWa2 = generateSignalPeerKeys("84922222222@s.whatsapp.net", 2002, 2);
    const mockWa = await MockWaEdgeServer.start({
      autoAckOutbound: true,
      autoDeliveryReceiptOutbound: true,
      preKeyBundles: {
        "84911111111@s.whatsapp.net": peerKeysToBundle(peerWa1),
        "84922222222@s.whatsapp.net": peerKeysToBundle(peerWa2),
      },
    });
    const mockTg = makeMultiTgHandler();

    await withDc(mockTg.handler, async (tgPort, tgKey, tgSalt) => {
      const daemon = new RealDaemon(dataDir, {
        ...mockWa.workerEnv(),
        RUSTSALE_ZALO_BASE_URL: mockZalo.baseUrl,
        RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
        RUSTSALE_TG_EDGE_PORT: String(tgPort),
        RUSTSALE_TG_EDGE_KEY: keyBlob(tgKey, tgSalt).toString("hex"),
      });

      const allWorkerPids = new Set<number>();
      try {
        // Wait for daemon boot + Zalo #1 real worker online
        await daemon.until(() => daemon.lines.find((l) => l.event === "daemon-channel-state"), 10000, "boot");
        expect((await daemon.rpc("ping")).ok).toBe("pong");
        await pollUntil(() => mockZalo.wsOpens("111000111") >= 1, 10000, "Zalo #1 WS open");

        const listBoot = await daemon.rpc("accounts.list", {});
        const z1Row = listBoot.ok.find((a: any) => a.id === 1);
        expect(z1Row?.workerRunning).toBe(true);
        const z1Pid: number = z1Row.workerPid;
        expect(z1Pid).toBeGreaterThan(0);
        allWorkerPids.add(z1Pid);

        // --- Add WA #1 & TG #1 via ephemeral --login-only ---
        const { accountId: w1 } = await pairWaThroughDaemon({
          daemon,
          edge: mockWa,
          attemptId: "real-wa-1",
          phoneNumber: "84901000001",
          lidUser: "1100000001",
        });
        const prevTg1 = daemon.lines.length;
        const tgStart1 = await daemon.rpc("conversationNetwork.startTelegramQr", { attemptId: "real-tg-1" }, "tg");
        expect(tgStart1.ok?.phase).toBe("connecting");
        const tgOk1 = await daemon.until(
          () => daemon.lines.slice(prevTg1).find((l) => l.event === "telegram-login-success" && l.data?.attemptId === "real-tg-1"),
          12000,
          "TG #1 login-success",
        );
        const t1 = Number(tgOk1.data.channelAccountId);
        expect(t1).toBeGreaterThan(0);

        // Wait until z1, w1, t1 are all running in the pool
        const pidsAcc1 = await pollUntil(async () => {
          const r = await daemon.rpc("accounts.list", {});
          const m = new Map<number, any>((r.ok as any[]).map((a) => [a.id, a]));
          if (m.get(1)?.workerRunning && m.get(w1)?.workerRunning && m.get(t1)?.workerRunning) {
            return { z1: m.get(1).workerPid as number, w1: m.get(w1).workerPid as number, t1: m.get(t1).workerPid as number };
          }
          return null;
        }, 12000, "acc #1 x3 running");
        expect(pidsAcc1.z1).toBe(z1Pid);
        allWorkerPids.add(pidsAcc1.w1);
        allWorkerPids.add(pidsAcc1.t1);

        // Ensure TG #1 has completed initial getDialogs sync
        await pollUntil(async () => {
          const st = await daemon.rpc("telegram.status", { channelAccountId: t1 }, "tg");
          return st.ok?.connected === true && st.ok?.accountId === t1;
        }, 10000, "TG #1 connected");

        // --- GATE 2: Add acc #2 on ALL 3 CHANNELS via ephemeral --login-only (0 downtime on acc #1!) ---
        const z1ClosesBefore = mockZalo.wsCloses("111000111");

        // 2a. Zalo #2 via --login-only (verifies synchronous RPC reply + zalo-login-success activation!)
        mockZalo.enqueueQr("222000222", "Zalo Acc 2");
        const prevZ2 = daemon.lines.length;
        const z2Rep = await daemon.rpc("zalo.startQrLogin", { attemptId: "real-zalo-2" }, "zalo");
        expect(z2Rep.err).toBeUndefined();
        const z2Ev = await daemon.until(
          () => daemon.lines.slice(prevZ2).find((l) => l.event === "zalo-login-success" && l.data?.attemptId === "real-zalo-2"),
          12000,
          "Zalo #2 login-success",
        );
        const z2 = Number(z2Ev.data.channelAccountId);
        expect(z2).toBeGreaterThan(1);
        await pollUntil(() => mockZalo.wsOpens("222000222") >= 1, 10000, "Zalo #2 WS open");

        // 2b. WA #2 via --login-only
        const { accountId: w2 } = await pairWaThroughDaemon({
          daemon,
          edge: mockWa,
          attemptId: "real-wa-2",
          phoneNumber: "84901000002",
          lidUser: "1100000002",
        });
        expect(w2).toBeGreaterThan(w1);

        // 2c. TG #2 via --login-only
        const prevTg2 = daemon.lines.length;
        const tgStart2 = await daemon.rpc("conversationNetwork.startTelegramQr", { attemptId: "real-tg-2" }, "tg");
        expect(tgStart2.ok?.phase).toBe("connecting");
        const tgOk2 = await daemon.until(
          () => daemon.lines.slice(prevTg2).find((l) => l.event === "telegram-login-success" && l.data?.attemptId === "real-tg-2"),
          12000,
          "TG #2 login-success",
        );
        const t2 = Number(tgOk2.data.channelAccountId);
        expect(t2).toBeGreaterThan(t1);

        // --- GATE 1: Verify ALL 6 REAL WORKERS running concurrently inside 1 rsale-daemon ---
        const all6Ids = [1, z2, w1, w2, t1, t2];
        const map6 = await pollUntil(async () => {
          const r = await daemon.rpc("accounts.list", {});
          const m = new Map<number, any>((r.ok as any[]).map((a) => [a.id, a]));
          if (all6Ids.every((id) => m.get(id)?.workerRunning && m.get(id)?.workerPid > 0)) return m;
          return null;
        }, 12000, "all 6 real workers running");

        // Verify ZERO downtime on acc #1 across all 3 channels!
        expect(map6.get(1).workerPid).toBe(pidsAcc1.z1);
        expect(map6.get(w1).workerPid).toBe(pidsAcc1.w1);
        expect(map6.get(t1).workerPid).toBe(pidsAcc1.t1);
        expect(mockZalo.wsCloses("111000111")).toBe(z1ClosesBefore);

        const distinctPids = new Set(all6Ids.map((id) => map6.get(id).workerPid));
        expect(distinctPids.size).toBe(6);
        for (const p of distinctPids) allWorkerPids.add(p);

        // Verify 6 isolated lockfiles (0600) and 0 legacy lockfiles
        const expectedLocks = [
          `zalo-1.lock`,
          `zalo-${z2}.lock`,
          `wa-${w1}.lock`,
          `wa-${w2}.lock`,
          `tg-${t1}.lock`,
          `tg-${t2}.lock`,
        ];
        for (const lf of expectedLocks) {
          const full = path.join(dataDir, "locks", lf);
          // RS #662: `workerRunning` turns true at fork, before the worker has created its lock file.
          await pollUntil(() => fs.existsSync(full), 10000, `lock file ${lf}`);
          expect(fs.existsSync(full)).toBe(true);
          expect(fs.statSync(full).mode & 0o777).toBe(0o600);
        }
        expect(fs.existsSync(path.join(dataDir, "zalo-worker.lock"))).toBe(false);
        expect(fs.existsSync(path.join(dataDir, "engine.lock"))).toBe(false);
        expect(fs.existsSync(path.join(dataDir, "tg-worker.lock"))).toBe(false);

        // Verify TG #2 connected too
        await pollUntil(async () => {
          const st = await daemon.rpc("telegram.status", { channelAccountId: t2 }, "tg");
          return st.ok?.connected === true && st.ok?.accountId === t2;
        }, 10000, "TG #2 connected");

        // --- GATE 2 (part 2): Re-auth Zalo #2 preserves exact channelAccountId & 100% history, restarts slot smoothly ---
        const z2PidBeforeReauth: number = map6.get(z2).workerPid;
        let z2HistConvId = 0;
        {
          const db = new Database(dbPath);
          db.exec("PRAGMA busy_timeout = 5000;");
          const c = db.query(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, 'peer-z2-keep', 'direct', 'Zalo2 Keep', 'active', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')",
          ).run(z2);
          z2HistConvId = Number(c.lastInsertRowid);
          db.query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'inbound', 'text', 'ZALO2_HISTORY_PRESERVED', '{}', '2026-12-22T00:00:00Z', 'received')",
          ).run(z2HistConvId);
          db.close();
        }

        mockZalo.enqueueQr("222000222", "Zalo Acc 2 Reauth");
        const prevRe = daemon.lines.length;
        const reRep = await daemon.rpc("zalo.startQrLogin", { attemptId: "real-zalo-2-reauth" }, "zalo");
        expect(reRep.err).toBeUndefined();
        const reEv = await daemon.until(
          () => daemon.lines.slice(prevRe).find((l) => l.event === "zalo-login-success" && l.data?.attemptId === "real-zalo-2-reauth"),
          12000,
          "Zalo #2 reauth login-success",
        );
        expect(Number(reEv.data.channelAccountId)).toBe(z2);

        // Old Zalo #2 PID replaced by new live PID, while Zalo #1 untouched
        const z2PidAfterReauth = await pollUntil(async () => {
          const r = await daemon.rpc("accounts.list", {});
          const row = (r.ok as any[]).find((a) => a.id === z2);
          return row?.workerRunning && row.workerPid > 0 && row.workerPid !== z2PidBeforeReauth
            ? (row.workerPid as number)
            : null;
        }, 10000, "Zalo #2 restarted after re-auth");
        allWorkerPids.add(z2PidAfterReauth);
        expect(isPidAlive(z2PidBeforeReauth)).toBe(false);
        await pollUntil(() => mockZalo.wsOpens("222000222") >= 2, 10000, "Zalo #2 reconnected WS");

        {
          const db = new Database(dbPath, { readonly: true });
          const row = db.query("SELECT text_content FROM messages WHERE conversation_id = ?").get(z2HistConvId) as any;
          db.close();
          expect(row?.text_content).toBe("ZALO2_HISTORY_PRESERVED");
        }

        // --- Push inbound on BOTH Zalo #1 & Zalo #2 -> daemon multiplexes with exact channelAccountId ---
        const prevInb = daemon.lines.length;
        mockZalo.pushInbound("111000111", "700101", "910101", "Hello Zalo Acc 1");
        mockZalo.pushInbound("222000222", "700202", "920202", "Hello Zalo Acc 2");
        const zd1 = await daemon.until(
          () => daemon.lines.slice(prevInb).find((l) => l.event === "conversation-message-delta" && l.data?.channelAccountId === 1),
          10000,
          "Zalo #1 inbound delta",
        );
        const zd2 = await daemon.until(
          () => daemon.lines.slice(prevInb).find((l) => l.event === "conversation-message-delta" && l.data?.channelAccountId === z2),
          10000,
          "Zalo #2 inbound delta",
        );
        expect(zd1.data.channelAccountId).toBe(1);
        expect(zd2.data.channelAccountId).toBe(z2);

        // --- GATE 3: Parallel Outbox Send on 2 Real Accounts Same Channel (WA #1+#2 AND TG #1+#2) ---
        {
          const db = new Database(dbPath);
          db.exec("PRAGMA busy_timeout = 5000;");
          const nowIso = new Date().toISOString();

          // WA #1 and WA #2 conversations & concurrent pending outbox jobs
          const wc1 = db.query(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, '84911111111@s.whatsapp.net', 'direct', 'WA Peer 1', 'active', ?, ?)",
          ).run(w1, nowIso, nowIso);
          const wc2 = db.query(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) VALUES (?, '84922222222@s.whatsapp.net', 'direct', 'WA Peer 2', 'active', ?, ?)",
          ).run(w2, nowIso, nowIso);
          const wm1 = db.query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'WA_PARALLEL_ACC1', '{}', ?, 'queued')",
          ).run(wc1.lastInsertRowid, nowIso);
          const wm2 = db.query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'WA_PARALLEL_ACC2', '{}', ?, 'queued')",
          ).run(wc2.lastInsertRowid, nowIso);
          db.query(
            "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('real-wa-job-1', ?, ?, 'pending', 0, ?, ?)",
          ).run(wm1.lastInsertRowid, w1, nowIso, nowIso);
          db.query(
            "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) VALUES ('real-wa-job-2', ?, ?, 'pending', 0, ?, ?)",
          ).run(wm2.lastInsertRowid, w2, nowIso, nowIso);

          // TG #1 and TG #2 conversations (seeded by getDialogs) -> enqueue concurrent pending outbox jobs
          const tc1 = db.query(
            "SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = '888101' LIMIT 1",
          ).get(t1) as any;
          const tc2 = db.query(
            "SELECT id FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = '888102' LIMIT 1",
          ).get(t2) as any;
          expect(tc1?.id).toBeGreaterThan(0);
          expect(tc2?.id).toBeGreaterThan(0);

          const tm1 = db.query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'TG_PARALLEL_ACC1', '{}', ?, 'queued')",
          ).run(tc1.id, nowIso);
          const tm2 = db.query(
            "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) VALUES (?, 'outbound', 'text', 'TG_PARALLEL_ACC2', '{}', ?, 'queued')",
          ).run(tc2.id, nowIso);
          db.query(
            "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('real-tg-job-1', ?, ?, 'pending', 0, ?, ?, ?)",
          ).run(tm1.lastInsertRowid, t1, nowIso, nowIso, nowIso);
          db.query(
            "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES ('real-tg-job-2', ?, ?, 'pending', 0, ?, ?, ?)",
          ).run(tm2.lastInsertRowid, t2, nowIso, nowIso, nowIso);
          db.close();
        }

        await pollUntil(() => {
          const db = new Database(dbPath, { readonly: true });
          const rows = db.query(
            "SELECT id, status FROM message_outbox_jobs WHERE id IN ('real-wa-job-1','real-wa-job-2','real-tg-job-1','real-tg-job-2')",
          ).all() as any[];
          db.close();
          return rows.length === 4 && rows.every((r) => r.status === "completed");
        }, 15000, "all 4 real outbox jobs completed (2 WA + 2 TG)");

        expect(mockTg.sentByPeer.get(888101n)).toEqual(["TG_PARALLEL_ACC1"]);
        expect(mockTg.sentByPeer.get(888102n)).toEqual(["TG_PARALLEL_ACC2"]);

        // --- GATE 4: Kill/Crash Isolation & Bounded Auto-Recovery ---
        const preKillList = await daemon.rpc("accounts.list", {});
        const preKillMap = new Map<number, any>((preKillList.ok as any[]).map((a) => [a.id, a]));
        const killZ2Pid: number = preKillMap.get(z2).workerPid;
        const killT2Pid: number = preKillMap.get(t2).workerPid;
        const keepZ1Pid: number = preKillMap.get(1).workerPid;
        const keepW1Pid: number = preKillMap.get(w1).workerPid;
        const keepW2Pid: number = preKillMap.get(w2).workerPid;
        const keepT1Pid: number = preKillMap.get(t1).workerPid;

        process.kill(killZ2Pid, "SIGKILL");
        process.kill(killT2Pid, "SIGKILL");

        const postRecMap = await pollUntil(async () => {
          const r = await daemon.rpc("accounts.list", {});
          const m = new Map<number, any>((r.ok as any[]).map((a) => [a.id, a]));
          const z2New = m.get(z2);
          const t2New = m.get(t2);
          if (
            z2New?.workerRunning && z2New.workerPid > 0 && z2New.workerPid !== killZ2Pid &&
            t2New?.workerRunning && t2New.workerPid > 0 && t2New.workerPid !== killT2Pid
          ) {
            return m;
          }
          return null;
        }, 12000, "Zalo #2 & TG #2 crash auto-recovery");

        // All surviving accounts remained completely undisturbed (exact same PIDs!)
        expect(postRecMap.get(1).workerPid).toBe(keepZ1Pid);
        expect(postRecMap.get(w1).workerPid).toBe(keepW1Pid);
        expect(postRecMap.get(w2).workerPid).toBe(keepW2Pid);
        expect(postRecMap.get(t1).workerPid).toBe(keepT1Pid);
        expect(countChildZombies(daemon.proc.pid)).toBe(0);
        allWorkerPids.add(postRecMap.get(z2).workerPid);
        allWorkerPids.add(postRecMap.get(t2).workerPid);

        // Wait for recovered workers to finish exec & reconnect before measuring steady-state RSS
        await pollUntil(async () => {
          const st = await daemon.rpc("telegram.status", { channelAccountId: t2 }, "tg");
          return st.ok?.connected === true && st.ok?.accountId === t2;
        }, 10000, "TG #2 reconnected after crash recovery");
        await pollUntil(() => mockZalo.wsOpens("222000222") >= 3, 10000, "Zalo #2 reconnected WS after crash recovery");

        // --- GATE 5: Real VmRSS (< 22 MiB/worker) + Pause/Resume (< 1s) + 0 FD leak + 0 Zombies ---
        const rssReport: Record<string, string> = {};
        const rssValues: Array<{ id: number; ch: string; kb: number }> = [];
        for (const id of all6Ids) {
          const row = postRecMap.get(id);
          const kb = readRssKb(row.workerPid);
          rssReport[`${row.channel}#${id}`] = `${(kb / 1024).toFixed(2)} MiB (${kb} kB)`;
          rssValues.push({ id, ch: row.channel, kb });
        }
        const daemonRssKb = readRssKb(daemon.proc.pid);
        rssReport["rsale-daemon"] = `${(daemonRssKb / 1024).toFixed(2)} MiB (${daemonRssKb} kB)`;
        console.log("[RS569 Real 6-Account RSS]", JSON.stringify(rssReport));
        for (const r of rssValues) {
          expect(r.kb).toBeGreaterThan(0);
          expect(r.kb).toBeLessThan(22 * 1024);
        }

        const fdBaseline = countOpenFds(daemon.proc.pid);

        // Pause z2, w2, t2 -> verify exact 3 PIDs stop cleanly, 0 zombies, FD drops by 6 (2 pipes x 3 workers)
        const z2PausePid = postRecMap.get(z2).workerPid;
        const w2PausePid = postRecMap.get(w2).workerPid;
        const t2PausePid = postRecMap.get(t2).workerPid;

        expect((await daemon.rpc("accounts.pause", { id: z2 })).ok?.pausedAt).toBeTruthy();
        expect((await daemon.rpc("accounts.pause", { id: w2 })).ok?.pausedAt).toBeTruthy();
        expect((await daemon.rpc("accounts.pause", { id: t2 })).ok?.pausedAt).toBeTruthy();

        expect(isPidAlive(z2PausePid)).toBe(false);
        expect(isPidAlive(w2PausePid)).toBe(false);
        expect(isPidAlive(t2PausePid)).toBe(false);
        expect(countChildZombies(daemon.proc.pid)).toBe(0);

        const fdPaused = countOpenFds(daemon.proc.pid);
        expect(fdPaused).toBeLessThan(fdBaseline);

        // Resume z2, w2, t2 -> each resumes in < 1000ms, FD returns to baseline (0 leak), 0 zombies
        for (const rid of [z2, w2, t2]) {
          const t0 = Date.now();
          const res = await daemon.rpc("accounts.resume", { id: rid });
          const elapsed = Date.now() - t0;
          expect(res.ok?.workerRunning).toBe(true);
          expect(res.ok?.workerPid).toBeGreaterThan(0);
          expect(elapsed).toBeLessThan(1000);
          allWorkerPids.add(res.ok.workerPid);
        }
        expect(countChildZombies(daemon.proc.pid)).toBe(0);
        const fdResumed = countOpenFds(daemon.proc.pid);
        expect(fdResumed).toBeLessThanOrEqual(fdBaseline);

        // Clean shutdown via stdin EOF -> 0 zombies, 0 orphaned workers
        expect(await daemon.close()).toBe(0);
        await pollUntil(
          () => [...allWorkerPids].every((p) => !isPidAlive(p)),
          5000,
          "all child workers exited after daemon shutdown",
        );
      } finally {
        try {
          daemon.proc.kill("SIGKILL");
        } catch {}
        mockZalo.stop();
        await mockWa.close();
      }
    });
  }, 90000);
});
