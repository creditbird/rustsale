/**
 * RS #571 Wave 3 (Track 1A): End-to-End Test Suite for pure-Rul `rsale-email-worker`
 *
 * Verifies:
 *   1. CLI lifecycle (--version, exit 64/78/75, locks/email-worker.lock 0600) + ping + engine.info
 *   2. email.save / email.list / email.testConnection (real TLS & STARTTLS SMTP + IMAP4rev1, 4-form password redaction)
 *   3. 2 parallel mailboxes in 1 worker process: bidirectional SMTP <-> IMAP4rev1 TLS/STARTTLS,
 *      RFC 2047 UTF-8 Vietnamese Subject, Cc multi-RCPT, signature, Base64 + Quoted-Printable attachments,
 *      SHA-256 dedup relative path `attachments-spool/<sha256>.<ext>`, HTML-to-text fallback,
 *      RFC 5322 In-Reply-To/References threading (no duplicate Re:), sendBatch, downloadAttachment,
 *      realtime `conversation-message-delta` push, and VmRSS < 22 MiB
 *   4. email.delete (removes secret + email_accounts + smtp_servers, disables channel_accounts, preserves 100% history)
 *   5. Idempotent legacy smtp_servers -> email_accounts + AES-256-GCM secret_vault migration (0600, 0 plaintext in DB/log)
 *   6. rsale-rul-worker compat: email_accounts DDL + conversations.directChatAccounts includes enabled email accounts
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const BUILD_CORE_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const BUILD_DAEMON_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-daemon.sh");
const BUILD_CLI_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-cli.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";
let coreBin = "";
let daemonBin = "";
let cliBin = "";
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

function readVmRssKiB(pid: number): number {
  const txt = readFileSync(`/proc/${pid}/status`, "utf8");
  const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(txt);
  return m ? Number(m[1]) : -1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Dual-Mailbox Mock Mail System (Real TLS + STARTTLS SMTP & IMAP4rev1)
// ---------------------------------------------------------------------------
interface StoredMail {
  uid: number;
  raw: Buffer;
}

interface CapturedSmtpMail {
  from: string;
  rcptTo: string[];
  data: string;
  usedTls: boolean;
  authUser: string;
}

class MockMailHub {
  users = new Map<string, string>(); // email -> password
  mailboxes = new Map<string, { uidValidity: number; nextUid: number; msgs: StoredMail[] }>();
  idleListeners = new Map<string, Set<(count: number) => void>>();
  capturedSmtp: CapturedSmtpMail[] = [];

  addAccount(email: string, password: string) {
    const k = email.toLowerCase();
    this.users.set(k, password);
    this.mailboxes.set(k, { uidValidity: 123456, nextUid: 1, msgs: [] });
    this.idleListeners.set(k, new Set());
  }

  deliver(recipient: string, raw: Buffer): number {
    const k = recipient.toLowerCase();
    const mb = this.mailboxes.get(k);
    if (!mb) return 0;
    const uid = mb.nextUid++;
    mb.msgs.push({ uid, raw });
    const count = mb.msgs.length;
    const listeners = this.idleListeners.get(k);
    if (listeners) {
      for (const fn of listeners) fn(count);
    }
    return uid;
  }
}

/**
 * Helper: loopback TLS upgrade bridge for Bun (avoids Bun's hang on in-place `new tls.TLSSocket`).
 */
async function createTlsBridge(
  rawSock: net.Socket,
  tlsOpts: { key: Buffer; cert: Buffer },
  onTlsSock: (s: tls.TLSSocket) => void,
) {
  const innerSrv = tls.createServer(tlsOpts, (tlsSock) => {
    onTlsSock(tlsSock);
  });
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

async function startMockSmtp(opts: {
  hub: MockMailHub;
  mode: "starttls" | "tls" | "plain";
  tlsCreds?: { key: Buffer; cert: Buffer };
  rejectAuthWith?: string;
}) {
  const attachSession = (sock: net.Socket, isTls: boolean) => {
    let usedTls = isTls;
    let buf = "";
    let inData = false;
    let dataBuf = "";
    let mailFrom = "";
    let rcptTo: string[] = [];
    let authUser = "";
    let authStep = 0;
    let loginUser = "";
    let upgraded = false;

    const send = (line: string) => {
      if (!sock.destroyed) sock.write(line + "\r\n");
    };
    send("220 mock-smtp.test.local ESMTP Ready");

    const onData = (chunk: Buffer) => {
      if (upgraded) return;
      buf += chunk.toString("latin1");
      while (!upgraded) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx < 0) return;
          dataBuf += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          inData = false;
          // Dot-unstuff
          const rawStr = dataBuf.replace(/\r\n\.\./g, "\r\n.");
          opts.hub.capturedSmtp.push({
            from: mailFrom,
            rcptTo: [...rcptTo],
            data: rawStr,
            usedTls,
            authUser,
          });
          for (const rcpt of rcptTo) {
            const addr = rcpt.replace(/^<|>$/g, "").trim().toLowerCase();
            opts.hub.deliver(addr, Buffer.from(rawStr, "latin1"));
          }
          dataBuf = "";
          send("250 2.0.0 OK queued");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const up = line.toUpperCase();

        if (authStep === 1) {
          loginUser = Buffer.from(line.trim(), "base64").toString("utf8");
          authStep = 2;
          send("334 UGFzc3dvcmQ6");
          continue;
        }
        if (authStep === 2) {
          const pass = Buffer.from(line.trim(), "base64").toString("utf8");
          authStep = 0;
          if (opts.rejectAuthWith) {
            send(`535 5.7.8 ${opts.rejectAuthWith}`);
          } else if (opts.hub.users.get(loginUser.toLowerCase()) === pass) {
            authUser = loginUser;
            send("235 2.7.0 Authentication successful");
          } else {
            send("535 5.7.8 Invalid credentials");
          }
          continue;
        }

        if (up.startsWith("EHLO") || up.startsWith("HELO")) {
          send("250-mock-smtp.test.local");
          if (opts.mode === "starttls" && !usedTls) send("250-STARTTLS");
          send("250-AUTH PLAIN LOGIN");
          send("250 OK");
        } else if (up === "STARTTLS" && opts.mode === "starttls" && !usedTls && opts.tlsCreds) {
          upgraded = true;
          sock.removeListener("data", onData);
          sock.write("220 2.0.0 Ready to start TLS\r\n", () => {
            createTlsBridge(sock, opts.tlsCreds!, (tlsSock) => {
              // Post-STARTTLS handler: no greeting, wait for post-TLS EHLO
              let tbuf = "";
              let tInData = false;
              let tData = "";
              let tFrom = "";
              let tRcpt: string[] = [];
              let tAuth = "";
              const tSend = (l: string) => { if (!tlsSock.destroyed) tlsSock.write(l + "\r\n"); };
              tlsSock.on("data", (c: Buffer) => {
                tbuf += c.toString("latin1");
                for (;;) {
                  if (tInData) {
                    const ei = tbuf.indexOf("\r\n.\r\n");
                    if (ei < 0) return;
                    tData += tbuf.slice(0, ei);
                    tbuf = tbuf.slice(ei + 5);
                    tInData = false;
                    const rawStr = tData.replace(/\r\n\.\./g, "\r\n.");
                    opts.hub.capturedSmtp.push({ from: tFrom, rcptTo: [...tRcpt], data: rawStr, usedTls: true, authUser: tAuth });
                    for (const rcpt of tRcpt) {
                      const addr = rcpt.replace(/^<|>$/g, "").trim().toLowerCase();
                      opts.hub.deliver(addr, Buffer.from(rawStr, "latin1"));
                    }
                    tData = "";
                    tSend("250 2.0.0 OK queued");
                    continue;
                  }
                  const nli = tbuf.indexOf("\r\n");
                  if (nli < 0) return;
                  const tl = tbuf.slice(0, nli);
                  tbuf = tbuf.slice(nli + 2);
                  const tup = tl.toUpperCase();
                  if (tup.startsWith("EHLO") || tup.startsWith("HELO")) {
                    tSend("250-mock-smtp.test.local");
                    tSend("250-AUTH PLAIN LOGIN");
                    tSend("250 OK");
                  } else if (tup.startsWith("AUTH PLAIN ")) {
                    const decoded = Buffer.from(tl.slice(11).trim(), "base64").toString("utf8");
                    const parts = decoded.split("\0");
                    const u = parts[1] ?? "";
                    const p = parts[2] ?? "";
                    if (opts.rejectAuthWith) tSend(`535 5.7.8 ${opts.rejectAuthWith}`);
                    else if (opts.hub.users.get(u.toLowerCase()) === p) { tAuth = u; tSend("235 2.7.0 Authentication successful"); }
                    else tSend("535 5.7.8 Invalid credentials");
                  } else if (tup.startsWith("MAIL FROM:")) {
                    tFrom = tl.slice(10).trim();
                    tRcpt = [];
                    tSend("250 2.1.0 OK");
                  } else if (tup.startsWith("RCPT TO:")) {
                    tRcpt.push(tl.slice(8).trim());
                    tSend("250 2.1.5 OK");
                  } else if (tup === "DATA") {
                    tInData = true;
                    tData = "";
                    tSend("354 End data with <CR><LF>.<CR><LF>");
                  } else if (tup === "QUIT") {
                    tSend("221 2.0.0 Bye");
                    tlsSock.end();
                  } else if (tup === "RSET" || tup === "NOOP") {
                    tSend("250 OK");
                  } else {
                    tSend("500 Unrecognized");
                  }
                }
              });
            });
          });
        } else if (up.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
          const parts = decoded.split("\0");
          const u = parts[1] ?? "";
          const p = parts[2] ?? "";
          if (opts.rejectAuthWith) send(`535 5.7.8 ${opts.rejectAuthWith}`);
          else if (opts.hub.users.get(u.toLowerCase()) === p) { authUser = u; send("235 2.7.0 Authentication successful"); }
          else send("535 5.7.8 Invalid credentials");
        } else if (up === "AUTH LOGIN") {
          authStep = 1;
          send("334 VXNlcm5hbWU6");
        } else if (up.startsWith("MAIL FROM:")) {
          mailFrom = line.slice(10).trim();
          rcptTo = [];
          send("250 2.1.0 OK");
        } else if (up.startsWith("RCPT TO:")) {
          rcptTo.push(line.slice(8).trim());
          send("250 2.1.5 OK");
        } else if (up === "DATA") {
          inData = true;
          dataBuf = "";
          send("354 End data with <CR><LF>.<CR><LF>");
        } else if (up === "QUIT") {
          send("221 2.0.0 Bye");
          sock.end();
        } else if (up === "RSET" || up === "NOOP") {
          send("250 OK");
        } else {
          send("500 Unrecognized");
        }
      }
    };
    sock.on("data", onData);
  };

  const sockets = new Set<net.Socket>();
  const srv =
    opts.mode === "tls" && opts.tlsCreds
      ? tls.createServer(opts.tlsCreds, (s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); attachSession(s, true); })
      : net.createServer((s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); attachSession(s, false); });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

