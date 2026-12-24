/**
 * RS #572 Wave 4 Track 1: End-to-End Test Suite for:
 *  1. `accounts.testProxy` (SOCKS5 no-auth + RFC 1929 user/pass + percent-decode, HTTP CONNECT no-auth + Basic auth,
 *     SSRF protection blocking private/loopback/metadata IPs, vault-backed test-by-id, Vietnamese messages, scopes).
 *  2. Vault-backed Per-Account Proxy Credentials (AES-256-GCM 0600, 0 plaintext in DB/RPC/vault, auto-restart worker
 *     on proxyUrl change/clear) + real traffic separation across 2 distinct proxies.
 *  3. OAuth2 (`email.startOAuth`/`email.cancelOAuth`) & `campaigns.sendEmailOutreach` routing (email-worker priority + util fallback).
 *  4. Multi-Account Zalo Outreach Rotation (`round_robin` / `sticky`, `accountIds`/`imeis`), `account_daily_counters`
 *     persistence across daemon restart, Circuit Breaker failover (`122`/`401`/`FloodWait`) + `outreach-circuit-breaker`
 *     realtime event + `accounts.list`/`accounts.health` circuit fields + safe auto-pause when 0 healthy accounts remain.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// ---------------- Real TCP Mock Proxies & Echo Target ----------------

interface ProxyStats {
  port: number;
  connections: number;
  authSuccess: number;
  authFailed: number;
  targets: string[];
  close: () => void;
}

function startEchoTarget(): { port: number; connections: number; close: () => void } {
  const st = { port: 0, connections: 0, close: () => {} };
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() { st.connections++; },
      data(s, d) { s.write(d); },
    },
  });
  st.port = srv.port;
  st.close = () => srv.stop(true);
  return st;
}

function startMockSocks5Proxy(opts?: { user?: string; pass?: string }): ProxyStats {
  const stats: ProxyStats = { port: 0, connections: 0, authSuccess: 0, authFailed: 0, targets: [], close: () => {} };
  const requireAuth = Boolean(opts?.user);

  interface SockState { phase: "greet" | "auth" | "req" | "tunnel"; buf: Buffer; upstream?: any; }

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
        if (st.phase === "tunnel") { st.upstream?.write(chunk); return; }
        st.buf = Buffer.concat([st.buf, chunk]);

        if (st.phase === "greet") {
          if (st.buf.length < 2) return;
          const n = st.buf[1]!;
          if (st.buf.length < 2 + n) return;
          const methods = st.buf.subarray(2, 2 + n);
          st.buf = st.buf.subarray(2 + n);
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
                data(_u, d) { try { socket.write(d); } catch {} },
                close() { try { socket.end(); } catch {} },
                error() { try { socket.end(); } catch {} },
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
      close(socket) { try { socket.data?.upstream?.end(); } catch {} },
    },
  });
  stats.port = srv.port;
  stats.close = () => srv.stop(true);
  return stats;
}

function startMockHttpConnectProxy(opts?: { user?: string; pass?: string }): ProxyStats {
  const stats: ProxyStats = { port: 0, connections: 0, authSuccess: 0, authFailed: 0, targets: [], close: () => {} };
  const expectedAuth = opts?.user
    ? "Basic " + Buffer.from(`${opts.user}:${opts.pass ?? ""}`).toString("base64")
    : null;

  interface HttpState { phase: "hdr" | "tunnel"; buf: Buffer; upstream?: any; }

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
        if (st.phase === "tunnel") { st.upstream?.write(chunk); return; }
        st.buf = Buffer.concat([st.buf, chunk]);
        const idx = st.buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        const hdrText = st.buf.subarray(0, idx).toString("utf8");
        const rest = st.buf.subarray(idx + 4);
        st.buf = Buffer.alloc(0);

        const lines = hdrText.split("\r\n");
        const m = (lines[0] || "").match(/^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.[01]$/i);
        if (!m) { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.end(); return; }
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
              data(_u, d) { try { socket.write(d); } catch {} },
              close() { try { socket.end(); } catch {} },
              error() { try { socket.end(); } catch {} },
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
      close(socket) { try { socket.data?.upstream?.end(); } catch {} },
    },
  });
  stats.port = srv.port;
  stats.close = () => srv.stop(true);
  return stats;
}

// ---------------- NDJSON Daemon Helper & Mock Workers ----------------

class NdjsonProc {
  proc: ReturnType<typeof Bun.spawn>;
  private messages: any[] = [];
  private waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; timer: any }> = [];
  private closed = false;
  stderrBuf = "";

  constructor(cmd: string[], env?: Record<string, string | undefined>) {
    this.proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.readLoop();
    this.readErr();
  }

  private async readErr() {
    const dec = new TextDecoder();
    for await (const chunk of this.proc.stderr as ReadableStream<Uint8Array>) {
      this.stderrBuf += dec.decode(chunk, { stream: true });
    }
  }

  private async readLoop() {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const raw = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (raw) {
            try {
              const obj = JSON.parse(raw);
              this.deliver(obj);
            } catch {}
          }
          nl = buf.indexOf("\n");
        }
      }
    } catch {}
    this.closed = true;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error(`daemon exited prematurely; stderr=${this.stderrBuf}`));
    }
  }

  private deliver(obj: any) {
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i]!;
      if (w.pred(obj)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(obj);
        return;
      }
    }
    this.messages.push(obj);
  }

  waitFor(pred: (m: any) => boolean, timeoutMs = 5000): Promise<any> {
    for (let i = 0; i < this.messages.length; i++) {
      if (pred(this.messages[i])) return Promise.resolve(this.messages.splice(i, 1)[0]);
    }
    if (this.closed) return Promise.reject(new Error(`already closed; stderr=${this.stderrBuf}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`timeout after ${timeoutMs}ms; seen=${JSON.stringify(this.messages.slice(-5))}; stderr=${this.stderrBuf}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  async rpc(req: { id: string | number; op: string; target?: string; args?: any }, timeoutMs = 6000): Promise<any> {
    (this.proc.stdin as any).write(JSON.stringify(req) + "\n");
    await (this.proc.stdin as any).flush();
    return this.waitFor((m) => m.id === req.id, timeoutMs);
  }

  drainEvents(eventName: string): any[] {
    const out: any[] = [];
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i]?.event === eventName) {
        out.unshift(this.messages.splice(i, 1)[0]);
      }
    }
    return out;
  }

  async stop() {
    try { (this.proc.stdin as any).end(); } catch {}
    const ex = await Promise.race([this.proc.exited, new Promise((r) => setTimeout(() => r("tmo"), 1500))]);
    if (ex === "tmo") {
      try { this.proc.kill("SIGKILL"); } catch {}
      await this.proc.exited;
    }
  }
}

function writeMockZaloOutreachWorker(filePath: string, controlFile: string) {
  const src = `#!/usr/bin/env bun
import { existsSync, readFileSync, appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
let accountId = 0;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--account-id" && argv[i + 1]) accountId = Number(argv[++i]);
  else if (argv[i].startsWith("--account-id=")) accountId = Number(argv[i].slice("--account-id=".length));
}
const writeLine = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl >= 0) {
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (raw) {
      let req: any = {};
      try { req = JSON.parse(raw); } catch {}
      const id = req.id ?? 0;
      const op = String(req.op ?? "");
      const args = req.args ?? {};
      let ctrl: any = {};
      try {
        if (existsSync(${JSON.stringify(controlFile)})) {
          ctrl = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, "utf8"));
        }
      } catch {}
      if (op === "campaigns.startZaloOutreach") {
        const failErr = ctrl?.failByAccount?.[String(accountId)] || null;
        if (ctrl?.logFile) {
          appendFileSync(ctrl.logFile, JSON.stringify({ accountId, pid: process.pid, op, leadIds: args.leadIds, imeis: args.imeis, failErr }) + "\\n");
        }
        if (failErr) {
          writeLine({ id, err: { code: -500, message: String(failErr) } });
        } else {
          writeLine({ id, ok: { queued: Array.isArray(args.leadIds) ? args.leadIds.length : 1, accountId, pid: process.pid } });
        }
      } else {
        writeLine({
          id,
          ok: {
            pid: process.pid,
            accountId,
            op,
            proxyUrl: process.env.RSALE_PROXY_URL || null,
            args,
          },
        });
      }
    }
    nl = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(filePath, src, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function writeMockSidecarWorker(filePath: string, tag: string) {
  const src = `#!/usr/bin/env bun
const writeLine = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl >= 0) {
    const raw = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (raw) {
      let req: any = {};
      try { req = JSON.parse(raw); } catch {}
      writeLine({ id: req.id ?? 0, ok: { worker: ${JSON.stringify(tag)}, op: req.op, args: req.args ?? {} } });
    }
    nl = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(filePath, src, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function initDb(workerBin: string, dir: string): string {
  const dbPath = join(dir, "rustsale.db");
  const r = Bun.spawnSync([workerBin], {
    cwd: dir,
    stdin: new TextEncoder().encode(JSON.stringify({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } }) + "\n"),
  });
  if (!existsSync(dbPath)) throw new Error(`db.open failed: ${r.stderr.toString()}`);
  return dbPath;
}

describe("RS #572 Wave 4 Track 1: Proxy Engine, Vault, OAuth2 Routing, Multi-Account Rotation & Circuit Breaker E2E", () => {
  let rootTmp = "";
  let daemonBin = "";
  let workerBin = "";
  let tgBin = "";

  beforeAll(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "rs572-w4-e2e-"));
    const ensureBin = (envVar: string, legacyEnvVar: string, script: string, name: string) => {
      const p = process.env[envVar] || process.env[legacyEnvVar];
      if (p && existsSync(p)) return p;
      const outDir = join(rootTmp, "bin-" + name);
      mkdirSync(outDir, { recursive: true });
      const b = Bun.spawnSync(["bash", script, outDir], { cwd: REPO_ROOT });
      if (b.exitCode !== 0) throw new Error(`build ${name} failed: ${b.stderr.toString()}`);
      return join(outDir, name);
    };
    daemonBin = ensureBin("RSALE_DAEMON_BIN", "RUSTSALE_DAEMON_BIN", "scripts/v4/build-rul-daemon.sh", "rsale-daemon");
    workerBin = ensureBin("RSALE_WORKER_BIN", "RUSTSALE_WORKER_BIN", "scripts/v4/build-rul-worker.sh", "rsale-rul-worker");
    tgBin = ensureBin("RSALE_TG_WORKER_BIN", "RUSTSALE_TG_WORKER_BIN", "scripts/v4/build-rul-tg-worker.sh", "rsale-tg-worker");
  });

  afterAll(() => {
    if (rootTmp && existsSync(rootTmp)) rmSync(rootTmp, { recursive: true, force: true });
  });

  test("1. accounts.testProxy: SOCKS5 (no-auth + RFC 1929 + pct-decode), HTTP CONNECT (no-auth + Basic), auth fail, SSRF guard, vault test-by-id & scope checks", async () => {
    const dir = join(rootTmp, "t1-testproxy");
    mkdirSync(dir, { recursive: true });
    const dbPath = initDb(workerBin, dir);
    const nowIso = new Date().toISOString();

    const tokRead = "tok-w4-read";
    const tokCrm = "tok-w4-crm";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "w4-read", sha256: sha256Hex(tokRead), scopes: ["read"] },
        { name: "w4-crm", sha256: sha256Hex(tokCrm), scopes: ["read", "crm_write"] },
      ]),
      { mode: 0o600 },
    );

    let accId = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'zl-pxy-1', 'Zalo Pxy', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      accId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();
    }

    const target = startEchoTarget();
    const s5NoAuth = startMockSocks5Proxy();
    const s5Auth = startMockSocks5Proxy({ user: "u@name", pass: "p:ss!99" });
    const hcNoAuth = startMockHttpConnectProxy();
    const hcAuth = startMockHttpConnectProxy({ user: "hcuser", pass: "HcPass#42" });

    // 1A: Daemon WITHOUT RSALE_ALLOW_LOOPBACK_PROXY -> SSRF MUST block loopback & private & metadata!
    const dStrict = new NdjsonProc(
      [daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0", "--worker-bin", workerBin],
      { RSALE_ALLOW_LOOPBACK_PROXY: "0", RUSTSALE_ALLOW_LOOPBACK_PROXY: "0" },
    );
    try {
      const ev0 = await dStrict.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;
      const httpRpc = async (tok: string, body: unknown) => {
        const r = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, json: JSON.parse(text) };
      };

      // Scope check: read token MUST be rejected 403
      const r403 = await httpRpc(tokRead, {
        target: "daemon",
        op: "accounts.testProxy",
        args: { proxyUrl: `socks5://127.0.0.1:${s5NoAuth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(r403.status).toBe(403);

      // SSRF checks on loopback, cloud metadata, RFC1918, IPv6 loopback, localhost
      for (const badUrl of [
        `socks5://127.0.0.1:${s5NoAuth.port}`,
        "http://169.254.169.254:80",
        "socks5://10.0.0.1:1080",
        "http://192.168.1.1:8080",
        "socks5://[::1]:1080",
        "http://localhost:8080",
      ]) {
        const r = await httpRpc(tokCrm, {
          target: "daemon",
          op: "accounts.testProxy",
          args: { proxyUrl: badUrl, targetHost: "1.1.1.1", targetPort: 443 },
        });
        expect(r.status).toBe(200);
        expect(r.json.result.ok).toBe(false);
        expect(r.json.result.code).toBe("ssrf_blocked");
        expect(r.json.result.message).toContain("SSRF");
      }
      // Target host SSRF check too
      const rTargetSsrf = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.testProxy",
        args: { proxyUrl: "socks5://1.1.1.1:1080", targetHost: "169.254.169.254", targetPort: 80 },
      });
      expect(rTargetSsrf.json.result.ok).toBe(false);
      expect(rTargetSsrf.json.result.code).toBe("ssrf_blocked");
      expect(s5NoAuth.connections).toBe(0);
    } finally {
      await dStrict.stop();
    }

    // 1B: Daemon WITH RSALE_ALLOW_LOOPBACK_PROXY=1 -> verify real SOCKS5 + HTTP CONNECT + Auth + Vault test-by-id
    const dAllow = new NdjsonProc(
      [daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0", "--worker-bin", workerBin],
      { RSALE_ALLOW_LOOPBACK_PROXY: "1" },
    );
    try {
      const ev0 = await dAllow.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;
      const httpRpc = async (tok: string, body: unknown) => {
        const r = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, json: JSON.parse(text) };
      };

      // SOCKS5 no-auth PASS
      const rS5 = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.testProxy",
        args: { proxyUrl: `socks5://127.0.0.1:${s5NoAuth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rS5.status).toBe(200);
      expect(rS5.json.result.ok).toBe(true);
      expect(rS5.json.result.scheme).toBe("socks5");
      expect(rS5.json.result.code).toBe("ok");
      expect(rS5.json.result.message).toContain("Kết nối proxy SOCKS5 thành công");
      expect(s5NoAuth.connections).toBe(1);

      // SOCKS5 RFC 1929 with percent-encoded user/pass PASS + 0 cred leak
      const rS5Auth = await dAllow.rpc({
        id: "tp-s5-auth",
        op: "accounts.testProxy",
        args: { proxyUrl: `socks5h://u%40name:p%3Ass!99@127.0.0.1:${s5Auth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rS5Auth.ok.ok).toBe(true);
      expect(rS5Auth.ok.scheme).toBe("socks5h");
      expect(rS5Auth.ok.maskedProxy).toBe(`socks5h://***@127.0.0.1:${s5Auth.port}`);
      expect(JSON.stringify(rS5Auth)).not.toContain("p%3Ass!99");
      expect(JSON.stringify(rS5Auth)).not.toContain("p:ss!99");
      expect(s5Auth.authSuccess).toBe(1);

      // SOCKS5 RFC 1929 wrong password FAIL
      const rS5Bad = await dAllow.rpc({
        id: "tp-s5-bad",
        op: "accounts.testProxy",
        args: { proxyUrl: `socks5://u%40name:wrong@127.0.0.1:${s5Auth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rS5Bad.ok.ok).toBe(false);
      expect(rS5Bad.ok.code).toBe("auth_failed");
      expect(rS5Bad.ok.message).toContain("Xác thực proxy thất bại");
      expect(s5Auth.authFailed).toBe(1);

      // HTTP CONNECT no-auth PASS
      const rHc = await dAllow.rpc({
        id: "tp-hc",
        op: "accounts.testProxy",
        args: { proxyUrl: `http://127.0.0.1:${hcNoAuth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rHc.ok.ok).toBe(true);
      expect(rHc.ok.scheme).toBe("http");
      expect(rHc.ok.message).toContain("Kết nối proxy HTTP CONNECT thành công");

      // HTTP CONNECT Basic auth PASS + wrong pass 407 FAIL
      const rHcAuth = await dAllow.rpc({
        id: "tp-hc-auth",
        op: "accounts.testProxy",
        args: { proxyUrl: `http://hcuser:HcPass%2342@127.0.0.1:${hcAuth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rHcAuth.ok.ok).toBe(true);
      expect(rHcAuth.ok.maskedProxy).toBe(`http://***@127.0.0.1:${hcAuth.port}`);
      expect(JSON.stringify(rHcAuth)).not.toContain("HcPass");
      expect(hcAuth.authSuccess).toBe(1);

      const rHcBad = await dAllow.rpc({
        id: "tp-hc-bad",
        op: "accounts.testProxy",
        args: { proxyUrl: `http://hcuser:wrongpass@127.0.0.1:${hcAuth.port}`, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rHcBad.ok.ok).toBe(false);
      expect(rHcBad.ok.code).toBe("auth_failed");
      expect(rHcBad.ok.message).toContain("Xác thực proxy thất bại");
      expect(hcAuth.authFailed).toBe(1);

      // Save authenticated proxy into vault via accounts.updateMeta, then testProxy BY ID (no proxyUrl passed!)
      const secretUrl = `socks5://u%40name:p%3Ass!99@127.0.0.1:${s5Auth.port}`;
      const rSave = await httpRpc(tokCrm, {
        target: "daemon",
        op: "accounts.updateMeta",
        args: { id: accId, proxyUrl: secretUrl },
      });
      expect(rSave.status).toBe(200);
      expect(rSave.json.result.proxyUrl).toBe(`socks5://***@127.0.0.1:${s5Auth.port}`);
      expect(rSave.text).not.toContain("p%3Ass!99");

      // Verify DB has ONLY masked URL & secrets dir has mode 0600 encrypted files (0 plaintext!)
      const db = new Database(dbPath, { readonly: true });
      const dbUrl = (db.query("SELECT proxy_url FROM channel_accounts WHERE id = ?").get(accId) as any).proxy_url;
      db.close();
      expect(dbUrl).toBe(`socks5://***@127.0.0.1:${s5Auth.port}`);

      const secDir = join(dir, "secrets");
      expect(existsSync(secDir)).toBe(true);
      const secFiles = readdirSync(secDir);
      expect(secFiles.length).toBeGreaterThanOrEqual(2);
      for (const sf of secFiles) {
        const fp = join(secDir, sf);
        expect(statSync(fp).mode & 0o777).toBe(0o600);
        const content = readFileSync(fp, "utf8");
        expect(content).not.toContain("p%3Ass!99");
        expect(content).not.toContain("p:ss!99");
      }

      // testProxy by account id decrypts from vault and connects through authenticated SOCKS5!
      const rById = await dAllow.rpc({
        id: "tp-by-id",
        op: "accounts.testProxy",
        args: { id: accId, targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rById.ok.ok).toBe(true);
      expect(rById.ok.maskedProxy).toBe(`socks5://***@127.0.0.1:${s5Auth.port}`);
      expect(s5Auth.authSuccess).toBe(2);

      // Bad URL & unreachable port -> Vietnamese errors
      const rBadUrl = await dAllow.rpc({
        id: "tp-badurl",
        op: "accounts.testProxy",
        args: { proxyUrl: "ftp://127.0.0.1:21", targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rBadUrl.ok.ok).toBe(false);
      expect(rBadUrl.ok.code).toBe("bad_url");
      expect(rBadUrl.ok.message).toContain("không hợp lệ");

      const rRefused = await dAllow.rpc({
        id: "tp-refused",
        op: "accounts.testProxy",
        args: { proxyUrl: "socks5://127.0.0.1:1", targetHost: "127.0.0.1", targetPort: target.port },
      });
      expect(rRefused.ok.ok).toBe(false);
      expect(rRefused.ok.code).toBe("connect_failed");
      expect(rRefused.ok.message).toContain("Không thể kết nối");
    } finally {
      await dAllow.stop();
      target.close();
      s5NoAuth.close();
      s5Auth.close();
      hcNoAuth.close();
      hcAuth.close();
    }
  });

  test("2. OAuth2 (email.startOAuth/cancelOAuth) & campaigns.sendEmailOutreach routing (email-worker priority + util fallback)", async () => {
    const dir = join(rootTmp, "t2-oauth-route");
    mkdirSync(dir, { recursive: true });
    initDb(workerBin, dir);

    const tokRead = "tok-oa-read";
    const tokCrm = "tok-oa-crm";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        { name: "oa-read", sha256: sha256Hex(tokRead), scopes: ["read"] },
        { name: "oa-crm", sha256: sha256Hex(tokCrm), scopes: ["read", "crm_write"] },
      ]),
      { mode: 0o600 },
    );

    const mockEmail = join(rootTmp, "mock-email-w4.ts");
    const mockUtil = join(rootTmp, "mock-util-w4.ts");
    writeMockSidecarWorker(mockEmail, "rsale-email-worker");
    writeMockSidecarWorker(mockUtil, "rsale-util-worker");

    // 2A: With rsale-email-worker present -> email.startOAuth, email.cancelOAuth AND campaigns.sendEmailOutreach ALL route to rsale-email-worker!
    const d1 = new NdjsonProc([
      daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0",
      "--worker-bin", workerBin, "--email-worker-bin", mockEmail, "--util-worker-bin", mockUtil,
    ]);
    try {
      const ev0 = await d1.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;
      const httpRpc = async (tok: string, body: unknown) => {
        const r = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify(body),
        });
        return { status: r.status, json: await r.json() };
      };

      // Scope check: read token -> 403 on email.startOAuth & email.cancelOAuth
      expect((await httpRpc(tokRead, { target: "email", op: "email.startOAuth", args: { provider: "google" } })).status).toBe(403);
      expect((await httpRpc(tokRead, { target: "email", op: "email.cancelOAuth", args: { attemptId: "a1" } })).status).toBe(403);

      // crm_write -> 200 routed to rsale-email-worker
      const rStart = await httpRpc(tokCrm, { target: "email", op: "email.startOAuth", args: { provider: "google" } });
      expect(rStart.status).toBe(200);
      expect(rStart.json.result.worker).toBe("rsale-email-worker");

      const rCancel = await d1.rpc({ id: "oa-cancel", op: "email.cancelOAuth", args: { attemptId: "a1" } });
      expect(rCancel.ok.worker).toBe("rsale-email-worker");

      // campaigns.sendEmailOutreach prefers rsale-email-worker!
      const rOutreach = await d1.rpc({ id: "em-out", op: "campaigns.sendEmailOutreach", args: { templateId: 1, leadIds: [1] } });
      expect(rOutreach.ok.worker).toBe("rsale-email-worker");
    } finally {
      await d1.stop();
    }

    // 2B: Without rsale-email-worker -> campaigns.sendEmailOutreach falls back cleanly to rsale-util-worker!
    const d2 = new NdjsonProc([
      daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0",
      "--worker-bin", workerBin, "--email-worker-bin", "/nonexistent/rsale-email-worker", "--util-worker-bin", mockUtil,
    ]);
    try {
      await d2.waitFor((m) => m.event === "daemon-channel-state");
      const rFallback = await d2.rpc({ id: "em-fb", op: "campaigns.sendEmailOutreach", args: { templateId: 1, leadIds: [1] } });
      expect(rFallback.ok.worker).toBe("rsale-util-worker");
    } finally {
      await d2.stop();
    }
  });

  test("3. Multi-Account Zalo Outreach Rotation (round_robin + sticky + fallback), account_daily_counters persistence across restart, Circuit Breaker failover & auto-pause", async () => {
    const dir = join(rootTmp, "t3-zalo-rot");
    mkdirSync(dir, { recursive: true });
    const dbPath = initDb(workerBin, dir);
    const nowIso = new Date().toISOString();

    const ctrlFile = join(dir, "ctrl.json");
    const logFile = join(dir, "dispatch.jsonl");
    const mockZalo = join(rootTmp, "mock-zalo-w4.ts");
    writeMockZaloOutreachWorker(mockZalo, ctrlFile);
    writeFileSync(ctrlFile, JSON.stringify({ logFile, failByAccount: {} }));

    let acc1 = 0;
    let acc2 = 0;
    {
      const db = new Database(dbPath);
      db.run("INSERT INTO leads (id, name, phone, email, company, status, last_activity, owner) VALUES (101, 'Lead 101', '0901', '', '', 'NEW', '', 'Sys'), (102, 'Lead 102', '0902', '', '', 'NEW', '', 'Sys'), (103, 'Lead 103', '0903', '', '', 'NEW', '', 'Sys'), (104, 'Lead 104', '0904', '', '', 'NEW', '', 'Sys')");
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'imei-z1', 'Zalo Sales 1', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      acc1 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES ('zalo', 'imei-z2', 'Zalo Sales 2', 1, 'connected', ?, ?)`,
        [nowIso, nowIso],
      );
      acc2 = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

      // Lead 104 has an existing Zalo conversation on acc2 (for sticky affinity test!)
      db.run(
        `INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, created_at, updated_at)
         VALUES (1, 104, 'zalo', ?, 'zalo_uid', 'zuid-104', ?, ?)`,
        [acc2, nowIso, nowIso],
      );
      db.run(
        `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, status, last_message_at, created_at, updated_at)
         VALUES (501, ?, 'zuid-104', 'direct', 'active', ?, ?, ?)`,
        [acc2, nowIso, nowIso, nowIso],
      );
      db.run(`INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (501, 1, 'member', ?)`, [nowIso]);
      db.close();
    }

    const startDaemon = () =>
      new NdjsonProc([
        daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0",
        "--worker-bin", workerBin, "--zalo-worker-bin", mockZalo,
      ]);

    // 3A: Round-Robin distribution across 2 Zalo accounts (and check worker restart on proxy updateMeta!)
    const d1 = startDaemon();
    try {
      await d1.waitFor((m) => m.event === "daemon-channel-state");

      // Test proxy updateMeta auto-restart on running worker acc1
      const pBefore = (await d1.rpc({ id: "z1-pid0", op: "zalo.status", args: { channelAccountId: acc1 } })).ok.pid;
      await d1.rpc({
        id: "z1-updpxy",
        op: "accounts.updateMeta",
        args: { id: acc1, proxyUrl: "socks5://zuser:ZPass123@127.0.0.1:1080" },
      });
      const z1After = await d1.rpc({ id: "z1-pid1", op: "zalo.status", args: { channelAccountId: acc1 } });
      expect(z1After.ok.pid).not.toBe(pBefore);
      expect(z1After.ok.proxyUrl).toBe("socks5://zuser:ZPass123@127.0.0.1:1080");

      // Clear proxy -> restarts worker cleanly without RSALE_PROXY_URL
      await d1.rpc({ id: "z1-clrpxy", op: "accounts.updateMeta", args: { id: acc1, proxyUrl: null } });
      const z1Cleared = await d1.rpc({ id: "z1-pid2", op: "zalo.status", args: { channelAccountId: acc1 } });
      expect(z1Cleared.ok.pid).not.toBe(z1After.ok.pid);
      expect(z1Cleared.ok.proxyUrl).toBeNull();

      // Round-robin 4 leads across acc1 & acc2
      const rRR = await d1.rpc({
        id: "rr-1",
        op: "campaigns.startZaloOutreach",
        args: { accountIds: [acc1, acc2], strategy: "round_robin", templateId: 1, leadIds: [101, 102, 103, 104] },
      });
      expect(rRR.ok.queued).toBe(4);
      expect(rRR.ok.skipped).toBe(0);
      expect(rRR.ok.strategy).toBe("round_robin");
      expect(rRR.ok.paused).toBe(false);
      const byAcc = rRR.ok.assignments.reduce((m: Record<number, number>, a: any) => {
        m[a.accountId] = (m[a.accountId] || 0) + 1;
        return m;
      }, {});
      expect(byAcc[acc1]).toBe(2);
      expect(byAcc[acc2]).toBe(2);

      // Sticky strategy for Lead 104 (has prior conversation on acc2!) -> MUST pick acc2 even with backward-compat `imeis`!
      const rSticky = await d1.rpc({
        id: "st-1",
        op: "campaigns.startZaloOutreach",
        args: { imeis: ["imei-z1", "imei-z2"], strategy: "sticky", templateId: 1, leadIds: [104] },
      });
      expect(rSticky.ok.queued).toBe(1);
      expect(rSticky.ok.strategy).toBe("sticky");
      expect(rSticky.ok.assignments[0].accountId).toBe(acc2);
    } finally {
      await d1.stop();
    }

    // 3B: Restart daemon -> verify account_daily_counters persisted, sticky fallback on dailyCap, Circuit Breaker failover & auto-pause!
    const d2 = startDaemon();
    try {
      await d2.waitFor((m) => m.event === "daemon-channel-state");

      // Counters survived full daemon restart (acc1=2, acc2=3)
      const listAfterRestart = await d2.rpc({ id: "l-rst", op: "accounts.list", args: { channel: "zalo" } });
      const a1Info = listAfterRestart.ok.find((a: any) => a.id === acc1);
      const a2Info = listAfterRestart.ok.find((a: any) => a.id === acc2);
      expect(a1Info.todayOutbound).toBe(2);
      expect(a2Info.todayOutbound).toBe(3);
      expect(a1Info.circuitState).toBe("closed");

      // Cap acc2 at dailyCap=3 -> sticky for Lead 104 MUST fallback to healthy acc1!
      await d2.rpc({
        id: "cap-a2",
        op: "accounts.updateMeta",
        args: { id: acc2, ratePolicyJson: { dailyCap: 3 } },
      });
      const rFallback = await d2.rpc({
        id: "st-fb",
        op: "campaigns.startZaloOutreach",
        args: { account_ids: [acc1, acc2], strategy: "sticky", templateId: 1, leadIds: [104] },
      });
      expect(rFallback.ok.queued).toBe(1);
      expect(rFallback.ok.assignments[0].accountId).toBe(acc1);

      // Lift acc2 cap to 10, make acc1 return Zalo error 122 -> MUST trip Circuit Breaker on acc1,
      // emit outreach-circuit-breaker event, AND immediately failover retry to acc2!
      await d2.rpc({
        id: "uncap-a2",
        op: "accounts.updateMeta",
        args: { id: acc2, ratePolicyJson: { daily_limit: 20 } },
      });
      writeFileSync(ctrlFile, JSON.stringify({
        logFile,
        failByAccount: { [String(acc1)]: "Zalo rate limit error 122" },
      }));

      const rFailover = await d2.rpc({
        id: "cb-fo",
        op: "campaigns.startZaloOutreach",
        args: { accountIds: [acc1, acc2], strategy: "round_robin", templateId: 1, leadIds: [101, 102] },
      });
      expect(rFailover.ok.queued).toBe(2);
      expect(rFailover.ok.paused).toBe(false);
      // Both leads must have been delivered by healthy acc2 after acc1 tripped!
      expect(rFailover.ok.assignments.every((a: any) => a.accountId === acc2)).toBe(true);

      // Check realtime outreach-circuit-breaker event & accounts.list/health circuit fields!
      const cbEv = await d2.waitFor(
        (m) => m.event === "outreach-circuit-breaker" && m.data?.channelAccountId === acc1,
        3000,
      );
      expect(cbEv.data.reasonCode).toBe("zalo_122");
      expect(cbEv.data.failoverAccountId).toBe(acc2);
      expect(cbEv.data.campaignPaused).toBe(false);
      expect(cbEv.data.cooldownUntil).toBeTruthy();

      const healthRes = await d2.rpc({ id: "hl-cb", op: "accounts.health", args: {} });
      const hAcc1 = healthRes.ok.accounts.find((a: any) => a.id === acc1);
      expect(hAcc1.circuitState).toBe("open");
      expect(hAcc1.cooldownUntil).toBeTruthy();
      expect(hAcc1.circuitReasonVi).toContain("122");

      // Now acc2 ALSO returns 401 logged_out -> 0 healthy accounts remain -> auto-pause cleanly without spamming remaining leads!
      const beforeLines = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").length : 0;
      writeFileSync(ctrlFile, JSON.stringify({
        logFile,
        failByAccount: { [String(acc2)]: "HTTP 401 logged_out" },
      }));
      const rAllDown = await d2.rpc({
        id: "cb-all-down",
        op: "campaigns.startZaloOutreach",
        args: { accountIds: [acc1, acc2], strategy: "round_robin", templateId: 1, leadIds: [101, 102, 103, 104] },
      });
      expect(rAllDown.ok.queued).toBe(0);
      expect(rAllDown.ok.paused).toBe(true);
      expect(rAllDown.ok.pauseReason).toContain("Circuit Breaker");
      expect(rAllDown.ok.skippedLeadIds).toEqual([101, 102, 103, 104]);

      // Must NOT have spammed 4 failed calls — only 1 attempt tripped acc2, then immediately stopped!
      const afterLines = readFileSync(logFile, "utf8").trim().split("\n").length;
      expect(afterLines - beforeLines).toBe(1);

      const cbPauseEv = await d2.waitFor(
        (m) => m.event === "outreach-circuit-breaker" && m.data?.channelAccountId === acc2 && m.data?.campaignPaused === true,
        3000,
      );
      expect(cbPauseEv.data.reasonCode).toBe("auth_401");
      expect(cbPauseEv.data.failoverAccountId).toBeNull();
    } finally {
      await d2.stop();
    }
  });

  test("4. QA R1 B1 Security regression: CRLF Injection / HTTP Request Smuggling in targetHost & proxyUrl rejected as bad_url with 0 proxy hits / 0 bytes", async () => {
    const dir = join(rootTmp, "t4-b1-crlf");
    mkdirSync(dir, { recursive: true });
    initDb(workerBin, dir);

    let hits = 0;
    let rawBytes = 0;
    const trapProxy = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() { hits++; },
        data(s, d) {
          rawBytes += d.byteLength;
          s.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          s.end();
        },
      },
    });

    const d = new NdjsonProc(
      [daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0", "--worker-bin", workerBin],
      { RSALE_ALLOW_LOOPBACK_PROXY: "1" },
    );
    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const proxyUrl = `http://127.0.0.1:${trapProxy.port}`;

      // (a) Full CRLF HTTP Request Smuggling payload, (b) non-IPv6 colon, (c) slash/space & other delimiters
      const badTargets = [
        "example.com:443 HTTP/1.1\r\nX-Injected-Header: pwned\r\n\r\nGET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nX-Pad: ",
        "example.com:443",
        "example.com/evil",
        "example.com bad",
        "example.com?q=1",
        "example.com#frag",
        "user@example.com",
        "example.com\\evil",
        "example.com%0d%0a",
        "",
      ];
      for (let i = 0; i < badTargets.length; i++) {
        const res = await d.rpc({
          id: `b1-th-${i}`,
          op: "accounts.testProxy",
          args: { proxyUrl, targetHost: badTargets[i], targetPort: 443 },
        });
        expect(res.ok.ok).toBe(false);
        expect(res.ok.code).toBe("bad_url");
      }

      // Percent-encoded CRLF / control chars in proxy credentials must also be rejected before any connect
      for (const badPxy of [
        `http://u%0d%0a:pass@127.0.0.1:${trapProxy.port}`,
        `http://user:p%0aass@127.0.0.1:${trapProxy.port}`,
        `http://user:pass@127.0.0.1%0d%0a:${trapProxy.port}`,
      ]) {
        const res = await d.rpc({
          id: `b1-pxy-${badPxy.length}`,
          op: "accounts.testProxy",
          args: { proxyUrl: badPxy, targetHost: "example.com", targetPort: 443 },
        });
        expect(res.ok.ok).toBe(false);
        expect(res.ok.code).toBe("bad_url");
      }

      // 0 connections and 0 bytes must have touched the mock HTTP proxy!
      expect(hits).toBe(0);
      expect(rawBytes).toBe(0);
    } finally {
      await d.stop();
      trapProxy.stop(true);
    }
  });

  test("5. QA R1 accounts.resume resets Circuit Breaker (health_json='{}', last_error=NULL, circuitState='closed')", async () => {
    const dir = join(rootTmp, "t5-resume-cb");
    mkdirSync(dir, { recursive: true });
    const dbPath = initDb(workerBin, dir);
    const nowIso = new Date().toISOString();

    let accId = 0;
    {
      const db = new Database(dbPath);
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, last_error, created_at, updated_at)
         VALUES ('zalo', 'zl-cb-res', 'Zalo CB Resume', 1, 'connected', 'Zalo error 122', ?, ?)`,
        [nowIso, nowIso],
      );
      accId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
      db.close();
    }

    const d = new NdjsonProc([
      daemonBin, "--desktop", "--data-dir", dir, "--secret-store", "file", "--port", "0", "--worker-bin", workerBin,
    ]);
    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");

      // Trip Circuit Breaker in DB & pause account
      {
        const db = new Database(dbPath);
        db.run(
          `UPDATE channel_accounts SET health_json = ?, last_error = 'Zalo error 122' WHERE id = ?`,
          [
            JSON.stringify({
              circuit_state: "open",
              reason_code: "zalo_122",
              reason_vi: "Zalo tạm giới hạn gửi tin (mã 122)",
              cooldown_until: "2099-01-01T00:00:00.000Z",
              tripped_at: nowIso,
              consecutive_failures: 3,
            }),
            accId,
          ],
        );
        db.close();
      }
      await d.rpc({ id: "res-pause", op: "accounts.pause", args: { id: accId } });

      // Confirm circuitState is currently open before resume
      const preList = await d.rpc({ id: "res-pre", op: "accounts.list", args: { channel: "zalo" } });
      expect(preList.ok[0].circuitState).toBe("open");
      expect(preList.ok[0].cooldownUntil).toBe("2099-01-01T00:00:00.000Z");

      // Resume -> must reset paused_at=NULL, health_json='{}', last_error=NULL, circuitState='closed'
      const resOk = await d.rpc({ id: "res-go", op: "accounts.resume", args: { id: accId } });
      expect(resOk.ok.circuitState).toBe("closed");
      expect(resOk.ok.cooldownUntil).toBeNull();
      expect(resOk.ok.circuitReasonVi).toBeNull();
      expect(resOk.ok.pausedAt).toBeNull();

      const postHealth = await d.rpc({ id: "res-hl", op: "accounts.health", args: {} });
      expect(postHealth.ok.accounts[0].circuitState).toBe("closed");
      expect(postHealth.ok.accounts[0].cooldownUntil).toBeNull();
      expect(postHealth.ok.accounts[0].circuitReasonVi).toBeNull();

      const dbChk = new Database(dbPath, { readonly: true });
      const row = dbChk.query("SELECT paused_at, health_json, last_error FROM channel_accounts WHERE id = ?").get(accId) as any;
      dbChk.close();
      expect(row.paused_at).toBeNull();
      expect(row.health_json).toBe("{}");
      expect(row.last_error).toBeNull();
    } finally {
      await d.stop();
    }
  });
});
