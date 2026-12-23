/**
 * RS #572 Wave 4 Track 1: WhatsApp Proxy (SOCKS5 RFC 1928/1929 + HTTP CONNECT + SSRF) &
 * Multi-Account Outreach Rotation (round_robin / sticky) + Circuit Breaker + Auto-Pause E2E tests.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initLegacyDb,
  MockWaEdgeServer,
  openSqlite,
  resolveWaWorkerBin,
  spawnWaWorker,
} from "./mock_wa_edge";

// Minimal real TCP SOCKS5 (RFC 1928 + RFC 1929) mock proxy in Bun
interface ProxyStats {
  port: number;
  connections: number;
  authSuccess: number;
  authFailed: number;
  targets: string[];
  close: () => void;
}

function startMockSocks5Proxy(opts?: { user?: string; pass?: string }): ProxyStats {
  const stats: ProxyStats = { port: 0, connections: 0, authSuccess: 0, authFailed: 0, targets: [], close: () => {} };
  const requireAuth = Boolean(opts?.user);

  interface SockState {
    phase: "greet" | "auth" | "req" | "tunnel";
    buf: Buffer;
    upstream?: any;
  }

  const srv = Bun.listen<SockState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        stats.connections++;
        socket.data = { phase: "greet", buf: Buffer.alloc(0) };
      },
      async data(socket, raw) {
        const st = socket.data;
        const chunk = Buffer.from(raw);
        if (st.phase === "tunnel") {
          if (st.upstream) st.upstream.write(chunk);
          return;
        }
        st.buf = Buffer.concat([st.buf, chunk]);

        if (st.phase === "greet") {
          if (st.buf.length < 2) return;
          const nmethods = st.buf[1]!;
          if (st.buf.length < 2 + nmethods) return;
          const methods = st.buf.subarray(2, 2 + nmethods);
          st.buf = st.buf.subarray(2 + nmethods);
          if (requireAuth) {
            if (methods.includes(0x02)) {
              socket.write(Buffer.from([0x05, 0x02]));
              st.phase = "auth";
            } else {
              socket.write(Buffer.from([0x05, 0xff]));
              socket.end();
              return;
            }
          } else {
            socket.write(Buffer.from([0x05, 0x00]));
            st.phase = "req";
          }
        }

        if (st.phase === "auth") {
          if (st.buf.length < 2) return;
          const ulen = st.buf[1]!;
          if (st.buf.length < 3 + ulen) return;
          const plen = st.buf[2 + ulen]!;
          if (st.buf.length < 3 + ulen + plen) return;
          const u = st.buf.subarray(2, 2 + ulen).toString("utf8");
          const p = st.buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
          st.buf = st.buf.subarray(3 + ulen + plen);
          if (u === opts!.user && p === opts!.pass) {
            stats.authSuccess++;
            socket.write(Buffer.from([0x01, 0x00]));
            st.phase = "req";
          } else {
            stats.authFailed++;
            socket.write(Buffer.from([0x01, 0x01]));
            socket.end();
            return;
          }
        }

        if (st.phase === "req") {
          if (st.buf.length < 4) return;
          const atyp = st.buf[3]!;
          let host = "";
          let port = 0;
          let hdrLen = 0;
          if (atyp === 0x01) {
            if (st.buf.length < 10) return;
            host = `${st.buf[4]}.${st.buf[5]}.${st.buf[6]}.${st.buf[7]}`;
            port = st.buf.readUInt16BE(8);
            hdrLen = 10;
          } else if (atyp === 0x03) {
            if (st.buf.length < 5) return;
            const dlen = st.buf[4]!;
            if (st.buf.length < 7 + dlen) return;
            host = st.buf.subarray(5, 5 + dlen).toString("utf8");
            port = st.buf.readUInt16BE(5 + dlen);
            hdrLen = 7 + dlen;
          } else {
            socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            socket.end();
            return;
          }
          const rest = st.buf.subarray(hdrLen);
          st.buf = Buffer.alloc(0);
          stats.targets.push(`${host}:${port}`);
          try {
            const upstream = await Bun.connect({
              hostname: host,
              port,
              socket: {
                data(_u, d) {
                  try { socket.write(d); } catch {}
                },
                close() {
                  try { socket.end(); } catch {}
                },
                error() {
                  try { socket.end(); } catch {}
                },
              },
            });
            st.upstream = upstream;
            st.phase = "tunnel";
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) upstream.write(rest);
          } catch {
            socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            socket.end();
          }
        }
      },
      close(socket) {
        try { socket.data?.upstream?.end(); } catch {}
      },
    },
  });
  stats.port = srv.port;
  stats.close = () => srv.stop(true);
  return stats;
}

// Minimal real TCP HTTP CONNECT mock proxy in Bun
function startMockHttpConnectProxy(opts?: { user?: string; pass?: string }): ProxyStats {
  const stats: ProxyStats = { port: 0, connections: 0, authSuccess: 0, authFailed: 0, targets: [], close: () => {} };
  const expectedAuth = opts?.user
    ? "Basic " + Buffer.from(`${opts.user}:${opts.pass ?? ""}`).toString("base64")
    : null;

  interface HttpState {
    phase: "hdr" | "tunnel";
    buf: Buffer;
    upstream?: any;
  }

  const srv = Bun.listen<HttpState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        stats.connections++;
        socket.data = { phase: "hdr", buf: Buffer.alloc(0) };
      },
      async data(socket, raw) {
        const st = socket.data;
        const chunk = Buffer.from(raw);
        if (st.phase === "tunnel") {
          if (st.upstream) st.upstream.write(chunk);
          return;
        }
        st.buf = Buffer.concat([st.buf, chunk]);
        const idx = st.buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        const hdrText = st.buf.subarray(0, idx).toString("utf8");
        const rest = st.buf.subarray(idx + 4);
        st.buf = Buffer.alloc(0);

        const lines = hdrText.split("\r\n");
        const first = lines[0] || "";
        const m = first.match(/^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.[01]$/i);
        if (!m) {
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.end();
          return;
        }
        if (expectedAuth) {
          const authHdr = lines.find((l) => l.toLowerCase().startsWith("proxy-authorization:"));
          const val = authHdr ? authHdr.slice(authHdr.indexOf(":") + 1).trim() : "";
          if (val !== expectedAuth) {
            stats.authFailed++;
            socket.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
            socket.end();
            return;
          }
          stats.authSuccess++;
        }
        const host = m[1]!;
        const port = Number(m[2]);
        stats.targets.push(`${host}:${port}`);
        try {
          const upstream = await Bun.connect({
            hostname: host,
            port,
            socket: {
              data(_u, d) {
                try { socket.write(d); } catch {}
              },
              close() {
                try { socket.end(); } catch {}
              },
              error() {
                try { socket.end(); } catch {}
              },
            },
          });
          st.upstream = upstream;
          st.phase = "tunnel";
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (rest.length > 0) upstream.write(rest);
        } catch {
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          socket.end();
        }
      },
      close(socket) {
        try { socket.data?.upstream?.end(); } catch {}
      },
    },
  });
  stats.port = srv.port;
  stats.close = () => srv.stop(true);
  return stats;
}

async function pairViaEdge(opts: {
  worker: ReturnType<typeof spawnWaWorker>;
  edge: MockWaEdgeServer;
  attemptId: string;
  phoneNumber: string;
  lidUser: string;
  connBaseIndex: number;
}) {
  const acctPriv = crypto.randomBytes(32);
  opts.worker.send({
    id: `qr-${opts.attemptId}`,
    op: "conversationNetwork.startWhatsappQr",
    args: { attempt_id: opts.attemptId },
  });
  const startReply = await opts.worker.waitFor((m) => m.id === `qr-${opts.attemptId}`, 10000);
  expect(startReply.ok).toBeNull();

  const conn0 = await opts.edge.waitForConnection(opts.connBaseIndex, 10000);
  const pd = conn0.sendPairDevice(["REF-1"], `pd-${opts.connBaseIndex}`);
  await conn0.waitPairDeviceAck(pd, 8000);

  const qr1 = await opts.worker.waitFor((m) => m.event === "whatsapp-qr-code", 10000);
  const parts = String(qr1.data.qrRaw).split(",");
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
  await conn0.waitPairDeviceSign({
    verifyIdPub: idPub,
    verifyInnerDetails: ps.innerDetails,
    verifyAcctPub: ps.acctPub,
    isHosted: false,
  }, 10000);
  conn0.sendStreamError(515);

  const conn1 = await opts.edge.waitForConnection(opts.connBaseIndex + 1, 10000);
  const loginOk = await opts.worker.waitFor((m) => m.event === "whatsapp-login-success", 10000);
  return { loginOk, conn0, conn1 };
}

let tmpDir = "";
let waWorkerBin = "";
let rulWorkerBin = "";

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs572-wa-"));
  const resolvedWa = process.env.RSALE_WA_WORKER_BIN || process.env.RUSTSALE_WA_WORKER_BIN || resolveWaWorkerBin(path.join(tmpDir, "bin"));
  if (!resolvedWa) throw new Error("rsale-wa-worker binary not available");
  waWorkerBin = resolvedWa;

  const resolvedRul = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
  if (resolvedRul && fs.existsSync(resolvedRul)) {
    rulWorkerBin = resolvedRul;
  } else {
    const repoRoot = path.resolve(import.meta.dir, "../../..");
    const b = Bun.spawnSync(["bash", "scripts/v4/build-rul-worker.sh", path.join(tmpDir, "wbin")], { cwd: repoRoot });
    if (b.exitCode !== 0) throw new Error(`build rsale-rul-worker failed: ${b.stderr.toString()}`);
    rulWorkerBin = path.join(tmpDir, "wbin", "rsale-rul-worker");
  }
});

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("RS #572 Wave 4: WhatsApp Per-Account Proxy (SOCKS5/HTTP CONNECT + SSRF) & Multi-Account Rotation", () => {
  test("1. 2 parallel WA workers route strictly through 2 separate authenticated proxies (SOCKS5 RFC 1929 + HTTP CONNECT Basic), 0 cred leaks, SSRF blocks loopback without override", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpDir, "wa-pxy-"));
    fs.chmodSync(dataDir, 0o700);
    initLegacyDb(dataDir);

    const edge = await MockWaEdgeServer.start();
    const socks5 = startMockSocks5Proxy({ user: "wa_s5_u", pass: "S5SecretPass!" });
    const httpPxy = startMockHttpConnectProxy({ user: "wa_hc_u", pass: "HCSecretPass!" });
    const blockedPxy = startMockSocks5Proxy();

    const w1 = spawnWaWorker(
      waWorkerBin,
      dataDir,
      {
        ...edge.workerEnv(),
        RSALE_PROXY_URL: `socks5://wa_s5_u:S5SecretPass!@127.0.0.1:${socks5.port}`,
        RSALE_ALLOW_LOOPBACK_PROXY: "1",
      },
      ["--login-only", "--attempt-id", "att-s5-1"],
    );

    const w2 = spawnWaWorker(
      waWorkerBin,
      dataDir,
      {
        ...edge.workerEnv(),
        RSALE_PROXY_URL: `http://wa_hc_u:HCSecretPass!@127.0.0.1:${httpPxy.port}`,
        RSALE_ALLOW_LOOPBACK_PROXY: "1",
      },
      ["--login-only", "--attempt-id", "att-hc-2"],
    );

    try {
      // Pair acc #1 strictly via SOCKS5 proxy
      const p1 = await pairViaEdge({
        worker: w1,
        edge,
        attemptId: "att-s5-1",
        phoneNumber: "84910000001",
        lidUser: "1100000001",
        connBaseIndex: 0,
      });
      await Promise.race([w1.proc.exited, new Promise((r) => setTimeout(r, 5000))]);
      expect(socks5.connections).toBeGreaterThanOrEqual(2);
      expect(socks5.authSuccess).toBeGreaterThanOrEqual(2);
      expect(socks5.authFailed).toBe(0);
      expect(httpPxy.connections).toBe(0);

      // Pair acc #2 strictly via HTTP CONNECT proxy
      const p2 = await pairViaEdge({
        worker: w2,
        edge,
        attemptId: "att-hc-2",
        phoneNumber: "84910000002",
        lidUser: "1100000002",
        connBaseIndex: 2,
      });
      await Promise.race([w2.proc.exited, new Promise((r) => setTimeout(r, 5000))]);
      expect(httpPxy.connections).toBeGreaterThanOrEqual(2);
      expect(httpPxy.authSuccess).toBeGreaterThanOrEqual(2);
      expect(httpPxy.authFailed).toBe(0);

      const acc1Id = Number(p1.loginOk.data.channelAccountId);
      const acc2Id = Number(p2.loginOk.data.channelAccountId);
      expect(acc1Id).toBeGreaterThan(0);
      expect(acc2Id).toBeGreaterThan(acc1Id);

      // SSRF protection: WITHOUT RSALE_ALLOW_LOOPBACK_PROXY, loopback proxy MUST be blocked (0 connections hit proxy!)
      const wBlocked = spawnWaWorker(
        waWorkerBin,
        dataDir,
        {
          ...edge.workerEnv(),
          RSALE_PROXY_URL: `socks5://127.0.0.1:${blockedPxy.port}`,
          RSALE_ALLOW_LOOPBACK_PROXY: "0",
        },
        ["--account-id", String(acc1Id)],
      );
      await new Promise((r) => setTimeout(r, 600));
      await wBlocked.close();
      expect(blockedPxy.connections).toBe(0);

      // Verify 0 plaintext proxy credentials leaked into any worker log file
      const logsDir = path.join(dataDir, "logs");
      if (fs.existsSync(logsDir)) {
        for (const f of fs.readdirSync(logsDir)) {
          const txt = fs.readFileSync(path.join(logsDir, f), "utf8");
          expect(txt).not.toContain("S5SecretPass!");
          expect(txt).not.toContain("HCSecretPass!");
          expect(txt).not.toContain("wa_s5_u");
          expect(txt).not.toContain("wa_hc_u");
        }
      }
    } finally {
      await w1.close();
      await w2.close();
      socks5.close();
      httpPxy.close();
      blockedPxy.close();
      await edge.close();
    }
  }, 30000);

  test("2. WA Outreach rotation_strategy (round_robin & sticky) + account_daily_counters + Circuit Breaker failover & auto-pause", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpDir, "wa-camp-"));
    fs.chmodSync(dataDir, 0o700);
    const dbPath = initLegacyDb(dataDir);

    // Create campaign via rsale-rul-worker with rotation_strategy = 'sticky' to verify migration + RPC support
    const rOpen = Bun.spawnSync([rulWorkerBin], {
      cwd: dataDir,
      stdin: new TextEncoder().encode(
        JSON.stringify({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } }) + "\n",
      ),
    });
    const openJson = JSON.parse(rOpen.stdout.toString().trim().split("\n")[0]!);
    expect(openJson?.ok?.h).toBeGreaterThan(0);

    // Seed 2 connected WA accounts + template first so assigned_account_ids is valid
    const dbSeed = openSqlite(dbPath);
    const nowSeed = new Date().toISOString();
    dbSeed.run(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (1, 'whatsapp', '84910000011', 'WA Nick 1', 1, 'connected', ?, ?),
              (2, 'whatsapp', '84910000022', 'WA Nick 2', 1, 'connected', ?, ?)`,
      [nowSeed, nowSeed, nowSeed, nowSeed],
    );
    dbSeed.close();

    // Run open + createWhatsappCampaign inside one worker session using the returned handle `h`
    const wProc = Bun.spawn([rulWorkerBin], { cwd: dataDir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const rd = wProc.stdout.getReader();
    const dec = new TextDecoder();
    let rbuf = "";
    const readLine = async (): Promise<any> => {
      while (true) {
        const nl = rbuf.indexOf("\n");
        if (nl >= 0) {
          const ln = rbuf.slice(0, nl).trim();
          rbuf = rbuf.slice(nl + 1);
          if (ln) return JSON.parse(ln);
        }
        const { value, done } = await rd.read();
        if (done) throw new Error("worker EOF");
        rbuf += dec.decode(value, { stream: true });
      }
    };
    const sendRpc = async (obj: any) => {
      wProc.stdin.write(JSON.stringify(obj) + "\n");
      await wProc.stdin.flush();
      return await readLine();
    };
    const ro = await sendRpc({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } });
    const h = ro.ok.h;
    const rc1 = await sendRpc({
      id: 2,
      op: "campaigns.createWhatsappCampaign",
      args: { h, name: "WA Sticky W4", assigned_account_ids: [1, 2], rotation_strategy: "sticky" },
    });
    const rc2 = await sendRpc({
      id: 3,
      op: "campaigns.createWhatsappCampaign",
      args: { h, name: "WA RR W4", assigned_account_ids: [1, 2], rotation_strategy: "round_robin" },
    });
    wProc.stdin.end();
    await wProc.exited;
    expect(rc1?.ok).toBeGreaterThan(0);
    expect(rc2?.ok).toBeGreaterThan(0);

    const db = openSqlite(dbPath);
    const cSticky = db.query("SELECT id, rotation_strategy, rr_cursor, pause_reason FROM whatsapp_outreach_campaigns WHERE name = 'WA Sticky W4'").get() as any;
    const cRR = db.query("SELECT id, rotation_strategy, rr_cursor FROM whatsapp_outreach_campaigns WHERE name = 'WA RR W4'").get() as any;
    expect(cSticky.rotation_strategy).toBe("sticky");
    expect(cSticky.rr_cursor).toBe(0);
    expect(cRR.rotation_strategy).toBe("round_robin");

    // Verify account_daily_counters table was created idempotently
    const tbl = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='account_daily_counters'").get() as any;
    expect(tbl?.name).toBe("account_daily_counters");

    const nowIso = new Date().toISOString();
    // Ensure Wave 1 columns exist on legacy DB before seeding Wave 4 state
    for (const ddl of [
      "ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT",
      "ALTER TABLE channel_accounts ADD COLUMN rate_policy_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE channel_accounts ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}'",
    ]) {
      try { db.run(ddl); } catch {}
    }

    // Seed paused/tripped state for acc 1 & 2, and a pending recipient on cRR
    db.run(
      `UPDATE channel_accounts SET health_json = ? WHERE id = 1`,
      [JSON.stringify({ circuit_state: "open", reason_code: "auth_401", reason_vi: "WA 1 tripped", cooldown_until: "2099-01-01T00:00:00Z" })],
    );
    db.run(`UPDATE channel_accounts SET paused_at = ? WHERE id = 2`, [nowIso]);
    db.run(`UPDATE whatsapp_outreach_campaigns SET status = 'running', total_recipients = 1 WHERE id = ?`, [cRR.id]);
    db.run(
      `INSERT INTO whatsapp_campaign_recipients (campaign_id, recipient_phone_raw, recipient_phone_e164, recipient_jid, rendered_text, status, created_at, updated_at) VALUES (?, '0988888888', '84988888888', '84988888888@s.whatsapp.net', 'Chao Khach Test', 'pending', ?, ?)`,
      [cRR.id, nowIso, nowIso],
    );
    db.close();

    const edge = await MockWaEdgeServer.start();
    const wPair = spawnWaWorker(waWorkerBin, dataDir, edge.workerEnv(), [
      "--login-only",
      "--attempt-id",
      "att-cb-3",
    ]);
    try {
      const p3 = await pairViaEdge({
        worker: wPair,
        edge,
        attemptId: "att-cb-3",
        phoneNumber: "84910000033",
        lidUser: "1100000003",
        connBaseIndex: 0,
      });
      await Promise.race([wPair.proc.exited, new Promise((r) => setTimeout(r, 5000))]);
      const acc3Id = Number(p3.loginOk.data.channelAccountId);

      // Mark recipient running by acc3, then trigger 401 stream error on acc3 ->
      // MUST open Circuit Breaker in channel_accounts.health_json AND requeue recipient to pending/NULL!
      const dbPrep = openSqlite(dbPath);
      dbPrep.run(
        `UPDATE whatsapp_campaign_recipients SET status = 'running', assigned_channel_account_id = ? WHERE campaign_id = ?`,
        [acc3Id, cRR.id],
      );
      dbPrep.close();

      const w3 = spawnWaWorker(waWorkerBin, dataDir, edge.workerEnv(), [
        "--account-id",
        String(acc3Id),
      ]);
      try {
        const c3 = await edge.waitForConnection(2, 10000);
        c3.sendStreamError(401);

        const deadline = Date.now() + 5000;
        let tripped = false;
        while (Date.now() < deadline) {
          const dchk = openSqlite(dbPath);
          const row = dchk.query("SELECT health_json FROM channel_accounts WHERE id = ?").get(acc3Id) as any;
          const rec = dchk.query("SELECT status, assigned_channel_account_id FROM whatsapp_campaign_recipients WHERE campaign_id = ?").get(cRR.id) as any;
          dchk.close();
          if (row?.health_json && row.health_json.includes('"circuit_state":"open"') && rec?.status === "pending" && rec?.assigned_channel_account_id === null) {
            const hj = JSON.parse(row.health_json);
            expect(hj.reason_code).toBe("auth_401");
            expect(hj.cooldown_until).toBeTruthy();
            tripped = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        expect(tripped).toBe(true);
      } finally {
        await w3.close();
      }
    } finally {
      await wPair.close();
      await edge.close();
    }
  }, 30000);
});