function unquoteImapArg(s: string): string {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return t;
}

function splitImapArgs(rest: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === " ") i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let cur = "";
      i++;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === "\\" && i + 1 < rest.length) {
          cur += rest[i + 1];
          i += 2;
        } else {
          cur += rest[i];
          i++;
        }
      }
      if (i < rest.length && rest[i] === '"') i++;
      out.push(cur);
    } else {
      let start = i;
      while (i < rest.length && rest[i] !== " ") i++;
      out.push(rest.slice(start, i));
    }
  }
  return out;
}

async function startMockImap(opts: {
  hub: MockMailHub;
  mode: "tls" | "starttls";
  tlsCreds: { key: Buffer; cert: Buffer };
}) {
  const attachImap = (sock: net.Socket, isTls: boolean, sendGreeting: boolean) => {
    let usedTls = isTls;
    let buf = "";
    let authedUser = "";
    let idling = false;
    let idleTag = "";
    let upgraded = false;

    const send = (line: string) => {
      if (!sock.destroyed) sock.write(line + "\r\n");
    };

    const onExists = (count: number) => {
      if (idling && !sock.destroyed) {
        send(`* ${count} EXISTS`);
      }
    };

    const cleanupListener = () => {
      if (authedUser) {
        opts.hub.idleListeners.get(authedUser)?.delete(onExists);
      }
    };
    sock.once("close", cleanupListener);

    if (sendGreeting) {
      send("* OK [CAPABILITY IMAP4rev1 IDLE STARTTLS] mock-imap.test.local Ready");
    }

    const onData = (chunk: Buffer) => {
      if (upgraded) return;
      buf += chunk.toString("latin1");
      while (!upgraded) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);

        if (idling) {
          if (line.trim().toUpperCase() === "DONE") {
            idling = false;
            send(`${idleTag} OK IDLE completed`);
          }
          continue;
        }

        const sp = line.indexOf(" ");
        if (sp < 0) continue;
        const tag = line.slice(0, sp);
        const rest = line.slice(sp + 1).trim();
        const sp2 = rest.indexOf(" ");
        const cmd = (sp2 < 0 ? rest : rest.slice(0, sp2)).toUpperCase();
        const argStr = sp2 < 0 ? "" : rest.slice(sp2 + 1).trim();

        if (cmd === "CAPABILITY") {
          send(`* CAPABILITY IMAP4rev1 IDLE${!usedTls && opts.mode === "starttls" ? " STARTTLS" : ""} AUTH=PLAIN`);
          send(`${tag} OK CAPABILITY completed`);
        } else if (cmd === "STARTTLS" && opts.mode === "starttls" && !usedTls) {
          upgraded = true;
          sock.removeListener("data", onData);
          sock.write(`${tag} OK Begin TLS negotiation now\r\n`, () => {
            createTlsBridge(sock, opts.tlsCreds, (tlsSock) => {
              attachImap(tlsSock, true, false);
            });
          });
        } else if (cmd === "LOGIN") {
          const args = splitImapArgs(argStr);
          const u = (args[0] ?? "").toLowerCase();
          const p = args[1] ?? "";
          if (opts.hub.users.get(u) === p) {
            authedUser = u;
            opts.hub.idleListeners.get(u)?.add(onExists);
            send(`${tag} OK LOGIN completed`);
          } else {
            send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          }
        } else if (cmd === "SELECT" || cmd === "EXAMINE") {
          const mb = opts.hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          const folder = unquoteImapArg(argStr);
          send(`* ${mb.msgs.length} EXISTS`);
          send(`* 0 RECENT`);
          send(`* OK [UIDVALIDITY ${mb.uidValidity}] UIDs valid`);
          send(`* OK [UIDNEXT ${mb.nextUid}] Predicted next UID`);
          send(`${tag} OK [READ-WRITE] SELECT ${folder} completed`);
        } else if (cmd === "UID") {
          const mb = opts.hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          const uUp = argStr.toUpperCase();
          if (uUp.startsWith("SEARCH")) {
            const m = /UID\s+(\d+):(\*|\d+)/i.exec(argStr);
            const minUid = m ? Number(m[1]) : 1;
            const matching = mb.msgs.filter((msg) => msg.uid >= minUid).map((msg) => msg.uid);
            send(`* SEARCH${matching.length ? " " + matching.join(" ") : ""}`);
            send(`${tag} OK UID SEARCH completed`);
          } else if (uUp.startsWith("FETCH")) {
            const m = /FETCH\s+(\d+)/i.exec(argStr);
            const wantUid = m ? Number(m[1]) : 0;
            const found = mb.msgs.find((msg) => msg.uid === wantUid);
            if (found) {
              const header = `* ${found.uid} FETCH (UID ${found.uid} BODY[] {${found.raw.length}}\r\n`;
              sock.write(Buffer.concat([Buffer.from(header, "latin1"), found.raw, Buffer.from(")\r\n", "latin1")]));
            }
            send(`${tag} OK UID FETCH completed`);
          } else {
            send(`${tag} BAD Unknown UID subcommand`);
          }
        } else if (cmd === "IDLE") {
          idling = true;
          idleTag = tag;
          send("+ idling");
        } else if (cmd === "NOOP") {
          send(`${tag} OK NOOP completed`);
        } else if (cmd === "LOGOUT") {
          send("* BYE Logging out");
          send(`${tag} OK LOGOUT completed`);
          sock.end();
        } else {
          send(`${tag} BAD Unsupported command ${cmd}`);
        }
      }
    };
    sock.on("data", onData);
  };

  const sockets = new Set<net.Socket>();
  const srv =
    opts.mode === "tls"
      ? tls.createServer(opts.tlsCreds, (s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); attachImap(s, true, true); })
      : net.createServer((s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); attachImap(s, false, true); });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Persistent NDJSON Worker Harness
// ---------------------------------------------------------------------------
class EmailWorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  events: any[] = [];
  rawStdout: string[] = [];
  rawStderr = "";
  private nextId = 1;
  private pending = new Map<number, (msg: any) => void>();
  private eventWaiters: Array<(ev: any) => void> = [];
  private closed = false;

  constructor(bin: string, dataDir: string, extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, extraEnv);
    this.proc = Bun.spawn([bin, "--data-dir", dataDir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let carry = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        carry += dec.decode(value, { stream: true });
        for (;;) {
          const nl = carry.indexOf("\n");
          if (nl < 0) break;
          const line = carry.slice(0, nl).trim();
          carry = carry.slice(nl + 1);
          if (!line) continue;
          this.rawStdout.push(line);
          let obj: any;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj.event) {
            this.events.push(obj);
            const ws = this.eventWaiters.splice(0);
            for (const w of ws) w(obj);
          } else if (typeof obj.id === "number") {
            const cb = this.pending.get(obj.id);
            if (cb) {
              this.pending.delete(obj.id);
              cb(obj);
            }
          }
        }
      }
    } finally {
      this.closed = true;
    }
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      this.rawStderr += dec.decode(value, { stream: true });
    }
  }

  call(op: string, params: Record<string, unknown> = {}, timeoutMs = 4000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${op} (id=${id}) timed out after ${timeoutMs}ms. events=${JSON.stringify(this.events)} stderr=${this.rawStderr}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      (this.proc.stdin as any).write(JSON.stringify({ id, op, params }) + "\n");
      (this.proc.stdin as any).flush();
    });
  }

  async waitForEvent(pred: (ev: any) => boolean, timeoutMs = 10000): Promise<any> {
    const existing = this.events.find(pred);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      const ev = await new Promise<any>((res) => {
        const t = setTimeout(() => res(null), Math.min(rem, 250));
        this.eventWaiters.push((e) => { clearTimeout(t); res(e); });
      });
      if (ev && pred(ev)) return ev;
      const again = this.events.find(pred);
      if (again) return again;
    }
    throw new Error(`Timed out waiting for event. Seen=${JSON.stringify(this.events)} stderr=${this.rawStderr}`);
  }

  async stop(): Promise<number> {
    if (!this.closed) {
      try { (this.proc.stdin as any).end(); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    }, 1500);
    const rc = await this.proc.exited;
    clearTimeout(timer);
    return rc;
  }
}

