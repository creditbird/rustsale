/**
 * RS #609: Email Forward (`disableThreading`) & Multi-Attachment (`stagedAttachmentIds` 0..16) E2E Suite
 *
 * Verifies:
 *   1. Forward 0 attachments via `conversationNetwork.startDirect({ ..., disableThreading: true })`
 *      to a brand-new recipient AND to an existing recipient with a prior thread sharing the same
 *      normalized subject:
 *        - Wire SMTP has ZERO `In-Reply-To` and ZERO `References` headers.
 *        - Subject stays `Fwd: ...` (NEVER auto-prepended to `Re: Fwd: ...`).
 *        - Original sender receives ZERO emails.
 *        - Works with aliases `disable_threading`, `isForward`, `is_forward`.
 *        - Persists `"disableThreading":true` in `messages.content_json` so outbox retry preserves it.
 *        - Normal reply WITHOUT `disableThreading` (even when subject contains `"disableThreading":true`)
 *          retains standard RFC 5322 `In-Reply-To` + `References` + `Re: ` behavior (100% backward compat).
 *   2. Forward 1 attachment (`startDirect` without `initialMessage` -> `status: "created"` -> stage
 *      file in `attachments-spool/` -> `sendMessage({ ..., stagedAttachmentIds: [s1], disableThreading: true })`):
 *        - SMTP delivers 1 clean `multipart/mixed` email; IMAP receives exact text & byte-identical file.
 *   3. Forward 3 attachments in ONE email (`stagedAttachmentIds: [s1, s2, s1, s3]`, deduplicated
 *      preserving order, `disableThreading: true`):
 *        - SMTP sends EXACTLY 1 `multipart/mixed` email (NOT 3 separate emails) with 3 attachment parts
 *          and closing `--<boundary>--`.
 *        - IMAP receives 1 message with all 3 attachments byte-for-byte & filename intact.
 *   4. Security & negative (fail-closed):
 *        - Pre-DB (-100, 0 DB rows, 0 SMTP): >16 staged IDs, empty/whitespace/non-string/CR/LF/NUL staged IDs,
 *          CR/LF/NUL in `to`/`cc`/`subject`.
 *        - DB fail-closed (-100, 0 messages, 0 claims, 0 SMTP): missing staged ID, already-claimed staged ID,
 *          cross-conversation staged ID (IDOR).
 *        - File-level fail-closed (`status: "failed"`, 0 SMTP): 1 of 3 attachments is symlink (`O_NOFOLLOW`)
 *          or contains `..` path traversal; combined size exceeds `smtp.body` / 25 MiB cap.
 *        - MIME header injection scrubbing: CR/LF/NUL/`"`/`\`/`;` in `mime_type` and `file_name` are
 *          scrubbed so ZERO injected headers appear on SMTP wire.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";

function createBaseDb(dataDir: string): Database {
  const db = new Database(join(dataDir, "rustsale.db"), { create: true });
  const sql = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of sql.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  return db;
}

function decodeRfc2047(raw: string): string {
  return raw.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi, (_, b64) =>
    Buffer.from(b64, "base64").toString("utf8"),
  );
}

function extractHeader(rawMail: string, name: string): string | null {
  const hdrBlock = rawMail.split("\r\n\r\n")[0] ?? rawMail;
  const re = new RegExp(`^${name}:[ \\t]*(.+)$`, "im");
  const m = re.exec(hdrBlock);
  return m ? m[1]!.trim() : null;
}

interface StoredMail {
  uid: number;
  raw: Buffer;
}

interface CapturedSmtpMail {
  from: string;
  rcptTo: string[];
  data: string;
}

class MockMailHub {
  users = new Map<string, string>();
  mailboxes = new Map<string, { uidValidity: number; nextUid: number; msgs: StoredMail[] }>();
  idleListeners = new Map<string, Set<(count: number) => void>>();
  capturedSmtp: CapturedSmtpMail[] = [];

  addAccount(email: string, password: string) {
    const k = email.toLowerCase();
    this.users.set(k, password);
    this.mailboxes.set(k, { uidValidity: 609001, nextUid: 1, msgs: [] });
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

async function startPlainSmtp(hub: MockMailHub) {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let buf = "";
    let inData = false;
    let dataBuf = "";
    let mailFrom = "";
    let rcptTo: string[] = [];

    const send = (l: string) => {
      if (!sock.destroyed) sock.write(l + "\r\n");
    };
    send("220 mock-smtp609.test.local ESMTP Ready");

    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      for (;;) {
        if (inData) {
          const ei = buf.indexOf("\r\n.\r\n");
          if (ei < 0) return;
          dataBuf += buf.slice(0, ei);
          buf = buf.slice(ei + 5);
          inData = false;
          const rawStr = dataBuf.replace(/\r\n\.\./g, "\r\n.");
          hub.capturedSmtp.push({ from: mailFrom, rcptTo: [...rcptTo], data: rawStr });
          for (const rcpt of rcptTo) {
            const addr = rcpt.replace(/^<|>$/g, "").trim().toLowerCase();
            hub.deliver(addr, Buffer.from(rawStr, "latin1"));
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
        if (up.startsWith("EHLO") || up.startsWith("HELO")) {
          send("250-mock-smtp609.test.local");
          send("250-AUTH PLAIN");
          send("250 OK");
        } else if (up.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
          const parts = decoded.split("\0");
          const u = (parts[1] ?? "").toLowerCase();
          const p = parts[2] ?? "";
          if (hub.users.get(u) === p) send("235 2.7.0 Authentication successful");
          else send("535 5.7.8 Invalid credentials");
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
        } else {
          send("250 OK");
        }
      }
    });
  });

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
      const start = i;
      while (i < rest.length && rest[i] !== " ") i++;
      out.push(rest.slice(start, i));
    }
  }
  return out;
}

async function startPlainImap(hub: MockMailHub) {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    let buf = "";
    let authedUser = "";
    let idling = false;
    let idleTag = "";

    const send = (l: string) => {
      if (!sock.destroyed) sock.write(l + "\r\n");
    };
    const onExists = (count: number) => {
      if (idling && !sock.destroyed) send(`* ${count} EXISTS`);
    };
    sock.once("close", () => {
      sockets.delete(sock);
      if (authedUser) hub.idleListeners.get(authedUser)?.delete(onExists);
    });

    send("* OK [CAPABILITY IMAP4rev1 IDLE] mock-imap609.test.local Ready");

    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      for (;;) {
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
          send("* CAPABILITY IMAP4rev1 IDLE AUTH=PLAIN");
          send(`${tag} OK CAPABILITY completed`);
        } else if (cmd === "LOGIN") {
          const args = splitImapArgs(argStr);
          const u = (args[0] ?? "").toLowerCase();
          const p = args[1] ?? "";
          if (hub.users.get(u) === p) {
            authedUser = u;
            hub.idleListeners.get(u)?.add(onExists);
            send(`${tag} OK LOGIN completed`);
          } else {
            send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          }
        } else if (cmd === "SELECT" || cmd === "EXAMINE") {
          const mb = hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          send(`* ${mb.msgs.length} EXISTS`);
          send(`* OK [UIDVALIDITY ${mb.uidValidity}] UIDs valid`);
          send(`${tag} OK [READ-WRITE] SELECT completed`);
        } else if (cmd === "UID") {
          const mb = hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          const uUp = argStr.toUpperCase();
          if (uUp.startsWith("SEARCH")) {
            const m = /UID\s+(\d+):/i.exec(argStr);
            const minUid = m ? Number(m[1]) : 1;
            const uids = mb.msgs.filter((x) => x.uid >= minUid).map((x) => x.uid);
            send(`* SEARCH${uids.length ? " " + uids.join(" ") : ""}`);
            send(`${tag} OK UID SEARCH completed`);
          } else if (uUp.startsWith("FETCH")) {
            const m = /FETCH\s+(\d+)/i.exec(argStr);
            const uid = m ? Number(m[1]) : 0;
            const msg = mb.msgs.find((x) => x.uid === uid);
            if (msg) {
              sock.write(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) BODY[] {${msg.raw.length}}\r\n`);
              sock.write(msg.raw);
              sock.write(")\r\n");
            }
            send(`${tag} OK UID FETCH completed`);
          } else {
            send(`${tag} OK`);
          }
        } else if (cmd === "IDLE") {
          idling = true;
          idleTag = tag;
          send("+ idling");
        } else if (cmd === "LOGOUT") {
          send("* BYE logging out");
          send(`${tag} OK LOGOUT completed`);
          sock.end();
        } else {
          send(`${tag} OK`);
        }
      }
    });
  });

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

class WorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  events: any[] = [];
  private eventWaiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];
  stderrText = "";

  constructor(bin: string, dataDir: string, secretsDir: string) {
    this.proc = Bun.spawn(
      [bin, "--data-dir", dataDir, "--secrets-dir", secretsDir, "--secret-store", "file"],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      },
    );
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.event) {
            this.events.push(msg);
            for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
              const w = this.eventWaiters[i]!;
              if (w.pred(msg)) {
                this.eventWaiters.splice(i, 1);
                w.resolve(msg);
              }
            }
          } else if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              p.resolve(msg);
            }
          }
        }
      }
    } catch {}
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrText += dec.decode(value, { stream: true });
      }
    } catch {}
  }

  call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`RPC timeout for ${op} (id=${id}). stderr=${this.stderrText}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      const line = JSON.stringify({ id, op, args }) + "\n";
      (this.proc.stdin as any).write(line);
    });
  }

  waitForEvent(pred: (ev: any) => boolean, timeoutMs = 10000): Promise<any> {
    for (const ev of this.events) {
      if (pred(ev)) return Promise.resolve(ev);
    }
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        rej(new Error(`Timed out waiting for event. seen=${JSON.stringify(this.events)}`));
      }, timeoutMs);
      this.eventWaiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          res(ev);
        },
      });
    });
  }

  async stop() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 2000))]);
    try {
      this.proc.kill();
    } catch {}
    await this.proc.exited;
  }
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rsale-email-609-"));
  const outDir = join(tmpRoot, "bin");
  mkdirSync(outDir, { recursive: true });
  const build = Bun.spawnSync(["bash", BUILD_EMAIL_SCRIPT, outDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(
      `build-rul-email-worker.sh failed (${build.exitCode}): ${build.stderr.toString()}`,
    );
  }
  emailBin = join(outDir, "rsale-email-worker");
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #609: disableThreading & multi-attachment (0..16) forward flow", () => {
  test("1. Forward 0 attachments (new & existing same-subject thread), retry persistence, and backward-compatible normal reply", async () => {
    const dd = mkdtempSync(join(tmpRoot, "fwd0-"));
    const sd = join(dd, "secrets");
    mkdirSync(sd, { recursive: true });
    mkdirSync(join(dd, "attachments-spool"), { recursive: true });
    createBaseDb(dd).close();

    const hub = new MockMailHub();
    hub.addAccount("sender@test.local", "pw-sender");
    hub.addAccount("orig@test.local", "pw-orig");
    hub.addAccount("newpeer@test.local", "pw-newpeer");
    hub.addAccount("existing@test.local", "pw-existing");

    const smtpSrv = await startPlainSmtp(hub);
    const imapSrv = await startPlainImap(hub);
    const w = new WorkerClient(emailBin, dd, sd);

    try {
      const save1 = await w.call("email.save", {
        name: "Sender",
        fromEmail: "sender@test.local",
        fromName: "Sender",
        smtpHost: "127.0.0.1",
        smtpPort: smtpSrv.port,
        smtpSecurity: "NONE",
        smtpUsername: "sender@test.local",
        password: "pw-sender",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapSrv.port,
        imapSecurity: "NONE",
        imapUsername: "sender@test.local",
      });
      expect(save1.err).toBeUndefined();
      const acc1Id: number = save1.ok.channelAccountId;

      // 1a. Forward 0 attachments to a NEW recipient via startDirect({ disableThreading: true })
      const fwdNew = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "newpeer@test.local",
        subject: "Fwd: Báo giá Q4",
        initialMessage: "Chuyển tiếp cho bạn xem trước nhé.",
        disableThreading: true,
      });
      expect(fwdNew.err).toBeUndefined();
      expect(fwdNew.ok.status).toBe("sent");
      expect(fwdNew.ok.id).toBeGreaterThan(0);
      expect(fwdNew.ok.messageId).toBe(fwdNew.ok.id);
      expect(hub.capturedSmtp.length).toBe(1);

      const wireNew = hub.capturedSmtp[0]!;
      expect(wireNew.rcptTo.map((r) => r.toLowerCase())).toEqual(["<newpeer@test.local>"]);
      expect(extractHeader(wireNew.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wireNew.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wireNew.data, "Subject") ?? "")).toBe("Fwd: Báo giá Q4");
      expect(hub.mailboxes.get("orig@test.local")!.msgs.length).toBe(0);

      // Verify content_json persisted disableThreading: true
      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      const rowNew = roDb
        .query("SELECT content_json FROM messages WHERE id = ?")
        .get(fwdNew.ok.id) as { content_json: string };
      expect(JSON.parse(rowNew.content_json).disableThreading).toBe(true);

      // 1b. Establish an EXISTING conversation with `existing@test.local` on normalized subject "Báo giá Q4"
      const prior1 = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "existing@test.local",
        subject: "Báo giá Q4",
        initialMessage: "Tin nhắn gốc trong hội thoại cũ.",
      });
      expect(prior1.err).toBeUndefined();
      expect(prior1.ok.status).toBe("sent");
      const existingConvId: number = prior1.ok.conversationId;

      // Verify normal reply WITHOUT disableThreading (even with tricky subject containing `"disableThreading":true`)
      // STILL attaches In-Reply-To, References, and prepends `Re: ` (backward compatibility + JSON-string immunity!)
      const normalReply = await w.call("conversationActions.sendMessage", {
        conversationId: existingConvId,
        subject: 'Trao đổi "disableThreading":true',
        text: "Phản hồi bình thường phải giữ threading.",
      });
      expect(normalReply.err).toBeUndefined();
      expect(normalReply.ok.status).toBe("sent");
      const wireNormal = hub.capturedSmtp[hub.capturedSmtp.length - 1]!;
      expect(extractHeader(wireNormal.data, "In-Reply-To")).toMatch(/^<[^>]+>$/);
      expect(extractHeader(wireNormal.data, "References")).toMatch(/^<[^>]+>/);
      expect(decodeRfc2047(extractHeader(wireNormal.data, "Subject") ?? "")).toMatch(/^Re: /);

      // 1c. Now forward to `existing@test.local` with SAME normalized subject ("Fwd: Báo giá Q4") + disableThreading: true!
      // Even though `existingConvId` is reused and HAS prior provider_message_id rows, wire SMTP MUST have
      // 0 In-Reply-To, 0 References, and exact subject "Fwd: Báo giá Q4" (NO "Re: Fwd: ...")!
      const fwdExisting = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "existing@test.local",
        subject: "Fwd: Báo giá Q4",
        initialMessage: "Chuyển tiếp tới người đã có luồng cùng tiêu đề.",
        disableThreading: true,
      });
      expect(fwdExisting.err).toBeUndefined();
      expect(fwdExisting.ok.status).toBe("sent");
      expect(fwdExisting.ok.conversationId).toBe(existingConvId);

      const wireExisting = hub.capturedSmtp[hub.capturedSmtp.length - 1]!;
      expect(wireExisting.rcptTo.map((r) => r.toLowerCase())).toEqual(["<existing@test.local>"]);
      expect(extractHeader(wireExisting.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wireExisting.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wireExisting.data, "Subject") ?? "")).toBe("Fwd: Báo giá Q4");
      expect(decodeRfc2047(extractHeader(wireExisting.data, "Subject") ?? "")).not.toMatch(/^Re:/i);
      expect(hub.mailboxes.get("orig@test.local")!.msgs.length).toBe(0);

      // 1d. Verify alias `isForward: true` on sendMessage AND `disable_threading: true` on sendBatch
      const fwdAlias = await w.call("conversationActions.sendMessage", {
        conversationId: existingConvId,
        subject: "Fwd: Alias test",
        text: "Test isForward alias",
        isForward: true,
      });
      expect(fwdAlias.err).toBeUndefined();
      expect(fwdAlias.ok.status).toBe("sent");
      const wireAlias = hub.capturedSmtp[hub.capturedSmtp.length - 1]!;
      expect(extractHeader(wireAlias.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wireAlias.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wireAlias.data, "Subject") ?? "")).toBe("Fwd: Alias test");

      const fwdBatch = await w.call("conversationActions.sendBatch", {
        conversationId: existingConvId,
        subject: "Fwd: Batch no-thread",
        clientBatchId: "bat-609",
        disable_threading: true,
        parts: [{ text: "Batch forward part 1" }],
      });
      expect(fwdBatch.err).toBeUndefined();
      expect(fwdBatch.ok.messages.length).toBe(1);
      expect(fwdBatch.ok.messages[0].status).toBe("sent");
      const wireBatch = hub.capturedSmtp[hub.capturedSmtp.length - 1]!;
      expect(extractHeader(wireBatch.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wireBatch.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wireBatch.data, "Subject") ?? "")).toBe("Fwd: Batch no-thread");

      // 1e. Verify outbox retry survival: re-queue an existing disableThreading message as `retry_wait`,
      // trigger pump via another send, confirm retried SMTP ALSO has 0 In-Reply-To / 0 References / no `Re: `!
      const rwDb = new Database(join(dd, "rustsale.db"));
      rwDb.query(
        `UPDATE message_outbox_jobs SET status = 'retry_wait', next_attempt_at = '2020-01-01T00:00:00.000Z'
         WHERE message_id = ?`,
      ).run(fwdExisting.ok.id);
      rwDb.close();

      const smtpBeforeRetry = hub.capturedSmtp.length;
      const triggerSend = await w.call("conversationActions.sendMessage", {
        conversationId: existingConvId,
        subject: "Fwd: Trigger retry pump",
        text: "Trigger",
        is_forward: true,
      });
      expect(triggerSend.err).toBeUndefined();
      expect(hub.capturedSmtp.length).toBe(smtpBeforeRetry + 2);
      const wireRetried = hub.capturedSmtp[smtpBeforeRetry]!;
      expect(extractHeader(wireRetried.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wireRetried.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wireRetried.data, "Subject") ?? "")).toBe("Fwd: Báo giá Q4");

      roDb.close();
    } finally {
      await w.stop();
      await Promise.all([smtpSrv.close(), imapSrv.close()]);
    }
  }, 30000);

  test("2 & 3. Forward 1 attachment and 3 attachments in ONE multipart/mixed email (dedup + full SMTP->IMAP roundtrip)", async () => {
    const dd = mkdtempSync(join(tmpRoot, "fwd-att-"));
    const sd = join(dd, "secrets");
    mkdirSync(sd, { recursive: true });
    mkdirSync(join(dd, "attachments-spool"), { recursive: true });
    createBaseDb(dd).close();

    const hub = new MockMailHub();
    hub.addAccount("alice@test.local", "pw-alice");
    hub.addAccount("bob@test.local", "pw-bob");

    const smtpSrv = await startPlainSmtp(hub);
    const imapSrv = await startPlainImap(hub);
    const w = new WorkerClient(emailBin, dd, sd);

    try {
      const acc1 = await w.call("email.save", {
        name: "Alice",
        fromEmail: "alice@test.local",
        fromName: "Alice",
        smtpHost: "127.0.0.1",
        smtpPort: smtpSrv.port,
        smtpSecurity: "NONE",
        smtpUsername: "alice@test.local",
        password: "pw-alice",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapSrv.port,
        imapSecurity: "NONE",
        imapUsername: "alice@test.local",
      });
      const acc2 = await w.call("email.save", {
        name: "Bob",
        fromEmail: "bob@test.local",
        fromName: "Bob",
        smtpHost: "127.0.0.1",
        smtpPort: smtpSrv.port,
        smtpSecurity: "NONE",
        smtpUsername: "bob@test.local",
        password: "pw-bob",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort: imapSrv.port,
        imapSecurity: "NONE",
        imapUsername: "bob@test.local",
      });
      expect(acc1.err).toBeUndefined();
      expect(acc2.err).toBeUndefined();
      const acc1Id: number = acc1.ok.channelAccountId;
      const acc2Id: number = acc2.ok.channelAccountId;

      // Sync once so IDLE is ready on Bob's mailbox
      await w.call("email.syncNow", {});

      // --- Part 2: Forward 1 attachment (startDirect w/o initialMessage -> status: "created" -> stage -> sendMessage) ---
      const sd1 = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "bob@test.local",
        subject: "Fwd: Hợp đồng 1 tệp",
      });
      expect(sd1.err).toBeUndefined();
      expect(sd1.ok.status).toBe("created");
      expect(sd1.ok.id).toBe(0);
      expect(sd1.ok.messageId).toBe(0);
      expect(sd1.ok.channelAccountId).toBe(acc1Id);
      expect(hub.capturedSmtp.length).toBe(0);
      const conv1Id: number = sd1.ok.conversationId;

      const file1Bytes = Buffer.from("PDF-1.7 Hợp đồng dịch vụ RSale #609 — single attachment!", "utf8");
      const file1Sha = createHash("sha256").update(file1Bytes).digest("hex");
      writeFileSync(join(dd, "attachments-spool", "fwd-one.pdf"), file1Bytes);

      const rwDb = new Database(join(dd, "rustsale.db"));
      rwDb.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('sa-609-1', ?, 'stg-one-1', 'file', 'application/pdf', 'hop-dong.pdf', ?, 'attachments-spool/fwd-one.pdf', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(conv1Id, file1Bytes.length);
      rwDb.close();

      const sm1 = await w.call("conversationActions.sendMessage", {
        conversationId: conv1Id,
        subject: "Fwd: Hợp đồng 1 tệp",
        text: "Chuyển tiếp kèm 1 tệp PDF cho anh Bob.",
        stagedAttachmentIds: ["stg-one-1"],
        disableThreading: true,
      });
      expect(sm1.err).toBeUndefined();
      expect(sm1.ok.status).toBe("sent");
      expect(hub.capturedSmtp.length).toBe(1);

      const wire1 = hub.capturedSmtp[0]!;
      expect(extractHeader(wire1.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wire1.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wire1.data, "Subject") ?? "")).toBe("Fwd: Hợp đồng 1 tệp");
      expect(extractHeader(wire1.data, "Content-Type")).toMatch(/^multipart\/mixed;\s*boundary="/i);

      await w.call("email.syncNow", {});
      const ev1 = await w.waitForEvent(
        (ev) => ev.event === "conversation-message-delta" && ev.data?.channelAccountId === acc2Id,
        10000,
      );
      const bobMsg1Id: number = ev1.data.messageId;

      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      const bobMsg1 = roDb
        .query("SELECT text_content FROM messages WHERE id = ?")
        .get(bobMsg1Id) as { text_content: string };
      expect(bobMsg1.text_content).toContain("Chuyển tiếp kèm 1 tệp PDF cho anh Bob.");

      const bobAtts1 = roDb
        .query("SELECT file_name, mime_type, size_bytes, local_path FROM message_attachments WHERE message_id = ? ORDER BY id ASC")
        .all(bobMsg1Id) as Array<{ file_name: string; mime_type: string; size_bytes: number; local_path: string }>;
      expect(bobAtts1.length).toBe(1);
      expect(bobAtts1[0]!.file_name).toBe("hop-dong.pdf");
      expect(bobAtts1[0]!.local_path).toBe(`attachments-spool/${file1Sha}.pdf`);
      expect(readFileSync(join(dd, bobAtts1[0]!.local_path)).equals(file1Bytes)).toBe(true);

      const stg1Status = roDb
        .query("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id = 'stg-one-1'")
        .get() as { status: string };
      expect(stg1Status.status).toBe("claimed");

      // --- Part 3: Forward 3 attachments in ONE email (with duplicate ID deduplication!) ---
      const sd3 = await w.call("conversationNetwork.startDirect", {
        channelAccountId: acc1Id,
        to: "bob@test.local",
        subject: "Fwd: Bộ hồ sơ 3 tệp",
      });
      expect(sd3.err).toBeUndefined();
      expect(sd3.ok.status).toBe("created");
      const conv3Id: number = sd3.ok.conversationId;

      const binPng = Buffer.alloc(512);
      for (let i = 0; i < 512; i++) binPng[i] = i & 0xff;
      const pdfBytes = Buffer.from("%PDF-1.4 Tài liệu số 1 cho RS #609 multi-attachment!", "utf8");
      const csvBytes = Buffer.from("id,name,price\n1,Gói Pro,1500000\n2,Gói Enterprise,5000000\n", "utf8");

      writeFileSync(join(dd, "attachments-spool", "doc-a.pdf"), pdfBytes);
      writeFileSync(join(dd, "attachments-spool", "img-b.png"), binPng);
      writeFileSync(join(dd, "attachments-spool", "sheet-c.csv"), csvBytes);

      const rwDb2 = new Database(join(dd, "rustsale.db"));
      rwDb2.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES
           ('sa-3-a', ?, 'stg-3-a', 'file',  'application/pdf', 'tai-lieu-a.pdf', ?, 'attachments-spool/doc-a.pdf',  'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-3-b', ?, 'stg-3-b', 'image', 'image/png',       'anh-b.png',      ?, 'attachments-spool/img-b.png',  'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-3-c', ?, 'stg-3-c', 'file',  'text/csv',        'bang-gia-c.csv', ?, 'attachments-spool/sheet-c.csv','staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(conv3Id, pdfBytes.length, conv3Id, binPng.length, conv3Id, csvBytes.length);
      rwDb2.close();

      const smtpCountBefore3 = hub.capturedSmtp.length;
      const sm3 = await w.call("conversationActions.sendMessage", {
        conversationId: conv3Id,
        subject: "Fwd: Bộ hồ sơ 3 tệp",
        text: "Gửi anh đủ 3 tệp đính kèm trong 1 email duy nhất.",
        // Deliberately include duplicate 'stg-3-a' to verify order-preserving dedup!
        stagedAttachmentIds: ["stg-3-a", "stg-3-b", "stg-3-a", "stg-3-c"],
        disableThreading: true,
      });
      expect(sm3.err).toBeUndefined();
      expect(sm3.ok.status).toBe("sent");

      // MUST send EXACTLY 1 email via SMTP (NOT 3 separate emails!)
      expect(hub.capturedSmtp.length).toBe(smtpCountBefore3 + 1);
      const wire3 = hub.capturedSmtp[smtpCountBefore3]!;
      expect(extractHeader(wire3.data, "In-Reply-To")).toBeNull();
      expect(extractHeader(wire3.data, "References")).toBeNull();
      expect(decodeRfc2047(extractHeader(wire3.data, "Subject") ?? "")).toBe("Fwd: Bộ hồ sơ 3 tệp");
      const ct3 = extractHeader(wire3.data, "Content-Type") ?? "";
      const bndMatch = /boundary="([^"]+)"/i.exec(ct3);
      expect(bndMatch).toBeTruthy();
      const boundary = bndMatch![1]!;
      expect(wire3.data.endsWith(`--${boundary}--`)).toBe(true);
      const dispMatches = wire3.data.match(/Content-Disposition:\s*attachment;\s*filename="[^"]+"/gi) ?? [];
      expect(dispMatches.length).toBe(3);

      // Outbound DB must have 1 message + 3 message_attachments + all 3 staged claimed
      const outAtts3 = roDb
        .query("SELECT file_name FROM message_attachments WHERE message_id = ? ORDER BY id ASC")
        .all(sm3.ok.id) as Array<{ file_name: string }>;
      expect(outAtts3.map((x) => x.file_name)).toEqual(["tai-lieu-a.pdf", "anh-b.png", "bang-gia-c.csv"]);

      const claimedCount = (
        roDb
          .query(
            "SELECT COUNT(*) c FROM conversation_staged_attachments WHERE staged_attachment_id IN ('stg-3-a','stg-3-b','stg-3-c') AND status = 'claimed'",
          )
          .get() as { c: number }
      ).c;
      expect(claimedCount).toBe(3);

      // Bob receives 1 inbound message via IMAP with all 3 attachments byte-for-byte intact!
      await w.call("email.syncNow", {});
      const ev3 = await w.waitForEvent(
        (ev) =>
          ev.event === "conversation-message-delta" &&
          ev.data?.channelAccountId === acc2Id &&
          ev.data?.messageId !== bobMsg1Id,
        10000,
      );
      const bobMsg3Id: number = ev3.data.messageId;
      const bobAtts3 = roDb
        .query("SELECT file_name, mime_type, size_bytes, local_path FROM message_attachments WHERE message_id = ? ORDER BY id ASC")
        .all(bobMsg3Id) as Array<{ file_name: string; mime_type: string; size_bytes: number; local_path: string }>;
      expect(bobAtts3.length).toBe(3);
      expect(bobAtts3.map((a) => a.file_name)).toEqual(["tai-lieu-a.pdf", "anh-b.png", "bang-gia-c.csv"]);
      expect(readFileSync(join(dd, bobAtts3[0]!.local_path)).equals(pdfBytes)).toBe(true);
      expect(readFileSync(join(dd, bobAtts3[1]!.local_path)).equals(binPng)).toBe(true);
      expect(readFileSync(join(dd, bobAtts3[2]!.local_path)).equals(csvBytes)).toBe(true);

      roDb.close();
    } finally {
      await w.stop();
      await Promise.all([smtpSrv.close(), imapSrv.close()]);
    }
  }, 30000);

  test("4. Security & Negative: fail-closed on invalid/IDOR/claimed/symlink/traversal/oversize attachments and MIME header injection scrubbing", async () => {
    const dd = mkdtempSync(join(tmpRoot, "fwd-sec-"));
    const sd = join(dd, "secrets");
    mkdirSync(sd, { recursive: true });
    mkdirSync(join(dd, "attachments-spool"), { recursive: true });
    createBaseDb(dd).close();

    const hub = new MockMailHub();
    hub.addAccount("sec@test.local", "pw-sec");
    hub.addAccount("peer@test.local", "pw-peer");

    const smtpSrv = await startPlainSmtp(hub);
    const w = new WorkerClient(emailBin, dd, sd);

    try {
      const save = await w.call("email.save", {
        name: "Sec",
        fromEmail: "sec@test.local",
        fromName: "Sec",
        smtpHost: "127.0.0.1",
        smtpPort: smtpSrv.port,
        smtpSecurity: "NONE",
        smtpUsername: "sec@test.local",
        password: "pw-sec",
        imapEnabled: false,
      });
      expect(save.err).toBeUndefined();
      const accId: number = save.ok.channelAccountId;

      const convA = (
        await w.call("conversationNetwork.startDirect", {
          channelAccountId: accId,
          to: "peer@test.local",
          subject: "Thread A",
        })
      ).ok.conversationId as number;

      const convB = (
        await w.call("conversationNetwork.startDirect", {
          channelAccountId: accId,
          to: "peer@test.local",
          subject: "Thread B",
        })
      ).ok.conversationId as number;

      const roDb = new Database(join(dd, "rustsale.db"), { readonly: true });
      const countMsgsAndJobs = () => ({
        msgs: (roDb.query("SELECT COUNT(*) c FROM messages").get() as { c: number }).c,
        jobs: (roDb.query("SELECT COUNT(*) c FROM message_outbox_jobs").get() as { c: number }).c,
      });

      // --- 4a. Pre-DB rejection (-100, 0 DB rows, 0 SMTP) ---
      const beforePre = countMsgsAndJobs();
      const seventeen = Array.from({ length: 17 }, (_, i) => `s-${i}`);
      for (const badArgs of [
        { conversationId: convA, text: "x", stagedAttachmentIds: seventeen },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["ok", ""] },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["ok", "   "] },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["ok", 42] },
        { conversationId: convA, text: "x", stagedAttachmentIds: "not-an-array" },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["bad\r\nid"] },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["bad\nid"] },
        { conversationId: convA, text: "x", stagedAttachmentIds: ["bad\x00id"] },
        { conversationId: convA, text: "x", subject: "Fwd: hi\r\nBcc: evil@x.vn", disableThreading: true },
        { conversationId: convA, text: "x", cc: "ok@x.vn\r\nBcc: evil@x.vn", disableThreading: true },
      ]) {
        const res = await w.call("conversationActions.sendMessage", badArgs);
        expect(res.err).toBeDefined();
        expect(res.err.code).toBe(-100);
        expect(countMsgsAndJobs()).toEqual(beforePre);
        expect(hub.capturedSmtp.length).toBe(0);
      }

      const badTo = await w.call("conversationNetwork.startDirect", {
        channelAccountId: accId,
        to: "peer@test.local\r\nBcc: evil@x.vn",
        subject: "Fwd: test",
        initialMessage: "hi",
        disableThreading: true,
      });
      expect(badTo.err).toBeDefined();
      expect(badTo.err.code).toBe(-100);
      expect(hub.capturedSmtp.length).toBe(0);

      // --- 4b. DB fail-closed: nonexistent / already claimed / cross-conversation IDOR ---
      writeFileSync(join(dd, "attachments-spool", "valid-a.txt"), "Valid file A");
      writeFileSync(join(dd, "attachments-spool", "valid-b.txt"), "Valid file B");
      const rwDb = new Database(join(dd, "rustsale.db"));
      rwDb.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES
           ('sa-ok-a',  ?, 'stg-ok-a',  'file', 'text/plain', 'a.txt', 12, 'attachments-spool/valid-a.txt', 'staged',  '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-clm-a', ?, 'stg-clm-a', 'file', 'text/plain', 'c.txt', 12, 'attachments-spool/valid-a.txt', 'claimed', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-ok-b',  ?, 'stg-ok-b',  'file', 'text/plain', 'b.txt', 12, 'attachments-spool/valid-b.txt', 'staged',  '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(convA, convA, convB);
      rwDb.close();

      for (const badStaged of [
        ["stg-ok-a", "stg-does-not-exist"],
        ["stg-ok-a", "stg-clm-a"],
        ["stg-ok-a", "stg-ok-b"], // IDOR: stg-ok-b belongs to convB!
      ]) {
        const res = await w.call("conversationActions.sendMessage", {
          conversationId: convA,
          text: "Must fail-closed without partial claim",
          stagedAttachmentIds: badStaged,
          disableThreading: true,
        });
        expect(res.err).toBeDefined();
        expect(res.err.code).toBe(-100);
        expect(countMsgsAndJobs()).toEqual(beforePre);
        expect(hub.capturedSmtp.length).toBe(0);
        // stg-ok-a and stg-ok-b MUST remain 'staged' (atomic rollback!)
        expect(
          (roDb.query("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id = 'stg-ok-a'").get() as any).status,
        ).toBe("staged");
        expect(
          (roDb.query("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id = 'stg-ok-b'").get() as any).status,
        ).toBe("staged");
      }

      // --- 4c. 1 of 3 attachments is symlink OR ".." traversal -> fail-closed (0 SMTP!) ---
      const outside = join(dd, "secret-outside.txt");
      writeFileSync(outside, "TOP SECRET");
      symlinkSync(outside, join(dd, "attachments-spool", "sym-2.txt"));
      writeFileSync(join(dd, "attachments-spool", "good-1.txt"), "Good 1");
      writeFileSync(join(dd, "attachments-spool", "good-3.txt"), "Good 3");

      const rwDb2 = new Database(join(dd, "rustsale.db"));
      rwDb2.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES
           ('sa-g1',   ?, 'stg-g1',   'file', 'text/plain', 'g1.txt',  6,  'attachments-spool/good-1.txt',            'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-sym2', ?, 'stg-sym2', 'file', 'text/plain', 'sym.txt', 10, 'attachments-spool/sym-2.txt',             'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-g3',   ?, 'stg-g3',   'file', 'text/plain', 'g3.txt',  6,  'attachments-spool/good-3.txt',            'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-g1b',  ?, 'stg-g1b',  'file', 'text/plain', 'g1b.txt', 6,  'attachments-spool/good-1.txt',            'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-g2b',  ?, 'stg-g2b',  'file', 'text/plain', 'g2b.txt', 6,  'attachments-spool/good-3.txt',            'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-dot3', ?, 'stg-dot3', 'file', 'text/plain', 'dot.txt', 10, 'attachments-spool/../secret-outside.txt', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(convA, convA, convA, convA, convA, convA);
      rwDb2.close();

      const resSym = await w.call("conversationActions.sendMessage", {
        conversationId: convA,
        text: "3 files with symlink #2",
        stagedAttachmentIds: ["stg-g1", "stg-sym2", "stg-g3"],
        disableThreading: true,
      });
      expect(resSym.err).toBeUndefined();
      expect(resSym.ok.status).toBe("failed");
      expect(hub.capturedSmtp.length).toBe(0);

      const resDot = await w.call("conversationActions.sendMessage", {
        conversationId: convA,
        text: "3 files with traversal #3",
        stagedAttachmentIds: ["stg-g1b", "stg-g2b", "stg-dot3"],
        disableThreading: true,
      });
      expect(resDot.err).toBeUndefined();
      expect(resDot.ok.status).toBe("failed");
      expect(hub.capturedSmtp.length).toBe(0);

      // --- 4d. Combined size exceeding cap (2 x 10 MiB raw -> base64 ~27.4 MiB > 25165824 smtp.body cap) -> fail-closed (0 SMTP!) ---
      const tenMiB = Buffer.alloc(10 * 1024 * 1024, 0x41);
      writeFileSync(join(dd, "attachments-spool", "big-1.bin"), tenMiB);
      writeFileSync(join(dd, "attachments-spool", "big-2.bin"), tenMiB);
      const rwDb3 = new Database(join(dd, "rustsale.db"));
      rwDb3.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES
           ('sa-big1', ?, 'stg-big1', 'file', 'application/octet-stream', 'big1.bin', ?, 'attachments-spool/big-1.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z'),
           ('sa-big2', ?, 'stg-big2', 'file', 'application/octet-stream', 'big2.bin', ?, 'attachments-spool/big-2.bin', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(convA, tenMiB.length, convA, tenMiB.length);
      rwDb3.close();

      const resBig = await w.call("conversationActions.sendMessage", {
        conversationId: convA,
        text: "Combined oversize",
        stagedAttachmentIds: ["stg-big1", "stg-big2"],
        disableThreading: true,
      });
      expect(resBig.err).toBeUndefined();
      expect(resBig.ok.status).toBe("failed");
      expect(hub.capturedSmtp.length).toBe(0);

      // --- 4e. MIME header injection scrubbing in mime_type & file_name ---
      writeFileSync(join(dd, "attachments-spool", "hdr-inj.pdf"), "Clean PDF body");
      const rwDb4 = new Database(join(dd, "rustsale.db"));
      rwDb4.query(
        `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
         VALUES ('sa-inj', ?, 'stg-inj', 'file', ?, ?, 14, 'attachments-spool/hdr-inj.pdf', 'staged', '2027-01-01T00:00:00Z', '2026-12-23T00:00:00Z')`,
      ).run(
        convA,
        'application/pdf\r\nX-Injected-Mime: evil; bad="1"\\x',
        'report";x=1\\\r\nX-Injected-File: evil.pdf',
      );
      rwDb4.close();

      const resInj = await w.call("conversationActions.sendMessage", {
        conversationId: convA,
        subject: "Fwd: Header sanitize check",
        text: "Sanitize test",
        stagedAttachmentIds: ["stg-inj"],
        disableThreading: true,
      });
      expect(resInj.err).toBeUndefined();
      expect(resInj.ok.status).toBe("sent");
      expect(hub.capturedSmtp.length).toBe(1);

      const wireInj = hub.capturedSmtp[0]!;
      expect(wireInj.data).not.toMatch(/^X-Injected-Mime:/im);
      expect(wireInj.data).not.toMatch(/^X-Injected-File:/im);
      expect(wireInj.data).not.toContain('bad="1"');
      expect(wireInj.data).not.toContain('report";x=1');
      // Verify the part's Content-Type & Content-Disposition lines are each single lines without raw injection
      const ctPartLine = wireInj.data
        .split("\r\n")
        .find((l) => l.startsWith("Content-Type: application/pdf"));
      expect(ctPartLine).toBeTruthy();
      expect(ctPartLine).not.toContain("\\");
      const cdPartLine = wireInj.data
        .split("\r\n")
        .find((l) => l.startsWith("Content-Disposition: attachment; filename="));
      expect(cdPartLine).toBeTruthy();
      expect(cdPartLine).not.toContain("\\");
      // Exactly 2 quotes wrapping the filename value
      expect((cdPartLine!.match(/"/g) ?? []).length).toBe(2);

      roDb.close();
    } finally {
      await w.stop();
      await smtpSrv.close();
    }
  }, 30000);
});
