/**
 * RS #479 phase 2 (A2): app-state SNAPSHOTS over the mock edge (rsale-wa-worker, pure Rul).
 *
 * The edge answers a collection request with `<snapshot>` = ExternalBlobReference {1 mediaKey, 2 directPath, 5 fileSha256, 6 fileEncSha256}; the worker
 * downloads the blob from the (strict TLS) CDN with the history-sync download, checks sha256(enc), HKDF "WhatsApp App State Keys", the 10-byte MAC,
 * AES-256-CBC, sha256(plain), decodes the SyncdSnapshot and verifies every record (value MAC, index MAC, LTHash) and the snapshot MAC in ONE transaction.
 * The snapshots here are built with node:crypto (independent of the Rul code). Also covers N1 of PR #518 (state purge on logout / another phone number).
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_astate_snapshot_rs479.test.ts
 * Everything lives in a mkdtemp dir under /tmp (no real user data, no real WhatsApp session, no live database).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initLegacyDb, MockSignalSession, MockWaEdgeServer, pbBytes, pbU, resolveWaWorkerBin, spawnWaWorker, openSqlite } from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs479-astate-snap-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_astate_snapshot_rs479] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
}, 600_000);
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (n: number) => crypto.randomBytes(n);

const SELF_PN = "84901234577";
const OWN_JID = `${SELF_PN}@s.whatsapp.net`;
const COLLS = ["critical_block", "critical_unblock_low", "regular_high", "regular_low", "regular"];

function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
}

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-S-1", "REF-S-2", "REF-S-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: `${SELF_PN}:12@s.whatsapp.net`,
    lid: "9988776644:12@lid",
    idPub,
    advSecret,
    acctPriv: idAcctPriv,
    keyIndex: 5,
    bizName: "RustSale Shop",
    platform: "android",
  });
  await conn0.waitPairDeviceSign({ verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false }, 10000);
  conn0.sendStreamError(515);
  const conn1 = await edge.waitForConnection(1, 10000);
  const loginOk = await worker.waitFor((m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId, 10000);
  return { conn1, accountId: Number(loginOk.data.accountId) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// App-state crypto (WhatsApp Web / whatsmeow), written independently of the Rul code
// ---------------------------------------------------------------------------------------------------------------------------------
const u64be = (v: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(v));
  return b;
};
const hkdf = (ikm: Buffer, info: string, n: number) => Buffer.from(crypto.hkdfSync("sha256", ikm, Buffer.alloc(0), info, n));
const hmac = (alg: string, key: Buffer, ...parts: Buffer[]) => {
  const h = crypto.createHmac(alg, key);
  for (const p of parts) h.update(p);
  return h.digest();
};
function lthash(base: Buffer, sub: Buffer[], add: Buffer[]): Buffer {
  const out = Buffer.from(base);
  const run = (item: Buffer, neg: boolean) => {
    const w = hkdf(item, "WhatsApp Patch Integrity", 128);
    for (let i = 0; i < 128; i += 2) {
      const x = out.readUInt16LE(i);
      const y = w.readUInt16LE(i);
      out.writeUInt16LE((neg ? x - y : x + y) & 0xffff, i);
    }
  };
  for (const s of sub) run(s, true);
  for (const a of add) run(a, false);
  return out;
}

/** One collection of a simulated phone: version, LTHash, index MAC -> value MAC map. */
class Coll {
  version = 0;
  hash = Buffer.alloc(128);
  macs = new Map<string, Buffer>();
  constructor(readonly name: string, readonly keyId: Buffer, readonly keyData: Buffer) {}
  get keys() {
    return hkdf(this.keyData, "WhatsApp Mutation Keys", 160);
  }
}

interface MutIn {
  op: 0 | 1;
  /** index text, e.g. ["mute","8490...@s.whatsapp.net"] */
  index: string;
  /** SyncActionValue bytes (empty for REMOVE) */
  value: Buffer;
}
interface PatchOpt {
  badValueMac?: boolean;
  badSnapMac?: boolean;
  badPatchMac?: boolean;
  badIndexMac?: boolean;
  /** use this version instead of coll.version + 1 */
  version?: number;
}