function resolvePrebuiltBin(envNames: string[]): string | null {
  for (const name of envNames) {
    const val = process.env[name]?.trim();
    if (val && existsSync(val)) return val;
  }
  return null;
}

function buildOrReuseBin(envNames: string[], scriptPath: string, outDir: string): string {
  const prebuilt = resolvePrebuiltBin(envNames);
  if (prebuilt) return prebuilt;
  const env: Record<string, string | undefined> = { ...process.env };
  const cargoRul = process.env.HOME ? join(process.env.HOME, ".cargo/bin/rul") : "";
  const resolvedRul = process.env.RUL_BIN || Bun.which("rul") || (cargoRul && existsSync(cargoRul) ? cargoRul : "");
  if (resolvedRul) env.RUL_BIN = resolvedRul;
  const defaultStdlib = process.env.HOME ? join(process.env.HOME, "Project/rul/stdlib") : "";
  if (!env.RUL_STDLIB_DIR && defaultStdlib && existsSync(defaultStdlib)) {
    env.RUL_STDLIB_DIR = defaultStdlib;
  }
  const r = Bun.spawnSync(["bash", scriptPath, outDir], { env });
  if (r.exitCode !== 0) {
    throw new Error(`${scriptPath} failed:\n${r.stderr.toString()}`);
  }
  return r.stdout.toString().trim();
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs571-email-e2e-"));

  emailBin = buildOrReuseBin(
    ["RSALE_EMAIL_WORKER_BIN", "RUSTSALE_EMAIL_WORKER_BIN"],
    BUILD_EMAIL_SCRIPT,
    join(tmpRoot, "bin-email"),
  );
  coreBin = buildOrReuseBin(
    ["RSALE_WORKER_BIN", "RUSTSALE_WORKER_BIN"],
    BUILD_CORE_SCRIPT,
    join(tmpRoot, "bin-core"),
  );
  daemonBin = buildOrReuseBin(
    ["RSALE_DAEMON_BIN", "RUSTSALE_DAEMON_BIN"],
    BUILD_DAEMON_SCRIPT,
    join(tmpRoot, "bin-daemon"),
  );
  cliBin = buildOrReuseBin(
    ["RSALE_CLI_BIN", "RUSTSALE_CLI_BIN"],
    BUILD_CLI_SCRIPT,
    join(tmpRoot, "bin-cli"),
  );

  // Generate ephemeral self-signed cert for 127.0.0.1 / localhost
  keyPath = join(tmpRoot, "mail.key");
  certPath = join(tmpRoot, "mail.crt");
  const g = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ]);
  expect(g.exitCode).toBe(0);
  keyBuf = readFileSync(keyPath);
  certBuf = readFileSync(certPath);
}, 300000);

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. CLI Lifecycle & Lock & Basic Protocol
// ---------------------------------------------------------------------------
describe("RS #571 Wave 3: CLI Lifecycle & Protocol", () => {
  test("--version exits 0, bad flags exit 64, missing data-dir exits 78, busy lock exits 75", async () => {
    const v = Bun.spawnSync([emailBin, "--version"]);
    expect(v.exitCode).toBe(0);
    expect(v.stdout.toString().trim()).toBe("rsale-email-worker 0.1.0");

    const noDd = Bun.spawnSync([emailBin], { env: { PATH: process.env.PATH ?? "" } });
    expect(noDd.exitCode).toBe(64);

    const badFlag = Bun.spawnSync([emailBin, "--unknown-flag"]);
    expect(badFlag.exitCode).toBe(64);

    const missDir = Bun.spawnSync([emailBin, "--data-dir", join(tmpRoot, "does-not-exist")]);
    expect(missDir.exitCode).toBe(78);

    // Lock contention -> exit 75, lock file mode 0600
    const dd = mkdtempSync(join(tmpRoot, "cli-lock-"));
    const db = createBaseDb(dd);
    db.close();

    const w1 = new EmailWorkerClient(emailBin, dd);
    try {
      const p1 = await w1.call("ping");
      expect(p1.ok).toEqual({ pong: true });
      const info = await w1.call("engine.info");
      expect(info.ok).toEqual({ name: "rsale-email-worker", version: "0.1.0", channel: "email" });

      const lockPath = join(dd, "locks", "email-worker.lock");
      expect(existsSync(lockPath)).toBe(true);
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);

      const second = Bun.spawnSync([emailBin, "--data-dir", dd]);
      expect(second.exitCode).toBe(75);
    } finally {
      await w1.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Full 2-Mailbox Bidirectional E2E (TLS/STARTTLS, MIME, Threading, Attachments, VmRSS)
// ---------------------------------------------------------------------------
describe("RS #571 Wave 3: 2-Mailbox TLS E2E, MIME, Threading, Vault & VmRSS", () => {
  test("bidirectional 2-mailbox SMTP+IMAP TLS/STARTTLS, RFC 2047 Vietnamese, Base64/QP dedup, threading, redaction, delete & VmRSS < 22 MiB", async () => {
    const dd = mkdtempSync(join(tmpRoot, "two-mb-"));
    const db = createBaseDb(dd);
    db.close();

    const PASS1 = "Acc1_TopSecret#2026!";
    const PASS2 = "Acc2_UltraSecret$2026!";
    const HOSTILE_PASS = "Hostile#RedactedPass_99!";

    const hub = new MockMailHub();
    hub.addAccount("sales1@test.local", PASS1);
    hub.addAccount("sales2@test.local", PASS2);
    hub.addAccount("cc@test.local", "ccpass");

    const smtpStartTls = await startMockSmtp({ hub, mode: "starttls", tlsCreds: { key: keyBuf, cert: certBuf } });
    const smtpTls = await startMockSmtp({ hub, mode: "tls", tlsCreds: { key: keyBuf, cert: certBuf } });
    const hostileB64 = Buffer.from(HOSTILE_PASS, "utf8").toString("base64");
    const hostileP1 = Buffer.from(`\0h@test.local\0${HOSTILE_PASS}`, "utf8").toString("base64");
    const smtpHostile = await startMockSmtp({
      hub,
      mode: "plain",
      rejectAuthWith: `Auth failed raw=${HOSTILE_PASS} b64=${hostileB64} p1=${hostileP1}`,
    });
    const imapTls = await startMockImap({ hub, mode: "tls", tlsCreds: { key: keyBuf, cert: certBuf } });
    const imapStartTls = await startMockImap({ hub, mode: "starttls", tlsCreds: { key: keyBuf, cert: certBuf } });

    const w = new EmailWorkerClient(emailBin, dd, { RSALE_EMAIL_CA_FILE: certPath });

    try {
      // A. Save 2 accounts: Acc1 (STARTTLS SMTP + TLS IMAP), Acc2 (TLS SMTP + STARTTLS IMAP)
      const s1 = await w.call("email.save", {
        name: "Sales Một",
        label: "HN Sales",
        colorTag: "emerald",
        fromEmail: "sales1@test.local",
        fromName: "Sales Một",
        smtpHost: "127.0.0.1",
        smtpPort: smtpStartTls.port,
        smtpSecurity: "STARTTLS",
        smtpUsername: "sales1@test.local",
        password: PASS1,
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapTls.port,
        imapSecurity: "TLS",
        imapUsername: "sales1@test.local",
        syncFolders: ["INBOX"],
        signatureText: "Trân trọng,\nSales Một",
      });
      expect(s1.err).toBeUndefined();
      expect(s1.ok.fromEmail).toBe("sales1@test.local");
      expect(s1.ok.hasPassword).toBe(true);
      expect(s1.ok.password).toBeUndefined();
      const acc1Id: number = s1.ok.channelAccountId;

      const s2 = await w.call("email.save", {
        name: "Sales Hai",
        label: "HCM Sales",
        colorTag: "blue",
        fromEmail: "sales2@test.local",
        fromName: "Sales Hai",
        smtpHost: "127.0.0.1",
        smtpPort: smtpTls.port,
        smtpSecurity: "TLS",
        smtpUsername: "sales2@test.local",
        password: PASS2,
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapStartTls.port,
        imapSecurity: "STARTTLS",
        imapUsername: "sales2@test.local",
        syncFolders: ["INBOX"],
        signatureText: "Best regards,\nSales Hai",
      });
      expect(s2.err).toBeUndefined();
      expect(s2.ok.fromEmail).toBe("sales2@test.local");
      expect(s2.ok.hasPassword).toBe(true);
      const acc2Id: number = s2.ok.channelAccountId;

      // Verify email.list returns both accounts with camelCase and zero password
      const listed = await w.call("email.list", {});
      expect(listed.err).toBeUndefined();
      expect(listed.ok.length).toBe(2);
      expect(listed.ok.map((x: any) => x.fromEmail).sort()).toEqual(["sales1@test.local", "sales2@test.local"]);
      expect(JSON.stringify(listed.ok)).not.toContain(PASS1);
      expect(JSON.stringify(listed.ok)).not.toContain(PASS2);

      // Verify vault files are mode 0600 & DB has 0 plaintext passwords
      const secDir = join(dd, "secrets");
      for (const f of readdirSync(secDir)) {
        expect(statSync(join(secDir, f)).mode & 0o777).toBe(0o600);
        const rawSec = readFileSync(join(secDir, f));
        expect(rawSec.includes(Buffer.from(PASS1))).toBe(false);
        expect(rawSec.includes(Buffer.from(PASS2))).toBe(false);
      }

      // B. email.testConnection on both saved accounts (loads secrets from AES-256-GCM vault!)
      const tc1 = await w.call("email.testConnection", { id: acc1Id });
      expect(tc1.err).toBeUndefined();
      if (!tc1.ok.ok) throw new Error(`tc1 failed: ${JSON.stringify(tc1.ok)}`);
      expect(tc1.ok.ok).toBe(true);
      expect(tc1.ok.smtp.ok).toBe(true);
      expect(tc1.ok.imap.ok).toBe(true);

      const tc2 = await w.call("email.testConnection", { id: acc2Id });
      expect(tc2.err).toBeUndefined();
      expect(tc2.ok.ok).toBe(true);
      expect(tc2.ok.smtp.ok).toBe(true);
      expect(tc2.ok.imap.ok).toBe(true);

      // C. Hostile SMTP auth rejection -> password & base64 variants MUST be redacted
      const tcHostile = await w.call("email.testConnection", {
        smtpHost: "127.0.0.1",
        smtpPort: smtpHostile.port,
        smtpSecurity: "NONE",
        smtpUsername: "h@test.local",
        password: HOSTILE_PASS,
        fromEmail: "h@test.local",
        imapEnabled: false,
      });
      expect(tcHostile.err).toBeUndefined();
      expect(tcHostile.ok.ok).toBe(false);
      expect(tcHostile.ok.smtp.ok).toBe(false);
      const hostileJson = JSON.stringify(tcHostile);
      expect(hostileJson).not.toContain(HOSTILE_PASS);
      expect(hostileJson).not.toContain(hostileB64);
      expect(hostileJson).not.toContain(hostileP1);

      // D. Start direct email thread from Mailbox 1 -> Mailbox 2 (+ Cc), then send message with staged attachment from attachments-spool/
      const attPayload = Buffer.from("Báo giá chi tiết dịch vụ RSale Wave 3 — PDF mock content 2026!", "utf8");
      const attSha = createHash("sha256").update(attPayload).digest("hex");
      const spoolRel = "attachments-spool/baogia-sample.pdf";
      writeFileSync(join(dd, spoolRel), attPayload);

      const subjVi = "Báo giá dịch vụ tháng 12 — Đặc biệt";
      const sd = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "sales2@test.local",
        subject: subjVi,
        cc: "cc@test.local",
      });
      expect(sd.err).toBeUndefined();
      expect(sd.ok.channelAccountId).toBe(acc1Id);
      const conv1Id: number = sd.ok.conversationId;

      // Stage attachment in conversation_staged_attachments (standard RSale v4 attachment flow, relative path!)
      const rwDb = new Database(join(dd, "rustsale.db"));
      rwDb.query(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('sa-1', ?, 'staged-pdf-1', 'file', 'application/pdf', 'bao-gia.pdf', ?, ?, 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(conv1Id, attPayload.length, spoolRel);
      rwDb.close();

      const sm1 = await w.call("conversationActions.sendMessage", {
        conversationId: conv1Id,
        subject: subjVi,
        cc: "cc@test.local",
        text: "Xin chào anh Bình, gửi anh bảng báo giá mới nhất.",
        stagedAttachmentId: "staged-pdf-1",
      });
      expect(sm1.err).toBeUndefined();

      // Wait for Mailbox 2 to receive via IMAP TLS + realtime delta event!
      const ev2 = await w.waitForEvent(
        (ev) => ev.event === "conversation-message-delta" && ev.data?.channelAccountId === acc2Id,
        10000,
      );
      expect(ev2.data.channel).toBe("email");
      const conv2Id: number = ev2.data.conversationId;
      const msg2Id: number = ev2.data.messageId;

      // Verify SMTP delivery details: TLS used, Cc RCPT TO delivered, signature appended, Message-ID present
      expect(hub.capturedSmtp.length).toBeGreaterThanOrEqual(1);
      const sent1 = hub.capturedSmtp[0]!;
      expect(sent1.usedTls).toBe(true);
      expect(sent1.rcptTo.map((r) => r.toLowerCase())).toContain("<sales2@test.local>");
      expect(sent1.rcptTo.map((r) => r.toLowerCase())).toContain("<cc@test.local>");
      expect(sent1.data).toMatch(/^Message-ID:\s*<[^>]+>/im);
      expect(sent1.data).toMatch(/^Cc:\s*cc@test\.local/im);
      expect(hub.mailboxes.get("cc@test.local")!.msgs.length).toBe(1);

      // Verify Mailbox 2 DB state: decoded Vietnamese UTF-8 subject, body + signature, SHA-256 dedup relative attachment path
      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      const conv2Row = roDb.query("SELECT kind, title FROM channel_conversations WHERE id = ?").get(conv2Id) as any;
      expect(conv2Row.kind).toBe("email_thread");
      expect(conv2Row.title).toBe(subjVi);

      const msg2Row = roDb.query("SELECT direction, text_content, content_json, provider_message_id FROM messages WHERE id = ?").get(msg2Id) as any;
      expect(msg2Row.direction).toBe("inbound");
      expect(msg2Row.text_content).toContain("gửi anh bảng báo giá mới nhất");
      expect(msg2Row.text_content).toContain("Sales Một");
      const cj2 = JSON.parse(msg2Row.content_json);
      expect(cj2.subject).toBe(subjVi);
      expect(cj2.cc).toContain("cc@test.local");
      expect(cj2.from).toContain("sales1@test.local");
      expect(cj2.messageId).toBe(msg2Row.provider_message_id);

      const att2Row = roDb.query("SELECT id, local_path, file_name, mime_type, size_bytes, metadata_json FROM message_attachments WHERE message_id = ?").get(msg2Id) as any;
      expect(att2Row).toBeTruthy();
      expect(att2Row.local_path).toBe(`attachments-spool/${attSha}.pdf`);
      expect(att2Row.size_bytes).toBe(attPayload.length);
      expect(readFileSync(join(dd, att2Row.local_path)).equals(attPayload)).toBe(true);
      expect(JSON.parse(att2Row.metadata_json).sha256).toBe(attSha);

      // Verify conversationNetwork.downloadAttachment works on the received attachment
      const dl = await w.call("conversationNetwork.downloadAttachment", { attachmentId: att2Row.id });
      expect(dl.err).toBeUndefined();
      expect(dl.ok.downloaded).toBe(true);
      expect(dl.ok.localPath).toBe(`attachments-spool/${attSha}.pdf`);

      // E. Inject a raw RFC 2047 QP + HTML-only + QP attachment + duplicate Base64 attachment email into Mailbox 2
      const qpAttText = "Nội dung đính kèm Quoted-Printable tiếng Việt!\r\nDòng 2.";
      const qpAttSha = createHash("sha256").update(Buffer.from(qpAttText, "utf8")).digest("hex");
      const b64Subj = `=?UTF-8?B?${Buffer.from("Hợp đồng mới Q4", "utf8").toString("base64")}?=`;
      const rawMime = [
        `From: "Khách VIP" <vip@partner.vn>`,
        `To: sales2@test.local`,
        `Subject: ${b64Subj}`,
        `Message-ID: <vip-html-qp-001@partner.vn>`,
        `MIME-Version: 1.0`,
        `Content-Type: multipart/mixed; boundary="BOUND_W3"`,
        ``,
        `--BOUND_W3`,
        `Content-Type: text/html; charset="utf-8"`,
        `Content-Transfer-Encoding: quoted-printable`,
        ``,
        `<html><body><p>Xin ch=C3=A0o <b>Sales Hai</b>!</p><br><p>Xem file =C4=91=C3=ADnh k=C3=A8m.</p></body></html>`,
        `--BOUND_W3`,
        `Content-Type: text/plain; charset="utf-8"; name="ghi-chu.txt"`,
        `Content-Disposition: attachment; filename="ghi-chu.txt"`,
        `Content-Transfer-Encoding: quoted-printable`,
        ``,
        `N=E1=BB=99i dung =C4=91=C3=ADnh k=C3=A8m Quoted-Printable ti=E1=BA=BFng Vi=E1=BB=87t!\r\nD=C3=B2ng 2.`,
        `--BOUND_W3`,
        `Content-Type: application/pdf; name="dup-baogia.pdf"`,
        `Content-Disposition: attachment; filename="dup-baogia.pdf"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        attPayload.toString("base64"),
        `--BOUND_W3--`,
        ``,
      ].join("\r\n");
      hub.deliver("sales2@test.local", Buffer.from(rawMime, "utf8"));
      const syncVip = await w.call("email.syncNow", { channelAccountId: acc2Id });
      expect(syncVip.err).toBeUndefined();

      const vipMsg = roDb.query("SELECT id, conversation_id, text_content FROM messages WHERE provider_message_id = '<vip-html-qp-001@partner.vn>'").get() as any;
      expect(vipMsg).toBeTruthy();
      expect(vipMsg.text_content).toContain("Xin chào Sales Hai!");
      expect(vipMsg.text_content).not.toContain("<html>");
      const vipConv = roDb.query("SELECT title FROM channel_conversations WHERE id = ?").get(vipMsg.conversation_id) as any;
      expect(vipConv.title).toBe("Hợp đồng mới Q4");
      const vipAtts = roDb.query("SELECT file_name, local_path, size_bytes FROM message_attachments WHERE message_id = ? ORDER BY id ASC").all(vipMsg.id) as any[];
      expect(vipAtts.length).toBe(2);
      expect(vipAtts[0].local_path).toBe(`attachments-spool/${qpAttSha}.txt`);
      expect(readFileSync(join(dd, vipAtts[0].local_path), "utf8")).toBe(qpAttText);
      // SHA-256 dedup: exact same relative path as att2Row!
      expect(vipAtts[1].local_path).toBe(`attachments-spool/${attSha}.pdf`);

      // F. RFC 5322 Threading Reply: Mailbox 2 replies on conv2Id -> Mailbox 1 receives in SAME conv1Id!
      const reply2 = await w.call("conversationActions.sendMessage", {
        conversationId: conv2Id,
        text: "Đã nhận báo giá, mình chốt gói Enterprise nhé!",
      });
      expect(reply2.err).toBeUndefined();

      // Wait for Mailbox 1 to receive the threaded reply via IMAP TLS
      const ev1 = await w.waitForEvent(
        (ev) => ev.event === "conversation-message-delta" && ev.data?.channelAccountId === acc1Id,
        10000,
      );
      expect(ev1.data.conversationId).toBe(conv1Id); // MUST thread into the SAME conversation!

      // Verify In-Reply-To & References & single Re: on SMTP wire
      const sentReply = hub.capturedSmtp.find((m) => m.from.toLowerCase().includes("sales2@test.local"))!;
      expect(sentReply).toBeTruthy();
      expect(sentReply.usedTls).toBe(true);
      expect(sentReply.data).toMatch(new RegExp(`^In-Reply-To:\\s*${msg2Row.provider_message_id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "im"));
      expect(sentReply.data).toMatch(/^References:\s*</im);
      expect(sentReply.data).not.toMatch(/Re:\s*Re:/i);

      // Verify sendBatch queues 2 messages cleanly
      const batchRes = await w.call("conversationActions.sendBatch", {
        conversationId: conv1Id,
        clientBatchId: "batch-w3-001",
        parts: [
          { text: "Batch phần 1: xác nhận hợp đồng" },
          { text: "Batch phần 2: lịch triển khai" },
        ],
      });
      expect(batchRes.err).toBeUndefined();
      expect(batchRes.ok.messages.length).toBe(2);

      // G. Measure live VmRSS with BOTH mailboxes running in parallel over TLS!
      await sleep(250);
      const rssKiB = readVmRssKiB(w.proc.pid);
      console.log(`RS #571 rsale-email-worker VmRSS (2 TLS mailboxes active): ${(rssKiB / 1024).toFixed(2)} MiB (${rssKiB} KiB)`);
      expect(rssKiB).toBeGreaterThan(0);
      expect(rssKiB).toBeLessThan(22 * 1024); // < 22 MiB

      // H. email.delete removes secret + email_accounts + smtp_servers, disables channel_accounts, preserves 100% history!
      const convCountBefore = (roDb.query("SELECT COUNT(*) c FROM channel_conversations WHERE channel_account_id = ?").get(acc1Id) as any).c;
      const msgCountBefore = (roDb.query("SELECT COUNT(*) c FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = ?").get(acc1Id) as any).c;
      expect(convCountBefore).toBeGreaterThanOrEqual(1);
      expect(msgCountBefore).toBeGreaterThanOrEqual(2);

      const del = await w.call("email.delete", { id: acc1Id });
      expect(del.err).toBeUndefined();
      expect(del.ok).toEqual({ ok: true, id: acc1Id, historyPreserved: true });

      expect((roDb.query("SELECT COUNT(*) c FROM email_accounts WHERE channel_account_id = ?").get(acc1Id) as any).c).toBe(0);
      const ca1 = roDb.query("SELECT enabled, paused_at, connection_status FROM channel_accounts WHERE id = ?").get(acc1Id) as any;
      expect(ca1.enabled).toBe(0);
      expect(ca1.paused_at).toBeTruthy();
      expect(ca1.connection_status).toBe("disconnected");
      expect(existsSync(join(dd, "secrets", `email_acc_${acc1Id}.secret`))).toBe(false);
      // 100% history preserved!
      expect((roDb.query("SELECT COUNT(*) c FROM channel_conversations WHERE channel_account_id = ?").get(acc1Id) as any).c).toBe(convCountBefore);
      expect((roDb.query("SELECT COUNT(*) c FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = ?").get(acc1Id) as any).c).toBe(msgCountBefore);

      // Zero plaintext passwords anywhere in DB or worker stdout/stderr!
      const rawDb = readFileSync(join(dd, "rustsale.db"));
      for (const secret of [PASS1, PASS2, HOSTILE_PASS, hostileB64, hostileP1]) {
        expect(rawDb.includes(Buffer.from(secret))).toBe(false);
        expect(w.rawStderr).not.toContain(secret);
        for (const line of w.rawStdout) expect(line).not.toContain(secret);
      }

      roDb.close();
    } finally {
      await w.stop();
      await Promise.all([
        smtpStartTls.close(),
        smtpTls.close(),
        smtpHostile.close(),
        imapTls.close(),
        imapStartTls.close(),
      ]);
    }
  }, 45000);
});

// ---------------------------------------------------------------------------
// 3. Idempotent Migration & rsale-rul-worker directChatAccounts Compat
// ---------------------------------------------------------------------------
describe("RS #571 Wave 3: Legacy Migration & rsale-rul-worker Compat", () => {
  test("smtp_servers migration is idempotent (2 runs), clears plaintext password, sets 0600 secrets", async () => {
    const dd = mkdtempSync(join(tmpRoot, "mig-"));
    const db = createBaseDb(dd);
    const LEGACY_PW = "LegacyPlaintext_Mig#2026!";
    db.query(
      `INSERT INTO smtp_servers(name, host, port, username, password, from_email, from_name, security, created_at)
       VALUES ('Old SMTP', 'smtp.legacy.local', 587, 'old@legacy.local', ?, 'old@legacy.local', 'Legacy Team', 'STARTTLS', '2026-12-01T00:00:00Z')`,
    ).run(LEGACY_PW);
    db.close();

    // Run 1
    const w1 = new EmailWorkerClient(emailBin, dd);
    const l1 = await w1.call("email.list", { includeDisabled: true });
    await w1.stop();
    expect(l1.err).toBeUndefined();
    expect(l1.ok.length).toBe(1);
    expect(l1.ok[0].fromEmail).toBe("old@legacy.local");
    expect(l1.ok[0].hasPassword).toBe(true);
    const caId = l1.ok[0].channelAccountId;

    // Run 2 (idempotency)
    const w2 = new EmailWorkerClient(emailBin, dd);
    const l2 = await w2.call("email.list", { includeDisabled: true });
    await w2.stop();
    expect(l2.err).toBeUndefined();
    expect(l2.ok.length).toBe(1);
    expect(l2.ok[0].channelAccountId).toBe(caId);

    // Verify DB & secret files
    const checkDb = new Database(join(dd, "rustsale.db"), { readonly: true });
    const smtpRow = checkDb.query("SELECT password FROM smtp_servers WHERE from_email = 'old@legacy.local'").get() as any;
    expect(smtpRow.password).toBe("");
    const eaRow = checkDb.query("SELECT channel_account_id, secret_ref FROM email_accounts").get() as any;
    expect(eaRow.channel_account_id).toBe(caId);
    expect(eaRow.secret_ref).toBe(`email_acc_${caId}`);
    checkDb.close();

    // 0600 secret files, 0 plaintext in DB or secret files
    expect(statSync(join(dd, "secrets", `email_acc_${caId}.secret`)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dd, "secrets", "email_vault_key.secret")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dd, "rustsale.db")).includes(Buffer.from(LEGACY_PW))).toBe(false);
    expect(readFileSync(join(dd, "secrets", `email_acc_${caId}.secret`)).includes(Buffer.from(LEGACY_PW))).toBe(false);
  });

  test("rsale-rul-worker creates email_accounts DDL and conversations.directChatAccounts includes enabled email accounts", async () => {
    const dd = mkdtempSync(join(tmpRoot, "core-compat-"));
    const dbPath = join(dd, "rustsale.db");

    const proc = Bun.spawn([coreBin], { cwd: dd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let carry = "";
    const callCore = async (id: number, op: string, args: Record<string, unknown>) => {
      (proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
      (proc.stdin as any).flush();
      for (;;) {
        const nl = carry.indexOf("\n");
        if (nl >= 0) {
          const line = carry.slice(0, nl).trim();
          carry = carry.slice(nl + 1);
          if (line) return JSON.parse(line);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("core worker closed");
        carry += dec.decode(value, { stream: true });
      }
    };

    try {
      const opened = await callCore(1, "db.open", { path: "rustsale.db" });
      expect(opened.err).toBeUndefined();

      // Verify email_accounts table exists immediately after db.open
      const db = new Database(dbPath);
      const tbl = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='email_accounts'").get() as any;
      expect(tbl?.name).toBe("email_accounts");

      // Insert 1 enabled + 1 disabled email account
      db.exec(`
        INSERT INTO channel_accounts(channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
        VALUES
          ('email', 'email:enabled@test.local', 'Enabled Mail', 1, 'connected', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z'),
          ('email', 'email:disabled@test.local', 'Disabled Mail', 0, 'disconnected', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z');
      `);
      db.close();

      const res = await callCore(2, "conversations.directChatAccounts", { h: opened.ok.h });
      expect(res.err).toBeUndefined();
      const emailAccs = (res.ok as any[]).filter((a) => a.channel === "email");
      expect(emailAccs.length).toBe(1);
      expect(emailAccs[0].displayName).toBe("Enabled Mail");
    } finally {
      (proc.stdin as any).end();
      await proc.exited;
    }
  });
});

// ---------------------------------------------------------------------------
// 4. QA R1 Regression Suite: B1 (string id quoting), B2 (CC array + real CLI->Daemon->Email->SMTP),
//    B3 (pre-DB CRLF/LF/NUL -100 & accurate failed status), B4 (>25 MiB inbound reject), N2 (EEXIST S_IFREG)
// ---------------------------------------------------------------------------
describe("RS #571 QA R1 Regression Tests (B1-B4 & N2)", () => {
  test("B1: string id (including empty & escaped), numeric id, and omitted id emit valid JSON on ok and err", () => {
    const dd = mkdtempSync(join(tmpRoot, "qa-b1-"));
    const db = createBaseDb(dd);
    db.close();

    const input = [
      '{"id":"em-1","op":"ping"}',
      '{"id":"info-1","op":"engine.info"}',
      '{"id":"","op":"ping"}',
      '{"id":"esc\\"q","op":"ping"}',
      '{"id":42,"op":"ping"}',
      '{"op":"ping"}',
      '{"id":"err-1","op":"does.not.exist"}',
    ].join("\n") + "\n";

    const res = Bun.spawnSync([emailBin, "--data-dir", dd], {
      stdin: new Response(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).toBe(0);
    const lines = res.stdout.toString("utf8").trim().split("\n");
    expect(lines.length).toBe(7);

    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toEqual({ id: "em-1", ok: { pong: true } });
    expect(parsed[1]).toEqual({ id: "info-1", ok: { name: "rsale-email-worker", version: "0.1.0", channel: "email" } });
    expect(parsed[2]).toEqual({ id: "", ok: { pong: true } });
    expect(parsed[3]).toEqual({ id: 'esc"q', ok: { pong: true } });
    expect(parsed[4]).toEqual({ id: 42, ok: { pong: true } });
    expect(parsed[5]).toEqual({ id: null, ok: { pong: true } });
    expect(parsed[6].id).toBe("err-1");
    expect(parsed[6].err.code).toBe(-102);
  });

  test("B2: CC accepts JSON array & CSV string directly and end-to-end via real rsale-cli -> rsale-daemon -> rsale-email-worker -> mock SMTP", async () => {
    const dd = mkdtempSync(join(tmpRoot, "qa-b2-"));
    const db = createBaseDb(dd);
    db.close();

    const PASS = "CliE2ePass#2026!";
    const hub = new MockMailHub();
    hub.addAccount("sender@test.local", PASS);
    hub.addAccount("to@test.local", "pw");
    hub.addAccount("cc1@test.local", "pw");
    hub.addAccount("cc2@test.local", "pw");

    const smtpSrv = await startMockSmtp({ hub, mode: "starttls", tlsCreds: { key: keyBuf, cert: certBuf } });

    // Configure local-api-clients.json for real rsale-daemon + rsale-cli
    const token = "tok-b2-admin";
    const tokSha = createHash("sha256").update(token).digest("hex");
    writeFileSync(
      join(dd, "local-api-clients.json"),
      JSON.stringify([{ name: "cli-b2", sha256: tokSha, scopes: ["admin"] }]),
      { mode: 0o600 },
    );

    const stderrPath = join(dd, "daemon.stderr");
    const daemonProc = Bun.spawn(
      [
        daemonBin,
        "--desktop",
        "--data-dir", dd,
        "--port", "0",
        "--secret-store", "file",
        "--secrets-dir", join(dd, "secrets"),
        "--worker-bin", coreBin,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: Bun.file(stderrPath),
        env: {
          ...process.env,
          RSALE_EMAIL_WORKER_BIN: emailBin,
          RSALE_EMAIL_CA_FILE: certPath,
        },
      },
    );

    const waitPort = async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (existsSync(stderrPath)) {
          const txt = readFileSync(stderrPath, "utf8");
          const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) return Number(m[1]);
        }
        await sleep(40);
      }
      throw new Error(`daemon failed to bind: ${existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""}`);
    };

    const runCli = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const p = Bun.spawn([cliBin, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dd,
          RSALE_API_URL: `http://127.0.0.1:${port}`,
          RSALE_LOCAL_API_TOKEN: token,
          ...extraEnv,
        },
      });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: await p.exited, out, err };
    };

    let port = 0;
    try {
      port = await waitPort();

      // 1. Create email account through real rsale-cli -> rsale-daemon -> rsale-email-worker
      const cr = await runCli(
        [
          "email", "create",
          "--name", "CLI Sender",
          "--from-email", "sender@test.local",
          "--from-name", "CLI Sender",
          "--smtp-host", "127.0.0.1",
          "--smtp-port", String(smtpSrv.port),
          "--smtp-security", "starttls",
          "--smtp-username", "sender@test.local",
          "--imap-enabled", "false",
        ],
        { RSALE_EMAIL_PASSWORD: PASS },
      );
      expect(cr.code).toBe(0);
      const crJson = JSON.parse(cr.out);
      const accId: number = crJson.channelAccountId ?? crJson.result?.channelAccountId;
      expect(accId).toBeGreaterThan(0);

      // 2. Real rsale-cli chat start --channel email --cc "cc1@test.local, cc2@test.local" (sends JSON string[]!)
      const st = await runCli([
        "chat", "start",
        "--channel", "email",
        "--target", "to@test.local",
        "--subject", "B2 CLI Start Subject",
        "--cc", "cc1@test.local, cc2@test.local",
        "--text", "Hello from real CLI chat start with CC array!",
        "--channel-account-id", String(accId),
      ]);
      expect(st.code).toBe(0);
      const stJson = JSON.parse(st.out);
      const stRes = stJson.result ?? stJson;
      expect(stRes.status).toBe("sent");
      const convId: number = stRes.conversationId;
      expect(convId).toBeGreaterThan(0);

      expect(hub.capturedSmtp.length).toBe(1);
      const m1 = hub.capturedSmtp[0]!;
      expect(m1.rcptTo.map((r) => r.toLowerCase())).toEqual(
        expect.arrayContaining(["<to@test.local>", "<cc1@test.local>", "<cc2@test.local>"]),
      );
      expect(m1.data).toMatch(/^Cc:\s*cc1@test\.local,\s*cc2@test\.local\r?$/im);

      // 3. Real rsale-cli chat send --conversation-id <id> --cc "cc1@test.local, cc2@test.local" (sends JSON string[]!)
      const sn = await runCli([
        "chat", "send",
        "--conversation-id", String(convId),
        "--subject", "B2 CLI Reply Subject",
        "--cc", "cc1@test.local, cc2@test.local",
        "--text", "Hello from real CLI chat send with CC array!",
      ]);
      expect(sn.code).toBe(0);
      const snJson = JSON.parse(sn.out);
      const snRes = snJson.result ?? snJson;
      expect(snRes.status).toBe("sent");

      expect(hub.capturedSmtp.length).toBe(2);
      const m2 = hub.capturedSmtp[1]!;
      expect(m2.rcptTo.map((r) => r.toLowerCase())).toEqual(
        expect.arrayContaining(["<to@test.local>", "<cc1@test.local>", "<cc2@test.local>"]),
      );
      expect(m2.data).toMatch(/^Cc:\s*cc1@test\.local,\s*cc2@test\.local\r?$/im);

      // 4. Direct HTTP sendBatch with CC array also delivers 100% CC
      const bRes = await fetch(`http://127.0.0.1:${port}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          target: "engine",
          op: "conversationActions.sendBatch",
          args: {
            conversationId: convId,
            clientBatchId: "b2-batch-1",
            subject: "B2 Batch CC",
            cc: ["cc1@test.local", "cc2@test.local"],
            parts: [{ text: "Batch body with CC array" }],
          },
        }),
      });
      expect(bRes.status).toBe(200);
      const bBody: any = await bRes.json();
      expect(bBody.result.messages[0].status).toBe("sent");
      expect(hub.capturedSmtp.length).toBe(3);
      const m3 = hub.capturedSmtp[2]!;
      expect(m3.rcptTo.map((r) => r.toLowerCase())).toEqual(
        expect.arrayContaining(["<to@test.local>", "<cc1@test.local>", "<cc2@test.local>"]),
      );
      expect(m3.data).toMatch(/^Cc:\s*cc1@test\.local,\s*cc2@test\.local\r?$/im);
    } finally {
      try { (daemonProc.stdin as any).end(); } catch { /* ignore */ }
      const exited = await Promise.race([daemonProc.exited.then(() => true), sleep(4000).then(() => false)]);
      if (!exited) {
        daemonProc.kill("SIGKILL");
        await daemonProc.exited;
      }
      await smtpSrv.close();
    }
  }, 45000);

  test("B3: pre-DB CRLF/LF/NUL rejection (-100, 0 DB rows) & accurate status='failed' + redacted error on SMTP 535 and symlink/traversal attachments", async () => {
    const dd = mkdtempSync(join(tmpRoot, "qa-b3-"));
    const db = createBaseDb(dd);
    db.close();

    const SECRET_PW = "B3_Secret#535Pass!";
    const SECRET_B64 = Buffer.from(SECRET_PW, "utf8").toString("base64");
    const SECRET_P1 = Buffer.from(`\0fail@test.local\0${SECRET_PW}`, "utf8").toString("base64");

    const hub = new MockMailHub();
    hub.addAccount("ok@test.local", "okpass");
    const smtpOk = await startMockSmtp({ hub, mode: "plain" });
    const smtp535 = await startMockSmtp({
      hub,
      mode: "plain",
      rejectAuthWith: `535 Auth failed raw=${SECRET_PW} b64=${SECRET_B64} p1=${SECRET_P1}`,
    });

    const w = new EmailWorkerClient(emailBin, dd);
    try {
      const sOk = await w.call("email.save", {
        name: "OK Acc",
        fromEmail: "ok@test.local",
        smtpHost: "127.0.0.1",
        smtpPort: smtpOk.port,
        smtpSecurity: "NONE",
        smtpUsername: "ok@test.local",
        password: "okpass",
        imapEnabled: false,
      });
      const okAccId: number = sOk.ok.channelAccountId;

      const sFail = await w.call("email.save", {
        name: "Fail 535 Acc",
        fromEmail: "fail@test.local",
        smtpHost: "127.0.0.1",
        smtpPort: smtp535.port,
        smtpSecurity: "NONE",
        smtpUsername: "fail@test.local",
        password: SECRET_PW,
        imapEnabled: false,
      });
      const failAccId: number = sFail.ok.channelAccountId;

      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      const countRows = () => ({
        convs: (roDb.query("SELECT COUNT(*) c FROM channel_conversations").get() as any).c as number,
        msgs: (roDb.query("SELECT COUNT(*) c FROM messages").get() as any).c as number,
        jobs: (roDb.query("SELECT COUNT(*) c FROM message_outbox_jobs").get() as any).c as number,
      });

      // Part 1: Pre-DB CRLF/LF/NUL & invalid CC rejection on startDirect -> 0 DB rows inserted!
      const beforeStart = countRows();
      for (const badParams of [
        { channelAccountId: okAccId, to: "peer@test.local", subject: "Hi\r\nBcc: evil@x.vn", initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", subject: "Hi\nX-Inject: 1", initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", subject: "Hi\x00Null", initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", cc: "a@x.vn\r\nBcc: evil@x.vn", initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", cc: ["a@x.vn\nBcc: evil@x.vn"], initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", cc: ["<evil@x.vn>"], initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", cc: [123], initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local", displayName: "Bad\r\nName", initialMessage: "body" },
        { channelAccountId: okAccId, to: "peer@test.local\r\n", subject: "Ok", initialMessage: "body" },
      ]) {
        const r = await w.call("conversationNetwork.startDirect", badParams);
        expect(r.err).toBeDefined();
        expect(r.err.code).toBe(-100);
        expect(countRows()).toEqual(beforeStart);
      }

      // Create one valid conversation on okAccId to test sendMessage & sendBatch pre-DB rejection
      const validSd = await w.call("conversationNetwork.startDirect", {
        channelAccountId: okAccId,
        to: "peer@test.local",
        subject: "Clean Thread",
      });
      expect(validSd.err).toBeUndefined();
      const okConvId: number = validSd.ok.conversationId;
      const beforeSend = countRows();

      for (const badSend of [
        { conversationId: okConvId, subject: "Bad\r\nSubj", text: "x" },
        { conversationId: okConvId, cc: "ok@x.vn\r\nBcc: e@x.vn", text: "x" },
        { conversationId: okConvId, cc: ["ok@x.vn", "bad\n@x.vn"], text: "x" },
        { conversationId: okConvId, cc: ["not-an-email"], text: "x" },
      ]) {
        const r = await w.call("conversationActions.sendMessage", badSend);
        expect(r.err).toBeDefined();
        expect(r.err.code).toBe(-100);
        expect(countRows()).toEqual(beforeSend);

        const rb = await w.call("conversationActions.sendBatch", {
          ...badSend,
          parts: [{ text: "batch x" }],
        });
        expect(rb.err).toBeDefined();
        expect(rb.err.code).toBe(-100);
        expect(countRows()).toEqual(beforeSend);
      }

      // Part 2: SMTP 535 auth failure -> MUST return status="failed" + redacted error (NEVER "sent"!)
      const failSd = await w.call("conversationNetwork.startDirect", {
        channelAccountId: failAccId,
        to: "peer@test.local",
        subject: "Will Fail 535",
        initialMessage: "Trigger 535 on startDirect",
      });
      expect(failSd.err).toBeUndefined();
      expect(failSd.ok.status).toBe("failed");
      expect(typeof failSd.ok.error).toBe("string");
      expect(failSd.ok.error.length).toBeGreaterThan(0);
      const failSdStr = JSON.stringify(failSd);
      expect(failSdStr).not.toContain(SECRET_PW);
      expect(failSdStr).not.toContain(SECRET_B64);
      expect(failSdStr).not.toContain(SECRET_P1);

      const dbFailMsg1 = roDb.query("SELECT status, error_message FROM messages WHERE id = ?").get(failSd.ok.id) as any;
      expect(dbFailMsg1.status).toBe("failed");
      expect(dbFailMsg1.error_message).not.toContain(SECRET_PW);

      const failSm = await w.call("conversationActions.sendMessage", {
        conversationId: failSd.ok.conversationId,
        text: "Trigger 535 on sendMessage",
      });
      expect(failSm.err).toBeUndefined();
      expect(failSm.ok.status).toBe("failed");
      expect(failSm.ok.error).toBeTruthy();
      expect(JSON.stringify(failSm)).not.toContain(SECRET_PW);
      expect(JSON.stringify(failSm)).not.toContain(SECRET_B64);
      expect(JSON.stringify(failSm)).not.toContain(SECRET_P1);

      const failSb = await w.call("conversationActions.sendBatch", {
        conversationId: failSd.ok.conversationId,
        clientBatchId: "fail-batch-1",
        parts: [{ text: "Trigger 535 on sendBatch" }],
      });
      expect(failSb.err).toBeUndefined();
      expect(failSb.ok.messages[0].status).toBe("failed");
      expect(failSb.ok.messages[0].error).toBeTruthy();
      expect(JSON.stringify(failSb)).not.toContain(SECRET_PW);

      // Part 3: Outbound symlink & ".." traversal attachments -> MUST return status="failed" (NEVER "sent"!) & 0 SMTP sent!
      const outsideFile = join(dd, "outside-secret.txt");
      writeFileSync(outsideFile, "TOP SECRET OUTSIDE SPOOL");
      symlinkSync(outsideFile, join(dd, "attachments-spool", "evil-symlink.txt"));

      const rwDb = new Database(join(dd, "rustsale.db"));
      rwDb.query(
        `INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('sa-sym', ?, 'staged-sym', 'file', 'text/plain', 'evil.txt', 24, 'attachments-spool/evil-symlink.txt', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
                ('sa-dot', ?, 'staged-dot', 'file', 'text/plain', 'dot.txt', 24, 'attachments-spool/../outside-secret.txt', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(okConvId, okConvId);
      rwDb.close();

      const smtpBeforeAtt = hub.capturedSmtp.length;
      const rSym = await w.call("conversationActions.sendMessage", {
        conversationId: okConvId,
        text: "Should fail symlink",
        stagedAttachmentId: "staged-sym",
      });
      expect(rSym.err).toBeUndefined();
      expect(rSym.ok.status).toBe("failed");
      expect(rSym.ok.error).toBeTruthy();
      expect((roDb.query("SELECT status FROM messages WHERE id = ?").get(rSym.ok.id) as any).status).toBe("failed");

      const rDot = await w.call("conversationActions.sendMessage", {
        conversationId: okConvId,
        text: "Should fail dotdot",
        stagedAttachmentId: "staged-dot",
      });
      expect(rDot.err).toBeUndefined();
      expect(rDot.ok.status).toBe("failed");
      expect(rDot.ok.error).toBeTruthy();
      expect((roDb.query("SELECT status FROM messages WHERE id = ?").get(rDot.ok.id) as any).status).toBe("failed");
      expect(hub.capturedSmtp.length).toBe(smtpBeforeAtt);

      roDb.close();
    } finally {
      await w.stop();
      await Promise.all([smtpOk.close(), smtp535.close()]);
    }
  }, 30000);

  test("B4 & N2: inbound >25 MiB (26 MiB Base64, QP, raw 8bit) rejected with 0 spool files/0 DB rows; symlink EEXIST rejected while S_IFREG dedup works", async () => {
    const dd = mkdtempSync(join(tmpRoot, "qa-b4-n2-"));
    const db = createBaseDb(dd);
    db.close();

    const hub = new MockMailHub();
    hub.addAccount("inbox@test.local", "inpass");
    const smtpSrv = await startMockSmtp({ hub, mode: "plain" });
    const imapSrv = await startMockImap({ hub, mode: "tls", tlsCreds: { key: keyBuf, cert: certBuf } });

    const w = new EmailWorkerClient(emailBin, dd, { RSALE_EMAIL_CA_FILE: certPath });
    try {
      const saved = await w.call("email.save", {
        name: "Inbound Check",
        fromEmail: "inbox@test.local",
        smtpHost: "127.0.0.1",
        smtpPort: smtpSrv.port,
        smtpSecurity: "NONE",
        smtpUsername: "inbox@test.local",
        password: "inpass",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapSrv.port,
        imapSecurity: "TLS",
        imapUsername: "inbox@test.local",
        syncFolders: ["INBOX"],
      });
      expect(saved.err).toBeUndefined();
      const accId: number = saved.ok.channelAccountId;
      const spoolDir = join(dd, "attachments-spool");

      // --- B4: 26 MiB inbound attachments in all 3 transfer encodings (Base64, QP, raw 8bit) ---
      const BIG_LEN = 26 * 1024 * 1024; // 26 MiB = 27,262,976 bytes (> 25 MiB = 26,214,400)
      const bigRawBuf = Buffer.alloc(BIG_LEN, 0x41); // 'A' * 26 MiB
      // Base64 of 26 MiB (single block or wrapped — decoder strips whitespace; no-wrap keeps wire size ~36.3 MB < 45 MB)
      const bigB64Buf = Buffer.from(bigRawBuf.toString("base64"), "ascii");

      const buildBigEmail = (msgId: string, cte: string, fname: string, payload: Buffer): Buffer => {
        const head = Buffer.from(
          [
            `From: sender@big.test`,
            `To: inbox@test.local`,
            `Subject: Big ${cte}`,
            `Message-ID: ${msgId}`,
            `MIME-Version: 1.0`,
            `Content-Type: multipart/mixed; boundary="BIGBND"`,
            ``,
            `--BIGBND`,
            `Content-Type: text/plain; charset="utf-8"`,
            ``,
            `Body preserved for ${cte}`,
            `--BIGBND`,
            `Content-Type: application/octet-stream; name="${fname}"`,
            `Content-Disposition: attachment; filename="${fname}"`,
            `Content-Transfer-Encoding: ${cte}`,
            ``,
          ].join("\r\n") + "\r\n",
          "utf8",
        );
        const tail = Buffer.from(`\r\n--BIGBND--\r\n`, "utf8");
        return Buffer.concat([head, payload, tail]);
      };

      hub.deliver("inbox@test.local", buildBigEmail("<b4-raw-26m@big.test>", "8bit", "huge-raw.bin", bigRawBuf));
      hub.deliver("inbox@test.local", buildBigEmail("<b4-qp-26m@big.test>", "quoted-printable", "huge-qp.bin", bigRawBuf));
      hub.deliver("inbox@test.local", buildBigEmail("<b4-b64-26m@big.test>", "base64", "huge-b64.bin", bigB64Buf));

      const syncB4 = await w.call("email.syncNow", { channelAccountId: accId }, 25000);
      expect(syncB4.err).toBeUndefined();
      expect(syncB4.ok.fetchedMessages).toBe(3);

      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      for (const mid of ["<b4-raw-26m@big.test>", "<b4-qp-26m@big.test>", "<b4-b64-26m@big.test>"]) {
        const mRow = roDb.query("SELECT id, text_content FROM messages WHERE provider_message_id = ?").get(mid) as any;
        expect(mRow).toBeTruthy();
        expect(mRow.text_content).toContain("Body preserved");
        const attCnt = (roDb.query("SELECT COUNT(*) c FROM message_attachments WHERE message_id = ?").get(mRow.id) as any).c;
        expect(attCnt).toBe(0);
      }
      expect(readdirSync(spoolDir).length).toBe(0);

      // --- N2: Symlink EEXIST at attachments-spool/<sha256>.txt MUST be rejected (0 DB rows, decoy untouched) ---
      const trapPayload = Buffer.from("N2 symlink EEXIST collision test payload", "utf8");
      const trapSha = createHash("sha256").update(trapPayload).digest("hex");
      const decoyPath = join(dd, "decoy-target.txt");
      writeFileSync(decoyPath, "UNTOUCHED_DECOY");
      const symTargetPath = join(spoolDir, `${trapSha}.txt`);
      symlinkSync(decoyPath, symTargetPath);

      const n2Email = [
        `From: attacker@evil.test`,
        `To: inbox@test.local`,
        `Subject: N2 Symlink Test`,
        `Message-ID: <n2-symlink@evil.test>`,
        `MIME-Version: 1.0`,
        `Content-Type: multipart/mixed; boundary="N2BND"`,
        ``,
        `--N2BND`,
        `Content-Type: text/plain; charset="utf-8"`,
        ``,
        `Symlink check body`,
        `--N2BND`,
        `Content-Type: text/plain; name="trap.txt"`,
        `Content-Disposition: attachment; filename="trap.txt"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        trapPayload.toString("base64"),
        `--N2BND--`,
        ``,
      ].join("\r\n");
      hub.deliver("inbox@test.local", Buffer.from(n2Email, "utf8"));

      // Also deliver a valid regular-file dedup case to prove S_IFREG EEXIST still succeeds!
      const goodPayload = Buffer.from("Valid regular dedup payload", "utf8");
      const goodSha = createHash("sha256").update(goodPayload).digest("hex");
      writeFileSync(join(spoolDir, `${goodSha}.txt`), goodPayload, { mode: 0o600 });
      const dedupEmail = [
        `From: friend@good.test`,
        `To: inbox@test.local`,
        `Subject: N2 Regular Dedup`,
        `Message-ID: <n2-dedup-ok@good.test>`,
        `MIME-Version: 1.0`,
        `Content-Type: multipart/mixed; boundary="N2OK"`,
        ``,
        `--N2OK`,
        `Content-Type: text/plain; charset="utf-8"`,
        ``,
        `Regular dedup body`,
        `--N2OK`,
        `Content-Type: text/plain; name="ok.txt"`,
        `Content-Disposition: attachment; filename="ok.txt"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        goodPayload.toString("base64"),
        `--N2OK--`,
        ``,
      ].join("\r\n");
      hub.deliver("inbox@test.local", Buffer.from(dedupEmail, "utf8"));

      const syncN2 = await w.call("email.syncNow", { channelAccountId: accId }, 10000);
      expect(syncN2.err).toBeUndefined();

      const n2Msg = roDb.query("SELECT id FROM messages WHERE provider_message_id = '<n2-symlink@evil.test>'").get() as any;
      expect(n2Msg).toBeTruthy();
      expect((roDb.query("SELECT COUNT(*) c FROM message_attachments WHERE message_id = ?").get(n2Msg.id) as any).c).toBe(0);
      expect(lstatSync(symTargetPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(decoyPath, "utf8")).toBe("UNTOUCHED_DECOY");

      const okMsg = roDb.query("SELECT id FROM messages WHERE provider_message_id = '<n2-dedup-ok@good.test>'").get() as any;
      expect(okMsg).toBeTruthy();
      const okAtt = roDb.query("SELECT local_path FROM message_attachments WHERE message_id = ?").get(okMsg.id) as any;
      expect(okAtt?.local_path).toBe(`attachments-spool/${goodSha}.txt`);

      roDb.close();
    } finally {
      await w.stop();
      await Promise.all([smtpSrv.close(), imapSrv.close()]);
    }
  }, 60000);
});
