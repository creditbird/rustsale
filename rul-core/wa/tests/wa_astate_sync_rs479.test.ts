/**
 * RS #479 phase 2 (A1): app-state sync over the mock edge (rsale-wa-worker, pure Rul).
 *
 * The worker sends `<iq xmlns="w:sync:app:state" type="set"><sync><collection name version return_snapshot="false"/></sync></iq>` for the
 * five collections, decodes the SyncdPatch protobufs, checks the value / index / snapshot / patch MACs and the LTHash, and applies
 * mute / pin / archive / contact to the CRM database in one transaction. The patches here are built in this file with node:crypto
 * (an independent implementation of the WhatsApp Web app-state crypto), encrypted with a key the phone shares (key share, phase 1).
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_astate_sync_rs479.test.ts
 * Everything lives in a mkdtemp dir under /tmp (no real user data, no real WhatsApp session).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initLegacyDb, MockSignalSession, MockWaEdgeServer, pbBytes, pbU, resolveWaWorkerBin, spawnWaWorker, openSqlite } from "./mock_wa_edge";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
let suiteTmpDir = "";
let waWorkerBin: string | null = null;
let rulWorkerBin: string | null = null;

beforeAll(async () => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs479-astate-sync-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_astate_sync_rs479] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
  if (process.env.RUSTSALE_WORKER_BIN && fs.existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    rulWorkerBin = process.env.RUSTSALE_WORKER_BIN;
  } else {
    const out = path.join(suiteTmpDir, "rul-worker");
    const built = (await Bun.$`${path.join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh")} ${out}`.text()).trim().split("\n").pop();
    if (built && fs.existsSync(built)) rulWorkerBin = built;
  }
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
  const iq = conn0.sendPairDevice(["REF-A-1", "REF-A-2", "REF-A-3"], `pd-${attemptId}`);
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
  stop: () => Promise<void>;
}

async function makeRig(name: string, opts: { share?: boolean } = {}): Promise<Rig> {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true, autoRespondMediaConn: true, autoRespondPreKey: true });
  edge.holdAppState(); // RS #595: every test of this file assigns appStateHandler after makeRig
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({ RUSTSALE_WA_APPSTATE_WARMUP_MS: "300", RUSTSALE_WA_APPSTATE_GAP_MS: "100" }),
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
    stop: async () => {
      await worker.close().catch(() => {});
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

describe("RS #479 A1: app-state sync (wa-worker thật + mock edge)", () => {
  const T = 90_000;
  const skip = () => !waWorkerBin;

  test("valid patches: mute / pin / archive / contact are applied, SET overwrite and REMOVE use the previous MAC, has_more_patches is followed, state = LTHash of the phone", async () => {
    if (skip()) return;
    const rig = await makeRig("apply");
    try {
      const A = "84911112222@s.whatsapp.net";
      const G = "120363111111111111@g.us";
      const B = "84933334444@s.whatsapp.net";
      rig.seedChat(A, "direct", "84911112222", "+84911112222");
      rig.seedChat(G, "group", "Nhom ban si", null);
      rig.seedChat(B, "direct", "Anh Ba", "Anh Ba");
      const hi = rig.colls[2]!; // regular_high
      const p1 = buildPatch(hi, [
        { op: 0, index: J("mute", A), value: valMute(true, 4_102_444_800_000) },
        { op: 0, index: J("pin_v1", A), value: valPin(true) },
        { op: 0, index: J("archive", G), value: valArchive(true) },
        { op: 0, index: J("contact", A), value: valContact("Chi Lan") },
        { op: 0, index: J("contact", B), value: valContact("Ten khac") }, // B has a real name: not replaced
        { op: 0, index: J("mute", "84999990000@s.whatsapp.net"), value: valMute(true, 0) }, // no such chat: no row, no failure
      ]);
      // second patch: unpin A (SET overwrite of the same index), unmute A, REMOVE the archive of G (the status stays: only a SET changes the CRM)
      const p2 = buildPatch(hi, [
        { op: 0, index: J("pin_v1", A), value: valPin(false) },
        { op: 0, index: J("mute", A), value: valMute(false, 0) },
        { op: 1, index: J("archive", G), value: Buffer.alloc(0) },
      ]);
      rig.edge.appStateHandler = (req) => {
        if (req.collection !== "regular_high") return undefined;
        if (req.version === 0) return { patches: [p1.bytes], hasMore: true, version: 1 };
        if (req.version === 1) return { patches: [p2.bytes], version: 2 };
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 2, 30000, 100, "regular_high at version 2");
      // CRM
      const a = rig.chat(A);
      expect(a.is_pinned).toBe(0); // pinned by p1, unpinned by p2
      expect(a.pinned_at).toBeNull();
      expect(a.is_muted).toBe(0);
      expect(a.muted_until).toBeNull();
      expect(rig.ident("84911112222")).toBe("Chi Lan");
      expect(a.title).toBe("Chi Lan");
      expect(rig.ident("84933334444")).toBe("Anh Ba");
      expect(rig.chat(B).title).toBe("Anh Ba");
      expect(rig.chat(G).status).toBe("archived"); // archived by p1; p2 REMOVE leaves CRM untouched (only SET changes CRM)
      // state: LTHash and MAC map of the phone
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
      expect(rig.macCount("regular_high")).toBe(hi.macs.size);
      // the follow-up came without waiting for another notification
      const reqs = rig.edge.appStateRequests.filter((r) => r.collection === "regular_high");
      expect(reqs.map((r) => r.version).slice(0, 2)).toEqual([0, 1]); // no third request: the second answer has no has_more_patches
      expect(reqs[0]!.returnSnapshot).toBe("true"); // A2: nothing stored yet = a snapshot may come back (like whatsmeow / Baileys)
      expect(reqs[1]!.returnSnapshot).toBe("false");
      // log: counts only
      const syncs = rig.asSync();
      expect(syncs.length).toBe(2);
      expect(/coll=2 patches=1 mutations=6 changed=\d+$/.test(syncs[0]!)).toBe(true);
      expect(/coll=2 patches=1 mutations=3 changed=\d+$/.test(syncs[1]!)).toBe(true);
      const log = rig.dlog();
      for (const secret of ["84911112222", "Chi Lan", "120363111111111111", rig.keyId.toString("hex"), rig.keyData.toString("hex")]) expect(log.includes(secret)).toBe(false);
      expect(rig.asErr().filter((l) => errColl(l) === 2).length).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #479 archive / unarchive: writes lowercase 'archived' / 'active' (direct, group, LID, mixed-case), no-ops when unchanged, and rolls back on bad MAC", async () => {
    if (skip()) return;
    const rig = await makeRig("archive-on");
    try {
      const G = "120363222222222222@g.us";
      const D = "84944445555@s.whatsapp.net";
      const H = "84966667777@s.whatsapp.net";
      const L = "84966668888@s.whatsapp.net";
      const K = "84966669999@s.whatsapp.net";
      rig.seedChat(G, "group", "Nhom A", null);
      rig.seedChat(D, "direct", "Anh D", "Anh D");
      rig.seedChat(H, "direct", "Chi H", "Chi H");
      rig.seedChat(L, "direct", "Anh L", "Anh L");
      rig.seedChat(K, "direct", "Chi K", "Chi K");
      const prep = openSqlite(rig.dbPath);
      try {
        prep.exec(`UPDATE channel_conversations SET status = 'Archived' WHERE external_thread_id = '${H}'`);
        prep.exec(`UPDATE channel_conversations SET status = 'archived' WHERE external_thread_id = '${K}'`);
        prep.exec(`INSERT INTO whatsapp_lid_pn_mappings (lid, phone_e164, created_at, updated_at) VALUES ('7778889990001', '+84966668888', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
      } finally {
        prep.close();
      }
      const beforeK = rig.chat(K);
      const hi = rig.colls[2]!;
      const p1 = buildPatch(hi, [
        { op: 0, index: J("archive", G), value: valArchive(true) },
        { op: 0, index: J("archive", D), value: valArchive(true) },
        { op: 0, index: J("archive", H), value: valArchive(false) }, // unarchive of mixed-case 'Archived' -> 'active'
        { op: 0, index: J("archive", "7778889990001@lid"), value: valArchive(true) }, // LID resolved to L -> 'archived'
        { op: 0, index: J("archive", K), value: valArchive(true) }, // already 'archived': no-op (updated_at untouched)
        { op: 0, index: J("pin_v1", D), value: valPin(true) },
      ]);
      // bad patch on regular_low: archive(true) on H must be rolled back
      const lo = rig.colls[3]!;
      const badLo = buildPatch(lo, [{ op: 0, index: J("archive", H), value: valArchive(true) }], { badPatchMac: true });
      rig.edge.appStateHandler = (req) => {
        if (req.collection === "regular_high" && req.version === 0) return { patches: [p1.bytes], version: 1 };
        if (req.collection === "regular_low" && req.version === 0) return { patches: [badLo.bytes], version: 1 };
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 1 && rig.asErr().some((l) => errColl(l) === 3), 30000, 100, "regular_high v1 + regular_low err");
      expect(rig.chat(G).status).toBe("archived");
      expect(rig.chat(D).status).toBe("archived");
      expect(rig.chat(D).is_pinned).toBe(1);
      expect(rig.chat(H).status).toBe("active"); // unarchived by p1, badLo rolled back
      expect(rig.chat(L).status).toBe("archived");
      expect(rig.chat(K)).toEqual(beforeK); // unchanged row did not touch updated_at
      // version, MAC map and LTHash follow the archive mutations
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
      expect(rig.macCount("regular_high")).toBe(hi.macs.size);
      expect(hi.macs.size).toBe(6);
      const syncs = rig.asSync();
      expect(syncs.length).toBe(1);
      expect(/coll=2 patches=1 mutations=6 changed=5$/.test(syncs[0]!)).toBe(true); // G, D(arc), H, L, D(pin) = 5; K no-op
      expect(rig.asErr().filter((l) => errColl(l) === 2).length).toBe(0);
      expect(errCode(rig.asErr().find((l) => errColl(l) === 3)!)).toBe(3);
      const log = rig.dlog();
      for (const secret of ["120363222222222222", "84944445555", "84966667777", "84966668888", "7778889990001"]) expect(log.includes(secret)).toBe(false);
    } finally {
      await rig.stop();
    }
  }, T);

  test("RS #479 end-to-end archive flow: WA app-state archive -> DB status='archived' -> rsale_worker hides from inbox and lists in Lưu trữ tab (archived: 1) -> unarchive restores to inbox", async () => {
    if (skip()) return;
    expect(rulWorkerBin).toBeTruthy();
    const rig = await makeRig("archive-e2e-inbox");
    // Minimal stdio client for rsale-rul-worker (same JSON-lines protocol as inbox_archived_tab_rs522.test.ts)
    const rwProc = Bun.spawn([rulWorkerBin!], { cwd: rig.dataDir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const reader = (rwProc.stdout as ReadableStream<Uint8Array>).getReader();
    let rbuf = "";
    let nextId = 1;
    const rwCall = async (op: string, args: Record<string, any> = {}) => {
      const id = nextId++;
      (rwProc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
      (rwProc.stdin as any).flush?.();
      const dec = new TextDecoder();
      for (;;) {
        const i = rbuf.indexOf("\n");
        if (i >= 0) {
          const l = rbuf.slice(0, i);
          rbuf = rbuf.slice(i + 1);
          const r = JSON.parse(l);
          expect(r.id).toBe(id);
          if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
          return r.ok;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("rsale-rul-worker closed stdout");
        rbuf += dec.decode(value);
      }
    };
    try {
      const G = "120363333333333333@g.us";
      const D = "84944446666@s.whatsapp.net";
      rig.seedChat(G, "group", "Nhom Archive E2E", null);
      rig.seedChat(D, "direct", "Khach Archive E2E", "Khach Archive E2E");
      const prep = openSqlite(rig.dbPath);
      let gCid = 0;
      let dCid = 0;
      try {
        gCid = (prep.query("SELECT id FROM channel_conversations WHERE external_thread_id = ?").get(G) as any).id;
        dCid = (prep.query("SELECT id FROM channel_conversations WHERE external_thread_id = ?").get(D) as any).id;
        const dId = (prep.query("SELECT id FROM channel_identities WHERE external_id = '84944446666'").get() as any).id;
        prep.query("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', '2026-01-01T00:00:00.000Z')").run(dCid, dId);
        prep.query("UPDATE channel_conversations SET last_message_at = '2026-01-01T00:01:00.000Z' WHERE id IN (?, ?)").run(gCid, dCid);
        prep.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, NULL, 'inbound', 'm-g1', 'text', 'hi g', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', 'received')").run(gCid);
        prep.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'm-d1', 'text', 'hi d', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', 'received')").run(dCid, dId);
      } finally {
        prep.close();
      }
      const { h } = await rwCall("db.open", { path: "rustsale.db", mode: "ro" });
      const titles = async (archived: 0 | 1) =>
        ((await rwCall("conversations.inboxPage", { h, offset: 0, limit: 50, archived })) as any[]).map((r) => r.title as string).sort();

      // Initially both conversations are active in the inbox and absent from Lưu trữ
      expect(await titles(0)).toEqual(["Khach Archive E2E", "Nhom Archive E2E"]);
      expect(await titles(1)).toEqual([]);

      const hi = rig.colls[2]!;
      const p1 = buildPatch(hi, [
        { op: 0, index: J("archive", G), value: valArchive(true) },
        { op: 0, index: J("archive", D), value: valArchive(true) },
      ]);
      const p2 = buildPatch(hi, [{ op: 0, index: J("archive", D), value: valArchive(false) }]);
      let phase = 1;
      rig.edge.appStateHandler = (req) => {
        if (req.collection !== "regular_high") return undefined;
        if (phase === 1 && req.version === 0) return { patches: [p1.bytes], version: 1 };
        if (phase === 2 && req.version === 1) return { patches: [p2.bytes], version: 2 };
        return undefined;
      };
      await pollUntil(() => rig.state("regular_high")?.version === 1, 30000, 100, "archived v1");
      expect(await titles(0)).toEqual([]);
      expect(await titles(1)).toEqual(["Khach Archive E2E", "Nhom Archive E2E"]);

      // Unarchive D via server_sync: D returns to inbox, G stays in Lưu trữ
      phase = 2;
      rig.conn.sendNode({ tag: "notification", attrs: { type: "server_sync", id: "ns-arc-2", from: "s.whatsapp.net", t: "1700000001" }, content: [{ tag: "collection", attrs: { name: "regular_high", version: "2" } }] });
      await pollUntil(() => rig.state("regular_high")?.version === 2, 30000, 100, "unarchived v2");
      expect(await titles(0)).toEqual(["Khach Archive E2E"]);
      expect(await titles(1)).toEqual(["Nhom Archive E2E"]);
    } finally {
      try { (rwProc.stdin as any).end(); } catch { /* ignore */ }
      rwProc.kill();
      await rig.stop();
    }
  }, T);

  test("PR #518 N2: a statement that cannot be prepared (old schema, column missing) rolls the whole patch back and does not advance the version, so nothing is lost once the schema is migrated", async () => {
    if (skip()) return;
    const rig = await makeRig("oldschema");
    try {
      const A = "84988889999@s.whatsapp.net";
      rig.seedChat(A, "direct", "Anh A", "Anh A");
      const hi = rig.colls[2]!;
      const p = buildPatch(hi, [
        { op: 0, index: J("pin_v1", A), value: valPin(true) }, // applied first, then undone by the rollback
        { op: 0, index: J("mute", A), value: valMute(true, 0) }, // the column is missing: cannot be prepared
      ]);
      rig.edge.appStateHandler = (req) => (req.collection === "regular_high" && req.version === 0 ? { patches: [p.bytes], version: 1 } : undefined);
      const mig = (sql: string) => {
        const db = openSqlite(rig.dbPath);
        try {
          db.exec(sql);
        } finally {
          db.close();
        }
      };
      mig("ALTER TABLE channel_conversations RENAME COLUMN is_muted TO is_muted_old");
      await pollUntil(() => rig.asErr().some((l) => errColl(l) === 2 && errCode(l) === 4), 30000, 100, "AS-E4 for regular_high");
      await sleep(500);
      const s = rig.state("regular_high");
      expect(s === null || s.version === 0).toBe(true);
      expect(rig.macCount("regular_high")).toBe(0);
      const pinOld = openSqlite(rig.dbPath);
      try {
        expect((pinOld.query(`SELECT is_pinned p FROM channel_conversations WHERE external_thread_id = ?`).get(A) as any).p).toBe(0); // the pin of the same patch was rolled back too
      } finally {
        pinOld.close();
      }
      expect(rig.asSync().length).toBe(0);
      // the schema is migrated: the next notification fetches the same patch again and now everything lands
      mig("ALTER TABLE channel_conversations RENAME COLUMN is_muted_old TO is_muted");
      rig.conn.sendNode({ tag: "notification", attrs: { type: "server_sync", id: "ns-n2", from: "s.whatsapp.net", t: "1700000000" }, content: [{ tag: "collection", attrs: { name: "regular_high", version: "1" } }] });
      await pollUntil(() => rig.state("regular_high")?.version === 1, 30000, 100, "regular_high at version 1 after the migration");
      const a = rig.chat(A);
      expect(a.is_pinned).toBe(1);
      expect(a.is_muted).toBe(1);
      expect(rig.state("regular_high")!.hash).toBe(hi.hash.toString("hex"));
    } finally {
      await rig.stop();
    }
  }, T);

  test("pin / mute set and kept: pinned_at / muted_until come from the patch, a LID jid is resolved through whatsapp_lid_pn_mappings", async () => {
    if (skip()) return;
    const rig = await makeRig("pinmute");
    try {
      const A = "84911112222@s.whatsapp.net";
      rig.seedChat(A, "direct", "Khach A", "Khach A");
      const lidDb = openSqlite(rig.dbPath);
      try {
        lidDb.exec(
          `INSERT INTO whatsapp_lid_pn_mappings (lid, phone_e164, created_at, updated_at) VALUES ('5551112223334', '+84911112222', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        );
      } finally {
        lidDb.close();
      }
      const lo = rig.colls[3]!; // regular_low
      const p = buildPatch(lo, [
        { op: 0, index: J("pin_v1", "5551112223334@lid"), value: valPin(true, 1_700_000_100_000) },
        { op: 0, index: J("mute", A), value: valMute(true, 4_102_444_800_000) },
      ]);
      rig.edge.appStateHandler = (req) => (req.collection === "regular_low" && req.version === 0 ? { patches: [p.bytes], version: 1 } : undefined);
      await pollUntil(() => rig.state("regular_low")?.version === 1, 30000, 100, "regular_low at version 1");
      const a = rig.chat(A);
      expect(a.is_pinned).toBe(1);
      expect(a.pinned_at).toBe("2023-11-14T22:15:00.000Z");
      expect(a.is_muted).toBe(1);
      expect(a.muted_until).toBe("2100-01-01T00:00:00.000Z");
    } finally {
      await rig.stop();
    }
  }, T);

  test("broken patches are rolled back: bad value MAC, bad snapshot MAC, bad patch MAC, bad index MAC, version gap leave the CRM and the state unchanged", async () => {
    if (skip()) return;
    const rig = await makeRig("bad");
    try {
      const jids = [0, 1, 2, 3, 4].map((i) => `8490000000${i}@s.whatsapp.net`);
      jids.forEach((j) => rig.seedChat(j, "direct", j.split("@")[0]!, j.split("@")[0]!));
      const mk = (ci: number, o: PatchOpt) => buildPatch(rig.colls[ci]!, [
        { op: 0, index: J("pin_v1", jids[ci]!), value: valPin(true) },
        { op: 0, index: J("mute", jids[ci]!), value: valMute(true, 0) },
      ], o).bytes;
      const bad: Record<string, Buffer> = {
        critical_block: mk(0, { badValueMac: true }),
        critical_unblock_low: mk(1, { badSnapMac: true }),
        regular_high: mk(2, { badPatchMac: true }),
        regular_low: mk(3, { badIndexMac: true }),
        regular: mk(4, { version: 5 }), // gap: the server skips versions
      };
      await sleep(1500); // RS #595: the handler is late on purpose (warm-up 300 ms + 4 gaps of 100 ms are over)
      rig.edge.appStateHandler = (req) => (req.version === 0 && bad[req.collection] ? { patches: [bad[req.collection]!], version: 5 } : undefined);
      await pollUntil(() => rig.asErr().length >= 5, 30000, 100, "5 as_err lines");
      const errs = rig.asErr();
      const byColl = (ci: number) => errs.find((l) => errColl(l) === ci)!;
      expect(errCode(byColl(0))).toBe(3);
      expect(errCode(byColl(1))).toBe(3);
      expect(errCode(byColl(2))).toBe(3);
      expect(errCode(byColl(3))).toBe(3);
      expect(errCode(byColl(4))).toBe(1);
      for (const j of jids) {
        const c = rig.chat(j);
        expect(c.is_pinned).toBe(0);
        expect(c.is_muted).toBe(0);
      }
      for (const n of COLLS) {
        const s = rig.state(n);
        expect(s === null || s.version === 0).toBe(true);
        expect(rig.macCount(n)).toBe(0);
      }
      expect(rig.asSync().length).toBe(0);
      // each failed collection is not asked again in a loop
      await sleep(1500);
      for (const n of COLLS) expect(rig.edge.appStateRequests.filter((r) => r.collection === n).length).toBeLessThanOrEqual(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("a key the phone has not shared yet: the collection waits (AS-E2) and is fetched again as soon as the key share arrives; an unusable snapshot reference is skipped (AS-E115, A2; real snapshots: wa_astate_snapshot_rs479.test.ts); a replayed patch changes nothing", async () => {
    if (skip()) return;
    const rig = await makeRig("nokey", { share: false });
    try {
      const A = "84955556666@s.whatsapp.net";
      rig.seedChat(A, "direct", "84955556666", "+84955556666");
      const cb = rig.colls[0]!; // critical_block
      const p = buildPatch(cb, [{ op: 0, index: J("pin_v1", A), value: valPin(true) }]);
      let replay = false;
      rig.edge.appStateHandler = (req) => {
        if (req.collection === "regular") return { snapshot: true, version: 7 };
        if (req.collection === "critical_block") {
          if (replay) return { patches: [p.bytes], version: 1 }; // same patch again, whatever version was asked
          return req.version === 0 ? { patches: [p.bytes], version: 1 } : undefined;
        }
        return undefined;
      };
      await pollUntil(() => rig.asErr().some((l) => errCode(l) === 2 && errColl(l) === 0), 30000, 100, "AS-E2 for critical_block");
      await pollUntil(() => rig.asErr().some((l) => errCode(l) === 115 && errColl(l) === 4), 30000, 100, "AS-E115 for regular");
      expect(rig.chat(A).is_pinned).toBe(0);
      expect(rig.state("critical_block")).toBeNull();
      // the phone shares the key: critical_block is fetched again and applied
      rig.shareKey();
      await pollUntil(() => rig.state("critical_block")?.version === 1, 30000, 100, "critical_block at version 1 after the key share");
      expect(rig.chat(A).is_pinned).toBe(1);
      expect(rig.state("critical_block")!.hash).toBe(cb.hash.toString("hex"));
      // replay of version 1: nothing changes (no error either)
      const before = rig.state("critical_block");
      const unpinDb = openSqlite(rig.dbPath);
      try {
        unpinDb.exec(`UPDATE channel_conversations SET is_pinned = 0 WHERE external_thread_id = '${A}'`);
      } finally {
        unpinDb.close();
      }
      replay = true;
      const n0 = rig.edge.appStateRequests.filter((r) => r.collection === "critical_block").length;
      rig.conn.sendNode({ tag: "notification", attrs: { type: "server_sync", id: "ns-1", from: "s.whatsapp.net", t: "1700000000" }, content: [{ tag: "collection", attrs: { name: "critical_block", version: "2" } }] });
      await pollUntil(() => rig.edge.appStateRequests.filter((r) => r.collection === "critical_block").length > n0, 20000, 100, "refetch after server_sync");
      await sleep(800);
      expect(rig.state("critical_block")).toEqual(before);
      expect(rig.chat(A).is_pinned).toBe(0); // the replay did not re-apply
    } finally {
      await rig.stop();
    }
  }, T);

  test("an IQ error answer for a collection is logged with its code, backs the sync off (no retry storm) and does not undo what the earlier collections applied", async () => {
    if (skip()) return;
    const rig = await makeRig("iqerr");
    try {
      const A = "84977778888@s.whatsapp.net";
      rig.seedChat(A, "direct", "84977778888", "84977778888");
      const cb = rig.colls[0]!;
      const p = buildPatch(cb, [{ op: 0, index: J("mute", A), value: valMute(true, 0) }]);
      rig.edge.appStateHandler = (req) => {
        if (req.collection === "regular") return { error: 429 };
        if (req.collection === "critical_block" && req.version === 0) return { patches: [p.bytes], version: 1 };
        return undefined;
      };
      await pollUntil(() => rig.asErr().some((l) => errColl(l) === 4), 30000, 100, "AS-E429 for regular");
      expect(errCode(rig.asErr().find((l) => errColl(l) === 4)!)).toBe(429);
      expect(rig.state("critical_block")?.version).toBe(1);
      expect(rig.chat(A).is_muted).toBe(1);
      const n = rig.edge.appStateRequests.length;
      await sleep(1500);
      expect(rig.edge.appStateRequests.length).toBe(n); // backed off (60 s)
    } finally {
      await rig.stop();
    }
  }, T);
});
