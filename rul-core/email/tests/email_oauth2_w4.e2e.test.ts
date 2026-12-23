/**
 * RS #572 Wave 4 (Track 2): End-to-End Test Suite for Email OAuth2 PKCE S256,
 * SASL XOAUTH2 (SMTP + IMAP), Auto-Refresh, Per-Account Proxy Dial, and Multi-Account Email Rotation.
 *
 * Verifies:
 *   (a) Missing OAuth Client ID -> fail-closed structured JSON error `OAUTH_NOT_CONFIGURED` (Vietnamese, 0 crash)
 *   (b) Full OAuth2 Authorization Code + PKCE S256 flow:
 *       - verifies code_challenge_method=S256 & BASE64URL(SHA256(code_verifier)) === code_challenge
 *       - rejects forged CSRF `state` with HTTP 400 (keeps loopback listener open!)
 *       - exchanges code over HTTPS TLS (verified against RSALE_EMAIL_CA_FILE)
 *       - extracts email from id_token JWT payload, upserts channel_accounts + email_accounts
 *       - stores tokens encrypted AES-256-GCM in secret_vault (0 plaintext token in DB / secrets dir / stdout / stderr!)
 *       - emits realtime `email-oauth-status` event; email.list exposes `oauthConnected` & `oauthExpiresAt` (0 tokens!)
 *       - email.cancelOAuth closes loopback listener & emits `cancelled`
 *   (c) Auto-refresh when `now >= expires_at - 120s`, persists refreshed encrypted tokens,
 *       and opens Circuit Breaker (`reason_code: "oauth_expired"`) in health_json on refresh 401 invalid_grant
 *   (d) SASL XOAUTH2 on BOTH SMTP (`AUTH XOAUTH2`) and IMAP (`AUTHENTICATE XOAUTH2`), including
 *       334 / `+ ` error challenge handling and per-account HTTP CONNECT proxy dial
 *   (e) Multi-account `campaigns.sendEmailOutreach`:
 *       - `round_robin` & `sticky` (prior channel_conversations affinity)
 *       - `account_daily_counters` persisted across worker restart + daily_limit enforcement
 *       - Circuit Breaker on SMTP 421/535 -> updates `health_json` + emits `outreach-circuit-breaker`
 *         + automatic failover to healthy account + safe stop when all accounts unhealthy
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";
let certPath = "";
let keyPath = "";
let certBuf: Buffer;
let keyBuf: Buffer;

function createBaseDb(dataDir: string): Database {
  const dbPath = join(dataDir, "rustsale.db");
  const db = new Database(dbPath, { create: true });
  const sql = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of sql.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  return db;
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const bod = b64url(JSON.stringify(payload));
  return `${hdr}.${bod}.fake_sig_0123456789`;
}

// ---------------------------------------------------------------------------
// NDJSON Worker Client
// ---------------------------------------------------------------------------
class WorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  events: any[] = [];
  eventWaiters: Array<(ev: any) => void> = [];
  rawStdout: string[] = [];
  rawStderr: string[] = [];

  constructor(bin: string, args: string[], env: Record<string, string>) {
    this.proc = Bun.spawn([bin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: tmpRoot, ...env },
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const dec = new TextDecoder();
    let carry = "";
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      const s = dec.decode(chunk, { stream: true });
      this.rawStdout.push(s);
      carry += s;
      let idx: number;
      while ((idx = carry.indexOf("\n")) !== -1) {
        const line = carry.slice(0, idx).trim();
        carry = carry.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.event === "string") {
          this.events.push(msg);
          const ws = this.eventWaiters.splice(0, this.eventWaiters.length);
          for (const w of ws) w(msg);
        } else if (msg.id !== undefined) {
          const p = this.pending.get(Number(msg.id));
          if (p) {
            this.pending.delete(Number(msg.id));
            p.resolve(msg);
          }
        }
      }
    }
    for (const [, p] of this.pending) p.reject(new Error("worker exited unexpectedly"));
    this.pending.clear();
  }

  private async pumpStderr() {
    const dec = new TextDecoder();
    for await (const chunk of this.proc.stderr as ReadableStream<Uint8Array>) {
      this.rawStderr.push(dec.decode(chunk, { stream: true }));
    }
  }

  rpc(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${op} (stderr: ${this.rawStderr.join("")})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      const payload = JSON.stringify({ id, op, args }) + "\n";
      (this.proc.stdin as any).write(payload);
    });
  }

  async waitForEvent(pred: (ev: any) => boolean, timeoutMs = 10000): Promise<any> {
    const existing = this.events.find(pred);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      const ev = await new Promise<any>((res) => {
        const t = setTimeout(() => res(null), Math.min(rem, 250));
        this.eventWaiters.push((e) => {
          clearTimeout(t);
          res(e);
        });
      });
      if (ev && pred(ev)) return ev;
      const found = this.events.find(pred);
      if (found) return found;
    }
    throw new Error(`Timed out waiting for event; seen: ${JSON.stringify(this.events)}`);
  }

  async close() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 1500))]);
    try {
      this.proc.kill();
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Loopback TLS bridge (Bun workaround for STARTTLS)
// ---------------------------------------------------------------------------
async function createTlsBridge(
  rawSock: net.Socket,
  tlsOpts: { key: Buffer; cert: Buffer },
  onTlsSock: (s: tls.TLSSocket) => void,
) {
  const innerSrv = tls.createServer(tlsOpts, (tlsSock) => onTlsSock(tlsSock));
  await new Promise<void>((res) => innerSrv.listen(0, "127.0.0.1", res));
  const innerPort = (innerSrv.address() as net.AddressInfo).port;
  const bridge = net.connect(innerPort, "127.0.0.1", () => {
    rawSock.pipe(bridge);
    bridge.pipe(rawSock);
  });
  const cleanup = () => {
    bridge.destroy();
    innerSrv.close();
  };
  rawSock.once("close", cleanup);
  bridge.once("close", () => innerSrv.close());
}

// ---------------------------------------------------------------------------
// Mock XOAUTH2 SMTP Server (supports STARTTLS + AUTH XOAUTH2 + PLAIN + simulated error codes)
// ---------------------------------------------------------------------------
interface MockSmtpCaptured {
  authMech: string;
  authUser: string;
  authToken: string;
  mailFrom: string;
  rcptTo: string[];
  data: string;
}

async function startMockXoauthSmtp(opts: {
  tlsCreds: { key: Buffer; cert: Buffer };
  validTokens?: Set<string>;
  validUsers?: Map<string, string>;
  failMailWith?: string; // e.g., "421 4.7.0 Rate limit exceeded"
  failAuthWith?: string;
}) {
  const captured: MockSmtpCaptured[] = [];
  const attach = (sock: net.Socket, isTls: boolean) => {
    let usedTls = isTls;
    let buf = "";
    let inData = false;
    let dataBuf = "";
    let mailFrom = "";
    let rcptTo: string[] = [];
    let authMech = "";
    let authUser = "";
    let authToken = "";
    let awaitingXoauthAck = false;
    let upgraded = false;

    const send = (line: string) => sock.write(line + "\r\n");
    if (!isTls) send("220 mock-xoauth-smtp ESMTP ready");

    const onLine = (line: string) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          captured.push({ authMech, authUser, authToken, mailFrom, rcptTo: [...rcptTo], data: dataBuf });
          dataBuf = "";
          mailFrom = "";
          rcptTo = [];
          send("250 2.0.0 OK queued");
        } else {
          dataBuf += (line.startsWith("..") ? line.slice(1) : line) + "\r\n";
        }
        return;
      }
      if (awaitingXoauthAck) {
        awaitingXoauthAck = false;
        send(opts.failAuthWith ?? "535 5.7.8 Invalid XOAUTH2 access token");
        return;
      }
      const up = line.toUpperCase();
      if (up.startsWith("EHLO") || up.startsWith("HELO")) {
        send("250-mock-xoauth-smtp");
        if (!usedTls) send("250-STARTTLS");
        send("250 AUTH PLAIN LOGIN XOAUTH2");
      } else if (up === "STARTTLS" && !usedTls) {
        upgraded = true;
        sock.removeAllListeners("data");
        sock.write("220 2.0.0 Ready to start TLS\r\n", () => {
          createTlsBridge(sock, opts.tlsCreds, (tlsSock) => attach(tlsSock, true));
        });
      } else if (up.startsWith("AUTH XOAUTH2 ")) {
        const b64 = line.slice(13).trim();
        const raw = Buffer.from(b64, "base64").toString("utf8");
        const m = /^user=([^\x01]+)\x01auth=Bearer ([^\x01]+)\x01\x01$/.exec(raw);
        authMech = "XOAUTH2";
        if (!m || (opts.validTokens && !opts.validTokens.has(m[2]))) {
          // RFC 7628: send 334 JSON error challenge, expect empty CRLF, then 535
          const ch = Buffer.from(JSON.stringify({ status: "401", schemes: "Bearer" })).toString("base64");
          awaitingXoauthAck = true;
          send(`334 ${ch}`);
        } else {
          authUser = m[1];
          authToken = m[2];
          send("235 2.7.0 XOAUTH2 Authentication successful");
        }
      } else if (up.startsWith("AUTH PLAIN ")) {
        const raw = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
        const parts = raw.split("\0");
        const u = parts[1] ?? "";
        const p = parts[2] ?? "";
        authMech = "PLAIN";
        if (opts.failAuthWith) {
          send(opts.failAuthWith);
        } else if (opts.validUsers && opts.validUsers.get(u.toLowerCase()) === p) {
          authUser = u;
          authToken = p;
          send("235 2.7.0 Authentication successful");
        } else {
          send("535 5.7.8 Authentication credentials invalid");
        }
      } else if (up.startsWith("MAIL FROM:")) {
        if (opts.failMailWith) {
          send(opts.failMailWith);
          return;
        }
        mailFrom = line.slice(10).trim().replace(/^<|>$/g, "");
        rcptTo = [];
        send("250 2.1.0 OK");
      } else if (up.startsWith("RCPT TO:")) {
        rcptTo.push(line.slice(8).trim().replace(/^<|>$/g, ""));
        send("250 2.1.5 OK");
      } else if (up === "DATA") {
        inData = true;
        dataBuf = "";
        send("354 End data with <CR><LF>.<CR><LF>");
      } else if (up === "QUIT") {
        send("221 2.0.0 Bye");
        sock.end();
      } else {
        send("250 OK");
      }
    };

    sock.on("data", (chunk) => {
      if (upgraded) return;
      buf += chunk.toString("latin1");
      let idx: number;
      while (!upgraded && (idx = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        onLine(line);
      }
    });
  };

  const sockets = new Set<net.Socket>();
  const srv = net.createServer((s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
    attach(s, false);
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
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
// Mock XOAUTH2 IMAP4rev1 TLS Server
// ---------------------------------------------------------------------------
async function startMockXoauthImap(opts: {
  tlsCreds: { key: Buffer; cert: Buffer };
  validTokens: Set<string>;
  messages?: Array<{ uid: number; raw: string }>;
}) {
  const authLog: Array<{ user: string; token: string; ok: boolean }> = [];
  const msgs = opts.messages ?? [];
  const sockets = new Set<net.Socket>();
  const srv = tls.createServer(opts.tlsCreds, (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let buf = "";
    let awaitingChallengeTag = "";
    let idleTag = "";
    const send = (l: string) => {
      if (!sock.destroyed) sock.write(l + "\r\n");
    };
    send("* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 IDLE] Mock XOAUTH2 IMAP ready");

    const onLine = (line: string) => {
      if (idleTag) {
        if (line.trim().toUpperCase() === "DONE") {
          const t = idleTag;
          idleTag = "";
          send(`${t} OK IDLE terminated`);
        }
        return;
      }
      if (awaitingChallengeTag) {
        const t = awaitingChallengeTag;
        awaitingChallengeTag = "";
        send(`${t} NO [AUTHENTICATIONFAILED] Invalid XOAUTH2 token`);
        return;
      }
      const sp = line.indexOf(" ");
      if (sp < 0) return;
      const tag = line.slice(0, sp);
      const rest = line.slice(sp + 1).trim();
      const up = rest.toUpperCase();
      if (up === "IDLE") {
        idleTag = tag;
        send("+ idling");
      } else if (up.startsWith("CAPABILITY")) {
        send("* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 IDLE");
        send(`${tag} OK CAPABILITY completed`);
      } else if (up.startsWith("AUTHENTICATE XOAUTH2 ")) {
        const b64 = rest.slice(21).trim();
        const raw = Buffer.from(b64, "base64").toString("utf8");
        const m = /^user=([^\x01]+)\x01auth=Bearer ([^\x01]+)\x01\x01$/.exec(raw);
        if (m && opts.validTokens.has(m[2])) {
          authLog.push({ user: m[1], token: m[2], ok: true });
          send(`${tag} OK AUTHENTICATE XOAUTH2 completed`);
        } else {
          authLog.push({ user: m?.[1] ?? "", token: m?.[2] ?? "", ok: false });
          const ch = Buffer.from(JSON.stringify({ status: "401", schemes: "Bearer" })).toString("base64");
          awaitingChallengeTag = tag;
          send(`+ ${ch}`);
        }
      } else if (up.startsWith("SELECT ")) {
        send(`* ${msgs.length} EXISTS`);
        send("* OK [UIDVALIDITY 777001] UIDs valid");
        send(`${tag} OK [READ-WRITE] SELECT completed`);
      } else if (up.startsWith("UID SEARCH ")) {
        const uids = msgs.map((m) => m.uid).join(" ");
        send(`* SEARCH${uids ? " " + uids : ""}`);
        send(`${tag} OK UID SEARCH completed`);
      } else if (up.startsWith("UID FETCH ")) {
        const uidM = /^UID FETCH (\d+)/i.exec(rest);
        const uid = uidM ? Number(uidM[1]) : 0;
        const msg = msgs.find((x) => x.uid === uid);
        if (msg) {
          const b = Buffer.from(msg.raw, "utf8");
          sock.write(`* 1 FETCH (UID ${uid} BODY[] {${b.length}}\r\n`);
          sock.write(b);
          sock.write(")\r\n");
        }
        send(`${tag} OK UID FETCH completed`);
      } else if (up === "LOGOUT") {
        send("* BYE Logging out");
        send(`${tag} OK LOGOUT completed`);
        sock.end();
      } else {
        send(`${tag} OK done`);
      }
    };

    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      let idx: number;
      while ((idx = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        onLine(line);
      }
    });
  });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    authLog,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Loopback HTTP CONNECT Proxy (verifies per-account proxy hook + Basic Auth)
// ---------------------------------------------------------------------------
async function startMockHttpConnectProxy(expectedAuth?: string) {
  const tunnels: string[] = [];
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((clientSock) => {
    sockets.add(clientSock);
    clientSock.once("close", () => sockets.delete(clientSock));
    let buf = Buffer.alloc(0);
    let connected = false;
    clientSock.on("data", (chunk) => {
      if (connected) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const hdrText = buf.subarray(0, idx).toString("latin1");
      const rest = buf.subarray(idx + 4);
      const lines = hdrText.split("\r\n");
      const reqLine = lines[0] ?? "";
      const m = /^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.[01]/i.exec(reqLine);
      if (!m) {
        clientSock.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        clientSock.end();
        return;
      }
      if (expectedAuth) {
        const want = "basic " + Buffer.from(expectedAuth).toString("base64").toLowerCase();
        const authHdr = lines.find((l) => l.toLowerCase().startsWith("proxy-authorization:"));
        const got = authHdr ? authHdr.slice(authHdr.indexOf(":") + 1).trim().toLowerCase() : "";
        if (got !== want) {
          clientSock.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
          clientSock.end();
          return;
        }
      }
      connected = true;
      const host = m[1];
      const port = Number(m[2]);
      tunnels.push(`${host}:${port}`);
      const up = net.connect(port, host, () => {
        sockets.add(up);
        up.once("close", () => sockets.delete(up));
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length > 0) up.write(rest);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      up.on("error", () => {
        clientSock.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        clientSock.end();
      });
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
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
// Loopback SOCKS5 (RFC 1928 + RFC 1929 User/Pass Auth) Mock Proxy
// ---------------------------------------------------------------------------
async function startMockSocks5Proxy(expectedUser: string, expectedPass: string) {
  const tunnels: string[] = [];
  const authedUsers: string[] = [];
  const sockets = new Set<net.Socket>();

  const srv = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage = 0; // 0=greeting, 1=rfc1929 auth, 2=connect req, 3=proxying
    let buf = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      if (stage === 3) return;
      buf = Buffer.concat([buf, chunk]);
      while (stage < 3) {
        if (stage === 0) {
          if (buf.length < 2) return;
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (!methods.includes(2)) {
            client.write(Buffer.from([5, 0xff]));
            client.end();
            return;
          }
          client.write(Buffer.from([5, 2])); // select RFC 1929 username/password
          stage = 1;
        } else if (stage === 1) {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 3 + ulen) return;
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString("utf8");
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
          buf = buf.subarray(3 + ulen + plen);
          if (user !== expectedUser || pass !== expectedPass) {
            client.write(Buffer.from([1, 1]));
            client.end();
            return;
          }
          authedUsers.push(user);
          client.write(Buffer.from([1, 0]));
          stage = 2;
        } else if (stage === 2) {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host = "";
          let reqLen = 0;
          if (atyp === 1) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            reqLen = 10;
          } else if (atyp === 3) {
            if (buf.length < 5) return;
            const dlen = buf[4];
            if (buf.length < 5 + dlen + 2) return;
            host = buf.subarray(5, 5 + dlen).toString("utf8");
            reqLen = 5 + dlen + 2;
          } else {
            client.write(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
            client.end();
            return;
          }
          const port = buf.readUInt16BE(reqLen - 2);
          const rest = buf.subarray(reqLen);
          buf = Buffer.alloc(0);
          stage = 3;
          client.removeListener("data", onData);
          tunnels.push(`${host}:${port}`);
          const up = net.connect(port, host, () => {
            sockets.add(up);
            up.once("close", () => sockets.delete(up));
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) up.write(rest);
            up.pipe(client);
            client.pipe(up);
          });
          up.on("error", () => {
            client.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
            client.end();
          });
          return;
        }
      }
    };
    client.on("data", onData);
  });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    tunnels,
    authedUsers,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Mock HTTPS OAuth2 Token Server (TLS verified with RSALE_EMAIL_CA_FILE)
// ---------------------------------------------------------------------------
interface OAuthTokenServerState {
  authRequests: URLSearchParams[];
  refreshRequests: URLSearchParams[];
  nextAccessToken: string;
  nextRefreshToken: string;
  nextExpiresIn: number;
  nextEmail: string;
  failRefreshWith401: boolean;
}

async function startMockOAuthTokenServer(tlsCreds: { key: Buffer; cert: Buffer }) {
  const state: OAuthTokenServerState = {
    authRequests: [],
    refreshRequests: [],
    nextAccessToken: "ya29.SECRET_ACCESS_TOKEN_1",
    nextRefreshToken: "1//SECRET_REFRESH_TOKEN_1",
    nextExpiresIn: 3600,
    nextEmail: "oauth.sales@gmail.test",
    failRefreshWith401: false,
  };

  const srv = https.createServer(tlsCreds, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c.toString("utf8")));
    req.on("end", () => {
      const params = new URLSearchParams(body);
      const grant = params.get("grant_type");
      if (grant === "authorization_code") {
        state.authRequests.push(params);
        const idToken = makeFakeJwt({ email: state.nextEmail, name: "OAuth Sales" });
        const payload = JSON.stringify({
          access_token: state.nextAccessToken,
          refresh_token: state.nextRefreshToken,
          expires_in: state.nextExpiresIn,
          token_type: "Bearer",
          id_token: idToken,
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
        res.end(payload);
      } else if (grant === "refresh_token") {
        state.refreshRequests.push(params);
        if (state.failRefreshWith401) {
          const errBody = JSON.stringify({ error: "invalid_grant", error_description: "Token revoked" });
          res.writeHead(401, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(errBody) });
          res.end(errBody);
          return;
        }
        const payload = JSON.stringify({
          access_token: state.nextAccessToken,
          expires_in: state.nextExpiresIn,
          token_type: "Bearer",
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
        res.end(payload);
      } else {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported_grant_type" }));
      }
    });
  });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    url: `https://127.0.0.1:${port}/token`,
    state,
    close: () => {
      srv.closeAllConnections?.();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Global Setup: Self-signed TLS Cert for 127.0.0.1 + Build/Locate Binary
// ---------------------------------------------------------------------------
beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs572-w4-email-"));
  certPath = join(tmpRoot, "ca.crt");
  keyPath = join(tmpRoot, "ca.key");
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

  const pre = process.env.RSALE_EMAIL_WORKER_BIN || process.env.RUSTSALE_EMAIL_WORKER_BIN;
  if (pre && existsSync(pre)) {
    emailBin = pre;
  } else {
    const outDir = join(tmpRoot, "bin");
    const r = Bun.spawnSync(["bash", BUILD_EMAIL_SCRIPT, outDir], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`build email-worker failed: ${r.stderr.toString()}`);
    emailBin = join(outDir, "rsale-email-worker");
  }
}, 120000);

afterAll(() => {
  if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

// ===========================================================================
// Test Suite
// ===========================================================================
describe("RS #572 Wave 4: Email OAuth2 PKCE S256, XOAUTH2, Proxy & Multi-Account Rotation", () => {
  test("(a) Fail-closed OAUTH_NOT_CONFIGURED Vietnamese error when Client ID is missing (0 crash)", async () => {
    const dataDir = join(tmpRoot, "t-failclosed");
    mkdirSync(dataDir, { recursive: true });
    createBaseDb(dataDir).close();

    const w = new WorkerClient(emailBin, ["--stdio", "--data-dir", dataDir, "--secret-store", "file"], {
      RSALE_OAUTH_NO_BROWSER: "1",
    });
    try {
      const g = await w.rpc("email.startOAuth", { provider: "google" });
      expect(g.err).toBeDefined();
      expect(g.err.code).toBe("OAUTH_NOT_CONFIGURED");
      expect(g.err.message).toContain("RSALE_GOOGLE_OAUTH_CLIENT_ID");
      expect(g.err.message).toContain("App Password");

      const m = await w.rpc("email.startOAuth", { provider: "microsoft" });
      expect(m.err).toBeDefined();
      expect(m.err.code).toBe("OAUTH_NOT_CONFIGURED");

      // Worker stays 100% healthy after fail-closed error
      const ping = await w.rpc("ping");
      expect(ping.ok).toEqual({ pong: true });
    } finally {
      await w.close();
    }
  });

  test("(b) PKCE S256 full flow + CSRF state rejection + AES-256-GCM vault (0 plaintext) + cancelOAuth", async () => {
    const dataDir = join(tmpRoot, "t-pkce");
    const secDir = join(dataDir, "secrets");
    mkdirSync(dataDir, { recursive: true });
    createBaseDb(dataDir).close();

    const tokSrv = await startMockOAuthTokenServer({ key: keyBuf, cert: certBuf });
    const w = new WorkerClient(
      emailBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
      {
        RSALE_GOOGLE_OAUTH_CLIENT_ID: "test-google-cid-572",
        RSALE_OAUTH_GOOGLE_TOKEN_URL: tokSrv.url,
        RSALE_OAUTH_NO_BROWSER: "1",
        RSALE_EMAIL_CA_FILE: certPath,
      },
    );

    try {
      // 1. Start OAuth2 PKCE S256
      const st = await w.rpc("email.startOAuth", {
        provider: "google",
        label: "Sales Gmail",
        colorTag: "emerald",
      });
      expect(st.err).toBeUndefined();
      expect(st.ok.provider).toBe("oauth2_google");
      expect(st.ok.expiresInSecs).toBe(180);
      expect(st.ok.attemptId).toMatch(/^oa-[0-9a-f]{16}$/);

      const authUrl = new URL(st.ok.authUrl);
      expect(authUrl.searchParams.get("client_id")).toBe("test-google-cid-572");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authUrl.searchParams.get("access_type")).toBe("offline");
      expect(authUrl.searchParams.get("prompt")).toBe("consent");
      const codeChallenge = authUrl.searchParams.get("code_challenge")!;
      const realState = authUrl.searchParams.get("state")!;
      expect(realState).toMatch(/^[0-9a-f]{32}$/);
      expect(codeChallenge.length).toBe(43);

      // 2. CSRF test: forged state MUST get HTTP 400 and keep listener open
      const badResp = await fetch(`${st.ok.redirectUri}?code=evil_code&state=${"0".repeat(32)}`);
      expect(badResp.status).toBe(400);
      expect(tokSrv.state.authRequests.length).toBe(0);

      // 3. Real callback with valid state
      const okResp = await fetch(`${st.ok.redirectUri}?code=valid_code_572&state=${realState}`);
      expect(okResp.status).toBe(200);
      const html = await okResp.text();
      expect(html).toContain("RSale");

      // 4. Verify PKCE S256 mathematically on the server side!
      expect(tokSrv.state.authRequests.length).toBe(1);
      const reqParams = tokSrv.state.authRequests[0];
      expect(reqParams.get("grant_type")).toBe("authorization_code");
      expect(reqParams.get("code")).toBe("valid_code_572");
      expect(reqParams.get("client_id")).toBe("test-google-cid-572");
      const verifier = reqParams.get("code_verifier")!;
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      const recomputedChallenge = b64url(createHash("sha256").update(verifier).digest());
      expect(recomputedChallenge).toBe(codeChallenge);

      // 5. Verify realtime event email-oauth-status
      const ev = await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.status === "success");
      expect(ev.data.email).toBe("oauth.sales@gmail.test");
      expect(ev.data.channelAccountId).toBeGreaterThan(0);
      const accId = ev.data.channelAccountId;

      // 6. Verify email.list returns oauthConnected + oauthExpiresAt, ZERO secret tokens!
      const list = await w.rpc("email.list", {});
      expect(list.err).toBeUndefined();
      expect(Array.isArray(list.ok)).toBe(true);
      const row = list.ok.find((a: any) => a.channelAccountId === accId);
      expect(row).toBeDefined();
      expect(row.authType).toBe("oauth2_google");
      expect(row.oauthConnected).toBe(true);
      expect(row.oauthExpiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      const listJson = JSON.stringify(list);
      expect(listJson).not.toContain("SECRET_ACCESS_TOKEN_1");
      expect(listJson).not.toContain("SECRET_REFRESH_TOKEN_1");

      // 7. Zero plaintext tokens in DB file, secrets files, stdout, stderr!
      const dbRaw = readFileSync(join(dataDir, "rustsale.db")).toString("latin1");
      expect(dbRaw).not.toContain("SECRET_ACCESS_TOKEN_1");
      expect(dbRaw).not.toContain("SECRET_REFRESH_TOKEN_1");
      const secFiles = readdirSync(secDir);
      expect(secFiles.some((f) => f.includes(`email_acc_${accId}`))).toBe(true);
      for (const f of secFiles) {
        const raw = readFileSync(join(secDir, f), "utf8");
        expect(raw).not.toContain("SECRET_ACCESS_TOKEN_1");
        expect(raw).not.toContain("SECRET_REFRESH_TOKEN_1");
      }
      expect(w.rawStdout.join("")).not.toContain("SECRET_ACCESS_TOKEN_1");
      expect(w.rawStderr.join("")).not.toContain("SECRET_ACCESS_TOKEN_1");

      // 8. Verify email.cancelOAuth closes listener & emits cancelled
      const st2 = await w.rpc("email.startOAuth", { provider: "google" });
      expect(st2.err).toBeUndefined();
      const canc = await w.rpc("email.cancelOAuth", { attemptId: st2.ok.attemptId });
      expect(canc.ok).toEqual({ cancelled: true });
      const cev = await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.status === "cancelled");
      expect(cev.data.attemptId).toBe(st2.ok.attemptId);
      // Listener port should now refuse connections
      let refused = false;
      try {
        await fetch(st2.ok.redirectUri);
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
    } finally {
      await w.close();
      await tokSrv.close();
    }
  });

  test("(c+d) SASL XOAUTH2 on SMTP & IMAP + Auto-Refresh (expires_at-120s) + Per-Account Proxy + oauth_expired CB", async () => {
    const dataDir = join(tmpRoot, "t-xoauth2");
    const secDir = join(dataDir, "secrets");
    mkdirSync(dataDir, { recursive: true });
    createBaseDb(dataDir).close();

    const validTokens = new Set<string>(["ya29.TOK_FRESH_1", "ya29.TOK_REFRESHED_2"]);
    const tokSrv = await startMockOAuthTokenServer({ key: keyBuf, cert: certBuf });
    tokSrv.state.nextAccessToken = "ya29.TOK_FRESH_1";
    tokSrv.state.nextRefreshToken = "1//REFRESH_W4";
    tokSrv.state.nextExpiresIn = 3600;
    tokSrv.state.nextEmail = "xoauth@acme.test";

    const smtpSrv = await startMockXoauthSmtp({ tlsCreds: { key: keyBuf, cert: certBuf }, validTokens });
    const imapSrv = await startMockXoauthImap({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validTokens,
      messages: [
        {
          uid: 101,
          raw:
            "From: Client <client@buyer.test>\r\n" +
            "To: xoauth@acme.test\r\n" +
            "Subject: XOAUTH2 Inbound Test\r\n" +
            "Message-ID: <in-w4-101@buyer.test>\r\n" +
            "Date: Tue, 23 Dec 2026 08:00:00 +0000\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "\r\n" +
            "Hello over IMAP XOAUTH2!\r\n",
        },
      ],
    });
    const proxySrv = await startMockHttpConnectProxy("pxuser:pxpass");

    const w = new WorkerClient(
      emailBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
      {
        RSALE_GOOGLE_OAUTH_CLIENT_ID: "cid-xoauth-w4",
        RSALE_OAUTH_GOOGLE_TOKEN_URL: tokSrv.url,
        RSALE_OAUTH_NO_BROWSER: "1",
        RSALE_EMAIL_CA_FILE: certPath,
        RSALE_ALLOW_LOOPBACK_PROXY: "1",
      },
    );

    try {
      // 1. Complete OAuth2 flow to create account + vault tokens
      const st = await w.rpc("email.startOAuth", { provider: "google", label: "XOAUTH2 Acc" });
      const state = new URL(st.ok.authUrl).searchParams.get("state")!;
      const cb = await fetch(`${st.ok.redirectUri}?code=c1&state=${state}`);
      expect(cb.status).toBe(200);
      const ev = await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.status === "success");
      const accId = ev.data.channelAccountId;

      // 2. Point account's SMTP/IMAP to local mock TLS servers AND configure per-account HTTP CONNECT proxy
      const db = new Database(join(dataDir, "rustsale.db"));
      db.run(
        `UPDATE email_accounts SET smtp_host='127.0.0.1', smtp_port=?, smtp_security='starttls',
         imap_host='127.0.0.1', imap_port=?, imap_security='tls', imap_enabled=1 WHERE channel_account_id=?`,
        [smtpSrv.port, imapSrv.port, accId],
      );
      db.run(`UPDATE channel_accounts SET proxy_url=? WHERE id=?`, [
        `http://pxuser:pxpass@127.0.0.1:${proxySrv.port}`,
        accId,
      ]);
      db.close();

      // 3. Test SMTP + IMAP SASL XOAUTH2 through the per-account HTTP CONNECT proxy!
      const tc = await w.rpc("email.testConnection", { id: accId });
      expect(tc.err).toBeUndefined();
      if (!tc.ok.ok) throw new Error(`tc failed: ${JSON.stringify(tc.ok)} tunnels=${JSON.stringify(proxySrv.tunnels)} imapLog=${JSON.stringify(imapSrv.authLog)}`);
      expect(tc.ok.smtp.ok).toBe(true);
      expect(tc.ok.imap.ok).toBe(true);
      expect(imapSrv.authLog.some((a) => a.ok && a.user === "xoauth@acme.test" && a.token === "ya29.TOK_FRESH_1")).toBe(
        true,
      );
      expect(proxySrv.tunnels).toContain(`127.0.0.1:${smtpSrv.port}`);
      expect(proxySrv.tunnels).toContain(`127.0.0.1:${imapSrv.port}`);

      // 4. Sync inbound over IMAP XOAUTH2
      const sy = await w.rpc("email.syncNow", { channelAccountId: accId });
      expect(sy.err).toBeUndefined();
      expect(sy.ok.fetchedMessages).toBeGreaterThanOrEqual(1);

      // 5. Auto-refresh test: issue a token expiring in 60s (< 120s threshold) -> next call MUST refresh!
      tokSrv.state.nextAccessToken = "ya29.TOK_EXPIRING_SOON";
      tokSrv.state.nextExpiresIn = 60;
      const st2 = await w.rpc("email.startOAuth", { provider: "google" });
      const state2 = new URL(st2.ok.authUrl).searchParams.get("state")!;
      await fetch(`${st2.ok.redirectUri}?code=c2&state=${state2}`);
      await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.attemptId === st2.ok.attemptId);

      // Re-point host/port (upsert reset to Gmail preset) and prepare refreshed token on server
      const db2 = new Database(join(dataDir, "rustsale.db"));
      db2.run(
        `UPDATE email_accounts SET smtp_host='127.0.0.1', smtp_port=?, smtp_security='starttls',
         imap_host='127.0.0.1', imap_port=?, imap_security='tls', imap_enabled=1 WHERE channel_account_id=?`,
        [smtpSrv.port, imapSrv.port, accId],
      );
      db2.close();
      tokSrv.state.nextAccessToken = "ya29.TOK_REFRESHED_2";
      tokSrv.state.nextExpiresIn = 3600;

      const tcRef = await w.rpc("email.testConnection", { id: accId });
      expect(tcRef.err).toBeUndefined();
      if (!tcRef.ok.ok) throw new Error(`tcRef failed: ${JSON.stringify(tcRef.ok)}`);
      expect(tcRef.ok.smtp.ok).toBe(true);
      expect(tcRef.ok.imap.ok).toBe(true);
      expect(tokSrv.state.refreshRequests.length).toBeGreaterThanOrEqual(1);
      expect(tokSrv.state.refreshRequests[0].get("refresh_token")).toBe("1//REFRESH_W4");
      expect(imapSrv.authLog.some((a) => a.ok && a.token === "ya29.TOK_REFRESHED_2")).toBe(true);
      // Verify 0 plaintext refreshed token leaked
      expect(w.rawStdout.join("")).not.toContain("TOK_REFRESHED_2");

      // 6. Failed refresh (401 invalid_grant) -> opens Circuit Breaker with reason_code="oauth_expired"
      tokSrv.state.nextAccessToken = "ya29.TOK_EXPIRED_NOW";
      tokSrv.state.nextExpiresIn = 30;
      const st3 = await w.rpc("email.startOAuth", { provider: "google" });
      const state3 = new URL(st3.ok.authUrl).searchParams.get("state")!;
      await fetch(`${st3.ok.redirectUri}?code=c3&state=${state3}`);
      await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.attemptId === st3.ok.attemptId);

      const db3 = new Database(join(dataDir, "rustsale.db"));
      db3.run(
        `UPDATE email_accounts SET smtp_host='127.0.0.1', smtp_port=?, smtp_security='starttls',
         imap_host='127.0.0.1', imap_port=?, imap_security='tls', imap_enabled=1 WHERE channel_account_id=?`,
        [smtpSrv.port, imapSrv.port, accId],
      );
      db3.close();
      tokSrv.state.failRefreshWith401 = true;

      const tcFail = await w.rpc("email.testConnection", { id: accId });
      expect(tcFail.err).toBeDefined();
      expect(tcFail.err.message).toContain("hết hạn");

      const dbChk = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const hRow = dbChk.query("SELECT health_json FROM channel_accounts WHERE id = ?").get(accId) as {
        health_json: string;
      };
      dbChk.close();
      const health = JSON.parse(hRow.health_json);
      expect(health.circuit_open).toBe(true);
      expect(health.reason_code).toBe("oauth_expired");
      expect(health.reason_vi).toContain("hết hạn");
    } finally {
      await w.close();
      await smtpSrv.close();
      await imapSrv.close();
      await proxySrv.close();
      await tokSrv.close();
    }
  });

  test("(e) Multi-account campaigns.sendEmailOutreach: round_robin, sticky, persistent daily counters & CB failover", async () => {
    const dataDir = join(tmpRoot, "t-outreach");
    const secDir = join(dataDir, "secrets");
    mkdirSync(dataDir, { recursive: true });
    const dbInit = createBaseDb(dataDir);

    const smtpA = await startMockXoauthSmtp({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validUsers: new Map([["a@sender.test", "passA"]]),
    });
    const smtpB = await startMockXoauthSmtp({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validUsers: new Map([["b@sender.test", "passB"]]),
    });
    const smtpC = await startMockXoauthSmtp({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validUsers: new Map([["c@sender.test", "passC"]]),
      failMailWith: "421 4.7.0 Too many messages rate limit",
    });

    // Seed template + 4 leads
    dbInit.run(
      `INSERT INTO email_templates (id, name, subject, content, created_at)
       VALUES (1, 'Promo W4', 'Chào {{name}}', 'Gửi {{name}} tại {{company}}', '2026-12-23T00:00:00Z')`,
    );
    const leads = [
      [1, "An", "CoA", "an@lead.test", "0901"],
      [2, "Bình", "CoB", "binh@lead.test", "0902"],
      [3, "Chi", "CoC", "chi@lead.test", "0903"],
      [4, "Dũng", "CoD", "dung@lead.test", "0904"],
    ];
    for (const [id, name, comp, email, phone] of leads) {
      dbInit.run(
        `INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
         VALUES (?, ?, ?, 'New', 0.0, '2026-12-23T00:00:00Z', 'Elsu', ?, ?)`,
        [id, name, comp, email, phone],
      );
    }
    dbInit.close();

    const spawnWorker = () =>
      new WorkerClient(
        emailBin,
        ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
        { RSALE_EMAIL_CA_FILE: certPath, RSALE_OAUTH_NO_BROWSER: "1" },
      );

    let w = spawnWorker();
    try {
      // Save 3 accounts A, B, C via email.save
      const saveAcc = async (email: string, pass: string, port: number) => {
        const r = await w.rpc("email.save", {
          label: email,
          fromEmail: email,
          fromName: email,
          smtpHost: "127.0.0.1",
          smtpPort: port,
          smtpUsername: email,
          smtpSecurity: "starttls",
          imapEnabled: false,
          password: pass,
        });
        expect(r.err).toBeUndefined();
        return r.ok.channelAccountId as number;
      };
      const accA = await saveAcc("a@sender.test", "passA", smtpA.port);
      const accB = await saveAcc("b@sender.test", "passB", smtpB.port);
      const accC = await saveAcc("c@sender.test", "passC", smtpC.port);

      // Seed sticky conversation: Lead 2 already talked to Account B (via channel_identities + conversation_participants)
      const dbS = new Database(join(dataDir, "rustsale.db"));
      dbS.run(
        `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
         VALUES (901, ?, 't-binh', 'email_thread', 'Bình', 'active', '2026-12-23T07:00:00Z', '2026-12-23T07:00:00Z', '2026-12-23T07:00:00Z')`,
        [accB],
      );
      dbS.run(
        `INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
         VALUES (902, 2, 'email', ?, 'email', 'binh@lead.test', 'binh@lead.test', 'Bình', '2026-12-23T07:00:00Z', '2026-12-23T07:00:00Z')`,
        [accB],
      );
      dbS.run(`INSERT INTO conversation_participants (conversation_id, identity_id, participant_role) VALUES (901, 902, 'member')`);
      dbS.close();

      // 1. Round-robin across [A, B] for leads [1, 3]
      const rr = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accA, accB],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [1, 3],
      });
      expect(rr.err).toBeUndefined();
      expect(rr.ok.totalSent).toBe(2);
      expect(smtpA.captured.map((m) => m.rcptTo[0])).toEqual(["an@lead.test"]);
      expect(smtpB.captured.map((m) => m.rcptTo[0])).toEqual(["chi@lead.test"]);

      // 2. Sticky strategy: Lead 2 MUST route to Account B even though A is first in accountIds
      const stk = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accA, accB],
        strategy: "sticky",
        templateId: 1,
        leadIds: [2],
      });
      expect(stk.err).toBeUndefined();
      expect(stk.ok.totalSent).toBe(1);
      expect(smtpA.captured.length).toBe(1);
      expect(smtpB.captured.map((m) => m.rcptTo[0])).toEqual(["chi@lead.test", "binh@lead.test"]);

      // 3. Restart worker & verify account_daily_counters persists + enforces daily_limit=1 on Account A!
      await w.close();
      const dbCap = new Database(join(dataDir, "rustsale.db"));
      const cntA = dbCap
        .query("SELECT outbound_count FROM account_daily_counters WHERE channel_account_id = ?")
        .get(accA) as { outbound_count: number };
      const cntB = dbCap
        .query("SELECT outbound_count FROM account_daily_counters WHERE channel_account_id = ?")
        .get(accB) as { outbound_count: number };
      expect(cntA.outbound_count).toBe(1);
      expect(cntB.outbound_count).toBe(2);
      dbCap.run(`UPDATE channel_accounts SET rate_policy_json = '{"daily_limit":1}' WHERE id = ?`, [accA]);
      dbCap.close();

      w = spawnWorker();
      const capRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accA, accB],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [4],
      });
      expect(capRun.err).toBeUndefined();
      expect(capRun.ok.totalSent).toBe(1);
      // A was capped at 1 -> MUST route to B!
      expect(smtpA.captured.length).toBe(1);
      expect(smtpB.captured[smtpB.captured.length - 1].rcptTo[0]).toBe("dung@lead.test");

      // 4. Circuit Breaker failover: [C (421 rate limit), B (healthy)] -> C trips CB, emits event, fails over to B!
      const cbRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accC, accB],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [1],
      });
      expect(cbRun.err).toBeUndefined();
      expect(cbRun.ok.totalSent).toBe(1);
      expect(cbRun.ok.circuitBrokenAccountIds).toContain(accC);
      expect(smtpB.captured[smtpB.captured.length - 1].rcptTo[0]).toBe("an@lead.test");

      const cbEv = await w.waitForEvent((e) => e.event === "outreach-circuit-breaker");
      expect(cbEv.data.channelAccountId).toBe(accC);
      expect(cbEv.data.replyCode).toBe(421);

      const dbH = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const chC = dbH.query("SELECT health_json FROM channel_accounts WHERE id = ?").get(accC) as {
        health_json: string;
      };
      dbH.close();
      expect(JSON.parse(chC.health_json).circuit_open).toBe(true);
      expect(JSON.parse(chC.health_json).circuit_state).toBe("open");

      // 5. Safe stop when ALL candidate accounts are unhealthy/capped ([C, A])
      const stopRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accC, accA],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [4],
      });
      expect(stopRun.err).toBeUndefined();
      expect(stopRun.ok.totalSent).toBe(0);
      expect(stopRun.ok.stoppedSafe).toBe(true);
    } finally {
      await w.close();
      await smtpA.close();
      await smtpB.close();
      await smtpC.close();
    }
  });

  test("5. SSRF defense: email worker refuses loopback/metadata proxy when RSALE_ALLOW_LOOPBACK_PROXY is unset", async () => {
    const dataDir = join(tmpRoot, "t5-ssrf");
    const secDir = join(dataDir, "secrets");
    mkdirSync(secDir, { recursive: true });
    createBaseDb(dataDir).close();
    const proxySrv = await startMockHttpConnectProxy("pxuser:pxpass");
    const w = new WorkerClient(
      emailBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
      { RSALE_ALLOW_LOOPBACK_PROXY: "" },
    );
    try {
      const saved = await w.rpc("email.save", {
        fromEmail: "ssrf@acme.test",
        smtpHost: "127.0.0.1",
        smtpPort: 2525,
        smtpSecurity: "none",
        smtpUsername: "ssrf@acme.test",
        password: "secret",
        imapEnabled: false,
      });
      expect(saved.err).toBeUndefined();
      const accId = saved.ok.id;
      const db = new Database(join(dataDir, "rustsale.db"));
      db.run(`UPDATE channel_accounts SET proxy_url=? WHERE id=?`, [
        `http://pxuser:pxpass@127.0.0.1:${proxySrv.port}`,
        accId,
      ]);
      db.close();

      const tc = await w.rpc("email.testConnection", { id: accId });
      expect(tc.err).toBeUndefined();
      expect(tc.ok.ok).toBe(false);
      expect(tc.ok.smtp.ok).toBe(false);
      // Proxy MUST NEVER have received a tunnel request because SSRF guard blocked 127.0.0.1!
      expect(proxySrv.tunnels.length).toBe(0);
    } finally {
      await w.close();
      await proxySrv.close();
    }
  });

  test("6. B2 Security: email.startOAuth validates proxyUrl, encrypts user:pass into 0600 proxy_acc_<id> vault, masks DB & dials SOCKS5 RFC 1929", async () => {
    const dataDir = join(tmpRoot, "t6-b2-oauth-proxy");
    const secDir = join(dataDir, "secrets");
    mkdirSync(secDir, { recursive: true });
    createBaseDb(dataDir).close();

    const PXY_USER = "oauser";
    const PXY_PASS = "TopSecretOAuthPass99";
    const socksSrv = await startMockSocks5Proxy(PXY_USER, PXY_PASS);
    const tokSrv = await startMockOAuthTokenServer({ key: keyBuf, cert: certBuf });
    tokSrv.state.nextAccessToken = "ya29.B2_SOCKS5_TOKEN";
    tokSrv.state.nextRefreshToken = "1//B2_SOCKS5_REFRESH";
    tokSrv.state.nextExpiresIn = 3600;
    tokSrv.state.nextEmail = "b2.oauth@acme.test";

    const validTokens = new Set<string>(["ya29.B2_SOCKS5_TOKEN"]);
    const smtpSrv = await startMockXoauthSmtp({ tlsCreds: { key: keyBuf, cert: certBuf }, validTokens });
    const imapSrv = await startMockXoauthImap({ tlsCreds: { key: keyBuf, cert: certBuf }, validTokens });

    const w = new WorkerClient(
      emailBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
      {
        RSALE_GOOGLE_OAUTH_CLIENT_ID: "cid-b2-sec",
        RSALE_OAUTH_GOOGLE_TOKEN_URL: tokSrv.url,
        RSALE_OAUTH_NO_BROWSER: "1",
        RSALE_EMAIL_CA_FILE: certPath,
        RSALE_ALLOW_LOOPBACK_PROXY: "1",
      },
    );

    try {
      // 1. Reject malicious / invalid proxyUrl schemes and CRLF injection immediately
      for (const badProxy of [
        "file:///etc/passwd",
        "socks5://u:p@127.0.0.1:1080\r\nX:1",
        "socks5://@127.0.0.1:1080",
        "http://:8080",
      ]) {
        const bad = await w.rpc("email.startOAuth", { provider: "google", proxyUrl: badProxy });
        expect(bad.err).toBeDefined();
        expect(bad.err.code).toBe(-100);
        expect(bad.err.message).toContain("Proxy URL");
      }

      // 2. Valid SOCKS5 with credentials -> complete PKCE callback
      const rawProxyUrl = `socks5://${PXY_USER}:${PXY_PASS}@127.0.0.1:${socksSrv.port}`;
      const st = await w.rpc("email.startOAuth", {
        provider: "google",
        label: "B2 Vault Proxy",
        proxyUrl: rawProxyUrl,
      });
      expect(st.err).toBeUndefined();
      const state = new URL(st.ok.authUrl).searchParams.get("state")!;
      const cb = await fetch(`${st.ok.redirectUri}?code=b2code&state=${state}`);
      expect(cb.status).toBe(200);
      const ev = await w.waitForEvent((e) => e.event === "email-oauth-status" && e.data?.status === "success");
      const accId = ev.data.channelAccountId as number;
      expect(accId).toBeGreaterThan(0);

      // 3. Assert DB stores ONLY masked proxy_url and ZERO plaintext bytes in DB + WAL
      const db = new Database(join(dataDir, "rustsale.db"));
      const row = db.query("SELECT proxy_url FROM channel_accounts WHERE id = ?").get(accId) as {
        proxy_url: string;
      };
      expect(row.proxy_url).toBe(`socks5://***@127.0.0.1:${socksSrv.port}`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      const dbBytes = readFileSync(join(dataDir, "rustsale.db")).toString("latin1");
      expect(dbBytes).not.toContain(PXY_PASS);
      expect(dbBytes).not.toContain(PXY_USER);
      const walPath = join(dataDir, "rustsale.db-wal");
      if (existsSync(walPath)) {
        const walBytes = readFileSync(walPath).toString("latin1");
        expect(walBytes).not.toContain(PXY_PASS);
        expect(walBytes).not.toContain(PXY_USER);
      }

      // 4. Assert secrets/proxy_acc_<id>.secret exists, mode 0600, encrypted (0 plaintext)
      const pxySecPath = join(secDir, `proxy_acc_${accId}.secret`);
      expect(existsSync(pxySecPath)).toBe(true);
      expect(statSync(pxySecPath).mode & 0o777).toBe(0o600);
      const secText = readFileSync(pxySecPath, "utf8");
      expect(secText).not.toContain(PXY_PASS);
      expect(secText).not.toContain(PXY_USER);
      expect(w.rawStdout.join("")).not.toContain(PXY_PASS);
      expect(w.rawStderr.join("")).not.toContain(PXY_PASS);

      // 5. Point SMTP/IMAP to local mock TLS servers and verify email.testConnection decrypts
      //    proxy_acc_<id>.secret and connects cleanly through SOCKS5 RFC 1929!
      db.run(
        `UPDATE email_accounts SET smtp_host='127.0.0.1', smtp_port=?, smtp_security='starttls',
         imap_host='127.0.0.1', imap_port=?, imap_security='tls', imap_enabled=1 WHERE channel_account_id=?`,
        [smtpSrv.port, imapSrv.port, accId],
      );
      db.close();

      const tc = await w.rpc("email.testConnection", { id: accId });
      expect(tc.err).toBeUndefined();
      if (!tc.ok.ok) throw new Error(`B2 SOCKS5 testConnection failed: ${JSON.stringify(tc.ok)}`);
      expect(tc.ok.smtp.ok).toBe(true);
      expect(tc.ok.imap.ok).toBe(true);
      expect(socksSrv.authedUsers).toContain(PXY_USER);
      expect(socksSrv.tunnels).toContain(`127.0.0.1:${smtpSrv.port}`);
      expect(socksSrv.tunnels).toContain(`127.0.0.1:${imapSrv.port}`);
    } finally {
      await w.close();
      await smtpSrv.close();
      await imapSrv.close();
      await socksSrv.close();
      await tokSrv.close();
    }
  });

  test("7. B3 Functional: Quiet Hours HH:MM localtime blocks outreach & Circuit Breaker cooldown_until auto-recovers and resets health_json", async () => {
    const dataDir = join(tmpRoot, "t7-b3-qh-cb");
    const secDir = join(dataDir, "secrets");
    mkdirSync(secDir, { recursive: true });
    const dbInit = createBaseDb(dataDir);

    const smtpOk = await startMockXoauthSmtp({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validUsers: new Map([["ok@b3.test", "pwOk"]]),
    });
    const smtp421 = await startMockXoauthSmtp({
      tlsCreds: { key: keyBuf, cert: certBuf },
      validUsers: new Map([["rl@b3.test", "pwRl"]]),
      failMailWith: "421 4.7.0 Rate limit exceeded",
    });

    dbInit.run(
      `INSERT INTO email_templates (id, name, subject, content, created_at)
       VALUES (1, 'B3 Tpl', 'Hello {{name}}', 'Body {{company}}', '2026-12-23T00:00:00Z')`,
    );
    dbInit.run(
      `INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
       VALUES (1, 'Lan', 'Acme', 'New', 0.0, '2026-12-23T00:00:00Z', 'Elsu', 'lan@buyer.test', '0909')`,
    );
    dbInit.close();

    const w = new WorkerClient(
      emailBin,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secDir],
      { RSALE_EMAIL_CA_FILE: certPath, RSALE_OAUTH_NO_BROWSER: "1" },
    );

    try {
      const r1 = await w.rpc("email.save", {
        label: "B3 OK",
        fromEmail: "ok@b3.test",
        smtpHost: "127.0.0.1",
        smtpPort: smtpOk.port,
        smtpUsername: "ok@b3.test",
        smtpSecurity: "starttls",
        imapEnabled: false,
        password: "pwOk",
      });
      const r2 = await w.rpc("email.save", {
        label: "B3 421",
        fromEmail: "rl@b3.test",
        smtpHost: "127.0.0.1",
        smtpPort: smtp421.port,
        smtpUsername: "rl@b3.test",
        smtpSecurity: "starttls",
        imapEnabled: false,
        password: "pwRl",
      });
      const accOk = r1.ok.channelAccountId as number;
      const acc421 = r2.ok.channelAccountId as number;

      // 1. Quiet Hours "00:00"-"23:59" localtime MUST defer outreach (0 sent, stoppedSafe=true)
      const db = new Database(join(dataDir, "rustsale.db"));
      db.run(
        `UPDATE channel_accounts SET rate_policy_json = '{"dailyCap":50,"quietHoursStart":"00:00","quietHoursEnd":"23:59"}' WHERE id = ?`,
        [accOk],
      );
      db.close();

      const qhRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accOk],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [1],
      });
      expect(qhRun.err).toBeUndefined();
      expect(qhRun.ok.totalSent).toBe(0);
      expect(qhRun.ok.stoppedSafe).toBe(true);
      expect(smtpOk.captured.length).toBe(0);

      // 2. Expired cooldown_until ("2020-01-01T00:00:00.000Z") MUST auto-recover, deliver & clean health_json!
      const db2 = new Database(join(dataDir, "rustsale.db"));
      db2.run(
        `UPDATE channel_accounts
         SET rate_policy_json = '{}',
             health_json = '{"circuit_state":"open","reason_code":"smtp_421","reason_vi":"Tạm nghỉ","cooldown_until":"2020-01-01T00:00:00.000Z","tripped_at":"2020-01-01T00:00:00.000Z","consecutive_failures":1}',
             connection_status = 'error'
         WHERE id = ?`,
        [accOk],
      );
      db2.close();

      const recRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [accOk],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [1],
      });
      expect(recRun.err).toBeUndefined();
      expect(recRun.ok.totalSent).toBe(1);
      expect(smtpOk.captured.length).toBe(1);

      const dbChk1 = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const cleanRow = dbChk1
        .query("SELECT health_json, connection_status, last_error FROM channel_accounts WHERE id = ?")
        .get(accOk) as { health_json: string; connection_status: string; last_error: string | null };
      dbChk1.close();
      expect(cleanRow.health_json).toBe("{}");
      expect(cleanRow.connection_status).toBe("connected");
      expect(cleanRow.last_error).toBeNull();

      // 3. Trigger SMTP 421 -> assert RFC health_json fields (circuit_state, tripped_at, cooldown_until > tripped_at, consecutive_failures >= 1)
      const tripRun = await w.rpc("campaigns.sendEmailOutreach", {
        accountIds: [acc421],
        strategy: "round_robin",
        templateId: 1,
        leadIds: [1],
      });
      expect(tripRun.err).toBeUndefined();
      expect(tripRun.ok.totalSent).toBe(0);
      expect(tripRun.ok.circuitBrokenAccountIds).toContain(acc421);

      const dbChk2 = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const tripRow = dbChk2
        .query("SELECT health_json FROM channel_accounts WHERE id = ?")
        .get(acc421) as { health_json: string };
      dbChk2.close();
      const h = JSON.parse(tripRow.health_json);
      expect(h.circuit_state).toBe("open");
      expect(typeof h.tripped_at).toBe("string");
      expect(typeof h.cooldown_until).toBe("string");
      expect(h.cooldown_until > h.tripped_at).toBe(true);
      expect(h.consecutive_failures).toBeGreaterThanOrEqual(1);
    } finally {
      await w.close();
      await smtpOk.close();
      await smtp421.close();
    }
  });
});
