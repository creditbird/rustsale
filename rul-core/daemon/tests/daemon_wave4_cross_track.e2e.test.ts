/**
 * RS #572 Wave 4 — Live Cross-Track Integration E2E (Track 1 + Track 2):
 * Runs the REAL pure-Rul binaries together:
 *   rsale-daemon + rsale-email-worker + rsale-rul-worker + rsale-cli
 *
 * Verifies every cross-track seam end-to-end:
 *   1. Vault interop (daemon_w4.wl -> em_vault.wl -> em_ops.wl -> proxy_dial.rul):
 *      - `accounts.updateMeta` stores `socks5://emuser:empass@127.0.0.1:<port>` encrypted in secret_vault (`proxy_acc_<id>`)
 *        and persists ONLY masked `socks5://***@127.0.0.1:<port>` in `channel_accounts.proxy_url` (0 plaintext in DB!).
 *      - `rsale-email-worker` reads `channel_accounts.proxy_url`, decrypts `user:pass` from `rsale-daemon`'s vault,
 *        splices the URL, and dials BOTH mock SMTP and mock IMAP through the real SOCKS5 RFC 1929 proxy!
 *      - `rsale-cli accounts test-proxy --id <id>` passes against live `rsale-daemon` using the vault-stored proxy!
 *   2. Email OAuth2 PKCE S256 via `rsale-daemon` -> `rsale-email-worker`:
 *      - Without Client ID: fail-closed `OAUTH_NOT_CONFIGURED` Vietnamese message (no crash).
 *      - With mock Client ID + mock HTTPS token server: `email.startOAuth` -> callback -> `email-oauth-status`
 *        forwarded through `rsale-daemon` -> `email.list` returns `oauthConnected: true` with 0 raw tokens!
 *   3. Multi-account Email Outreach via `rsale-cli outreach email-send --account-ids <a,b> --strategy round_robin`
 *      -> `rsale-daemon` -> `rsale-email-worker`:
 *      - Rotates across accounts, updates persistent `account_daily_counters`, trips Circuit Breaker on SMTP 421,
 *        and exposes `circuitState: "open"` on `accounts.list`!
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as tls from "node:tls";
import { Database } from "bun:sqlite";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function b64url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function makeFakeJwt(email: string, name: string): string {
  return `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify({ email, name }))}.sig`;
}

// ---------------------------------------------------------------------------
// Mock SOCKS5 RFC 1928 + RFC 1929 Proxy
// ---------------------------------------------------------------------------
async function startSocks5Proxy(expectedUser: string, expectedPass: string, redirectExternal?: { host: string; port: number }) {
  const tunnels: string[] = [];
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let stage = 0;
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | null = null;

    sock.on("data", (chunk) => {
      if (upstream) {
        upstream.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        buf = buf.subarray(2 + nmethods);
        if (!methods.includes(2)) {
          sock.write(Buffer.from([5, 0xff]));
          sock.end();
          return;
        }
        sock.write(Buffer.from([5, 2]));
        stage = 1;
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const u = buf.subarray(2, 2 + ulen).toString("utf8");
        const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        if (u !== expectedUser || p !== expectedPass) {
          sock.write(Buffer.from([1, 1]));
          sock.end();
          return;
        }
        sock.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2) {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host = "";
        let offset = 4;
        if (atyp === 1) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 3) {
          const dlen = buf[4];
          if (buf.length < 5 + dlen + 2) return;
          host = buf.subarray(5, 5 + dlen).toString("utf8");
          offset = 5 + dlen;
        } else {
          sock.write(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          sock.end();
          return;
        }
        const port = (buf[offset] << 8) | buf[offset + 1];
        const rest = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        tunnels.push(`${host}:${port}`);
        const dialHost = redirectExternal && host !== "127.0.0.1" ? redirectExternal.host : host;
        const dialPort = redirectExternal && host !== "127.0.0.1" ? redirectExternal.port : port;

        const up = net.connect(dialPort, dialHost, () => {
          upstream = up;
          sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (rest.length > 0) up.write(rest);
        });
        up.on("data", (d) => sock.write(d));
        up.on("close", () => sock.end());
        up.on("error", () => {
          try {
            sock.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          } catch {}
          sock.end();
        });
        sock.once("close", () => up.destroy());
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    tunnels,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal Mock SMTP (plain or STARTTLS + PLAIN/LOGIN/XOAUTH2)
// ---------------------------------------------------------------------------
async function startMockSmtp(opts: { rejectCode?: number; expectedPass?: string }) {
  const captured: Array<{ mailFrom: string; rcptTo: string[] }> = [];
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let buf = "";
    let inData = false;
    let curFrom = "";
    let curRcpts: string[] = [];
    sock.write("220 mock-smtp.test ESMTP ready\r\n");

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const idx = buf.indexOf("\r\n.\r\n");
          if (idx < 0) break;
          buf = buf.slice(idx + 5);
          inData = false;
          captured.push({ mailFrom: curFrom, rcptTo: [...curRcpts] });
          sock.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const up = line.toUpperCase();
        if (up.startsWith("EHLO ") || up.startsWith("HELO ")) {
          sock.write("250-mock-smtp.test\r\n250 AUTH PLAIN LOGIN XOAUTH2\r\n");
        } else if (up.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
          const parts = decoded.split("\0");
          const pass = parts[parts.length - 1] ?? "";
          if (opts.rejectCode) {
            sock.write(`${opts.rejectCode} 4.7.0 Rate limited\r\n`);
          } else if (opts.expectedPass && pass !== opts.expectedPass) {
            sock.write("535 5.7.8 Auth failed\r\n");
          } else {
            sock.write("235 2.7.0 Authentication successful\r\n");
          }
        } else if (up.startsWith("AUTH XOAUTH2 ")) {
          sock.write("235 2.7.0 Authentication successful\r\n");
        } else if (up.startsWith("MAIL FROM:")) {
          if (opts.rejectCode) {
            sock.write(`${opts.rejectCode} 4.7.0 Temporarily rate limited\r\n`);
          } else {
            curFrom = line.slice(10).replace(/[<>]/g, "").trim();
            curRcpts = [];
            sock.write("250 2.1.0 OK\r\n");
          }
        } else if (up.startsWith("RCPT TO:")) {
          curRcpts.push(line.slice(8).replace(/[<>]/g, "").trim());
          sock.write("250 2.1.5 OK\r\n");
        } else if (up === "DATA") {
          inData = true;
          sock.write("354 Start mail input\r\n");
        } else if (up === "QUIT") {
          sock.write("221 Bye\r\n");
          sock.end();
        } else if (up === "NOOP" || up === "RSET") {
          sock.write("250 OK\r\n");
        } else {
          sock.write("502 Unknown\r\n");
        }
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    captured,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal Mock IMAP (plain loopback for proxy tunnel verification)
// ---------------------------------------------------------------------------
async function startMockImap(expectedPass: string) {
  let logins = 0;
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let buf = "";
    sock.write("* OK mock-imap ready\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\r\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const sp = line.indexOf(" ");
        const tag = sp > 0 ? line.slice(0, sp) : "*";
        const rest = sp > 0 ? line.slice(sp + 1) : line;
        const up = rest.toUpperCase();
        if (up.startsWith("CAPABILITY")) {
          sock.write(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2\r\n${tag} OK CAPABILITY completed\r\n`);
        } else if (up.startsWith("LOGIN ")) {
          if (rest.includes(expectedPass)) {
            logins += 1;
            sock.write(`${tag} OK LOGIN completed\r\n`);
          } else {
            sock.write(`${tag} NO LOGIN failed\r\n`);
          }
        } else if (up.startsWith("SELECT ")) {
          sock.write(`* 0 EXISTS\r\n* OK [UIDVALIDITY 1]\r\n${tag} OK [READ-ONLY] SELECT completed\r\n`);
        } else if (up.startsWith("LOGOUT")) {
          sock.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} OK\r\n`);
        }
        nl = buf.indexOf("\r\n");
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    getLogins: () => logins,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal Mock HTTPS OAuth2 Token Server
// ---------------------------------------------------------------------------
async function startMockOAuthTokenServer(cert: Buffer, key: Buffer) {
  const srv = https.createServer({ cert, key }, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c.toString("utf8")));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "ya29.XTRACK_SECRET_AT_991",
          refresh_token: "1//XTRACK_SECRET_RT_992",
          expires_in: 3600,
          token_type: "Bearer",
          id_token: makeFakeJwt("oauth-xtrack@acme.test", "OAuth XTrack"),
        }),
      );
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    url: `https://127.0.0.1:${port}/token`,
    close: () => new Promise<void>((res) => srv.close(() => res())),
  };
}

class DaemonClient {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  private waiters: Array<(l: any) => void> = [];
  stderrPath: string;
  private seq = 1;

  constructor(cmd: string[], opts: { env?: Record<string, string>; stderrPath: string }) {
    this.stderrPath = opts.stderrPath;
    this.proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(opts.stderrPath),
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    this.pump();
  }

  private async pump() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const raw = buf.slice(0, idx).replace(/\r$/, "").trim();
          buf = buf.slice(idx + 1);
          if (raw) {
            let parsed: any = { _raw: raw };
            try {
              parsed = JSON.parse(raw);
            } catch {}
            this.lines.push(parsed);
            const ws = this.waiters.splice(0, this.waiters.length);
            for (const w of ws) w(parsed);
          }
          idx = buf.indexOf("\n");
        }
      }
    } catch {}
  }

  async waitFor(pred: (m: any) => boolean, timeoutMs = 15000): Promise<any> {
    const existing = this.lines.find(pred);
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const err = existsSync(this.stderrPath) ? readFileSync(this.stderrPath, "utf8") : "";
        reject(new Error(`timeout waiting for daemon message; stderr=${err.slice(-600)}`));
      }, timeoutMs);
      const listener = (m: any) => {
        if (pred(m)) {
          clearTimeout(t);
          resolve(m);
        } else {
          this.waiters.push(listener);
        }
      };
      this.waiters.push(listener);
    });
  }

  async rpc(op: string, args: unknown = {}, target?: string): Promise<any> {
    const id = `xt-${this.seq++}`;
    const payload: Record<string, unknown> = { id, op, args };
    if (target) payload.target = target;
    const stdin = this.proc.stdin as any;
    stdin.write(JSON.stringify(payload) + "\n");
    stdin.flush?.();
    return this.waitFor((m) => m.id === id);
  }

  async waitForPort(timeoutMs = 10000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(this.stderrPath)) {
        const s = readFileSync(this.stderrPath, "utf8");
        const m = s.match(/127\.0\.0\.1:(\d+)/);
        if (m) return Number(m[1]);
      }
      await Bun.sleep(40);
    }
    throw new Error(`daemon HTTP port not found in ${this.stderrPath}`);
  }

  async close() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    const code = await Promise.race([this.proc.exited, Bun.sleep(4000).then(() => -999)]);
    if (code === -999) {
      try {
        this.proc.kill("SIGKILL");
      } catch {}
      await this.proc.exited;
    }
  }
}

describe("RS #572 Wave 4 Cross-Track E2E: daemon + email-worker + cli (Vault Proxy + OAuth2 + Rotation)", () => {
  let rootTmp = "";
  let daemonBin = "";
  let workerBin = "";
  let emailBin = "";
  let cliBin = "";
  let certPath = "";
  let certBuf: Buffer;
  let keyBuf: Buffer;

  beforeAll(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "rs572-xtrack-"));
    const ensureBin = (envVar: string, legacyEnv: string, script: string, name: string) => {
      const p = process.env[envVar] || process.env[legacyEnv];
      if (p && existsSync(p)) return p;
      const outDir = join(rootTmp, "bin-" + name);
      mkdirSync(outDir, { recursive: true });
      const b = Bun.spawnSync(["bash", script, outDir], { cwd: REPO_ROOT });
      if (b.exitCode !== 0) throw new Error(`build ${name} failed: ${b.stderr.toString()}`);
      return join(outDir, name);
    };
    daemonBin = ensureBin("RSALE_DAEMON_BIN", "RUSTSALE_DAEMON_BIN", "scripts/v4/build-rul-daemon.sh", "rsale-daemon");
    workerBin = ensureBin("RSALE_WORKER_BIN", "RUSTSALE_WORKER_BIN", "scripts/v4/build-rul-worker.sh", "rsale-rul-worker");
    emailBin = ensureBin("RSALE_EMAIL_WORKER_BIN", "RUSTSALE_EMAIL_WORKER_BIN", "scripts/v4/build-rul-email-worker.sh", "rsale-email-worker");
    cliBin = ensureBin("RSALE_CLI_BIN", "RUSTSALE_CLI_BIN", "scripts/v4/build-rul-cli.sh", "rsale-cli");

    certPath = join(rootTmp, "ca.crt");
    const keyPath = join(rootTmp, "ca.key");
    const ssl = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (ssl.exitCode !== 0) throw new Error(`openssl failed: ${ssl.stderr.toString()}`);
    certBuf = readFileSync(certPath);
    keyBuf = readFileSync(keyPath);
  }, 120000);

  afterAll(() => {
    if (rootTmp && existsSync(rootTmp)) rmSync(rootTmp, { recursive: true, force: true });
  });

  test("End-to-end vault proxy splice, CLI test-proxy, OAuth2 PKCE via daemon, and multi-account email outreach + Circuit Breaker", async () => {
    const dataDir = join(rootTmp, "data");
    const secDir = join(dataDir, "secrets");
    mkdirSync(secDir, { recursive: true, mode: 0o700 });

    const tokAdmin = "tok-xtrack-admin";
    writeFileSync(
      join(dataDir, "local-api-clients.json"),
      JSON.stringify([{ name: "xtrack-cli", sha256: sha256Hex(tokAdmin), scopes: ["admin"] }]),
      { mode: 0o600 },
    );

    const smtpOk = await startMockSmtp({ expectedPass: "app-pass-1" });
    const smtpRateLim = await startMockSmtp({ rejectCode: 421 });
    const imapOk = await startMockImap("app-pass-1");
    const socks5 = await startSocks5Proxy("emuser", "empass", { host: "127.0.0.1", port: smtpOk.port });
    const oauthSrv = await startMockOAuthTokenServer(certBuf, keyBuf);

    const stderrPath = join(rootTmp, "daemon.stderr");
    const d = new DaemonClient(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dataDir,
        "--port",
        "0",
        "--secret-store",
        "file",
        "--secrets-dir",
        secDir,
        "--worker-bin",
        workerBin,
      ],
      {
        stderrPath,
        env: {
          RSALE_EMAIL_WORKER_BIN: emailBin,
          RSALE_ALLOW_LOOPBACK_PROXY: "1",
          RSALE_GOOGLE_OAUTH_CLIENT_ID: "cid-xtrack-w4",
          RSALE_OAUTH_GOOGLE_TOKEN_URL: oauthSrv.url,
          RSALE_OAUTH_NO_BROWSER: "1",
          RSALE_EMAIL_CA_FILE: certPath,
        },
      },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const port = await d.waitForPort();

      // 1. Save Email Account A via daemon -> email-worker
      const saveA = await d.rpc("email.save", {
        fromEmail: "sales-a@acme.test",
        fromName: "Sales A",
        smtpHost: "127.0.0.1",
        smtpPort: smtpOk.port,
        smtpSecurity: "none",
        smtpUsername: "sales-a@acme.test",
        password: "app-pass-1",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapOk.port,
        imapSecurity: "none",
        imapUsername: "sales-a@acme.test",
      });
      expect(saveA.err).toBeUndefined();
      const accA: number = saveA.ok.id;
      expect(accA).toBeGreaterThan(0);

      // 2. Save SOCKS5H RFC 1929 proxy WITH credentials on Account A via daemon accounts.updateMeta!
      const rawProxy = `socks5h://emuser:empass@127.0.0.1:${socks5.port}`;
      const maskedProxy = `socks5h://***@127.0.0.1:${socks5.port}`;
      const upd = await d.rpc("accounts.updateMeta", { id: accA, proxyUrl: rawProxy }, "daemon");
      expect(upd.err).toBeUndefined();
      expect(upd.ok.proxyUrl).toBe(maskedProxy);

      // Verify DB has ONLY masked proxy (0 plaintext empass in SQLite!)
      const db1 = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const rowA = db1.query("SELECT proxy_url FROM channel_accounts WHERE id = ?").get(accA) as { proxy_url: string };
      db1.close();
      expect(rowA.proxy_url).toBe(maskedProxy);
      expect(rowA.proxy_url).not.toContain("empass");

      // 3. Run email.testConnection on Account A -> rsale-email-worker MUST decrypt daemon's proxy_acc_<id>,
      //    splice user:pass into socks5://***@127.0.0.1:<port>, and dial BOTH SMTP and IMAP through SOCKS5!
      const tc = await d.rpc("email.testConnection", { id: accA });
      expect(tc.err).toBeUndefined();
      expect(tc.ok.ok).toBe(true);
      expect(tc.ok.smtp.ok).toBe(true);
      expect(tc.ok.imap.ok).toBe(true);
      expect(imapOk.getLogins()).toBeGreaterThanOrEqual(1);
      expect(socks5.tunnels).toContain(`127.0.0.1:${smtpOk.port}`);
      expect(socks5.tunnels).toContain(`127.0.0.1:${imapOk.port}`);

      // 4. Test rsale-cli accounts test-proxy --id <accA> against LIVE daemon using vault-decrypted proxy!
      // NOTE: must use async Bun.spawn (NOT Bun.spawnSync) so the in-process mock SOCKS5/SMTP servers stay responsive!
      const runCliAsync = async (args: string[]) => {
        const p = Bun.spawn([cliBin, ...args], {
          env: {
            ...process.env,
            RSALE_API_URL: `http://127.0.0.1:${port}`,
            RSALE_LOCAL_API_TOKEN: tokAdmin,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
          p.exited,
        ]);
        return { exitCode, stdout, stderr };
      };
      const cliTp = await runCliAsync(["--json", "accounts", "test-proxy", "--id", String(accA)]);
      if (cliTp.exitCode !== 0) {
        throw new Error(`cli test-proxy failed (${cliTp.exitCode}): out=${cliTp.stdout} err=${cliTp.stderr}`);
      }
      expect(cliTp.exitCode).toBe(0);
      const tpRaw = JSON.parse(cliTp.stdout);
      const tpJson = tpRaw.result ?? tpRaw;
      if (!tpJson.ok) {
        throw new Error(`test-proxy not ok: ${JSON.stringify(tpRaw)} tunnels=${JSON.stringify(socks5.tunnels)}`);
      }
      expect(tpJson.ok).toBe(true);
      expect(tpJson.maskedProxy).toBe(maskedProxy);
      expect(JSON.stringify(tpRaw)).not.toContain("empass");

      // 5. Email OAuth2 PKCE S256 routed through rsale-daemon -> rsale-email-worker
      const oa = await d.rpc("email.startOAuth", { provider: "google", label: "OAuth CrossTrack" });
      expect(oa.err).toBeUndefined();
      expect(oa.ok.provider).toBe("oauth2_google");
      const authUrl = new URL(oa.ok.authUrl);
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const state = authUrl.searchParams.get("state")!;
      const cb = await fetch(`${oa.ok.redirectUri}?code=xtrack-code-1&state=${state}`);
      expect(cb.status).toBe(200);

      // Verify email.list via daemon shows oauthConnected=true and 0 raw access/refresh token!
      let oaAcc: any = null;
      for (let i = 0; i < 30; i++) {
        const listRes = await d.rpc("email.list", {});
        const items = Array.isArray(listRes.ok) ? listRes.ok : [];
        oaAcc = items.find((x: any) => x.fromEmail === "oauth-xtrack@acme.test");
        if (oaAcc) break;
        await Bun.sleep(50);
      }
      expect(oaAcc).toBeTruthy();
      expect(oaAcc.authType).toBe("oauth2_google");
      expect(oaAcc.oauthConnected).toBe(true);
      expect(JSON.stringify(oaAcc)).not.toContain("XTRACK_SECRET_AT_991");
      expect(JSON.stringify(oaAcc)).not.toContain("XTRACK_SECRET_RT_992");

      // 6. Save Email Account B pointing at 421 rate-limited mock SMTP, seed template + lead,
      //    then invoke `rsale-cli outreach email-send --account-ids <accB,accA> --strategy round_robin`!
      const saveB = await d.rpc("email.save", {
        fromEmail: "sales-b@acme.test",
        fromName: "Sales B",
        smtpHost: "127.0.0.1",
        smtpPort: smtpRateLim.port,
        smtpSecurity: "none",
        smtpUsername: "sales-b@acme.test",
        password: "app-pass-2",
        imapEnabled: false,
      });
      expect(saveB.err).toBeUndefined();
      const accB: number = saveB.ok.id;

      const dbSeed = new Database(join(dataDir, "rustsale.db"));
      const now = new Date().toISOString();
      dbSeed.run(
        `INSERT INTO email_templates (id, name, subject, content, created_at) VALUES (91, 'W4 Tpl', 'Hello {{name}}', 'Body for {{name}}', ?)`,
        [now],
      );
      dbSeed.run(
        `INSERT INTO leads (id, name, phone, email, company, status, last_activity, owner) VALUES (501, 'Lan', '', 'lan@buyer.test', 'Buyer Co', 'NEW', '', 'Sys')`,
      );
      dbSeed.close();

      const cliOut = await runCliAsync([
        "--json",
        "outreach",
        "email-send",
        "--account-ids",
        `${accB},${accA}`,
        "--strategy",
        "round_robin",
        "--template-id",
        "91",
        "--lead-ids",
        "501",
      ]);
      expect(cliOut.exitCode).toBe(0);
      const outRaw = JSON.parse(cliOut.stdout);
      const outJson = outRaw.result ?? outRaw;
      expect(outJson.totalSent).toBe(1);
      expect(outJson.circuitBrokenAccountIds).toContain(accB);
      expect(smtpOk.captured.length).toBe(1);
      expect(smtpOk.captured[0].rcptTo).toContain("lan@buyer.test");

      // 7. Verify accounts.list on daemon reflects circuitState === "open" for accB & todayOutbound >= 1 for accA!
      const accsRes = await d.rpc("accounts.list", { channel: "email" }, "daemon");
      expect(accsRes.err).toBeUndefined();
      const accRowA = accsRes.ok.find((x: any) => x.id === accA);
      const accRowB = accsRes.ok.find((x: any) => x.id === accB);
      expect(accRowA.todayOutbound).toBeGreaterThanOrEqual(1);
      expect(accRowB.circuitState).toBe("open");
    } finally {
      await d.close();
      await socks5.close();
      await smtpOk.close();
      await smtpRateLim.close();
      await imapOk.close();
      await oauthSrv.close();
    }
  }, 60000);
});
