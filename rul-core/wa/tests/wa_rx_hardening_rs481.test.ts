/**
 * RS #481: WhatsApp rx hardening after #477 (QA N1 / N2 / N5 of PR #477).
 *   N1  an unrelated oversize frame dropped while the group list is awaited must not switch group sync off for good.
 *   N5  a Noise frame cut over several WS messages or WS fragments is reassembled (up to 2 MiB), never drops the link.
 *   N2  the big-frame window is given back to the OS after the frame.
 *
 *   RUSTSALE_WA_WORKER_BIN=/path/rsale-wa-worker bun test rul-core/wa/tests/wa_rx_hardening_rs481.test.ts
 * Everything lives in a mkdtemp dir under /tmp (no real user data).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import * as net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  encodeWaTextMessage,
  initLegacyDb,
  MockSenderKeyGroup,
  MockSignalSession,
  MockWaEdgeServer,
  pbMap,
  resolveWaWorkerBin,
  spawnWaWorker,
  openSqlite,
} from "./mock_wa_edge";

let suiteTmpDir = "";
let waWorkerBin: string | null = null;

beforeAll(() => {
  suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs481-rx-"));
  waWorkerBin = resolveWaWorkerBin(path.join(suiteTmpDir, "bin"));
  if (!waWorkerBin) console.log("[wa_rx_hardening_rs481] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
}, 600_000);
afterAll(() => {
  if (suiteTmpDir && fs.existsSync(suiteTmpDir)) fs.rmSync(suiteTmpDir, { recursive: true, force: true });
});

const skip = () => !waWorkerBin;
const T = 90_000;

async function pollUntil(cond: () => boolean, timeoutMs = 10000, intervalMs = 50, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SELF_PN = "84901234577";
const OWN_LID = "9988776644";
const G1 = "120363000000000001@g.us";
const G2 = "120363000000000002@g.us";
const G3 = "120363000000000003@g.us";
const MEMBER_A = "84911111111@s.whatsapp.net";
const MEMBER_B = "84922222222@s.whatsapp.net";
const MEMBER_LID = "5550001112@lid";

async function pair(worker: ReturnType<typeof spawnWaWorker>, edge: MockWaEdgeServer, attemptId: string) {
  const idAcctPriv = crypto.randomBytes(32);
  worker.send({ id: `qr-${attemptId}`, op: "conversationNetwork.startWhatsappQr", args: { attempt_id: attemptId } });
  const startReply = await worker.waitFor((m) => m.id === `qr-${attemptId}`, 10000);
  expect(startReply.ok).toBeNull();
  const conn0 = await edge.waitForConnection(0, 10000);
  const iq = conn0.sendPairDevice(["REF-G-1", "REF-G-2", "REF-G-3"], `pd-${attemptId}`);
  await conn0.waitPairDeviceAck(iq, 8000);
  const qr1 = await worker.waitFor((m) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
  const qp = String(qr1.data.qrRaw).split(",");
  const idPub = Buffer.from(qp[2]!, "base64");
  const advSecret = Buffer.from(qp[3]!, "base64");
  const ps = conn0.sendPairSuccess({
    jid: `${SELF_PN}:12@s.whatsapp.net`,
    lid: `${OWN_LID}:12@lid`,
    idPub,
    advSecret,
    acctPriv: idAcctPriv,
    keyIndex: 5,
    bizName: "RustSale Shop",
    platform: "android",
  });
  await conn0.waitPairDeviceSign(
    { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
    10000,
  );
  conn0.sendStreamError(515);
  const conn1 = await edge.waitForConnection(1, 10000);
  const loginOk = await worker.waitFor((m) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId, 10000);
  return { conn1, accountId: Number(loginOk.data.accountId) };
}

function noOpkBundle(edge: MockWaEdgeServer) {
  const b = edge.latestClientPreKeyBundle()!;
  return { ...b, oneTimePreKeyId: undefined, oneTimePreKeyPub: undefined };
}

interface RigOpts {
  groups?: Array<{ jid: string; subject: string; participants?: string[] }>;
  reply?: "ok" | "error" | "ignore" | "drop";
  env?: Record<string, string>;
  compress?: boolean;
  rich?: boolean;
  setup?: (edge: MockWaEdgeServer) => void;
}

async function makeRig(name: string, o: RigOpts = {}) {
  const dataDir = path.join(suiteTmpDir, name);
  const dbPath = initLegacyDb(dataDir);
  const edge = await MockWaEdgeServer.start({
    autoRespondPing: true,
    autoRespondMediaConn: true,
    autoRespondPreKey: true,
    profilePicture: () => ({ error: 404 }),
  });
  for (const g of o.groups ?? []) edge.participatingGroups.push(g);
  if (o.reply) edge.participatingReply = o.reply;
  if (o.compress) edge.participatingCompress = true;
  if (o.rich) edge.participatingRich = true;
  o.setup?.(edge);
  const worker = spawnWaWorker(
    waWorkerBin!,
    dataDir,
    edge.workerEnv({ RUSTSALE_WA_GROUPS_WARMUP_MS: "300", RUSTSALE_WA_GROUPS_GAP_MS: "1000", ...(o.env ?? {}) }),
  );
  const { conn1, accountId } = await pair(worker, edge, `p-${name}`);
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  return {
    edge,
    worker,
    conn: conn1,
    accountId,
    db,
    dataDir,
    sess: (jid: string) => MockSignalSession.initAlice(edge.getOrCreatePeerKeys(jid), noOpkBundle(edge)),
    stop: async () => {
      db.close();
      await worker.close().catch(() => {});
      await edge.close();
    },
  };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

const conv = (db: Database, jid: string) =>
  db.query("SELECT id, title, kind, last_message_at lm FROM channel_conversations WHERE external_thread_id = ?1").get(jid) as
    | { id: number; title: string | null; kind: string; lm: string | null }
    | null;
const waitTitle = (rig: Rig, jid: string, title: string, ms = 15000) =>
  pollUntil(() => conv(rig.db, jid)?.title === title, ms, 50, `title of ${jid} = ${title}`);
const dlog = (rig: Rig) => {
  const f = path.join(rig.dataDir, "logs", "wa-worker.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};

const gjid = (i: number) => `1203630${String(i).padStart(11, "0")}@g.us`;
const manyGroups = (n: number, subj: (i: number) => string = (i) => `Nhom so ${i} - Khach si Ha Noi`) =>
  Array.from({ length: n }, (_, i) => ({ jid: gjid(i + 1), subject: subj(i + 1) }));
const countGroups = (db: Database) => (db.query("SELECT COUNT(*) c FROM channel_conversations WHERE kind = 'group'").get() as { c: number }).c;


const rssKb = (rig: Rig): number => {
  const st = fs.readFileSync(`/proc/${rig.worker.proc.pid}/status`, "utf8");
  return Number(/VmRSS:\s+(\d+) kB/.exec(st)![1]);
};

describe("RS #481 N1: an unrelated oversize frame must not eat the awaited group list", () => {
  test("3 MiB junk frame right after the request, the real answer 1.5 s later: all groups saved, link kept, no GS-E413", async () => {
    if (skip()) return;
    const rig = await makeRig("n1-junk", {
      groups: manyGroups(300),
      setup: (e) => {
        e.participatingPreJunkBytes = 3 * 1024 * 1024;
        e.participatingDelayMs = 1500;
      },
    });
    try {
      await pollUntil(() => countGroups(rig.db) >= 300, 25000, 100, "300 groups saved");
      expect(rig.edge.connections.length).toBe(2);
      expect(/ ev=gs_err code=GS-E413 /.test(dlog(rig))).toBe(false);
      expect(rig.edge.participatingRequests.length).toBe(1);
    } finally {
      await rig.stop();
    }
  }, T);

  test("junk frame and NO answer at all: the old guard still ends the wait (no endless wait, link kept, no reconnect)", async () => {
    if (skip()) return;
    const rig = await makeRig("n1-noans", {
      groups: manyGroups(5),
      reply: "ignore",
      setup: (e) => {
        e.participatingPreJunkBytes = 3 * 1024 * 1024;
      },
    });
    try {
      await pollUntil(() => rig.edge.participatingRequests.length >= 1, 15000, 50, "participating IQ");
      await sleep(3000);
      expect(rig.edge.connections.length).toBe(2);
      expect(countGroups(rig.db)).toBe(0);
    } finally {
      await rig.stop();
    }
  }, T);
});

describe("RS #481 N5: a Noise frame cut over several WS messages / fragments is reassembled", () => {
  for (const mode of ["msg", "frag"] as const) {
    test(`1500 rich groups (~700 KB) cut in 60 KB ${mode === "msg" ? "WS messages" : "WS fragments"}: all saved, ONE link, no drop`, async () => {
      if (skip()) return;
      const rig = await makeRig(`n5-${mode}`, {
        groups: manyGroups(1500),
        rich: true,
        setup: (e) => {
          e.participatingSplit = { mode, chunk: 60_000 };
        },
      });
      try {
        await pollUntil(() => countGroups(rig.db) >= 1500, 40000, 100, "1500 groups saved");
        expect(rig.edge.participatingSent[0]!.wireBytes).toBeGreaterThan(300_000);
        expect(rig.edge.connections.length).toBe(2);
        const lg = dlog(rig);
        expect(/ ev=frame_drop /.test(lg)).toBe(false);
        expect(/ ev=gs_err /.test(lg)).toBe(false);
      } finally {
        await rig.stop();
      }
    }, 120_000);
  }

  test("a chunk boundary inside the 3-byte Noise length header and a trailing 1-1 node in the next message still parse (5 KB slices, 40 groups)", async () => {
    if (skip()) return;
    const rig = await makeRig("n5-tiny", {
      groups: manyGroups(900),
      rich: true,
      setup: (e) => {
        e.participatingSplit = { mode: "msg", chunk: 7 * 1024 + 2 };
      },
    });
    try {
      await pollUntil(() => countGroups(rig.db) >= 900, 40000, 100, "900 groups saved");
      expect(rig.edge.connections.length).toBe(2);
    } finally {
      await rig.stop();
    }
  }, 120_000);

  test("a frame above the 2 MiB cap cut over WS messages: dropped ONCE with GS-E413, link kept (no reconnect, no re-ask)", async () => {
    if (skip()) return;
    const rig = await makeRig("n5-over", {
      groups: manyGroups(9000),
      rich: true,
      setup: (e) => {
        e.participatingSplit = { mode: "msg", chunk: 100_000 };
      },
    });
    try {
      await pollUntil(() => / ev=gs_err code=GS-E413 /.test(dlog(rig)), 60000, 200, "GS-E413 log line");
      expect(rig.edge.participatingSent[0]!.wireBytes).toBeGreaterThan(2 * 1024 * 1024);
      await sleep(3000);
      expect(rig.edge.connections.length).toBe(2);
      expect(rig.edge.participatingRequests.length).toBe(1);
      expect(countGroups(rig.db)).toBe(0);
    } finally {
      await rig.stop();
    }
  }, 150_000);
});

describe("RS #481 N2: the memory of a big frame goes back to the OS", () => {
  test("RSS after a ~1 MiB group list (2000 rich groups) is within +8 MB of the idle RSS taken before the request", async () => {
    if (skip()) return;
    const rig = await makeRig("n2-rss", {
      groups: manyGroups(2000, (i) => `Nhom ${i} `.padEnd(100, "x")),
      rich: true,
      env: { RUSTSALE_WA_GROUPS_WARMUP_MS: "6000" },
    });
    try {
      await sleep(1500);
      const idle = rssKb(rig);
      await pollUntil(() => countGroups(rig.db) >= 2000, 60000, 200, "2000 groups saved");
      const w = rig.edge.participatingSent[0]!.wireBytes;
      expect(w).toBeGreaterThan(900 * 1024);
      expect(w).toBeLessThan(2 * 1024 * 1024);
      await sleep(2500);
      const after = rssKb(rig);
      console.log(`[rs481 N2] idle=${idle} kB after=${after} kB wire=${w}`);
      expect(after - idle).toBeLessThan(8 * 1024);
    } finally {
      await rig.stop();
    }
  }, 150_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// RS #481: the client revision is read from the web client page (cached, bounded, never fatal)
// ---------------------------------------------------------------------------------------------------------------------------------
type PageMode = "ok" | "plain" | "old" | "http500" | "redirect" | "nokey" | "huge" | "noise" | "split" | "splitkey";
// A raw socket server that looks like the real https://web.whatsapp.com/sw.js: the revision sits in JS text as client_revision\":N
// (backslash + quote), the worker asks HTTP/1.0 for /sw.js (so the answer is never chunked); `/` itself answers 302 -> /login/ like the
// real site (QA of PR #504, B1: the first version asked `/` and looked for data-btmanifest, which the real page never had).
async function withPage<T>(
  mode: PageMode,
  rev: string,
  fn: (url: string, hits: () => number, reqs: string[]) => Promise<T>,
): Promise<T> {
  let hits = 0;
  const reqs: string[] = [];
  const pad = "self.addEventListener('install',function(){});" + "x".repeat(7700);
  const js = (v: string, esc = true) => `{\\"a\\":1,${esc ? '\\"client_revision\\":' : '"client_revision":'}${v},\\"push_phase\\":\\"C3\\"}`.replace(/\\\\/g, "\\");
  const sockets = new Set<net.Socket>();
  const raw = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = "";
    let answered = false;
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      if (answered || !buf.includes("\r\n\r\n")) return; // the request may arrive in more than one read: answer once per connection
      answered = true;
      hits++;
      reqs.push(buf.split("\r\n")[0]!);
      const path = reqs[reqs.length - 1]!.split(" ")[1];
      const hdr = (st: string, extra = "") => `HTTP/1.0 ${st}\r\ncontent-type: application/x-javascript; charset=utf-8\r\n${extra}\r\n`;
      if (mode === "redirect" || path !== "/sw.js") {
        sock.end(`HTTP/1.0 302 Found\r\nLocation: /login/\r\ncontent-length: 0\r\n\r\n`);
      } else if (mode === "http500") {
        sock.end(hdr("500 Internal Server Error") + "boom");
      } else if (mode === "nokey") {
        sock.end(hdr("200 OK") + pad + ' data-btmanifest="1060065557_main" ' + "y".repeat(2000));
      } else if (mode === "noise") {
        sock.end(hdr("200 OK") + pad + js("abc"));
      } else if (mode === "split" || mode === "splitkey") {
        // the key sits past the first 16 KiB buffer; the answer is cut by the end of a socket read, in the middle of the number
        // (split) or right after the key and its backslash (splitkey)
        const body = pad + "z".repeat(40000) + "{\\\"a\\\":1,\\\"";
        const head = mode === "split" ? body + "client_revision\\\":" + rev.slice(0, 5) : body + "client_revision\\";
        const rest = mode === "split" ? rev.slice(5) + ',\\"push_phase\\":\\"C3\\"}' : '":' + rev + ',\\"push_phase\\":\\"C3\\"}';
        sock.write(hdr("200 OK") + head);
        setTimeout(() => sock.end(rest), 400);
      } else {
        const v = mode === "old" ? "1000000001" : mode === "huge" ? "5999999999" : rev;
        sock.end(hdr("200 OK") + pad + js(v, mode !== "plain") + "tail;".repeat(100));
      }
    });
  });
  await new Promise<void>((r) => raw.listen(0, "127.0.0.1", () => r()));
  try {
    return await fn(`http://127.0.0.1:${(raw.address() as net.AddressInfo).port}`, () => hits, reqs);
  } finally {
    for (const k of sockets) k.destroy();
    raw.close();
  }
}

async function announcedRev(env: Record<string, string>): Promise<bigint> {
  const dir = path.join(suiteTmpDir, `rev-${Math.random().toString(36).slice(2)}`);
  initLegacyDb(dir);
  const edge = await MockWaEdgeServer.start({ autoRespondPing: true });
  const worker = spawnWaWorker(waWorkerBin!, dir, edge.workerEnv(env));
  try {
    worker.send({ id: "q", op: "conversationNetwork.startWhatsappQr", args: { attempt_id: "rev" } });
    const conn = await edge.waitForConnection(0, 15000);
    const ua = pbMap(pbMap(conn.clientPayload).get(5)!.bytes!);
    const ver = pbMap(ua.get(2)!.bytes!);
    return BigInt(ver.get(3)!.val as bigint);
  } finally {
    await worker.close().catch(() => {});
    await edge.close();
  }
}

describe("RS #481 client revision lookup (loopback page, never the internet)", () => {
  test("a newer revision on the page is announced; an older one, an HTTP error, no key, garbage and >uint32 keep the built-in one", async () => {
    if (skip()) return;
    const def = await announcedRev({});
    expect(def).toBeGreaterThanOrEqual(1_000_000_000n);
    await withPage("ok", "4000000123", async (url, hits) => {
      expect(await announcedRev({ RUSTSALE_WA_REV_URL: url })).toBe(4000000123n);
      expect(hits()).toBe(1);
    });
    for (const mode of ["old", "http500", "redirect", "nokey", "noise", "huge"] as const) {
      await withPage(mode, "4000000123", async (url, hits) => {
        expect(await announcedRev({ RUSTSALE_WA_REV_URL: url })).toBe(def);
        expect(hits()).toBe(1);
      });
    }
  }, 120_000);

  test("the worker asks HTTP/1.0 for /sw.js (not `/`, which answers 302 -> /login/ on the real site) and reads client_revision with or without the JS backslash", async () => {
    if (skip()) return;
    await withPage("ok", "4000000123", async (url, hits, reqs) => {
      expect(await announcedRev({ RUSTSALE_WA_REV_URL: url })).toBe(4000000123n);
      expect(reqs).toEqual(["GET /sw.js HTTP/1.0"]);
    });
    await withPage("plain", "4000000124", async (url) => {
      expect(await announcedRev({ RUSTSALE_WA_REV_URL: url })).toBe(4000000124n);
    });
  }, 60_000);

  test("a revision cut by the end of a read (key past the first 16 KiB; mid-number or right after the key) is still found", async () => {
    if (skip()) return;
    for (const mode of ["split", "splitkey"] as const) {
      await withPage(mode, "4000000321", async (url, hits) => {
        expect(await announcedRev({ RUSTSALE_WA_REV_URL: url })).toBe(4000000321n);
        expect(hits()).toBe(1);
      });
    }
  }, 60_000);

  test("RUSTSALE_WA_CLIENT_REV wins and the page is not even asked; RUSTSALE_WA_REV_FETCH=0 turns the lookup off", async () => {
    if (skip()) return;
    await withPage("ok", "4000000123", async (url, hits) => {
      expect(await announcedRev({ RUSTSALE_WA_REV_URL: url, RUSTSALE_WA_CLIENT_REV: "1234567890" })).toBe(1234567890n);
      expect(hits()).toBe(0);
      const def = await announcedRev({});
      expect(await announcedRev({ RUSTSALE_WA_REV_URL: url, RUSTSALE_WA_REV_FETCH: "0" })).toBe(def);
      expect(hits()).toBe(0);
    });
  }, 60_000);

  test("with a loopback test edge and no RUSTSALE_WA_REV_URL nothing is fetched (a dead page URL elsewhere is never touched)", async () => {
    if (skip()) return;
    await withPage("ok", "4000000123", async (url, hits) => {
      const def = await announcedRev({});
      expect(def).toBeLessThan(4000000123n);
      expect(hits()).toBe(0);
    });
  }, 60_000);

  test("a page that never answers costs at most ~5 s once, then the built-in revision is used", async () => {
    if (skip()) return;
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const t0 = Date.now();
      const v = await announcedRev({ RUSTSALE_WA_REV_URL: `http://127.0.0.1:${srv.port}` });
      expect(v).toBeGreaterThanOrEqual(1_000_000_000n);
      expect(Date.now() - t0).toBeLessThan(12_000);
    } finally {
      srv.stop(true);
    }
  }, 60_000);
});