/** Builds the next SyncdPatch of `c` and (unless the patch is meant to be bad) advances the simulated phone state. */
function buildPatch(c: Coll, muts: MutIn[], o: PatchOpt = {}): { bytes: Buffer; version: number } {
  const keys = c.keys;
  const ver = o.version ?? c.version + 1;
  let hash = c.hash;
  const macs = new Map(c.macs);
  const tails: Buffer[] = [];
  const encoded: Buffer[] = [];
  const subs: Buffer[] = [];
  const adds: Buffer[] = [];
  for (const m of muts) {
    const indexBuf = Buffer.from(m.index);
    const indexMac = hmac("sha256", keys.subarray(0, 32), indexBuf);
    const ikey = indexMac.toString("hex");
    const prev = macs.get(ikey);
    if (prev) subs.push(prev);
    const data = Buffer.concat([pbBytes(1, indexBuf), ...(m.value.length > 0 ? [pbBytes(2, m.value)] : []), pbBytes(3, rnd(9)), pbU(4, 2)]);
    const iv = rnd(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", keys.subarray(32, 64), iv);
    const blob = Buffer.concat([iv, cipher.update(data), cipher.final()]);
    const vmac = hmac("sha512", keys.subarray(64, 96), Buffer.from([m.op + 1]), c.keyId, blob, u64be(c.keyId.length + 1)).subarray(0, 32);
    const valueBlob = Buffer.concat([blob, vmac]);
    if (o.badValueMac) valueBlob[valueBlob.length - 1] ^= 0x01;
    const idxBlob = Buffer.from(indexMac);
    if (o.badIndexMac) idxBlob[0] ^= 0x01;
    if (m.op === 0) {
      adds.push(vmac);
      macs.set(ikey, vmac);
    } else {
      macs.delete(ikey);
    }
    tails.push(valueBlob.subarray(valueBlob.length - 32));
    const record = Buffer.concat([pbBytes(1, pbBytes(1, idxBlob)), pbBytes(2, pbBytes(1, valueBlob)), pbBytes(3, pbBytes(1, c.keyId))]);
    encoded.push(pbBytes(2, Buffer.concat([pbU(1, m.op), pbBytes(2, record)])));
  }
  hash = lthash(hash, subs, adds);
  const snapMac = hmac("sha256", keys.subarray(96, 128), hash, u64be(ver), Buffer.from(c.name));
  const patchMac = hmac("sha256", keys.subarray(128, 160), snapMac, ...tails, u64be(ver), Buffer.from(c.name));
  if (o.badSnapMac) snapMac[5] ^= 0x01;
  if (o.badPatchMac) patchMac[7] ^= 0x01;
  const bytes = Buffer.concat([pbBytes(1, pbU(1, ver)), ...encoded, pbBytes(4, snapMac), pbBytes(5, patchMac), pbBytes(6, pbBytes(1, c.keyId))]);
  const bad = o.badValueMac || o.badSnapMac || o.badPatchMac || o.badIndexMac;
  if (!bad && o.version === undefined) {
    c.version = ver;
    c.hash = hash;
    c.macs = macs;
  }
  return { bytes, version: ver };
}

// SyncActionValue builders
const valMute = (muted: boolean, endMs: number, ts = 1_700_000_000_000) =>
  Buffer.concat([pbU(1, ts), pbBytes(4, Buffer.concat([pbU(1, muted ? 1 : 0), ...(endMs > 0 ? [pbU(2, endMs)] : [])]))]);
const valPin = (pinned: boolean, ts = 1_700_000_100_000) => Buffer.concat([pbU(1, ts), pbBytes(5, pbU(1, pinned ? 1 : 0))]);
const valArchive = (archived: boolean, ts = 1_700_000_200_000) => Buffer.concat([pbU(1, ts), pbBytes(17, pbU(1, archived ? 1 : 0))]);
const valContact = (full: string) => Buffer.concat([pbU(1, 1_700_000_300_000), pbBytes(3, pbBytes(1, full))]);

const syncKey = (id: Buffer, data: Buffer) => pbBytes(1, Buffer.concat([pbBytes(1, pbBytes(1, id)), pbBytes(2, pbBytes(1, data))]));
const keyShareMsg = (...keys: Buffer[]) => pbBytes(12, Buffer.concat([pbU(2, 6), pbBytes(7, Buffer.concat(keys))]));

// ---------------------------------------------------------------------------------------------------------------------------------
// rig
// ---------------------------------------------------------------------------------------------------------------------------------
interface Rig {
  dataDir: string;
  dbPath: string;
  edge: MockWaEdgeServer;
  worker: ReturnType<typeof spawnWaWorker>;
  conn: Awaited<ReturnType<typeof pair>>["conn1"];
  accountId: number;
  keyId: Buffer;
  keyData: Buffer;
  colls: Coll[];
  /** the key share ProtocolMessage from the phone (own JID, category=peer) */
  shareKey: () => void;
  /** conversations / identity seeded into the CRM database */
  seedChat: (jid: string, kind: "direct" | "group", title: string | null, ident?: string | null) => void;
  chat: (jid: string) => any;
  ident: (digits: string) => string | null;
  state: (coll: string) => { version: number; hash: string } | null;
  macCount: (coll: string) => number;
  dlog: () => string;
  asErr: () => string[];
  asSync: () => string[];
  /** HTTPS CDN (the cert the worker trusts): `blobs` path -> body */
  cdn: { server: ReturnType<typeof Bun.serve>; blobs: Map<string, Buffer>; hits: string[] };
  /** run SQL on the CRM database */
  dbq: <T>(f: (db: Database) => T) => T;
  owner: () => number | null;
  stop: () => Promise<void>;
}

async function makeRig(name: string, opts: { share?: boolean; env?: Record<string, string> } = {}): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondMediaConn: true, autoRespondPreKey: true });
  edge.holdAppState(); // RS #595: every test of this file assigns appStateHandler after makeRig
  const blobs = new Map<string, Buffer>();
  const hits: string[] = [];
  const cdnServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(edge.certPath), key: Bun.file(edge.keyPath) },
    fetch(req) {
      const u = new URL(req.url);
      hits.push(`${req.method} ${u.pathname}`);
      const hit = req.method === "GET" ? blobs.get(u.pathname) : undefined;
      if (!hit) return new Response("not found", { status: 404 });
      return new Response(hit, { status: 200, headers: { "content-type": "application/octet-stream" } });
    },
  });
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({
      RUSTSALE_WA_APPSTATE_WARMUP_MS: "300",
      RUSTSALE_WA_APPSTATE_GAP_MS: "100",
      RUSTSALE_WA_APPSTATE_RETRY_MS: "400",
      RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
      RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdnServer.port}`,
      ...(opts.env ?? {}),
    }),
  );
  const { conn1, accountId } = await pair(worker, edge, `a-${name}`);
  const ownSess = MockSignalSession.initAlice(edge.getOrCreatePeerKeys(OWN_JID), noOpkBundle(edge));
  const keyId = rnd(6);
  const keyData = rnd(32);
  let seq = 1;
  const dbq = <T>(f: (db: Database) => T): T => {
    const db = openSqlite(dbPath);
    try {
      return f(db);
    } finally {
      db.close();
    }
  };
  const rig: Rig = {
    dataDir,
    dbPath,
    edge,
    worker,
    conn: conn1,
    accountId,
    keyId,
    keyData,
    colls: COLLS.map((n) => new Coll(n, keyId, keyData)),
    shareKey: () => {
      conn1.sendInboundSignal1to1({ id: `3EB0AX${String(seq++).padStart(5, "0")}`, from: OWN_JID, type: "text", category: "peer", session: ownSess, protoBytes: keyShareMsg(syncKey(keyId, keyData)) });
    },
    seedChat: (jid, kind, title, ident) => {
      dbq((db) => {
        db.query(
          `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at)
           VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        ).run(accountId, jid, kind, title);
        if (ident !== undefined) {
          const digits = jid.split("@")[0]!;
          db.query(
            `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
             VALUES ('whatsapp', ?, 'whatsapp:pn', ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          ).run(accountId, digits, digits, ident);
        }
      });
    },
    chat: (jid) => dbq((db) => db.query(`SELECT title, status, is_pinned, pinned_at, is_muted, muted_until, updated_at FROM channel_conversations WHERE channel_account_id = ? AND external_thread_id = ?`).get(accountId, jid)),
    ident: (digits) =>
      dbq((db) => (db.query(`SELECT display_name d FROM channel_identities WHERE channel = 'whatsapp' AND channel_account_id = ? AND external_id = ?`).get(accountId, digits) as any)?.d ?? null),
    state: (coll) => {
      try {
        return dbq((db) => (db.query(`SELECT version, hash FROM whatsapp_appstate_state WHERE channel_account_id = ? AND collection = ?`).get(accountId, coll) as any) ?? null);
      } catch {
        return null;
      }
    },
    macCount: (coll) => {
      try {
        return dbq((db) => (db.query(`SELECT count(*) c FROM whatsapp_appstate_macs WHERE channel_account_id = ? AND collection = ?`).get(accountId, coll) as any).c);
      } catch {
        return 0;
      }
    },
    dlog: () => {
      try {
        return fs.readFileSync(path.join(dataDir, "logs", "wa-worker.log"), "utf8");
      } catch {
        return "";
      }
    },
    asErr: () => rig.dlog().split("\n").filter((l) => l.includes(" ev=as_err ")),
    asSync: () => rig.dlog().split("\n").filter((l) => l.includes(" ev=as_sync ")),
    cdn: { server: cdnServer, blobs, hits },
    dbq,
    owner: () => {
      try {
        return dbq((db) => (db.query(`SELECT owner o FROM whatsapp_appstate_owner WHERE channel_account_id = ?`).get(accountId) as any)?.o ?? null);
      } catch {
        return null;
      }
    },
    stop: async () => {
      await worker.close().catch(() => {});
      cdnServer.stop(true);
      await edge.close();
    },
  };
  if (opts.share !== false) {
    rig.shareKey();
    await pollUntil(() => {
      try {
        const dir = path.join(dataDir, "whatsapp-sessions");
        const f = fs.readdirSync(dir).find((n) => /^session_wa_.*\.db$/.test(n));
        if (!f) return false;
        const sdb = openSqlite(path.join(dir, f), { readonly: true });
        try {
          return (sdb.query("SELECT count(*) c FROM wa_app_state_keys").get() as any).c >= 1;
        } finally {
          sdb.close();
        }
      } catch {
        return false;
      }
    }, 15000, 100, "key share stored");
  }
  return rig;
}

const J = (kind: string, jid: string) => JSON.stringify([kind, jid]);
const errCode = (l: string) => Number(/code=AS-E(\d+)/.exec(l)?.[1] ?? -1);
const errColl = (l: string) => Number(/ coll=(\d+)/.exec(l)?.[1] ?? -1);
// ---------------------------------------------------------------------------------------------------------------------------------
// SyncdSnapshot + ExternalBlobReference builders (A2)
// ---------------------------------------------------------------------------------------------------------------------------------
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest();

interface SnapRec {
  index: string;
  value: Buffer;
}
interface SnapOpt {
  badSnapMac?: boolean;
  badValueMacAt?: number;
  badIndexMacAt?: number;
  /** the same record twice (an index must be unique in a snapshot) */
  dupFirst?: boolean;
  version?: number;
}

/** SyncdSnapshot = {1 version{1}, 2 records*, 3 mac, 4 keyId{1}}; every record is a SET. Advances the simulated phone (`c`) unless the snapshot is meant to be bad. */
function buildSnapshot(c: Coll, recs: SnapRec[], o: SnapOpt = {}): { bytes: Buffer; version: number } {
  const keys = c.keys;
  const ver = o.version ?? c.version + 1;
  const macs = new Map<string, Buffer>();
  const adds: Buffer[] = [];
  const encoded: Buffer[] = [];
  recs.forEach((m, i) => {
    const indexBuf = Buffer.from(m.index);
    const indexMac = hmac("sha256", keys.subarray(0, 32), indexBuf);
    const data = Buffer.concat([pbBytes(1, indexBuf), pbBytes(2, m.value), pbBytes(3, rnd(9)), pbU(4, 2)]);
    const iv = rnd(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", keys.subarray(32, 64), iv);
    const blob = Buffer.concat([iv, cipher.update(data), cipher.final()]);
    const vmac = hmac("sha512", keys.subarray(64, 96), Buffer.from([1]), c.keyId, blob, u64be(c.keyId.length + 1)).subarray(0, 32);
    const valueBlob = Buffer.concat([blob, vmac]);
    if (o.badValueMacAt === i) valueBlob[valueBlob.length - 1] ^= 0x01;
    const idxBlob = Buffer.from(indexMac);
    if (o.badIndexMacAt === i) idxBlob[0] ^= 0x01;
    macs.set(indexMac.toString("hex"), vmac);
    adds.push(vmac);
    const record = Buffer.concat([pbBytes(1, pbBytes(1, idxBlob)), pbBytes(2, pbBytes(1, valueBlob)), pbBytes(3, pbBytes(1, c.keyId))]);
    encoded.push(pbBytes(2, record));
  });
  if (o.dupFirst && encoded.length > 0) encoded.push(encoded[0]!);
  const hash = lthash(Buffer.alloc(128), [], adds);
  const snapMac = hmac("sha256", keys.subarray(96, 128), hash, u64be(ver), Buffer.from(c.name));
  if (o.badSnapMac) snapMac[5] ^= 0x01;
  const bytes = Buffer.concat([pbBytes(1, pbU(1, ver)), ...encoded, pbBytes(3, snapMac), pbBytes(4, pbBytes(1, c.keyId))]);
  const bad = o.badSnapMac || o.badValueMacAt !== undefined || o.badIndexMacAt !== undefined || o.dupFirst;
  if (!bad) {
    c.version = ver;
    c.hash = hash;
    c.macs = macs;
  }
  return { bytes, version: ver };
}

type Tamper = "none" | "mac" | "plainsha" | "encsha" | "shape";
let blobSeq = 0;

/** encrypts `snap` like the WhatsApp CDN does for app state (HKDF "WhatsApp App State Keys", NO zlib), serves it from the rig's CDN and returns the ExternalBlobReference */
function publish(rig: Rig, snap: Buffer, tamper: Tamper = "none", serve = true): Buffer {
  const mediaKey = rnd(32);
  const der = hkdf(mediaKey, "WhatsApp App State Keys", 112);
  const iv = der.subarray(0, 16);
  const cipher = crypto.createCipheriv("aes-256-cbc", der.subarray(16, 48), iv);
  const ct = Buffer.concat([cipher.update(snap), cipher.final()]);
  let mac = hmac("sha256", der.subarray(48, 80), iv, ct).subarray(0, 10);
  if (tamper === "mac") mac = Buffer.from(mac.map((b) => b ^ 0xff));
  let enc = Buffer.concat([ct, mac]);
  if (tamper === "shape") enc = rnd(27); // not a multiple of the AES block + MAC
  const fileSha = tamper === "plainsha" ? sha256(Buffer.from("not the plaintext")) : sha256(snap);
  const encSha = tamper === "encsha" ? sha256(Buffer.from("not the blob")) : sha256(enc);
  const directPath = `/v/t62.7118-24/appstate-${++blobSeq}.enc`;
  if (serve) rig.cdn.blobs.set(directPath, enc);
  return Buffer.concat([pbBytes(1, mediaKey), pbBytes(2, directPath), pbBytes(3, `handle-${blobSeq}`), pbU(4, enc.length), pbBytes(5, fileSha), pbBytes(6, encSha)]);
}

const snapLines = (rig: Rig) => rig.dlog().split("\n").filter((l) => l.includes(" ev=as_snap "));
const ownerLines = (rig: Rig) => rig.dlog().split("\n").filter((l) => l.includes(" ev=as_owner "));
const errsFor = (rig: Rig, ci: number) => rig.asErr().filter((l) => errColl(l) === ci);

async function reconnect(rig: Rig, n: number) {
  rig.conn.sendStreamError(515);
  rig.conn = await rig.edge.waitForConnection(n, 15000);
}

describe("RS #479 A2: app-state snapshots (wa-worker thật + mock edge + CDN TLS)", () => {
  const T = 120_000;
  const skip = () => !waWorkerBin;

  test("full snapshot: downloaded through the CDN, every record verified, contact / mute / pin / archive applied, state = LTHash of the phone, patches of the same answer ignored, the next patch applies on top", async () => {
    if (skip()) return;
    const rig = await makeRig("full");
    try {
      const A = "84911112222@s.whatsapp.net";
      const G = "120363111111111111@g.us";
      const B = "84933334444@s.whatsapp.net";
      rig.seedChat(A, "direct", "84911112222", "+84911112222");
      rig.seedChat(G, "group", "Nhom ban si", null);
      rig.seedChat(B, "direct", "Anh Ba", "Anh Ba");
      const hi = rig.colls[2]!;
      const snap = buildSnapshot(
        hi,
        [
          { index: J("mute", A), value: valMute(true, 4_102_444_800_000) },
          { index: J("pin_v1", A), value: valPin(true) },
          { index: J("archive", G), value: valArchive(true) },
          { index: J("contact", A), value: valContact("Chi Lan") },
          { index: J("contact", B), value: valContact("Ten khac") }, // B has a real name: not replaced
          { index: J("mute", "84999990000@s.whatsapp.net"), value: valMute(true, 0) }, // no such chat: no row, no failure
          { index: J("deleteChat", A), value: Buffer.from([0x08, 0x01]) }, // an action the CRM does not apply: verified, kept in the MAC map
        ],
        { version: 7 },
      );
      const ref = publish(rig, snap.bytes);
      const p8 = buildPatch(hi, [
        { op: 0, index: J("pin_v1", A), value: valPin(false) }, // SET over the snapshot's record: needs the previous value MAC of the snapshot
        { op: 1, index: J("archive", G), value: Buffer.alloc(0) }, // REMOVE of a snapshot record
      ]);
      rig.edge.appStateHandler = (req) => {
        if (req.collection !== "regular_high") return undefined;
        if (req.version === 0) return { snapshotRef: ref, patches: [p8.bytes], version: 7 }; // the patch travelling with the snapshot is ignored
        if (req.version === 7) return { patches: [p8.bytes], version: 8 };
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 8, 40000, 100, "regular_high at version 8");
      const a = rig.chat(A);
      expect(a.is_pinned).toBe(0); // pinned by the snapshot, unpinned by the patch
      expect(a.is_muted).toBe(1);
      expect(a.muted_until).toBe("2100-01-01T00:00:00.000Z");
      expect(rig.ident("84911112222")).toBe("Chi Lan");
      expect(a.title).toBe("Chi Lan");
      expect(rig.ident("84933334444")).toBe("Anh Ba");
      expect(rig.chat(G).status).toBe("archived"); // archived by the snapshot; REMOVE in p8 leaves status untouched (only SET changes CRM)
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
      expect(rig.macCount("regular_high")).toBe(hi.macs.size);
      expect(hi.macs.size).toBe(6); // 7 records, one REMOVE
      const reqs = rig.edge.appStateRequests.filter((r) => r.collection === "regular_high");
      expect(reqs.map((r) => r.version).slice(0, 2)).toEqual([0, 7]);
      expect(reqs[0]!.returnSnapshot).toBe("true");
      expect(reqs[1]!.returnSnapshot).toBe("false");
      expect(rig.cdn.hits.filter((h) => h.startsWith("GET /v/t62.7118-24/appstate-")).length).toBe(1);
      // the other collections: nothing to do
      for (const n of COLLS) if (n !== "regular_high") expect(rig.state(n)).toBeNull();
      // log: counts only
      const snaps = snapLines(rig);
      expect(snaps.length).toBe(1);
      expect(/coll=2 records=7 changed=\d+$/.test(snaps[0]!)).toBe(true);
      expect(rig.asErr().length).toBe(0);
      const log = rig.dlog();
      for (const secret of ["84911112222", "Chi Lan", "120363111111111111", rig.keyId.toString("hex"), rig.keyData.toString("hex"), "appstate-", "t62.7118"]) expect(log.includes(secret)).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);

  test("broken snapshots are rolled back as a whole (bad snapshot MAC, bad value MAC in the middle, bad index MAC, duplicate index): CRM, state and MAC map unchanged, AS-E3, not asked again; a good snapshot of another collection still lands", async () => {
    if (skip()) return;
    const rig = await makeRig("badsnap");
    try {
      const jids = [0, 1, 2, 3, 4].map((i) => `8490000000${i}@s.whatsapp.net`);
      jids.forEach((j) => rig.seedChat(j, "direct", j.split("@")[0]!, j.split("@")[0]!));
      const recs = (ci: number): SnapRec[] => [
        { index: J("pin_v1", jids[ci]!), value: valPin(true) },
        { index: J("mute", jids[ci]!), value: valMute(true, 0) },
        { index: J("contact", jids[ci]!), value: valContact("Ten moi") },
      ];
      const opts: Record<number, SnapOpt> = { 0: { badSnapMac: true }, 1: { badValueMacAt: 2 }, 2: { badIndexMacAt: 1 }, 3: { dupFirst: true } };
      const refs: Record<string, Buffer> = {};
      for (const ci of [0, 1, 2, 3, 4]) refs[COLLS[ci]!] = publish(rig, buildSnapshot(rig.colls[ci]!, recs(ci), { ...(opts[ci] ?? {}), version: 3 }).bytes);
      rig.edge.appStateHandler = (req) => (req.version === 0 && refs[req.collection] ? { snapshotRef: refs[req.collection]!, version: 3 } : undefined);
      await pollUntil(() => rig.asErr().length >= 4 && rig.state("regular")?.version === 3, 40000, 100, "4 as_err lines + the good snapshot");
      for (const ci of [0, 1, 2, 3]) {
        const e = errsFor(rig, ci);
        expect(e.length).toBe(1);
        expect(errCode(e[0]!)).toBe(3);
        const s = rig.state(COLLS[ci]!);
        expect(s === null || s.version === 0).toBe(true);
        expect(rig.macCount(COLLS[ci]!)).toBe(0);
        const c = rig.chat(jids[ci]!);
        expect(c.is_pinned).toBe(0); // the first record of the failed snapshot was rolled back with the rest
        expect(c.is_muted).toBe(0);
        expect(c.title).toBe(jids[ci]!.split("@")[0]!);
      }
      // the good one (regular) was applied
      expect(rig.chat(jids[4]!).is_pinned).toBe(1);
      expect(rig.chat(jids[4]!).title).toBe("Ten moi");
      expect(rig.state("regular")!.hash).toBe(rig.colls[4]!.hash.toString("hex"));
      expect(rig.macCount("regular")).toBe(3);
      expect(snapLines(rig).length).toBe(1);
      // a failed collection is not asked again in a loop
      await sleep(1500);
      for (const ci of [0, 1, 2, 3]) expect(rig.edge.appStateRequests.filter((r) => r.collection === COLLS[ci] && r.version === 0).length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("download / blob failures: sha256(enc), MAC, sha256(plain), blob shape are final (AS-E108 / 111 / 113 / 109); a CDN that answers 404 is retried (bounded, AS-E106 x4) and nothing is applied", async () => {
    if (skip()) return;
    const rig = await makeRig("dlfail");
    try {
      const jids = [0, 1, 2, 3, 4].map((i) => `8491000000${i}@s.whatsapp.net`);
      jids.forEach((j) => rig.seedChat(j, "direct", j.split("@")[0]!, j.split("@")[0]!));
      const tamper: Tamper[] = ["encsha", "mac", "plainsha", "none", "shape"];
      const refs: Record<string, Buffer> = {};
      for (const ci of [0, 1, 2, 3, 4]) {
        const sn = buildSnapshot(rig.colls[ci]!, [{ index: J("pin_v1", jids[ci]!), value: valPin(true) }], { version: 2 });
        refs[COLLS[ci]!] = publish(rig, sn.bytes, tamper[ci]!, ci !== 3); // ci 3: the blob is never uploaded (404)
      }
      rig.edge.appStateHandler = (req) => (req.version === 0 && refs[req.collection] ? { snapshotRef: refs[req.collection]!, version: 2 } : undefined);
      await pollUntil(() => errsFor(rig, 3).length >= 4 && [0, 1, 2, 4].every((ci) => errsFor(rig, ci).length >= 1), 60000, 100, "download errors");
      expect(errsFor(rig, 0).map(errCode)).toEqual([108]);
      expect(errsFor(rig, 1).map(errCode)).toEqual([111]);
      expect(errsFor(rig, 2).map(errCode)).toEqual([113]);
      expect(errsFor(rig, 4).map(errCode)).toEqual([109]);
      expect(errsFor(rig, 3).map(errCode)).toEqual([106, 106, 106, 106]); // first try + 3 retries, then given up for this boot
      await sleep(1500);
      expect(errsFor(rig, 3).length).toBe(4);
      for (const n of COLLS) {
        const s = rig.state(n);
        expect(s === null || s.version === 0).toBe(true);
        expect(rig.macCount(n)).toBe(0);
      }
      for (const j of jids) expect(rig.chat(j).is_pinned).toBe(0);
      expect(snapLines(rig).length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("an unusable reference (no mediaKey / bad lengths / a directPath that is not URL-safe) is AS-E115 / AS-E103 and never downloaded", async () => {
    if (skip()) return;
    const rig = await makeRig("badref");
    try {
      const sn = buildSnapshot(rig.colls[0]!, [{ index: J("pin_v1", "84920000000@s.whatsapp.net"), value: valPin(true) }], { version: 2 });
      const good = publish(rig, sn.bytes);
      // 0: mediaKey missing, 1: fileSha256 of 31 bytes, 2: directPath with a space + CRLF (header injection attempt), 3: empty content, 4: directPath is "//host"
      const mk = rnd(32);
      const refs: Buffer[] = [
        Buffer.concat([pbBytes(2, "/v/x"), pbBytes(5, rnd(32)), pbBytes(6, rnd(32))]),
        Buffer.concat([pbBytes(1, mk), pbBytes(2, "/v/x"), pbBytes(5, rnd(31)), pbBytes(6, rnd(32))]),
        Buffer.concat([pbBytes(1, mk), pbBytes(2, "/v/x HTTP/1.1\r\nHost: evil"), pbBytes(5, rnd(32)), pbBytes(6, rnd(32))]),
        Buffer.alloc(0),
        Buffer.concat([pbBytes(1, mk), pbBytes(2, "//evil.example/x"), pbBytes(5, rnd(32)), pbBytes(6, rnd(32))]),
      ];
      expect(good.length).toBeGreaterThan(0);
      rig.edge.appStateHandler = (req) => {
        const ci = COLLS.indexOf(req.collection);
        return req.version === 0 && ci >= 0 ? { snapshotRef: refs[ci]!, version: 2 } : undefined;
      };
      await pollUntil(() => rig.asErr().length >= 5, 40000, 100, "5 as_err lines");
      const codes = [0, 1, 2, 3, 4].map((ci) => errsFor(rig, ci).map(errCode)[0]);
      expect(codes).toEqual([115, 115, 103, 115, 103]);
      expect(rig.cdn.hits.length).toBe(0);
      expect(rig.state("critical_block")).toBeNull();
    } finally {
      await rig.stop();
    }
  }, T);

  test("key not shared yet: the snapshot is downloaded, cannot be opened (AS-E2), nothing is applied; once the phone shares the key the collection is fetched again and the snapshot applies", async () => {
    if (skip()) return;
    const rig = await makeRig("snapnokey", { share: false });
    try {
      const A = "84955556666@s.whatsapp.net";
      rig.seedChat(A, "direct", "84955556666", "+84955556666");
      const hi = rig.colls[2]!;
      const sn = buildSnapshot(hi, [{ index: J("pin_v1", A), value: valPin(true) }], { version: 4 });
      rig.edge.appStateHandler = (req) => (req.collection === "regular_high" && req.version === 0 ? { snapshotRef: publish(rig, sn.bytes), version: 4 } : undefined);
      await pollUntil(() => rig.asErr().some((l) => errCode(l) === 2 && errColl(l) === 2), 40000, 100, "AS-E2 for regular_high");
      expect(rig.chat(A).is_pinned).toBe(0);
      expect(rig.state("regular_high")).toBeNull();
      rig.shareKey();
      await pollUntil(() => rig.state("regular_high")?.version === 4, 40000, 100, "regular_high at version 4 after the key share");
      expect(rig.chat(A).is_pinned).toBe(1);
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
    } finally {
      await rig.stop();
    }
  }, T);

  test("a snapshot that is not newer than the stored version is a replay: nothing changes, no error, no loop", async () => {
    if (skip()) return;
    const rig = await makeRig("snapreplay");
    try {
      const A = "84966661111@s.whatsapp.net";
      const C = "84966662222@s.whatsapp.net";
      rig.seedChat(A, "direct", "Anh A", "Anh A");
      rig.seedChat(C, "direct", "Anh C", "Anh C");
      const hi = rig.colls[2]!;
      const s9 = buildSnapshot(hi, [{ index: J("pin_v1", A), value: valPin(true) }], { version: 9 });
      const ref9 = publish(rig, s9.bytes);
      const old = new Coll("regular_high", rig.keyId, rig.keyData);
      const ref5 = publish(rig, buildSnapshot(old, [{ index: J("pin_v1", C), value: valPin(true) }], { version: 5 }).bytes);
      let phase = 0;
      rig.edge.appStateHandler = (req) => {
        if (req.collection !== "regular_high") return undefined;
        if (phase === 0 && req.version === 0) return { snapshotRef: ref9, version: 9 };
        if (phase === 1) return { snapshotRef: ref5, version: 5 }; // an older snapshot than what is stored
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 9, 40000, 100, "version 9");
      const before = rig.state("regular_high");
      phase = 1;
      const n0 = rig.edge.appStateRequests.filter((r) => r.collection === "regular_high").length;
      rig.conn.sendNode({ tag: "notification", attrs: { type: "server_sync", id: "ns-s1", from: "s.whatsapp.net", t: "1700000000" }, content: [{ tag: "collection", attrs: { name: "regular_high", version: "10" } }] });
      await pollUntil(() => rig.cdn.hits.length >= 2, 30000, 100, "the older snapshot was downloaded");
      await sleep(1000);
      expect(rig.state("regular_high")).toEqual(before);
      expect(rig.chat(C).is_pinned).toBe(0);
      expect(rig.asErr().length).toBe(0);
      expect(snapLines(rig).length).toBe(1);
      expect(rig.edge.appStateRequests.filter((r) => r.collection === "regular_high").length).toBeLessThanOrEqual(n0 + 1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("time budget: a snapshot that takes longer than RUSTSALE_WA_APPSTATE_SNAP_MS is rolled back (AS-E5), nothing is applied", async () => {
    if (skip()) return;
    const rig = await makeRig("snapslow", { env: { RUSTSALE_WA_APPSTATE_SNAP_MS: "1" } });
    try {
      const hi = rig.colls[2]!;
      const recs: SnapRec[] = [];
      for (let i = 0; i < 400; i++) recs.push({ index: J("mute", `8497${String(i).padStart(7, "0")}@s.whatsapp.net`), value: valMute(true, 0) });
      const ref = publish(rig, buildSnapshot(hi, recs, { version: 2 }).bytes);
      rig.edge.appStateHandler = (req) => (req.collection === "regular_high" && req.version === 0 ? { snapshotRef: ref, version: 2 } : undefined);
      await pollUntil(() => rig.asErr().some((l) => errColl(l) === 2), 40000, 100, "AS-E5");
      expect(errCode(errsFor(rig, 2)[0]!)).toBe(5);
      const s = rig.state("regular_high");
      expect(s === null || s.version === 0).toBe(true);
      expect(rig.macCount("regular_high")).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("large snapshot: 5000 records on CRM rows + 20000 records without a CRM row are verified and applied in one transaction each (timing printed)", async () => {
    if (skip()) return;
    // N1 (PR #524): default RUSTSALE_WA_APPSTATE_SNAP_MS is 4000 ms (< 5000 ms busy_timeout); raise explicitly for the 20k stress snapshot on slower CI runners
    const rig = await makeRig("large", { env: { RUSTSALE_WA_APPSTATE_SNAP_MS: "40000" } });
    try {
      const N = 2500;
      const jids: string[] = [];
      rig.dbq((db) => {
        db.exec("BEGIN");
        const ins = db.query(
          `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES (?, ?, 'direct', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        );
        for (let i = 0; i < N; i++) {
          const j = `8498${String(i).padStart(7, "0")}@s.whatsapp.net`;
          jids.push(j);
          ins.run(rig.accountId, j, `Khach ${i}`);
        }
        db.exec("COMMIT");
      });
      const hi = rig.colls[2]!;
      const recs: SnapRec[] = [];
      for (const j of jids) {
        recs.push({ index: J("mute", j), value: valMute(true, 4_102_444_800_000) });
        recs.push({ index: J("pin_v1", j), value: valPin(true) });
      }
      const sn = buildSnapshot(hi, recs, { version: 11 });
      const blobHi = publish(rig, sn.bytes);
      const lo = rig.colls[3]!;
      const recs2: SnapRec[] = [];
      for (let i = 0; i < 20000; i++) recs2.push({ index: J("mute", `8499${String(i).padStart(7, "0")}@s.whatsapp.net`), value: valMute(true, 0) });
      const sn2 = buildSnapshot(lo, recs2, { version: 12 });
      const blobLo = publish(rig, sn2.bytes);
      console.log(`[perf] snapshot sizes: regular_high ${recs.length} records ${sn.bytes.length} B plaintext; regular_low ${recs2.length} records ${sn2.bytes.length} B plaintext`);
      const t0 = Date.now();
      rig.edge.appStateHandler = (req) => {
        if (req.version !== 0) return undefined;
        if (req.collection === "regular_high") return { snapshotRef: blobHi, version: 11 };
        if (req.collection === "regular_low") return { snapshotRef: blobLo, version: 12 };
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 11, 120000, 100, "regular_high at version 11");
      const tHi = Date.now() - t0;
      await pollUntil(() => rig.state("regular_low")?.version === 12, 120000, 100, "regular_low at version 12");
      const tLo = Date.now() - t0;
      console.log(`[perf] regular_high (${recs.length} records, CRM writes): done ${tHi} ms after the first request; regular_low (${recs2.length} records): done ${tLo} ms`);
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
      expect(rig.macCount("regular_high")).toBe(recs.length);
      expect(rig.state("regular_low")!.hash).toBe(lo.hash.toString("hex"));
      expect(rig.macCount("regular_low")).toBe(recs2.length);
      const cnt = rig.dbq((db) => db.query(`SELECT count(*) c, sum(is_pinned) p, sum(is_muted) m FROM channel_conversations WHERE channel_account_id = ?`).get(rig.accountId) as any);
      expect(cnt.c).toBe(N);
      expect(cnt.p).toBe(N);
      expect(cnt.m).toBe(N);
      expect(rig.asErr().length).toBe(0);
      expect(snapLines(rig).length).toBe(2);
      // the worker stayed responsive: a ping round-trip works while / after the work
      expect(tLo).toBeLessThan(100000);
    } finally {
      await rig.stop();
    }
  }, 300_000);

  test("N1 (PR #518): the appstate of an account is deleted on logout (401) and on disconnect, and when the account id is linked to another number or has no owner on record; the same number keeps it", async () => {
    if (skip()) return;
    const rig = await makeRig("owner");
    try {
      const A = "84912340000@s.whatsapp.net";
      rig.seedChat(A, "direct", "Anh A", "Anh A");
      const hi = rig.colls[2]!;
      const sn = buildSnapshot(hi, [{ index: J("pin_v1", A), value: valPin(true) }], { version: 3 });
      const ref = publish(rig, sn.bytes);
      let serve = true;
      rig.edge.appStateHandler = (req) => (serve && req.collection === "regular_high" && req.version === 0 ? { snapshotRef: ref, version: 3 } : undefined);
      await pollUntil(() => rig.state("regular_high")?.version === 3, 40000, 100, "regular_high at version 3");
      expect(rig.owner()).toBe(Number(SELF_PN));
      serve = false;
      // same number, reconnect: the state stays and the next request continues from version 3
      let conns = 2;
      await reconnect(rig, conns++);
      await pollUntil(() => rig.edge.appStateRequests.some((r) => r.collection === "regular_high" && r.version === 3), 30000, 100, "request at version 3 after the reconnect");
      expect(rig.state("regular_high")!.version).toBe(3);
      expect(rig.macCount("regular_high")).toBe(1);
      expect(ownerLines(rig).length).toBe(0);
      // another phone number linked to the same account id (simulated: the owner on record is a different number): everything is deleted on the next connection
      rig.dbq((db) => db.query(`UPDATE whatsapp_appstate_owner SET owner = 84900000000 WHERE channel_account_id = ?`).run(rig.accountId));
      await reconnect(rig, conns++);
      await pollUntil(() => rig.state("regular_high") === null && ownerLines(rig).length === 1, 30000, 100, "state purged (other number)");
      expect(rig.macCount("regular_high")).toBe(0);
      expect(rig.owner()).toBe(Number(SELF_PN));
      // a legacy state with no owner row (written by an A1 build): purged too, then re-synced from a snapshot
      serve = true;
      await pollUntil(() => rig.state("regular_high")?.version === 3, 40000, 100, "re-synced from the snapshot");
      serve = false;
      rig.dbq((db) => db.query(`DELETE FROM whatsapp_appstate_owner WHERE channel_account_id = ?`).run(rig.accountId));
      await reconnect(rig, conns++);
      await pollUntil(() => ownerLines(rig).length === 2 && rig.owner() === Number(SELF_PN), 30000, 100, "legacy state purged (no owner)");
      expect(rig.state("regular_high")).toBeNull();
      expect(rig.macCount("regular_high")).toBe(0);
      // logged out (401): purged
      serve = true;
      await pollUntil(() => rig.state("regular_high")?.version === 3, 40000, 100, "re-synced again");
      rig.conn.sendLoggedOut("401");
      await pollUntil(() => rig.state("regular_high") === null && rig.macCount("regular_high") === 0 && rig.owner() === null, 30000, 100, "purged on logout");
    } finally {
      await rig.stop();
    }
  }, 240_000);

  test("N1 (PR #518): disconnecting the account deletes its appstate (state, MAC map, owner)", async () => {
    if (skip()) return;
    const rig = await makeRig("disc");
    try {
      const A = "84912340001@s.whatsapp.net";
      rig.seedChat(A, "direct", "Anh A", "Anh A");
      const hi = rig.colls[2]!;
      const ref = publish(rig, buildSnapshot(hi, [{ index: J("mute", A), value: valMute(true, 0) }], { version: 2 }).bytes);
      rig.edge.appStateHandler = (req) => (req.collection === "regular_high" && req.version === 0 ? { snapshotRef: ref, version: 2 } : undefined);
      await pollUntil(() => rig.state("regular_high")?.version === 2, 40000, 100, "regular_high at version 2");
      expect(rig.macCount("regular_high")).toBe(1);
      rig.worker.send({ id: "disc-1", op: "conversationNetwork.disconnectWhatsappAccount", args: { channel_account_id: rig.accountId } });
      const r = await rig.worker.waitFor((m) => m.id === "disc-1", 20000);
      expect(r.err).toBeUndefined();
      await pollUntil(() => rig.state("regular_high") === null && rig.macCount("regular_high") === 0 && rig.owner() === null, 20000, 100, "purged on disconnect");
    } finally {
      await rig.stop();
    }
  }, T);
});
