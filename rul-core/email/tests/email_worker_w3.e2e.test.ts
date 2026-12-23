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
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const BUILD_CORE_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";
let coreBin = "";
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

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs571-email-e2e-"));
  const rulBin = process.env.RUL_BIN || `${process.env.HOME}/.cargo/bin/rul`;
  const stdlib = process.env.RUL_STDLIB_DIR || `${process.env.HOME}/Project/rul/stdlib`;

  const emailOut = join(tmpRoot, "bin-email");
  const r1 = Bun.spawnSync(["bash", BUILD_EMAIL_SCRIPT, emailOut], {
    env: { ...process.env, RUL_BIN: rulBin, RUL_STDLIB_DIR: stdlib },
  });
  if (r1.exitCode !== 0) {
    throw new Error(`build-rul-email-worker.sh failed:\n${r1.stderr.toString()}`);
  }
  emailBin = r1.stdout.toString().trim();

  const coreOut = join(tmpRoot, "bin-core");
  const r2 = Bun.spawnSync(["bash", BUILD_CORE_SCRIPT, coreOut], {
    env: { ...process.env, RUL_BIN: rulBin, RUL_STDLIB_DIR: stdlib },
  });
  if (r2.exitCode !== 0) {
    throw new Error(`build-rul-worker.sh failed:\n${r2.stderr.toString()}`);
  }
  coreBin = r2.stdout.toString().trim();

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
