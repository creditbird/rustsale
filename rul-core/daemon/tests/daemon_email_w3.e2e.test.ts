import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listChildren(parentPid: number): Array<{ pid: number; cmdline: string; state: string }> {
  const out: Array<{ pid: number; cmdline: string; state: string }> = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) continue;
      const rest = stat.slice(rparen + 2).split(" ");
      const state = rest[0] || "";
      const ppid = Number(rest[1]);
      if (ppid === parentPid) {
        let cmdline = "";
        try {
          cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").trim();
        } catch {
          // ignore
        }
        out.push({ pid: Number(entry), cmdline, state });
      }
    } catch {
      // ignore
    }
  }
  return out;
}

class NdjsonProc {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  private waiters: Array<(line: any) => void> = [];
  stderrPath: string;
  private closed = false;

  constructor(cmd: string[], opts: { env?: Record<string, string>; stderrPath: string }) {
    this.stderrPath = opts.stderrPath;
    this.proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(opts.stderrPath),
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    this.pumpStdout();
  }

  private async pumpStdout() {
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
          const raw = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (raw.trim().length > 0) {
            let parsed: any = { _raw: raw };
            try {
              parsed = JSON.parse(raw);
            } catch {
              // keep raw
            }
            this.lines.push(parsed);
            const ws = this.waiters.splice(0, this.waiters.length);
            for (const w of ws) w(parsed);
          }
          idx = buf.indexOf("\n");
        }
      }
    } catch {
      // closed
    }
  }

  send(obj: unknown) {
    const stdin = this.proc.stdin as any;
    stdin.write(JSON.stringify(obj) + "\n");
    stdin.flush?.();
  }

  closeStdin() {
    if (this.closed) return;
    this.closed = true;
    (this.proc.stdin as any).end();
  }

  async waitFor(pred: (msg: any) => boolean, timeoutMs = 8000): Promise<any> {
    for (const m of this.lines) {
      if (pred(m)) return m;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      const hit = await new Promise<any>((resolveWait) => {
        const timer = setTimeout(() => resolveWait(null), Math.min(rem, 120));
        this.waiters.push((m) => {
          clearTimeout(timer);
          resolveWait(m);
        });
      });
      if (hit && pred(hit)) return hit;
    }
    throw new Error(`Timed out waiting for NDJSON message. Lines=${JSON.stringify(this.lines.slice(-6))}`);
  }

  async rpc(req: { id: string | number; target?: string; op: string; args?: Record<string, unknown> }, timeoutMs = 8000) {
    this.send(req);
    return this.waitFor((m) => m && m.id === req.id, timeoutMs);
  }

  async shutdown() {
    this.closeStdin();
    const exited = await Promise.race([
      this.proc.exited.then(() => true),
      Bun.sleep(4000).then(() => false),
    ]);
    if (!exited) {
      this.proc.kill("SIGKILL");
      await this.proc.exited;
    }
  }
}

async function waitForPort(stderrPath: string, timeoutMs = 8000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(stderrPath)) {
      const txt = readFileSync(stderrPath, "utf8");
      const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) return Number(m[1]);
    }
    await Bun.sleep(40);
  }
  throw new Error(`Daemon did not log listening port. stderr=${existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""}`);
}

async function postRpc(port: number, token: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, body: json as any };
}

function makeFakeEmailWorker(dir: string, name = "mock-email-worker"): string {
  const p = join(dir, name);
  const script = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const bootLog = process.env.MOCK_EMAIL_BOOT_LOG;
if (bootLog) {
  appendFileSync(bootLog, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n");
}
const dec = new TextDecoder();
let buf = "";
function emit(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const reader = Bun.stdin.stream().getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      const req = JSON.parse(line);
      const args = req.args ?? {};
      if (req.op === "email.syncNow" && args.emitPush) {
        emit({
          event: "conversation-message-delta",
          channel: "email",
          channelAccountId: args.channelAccountId ?? 11,
          data: { conversationId: 501, channel: "email", channelAccountId: args.channelAccountId ?? 11, text: "Incoming email push" },
        });
        emit({
          event: "account-status-changed",
          data: { channelAccountId: args.channelAccountId ?? 11, channel: "email", status: "connected" },
        });
      }
      emit({
        id: req.id,
        ok: {
          worker: "email",
          pid: process.pid,
          argv: process.argv.slice(2),
          op: req.op,
          args,
        },
      });
    }
    idx = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(p, script, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function makeFakeMediaSidecar(dir: string): string {
  const p = join(dir, "mock-media-worker");
  const script = `#!/usr/bin/env bun
const dec = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      const req = JSON.parse(line);
      if (req.op === "conversationNetwork.stageAttachmentPaths") {
        const paths = req.args?.paths ?? [];
        const staged = paths.map((_: unknown, i: number) => ({ stagedAttachmentId: "stg-" + i }));
        process.stdout.write(JSON.stringify({ id: req.id, ok: staged }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: req.id, ok: { worker: "media-sidecar", op: req.op, args: req.args ?? {} } }) + "\\n");
      }
    }
    idx = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(p, script, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function makeFakeWaWorker(dir: string): string {
  const p = join(dir, "mock-wa-worker");
  const script = `#!/usr/bin/env bun
const dec = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      const req = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id: req.id, ok: { worker: "wa", op: req.op, args: req.args ?? {} } }) + "\\n");
    }
    idx = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(p, script, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function writeClients(dataDir: string) {
  const clients = [
    { name: "admin-cli", sha256: sha256Hex("tok-admin"), scopes: ["admin"] },
    { name: "write-cli", sha256: sha256Hex("tok-write"), scopes: ["read", "timeline", "write", "send", "crm_write"] },
    { name: "read-cli", sha256: sha256Hex("tok-read"), scopes: ["read"] },
    { name: "inbox-cli", sha256: sha256Hex("tok-inbox"), scopes: ["inbox"] },
  ];
  writeFileSync(join(dataDir, "local-api-clients.json"), JSON.stringify(clients), { mode: 0o600 });
}

let tmpRoot = "";
let binDir = "";
let daemonBin = "";
let workerBin = "";
let fakeEmailBin = "";
let fakeMediaBin = "";
let fakeWaBin = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs571-demail-"));
  binDir = join(tmpRoot, "bin");
  mkdirSync(binDir, { recursive: true });

  const b1 = Bun.spawnSync(["bash", BUILD_DAEMON, binDir], { stdout: "pipe", stderr: "pipe" });
  if (b1.exitCode !== 0) throw new Error(`build-rul-daemon failed: ${b1.stderr.toString()}`);
  daemonBin = b1.stdout.toString().trim();

  const b2 = Bun.spawnSync(["bash", BUILD_WORKER, binDir], { stdout: "pipe", stderr: "pipe" });
  if (b2.exitCode !== 0) throw new Error(`build-rul-worker failed: ${b2.stderr.toString()}`);
  workerBin = b2.stdout.toString().trim();

  fakeEmailBin = makeFakeEmailWorker(binDir);
  fakeMediaBin = makeFakeMediaSidecar(binDir);
  fakeWaBin = makeFakeWaWorker(binDir);
}, 120000);

afterAll(() => {
  if (tmpRoot && existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("RS #571 Wave 3: rsale-daemon email worker supervision, routing, scopes & push events", () => {
  test("migration creates email_accounts (RFC §3), cold-boot stays idle with 0 email accounts, on-demand start & HTTP scope guards work", async () => {
    const dataDir = join(tmpRoot, "case1");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeClients(dataDir);
    const bootLog = join(tmpRoot, "case1-email-boots.jsonl");
    const stderrPath = join(tmpRoot, "case1-daemon.stderr");

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir", dataDir,
        "--port", "0",
        "--secret-store", "file",
        "--secrets-dir", join(dataDir, "sec"),
        "--worker-bin", workerBin,
        "--wa-worker-bin", fakeWaBin,
        "--media-worker-bin", fakeMediaBin,
      ],
      {
        stderrPath,
        env: {
          RSALE_EMAIL_WORKER_BIN: fakeEmailBin,
          MOCK_EMAIL_BOOT_LOG: bootLog,
        },
      },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const port = await waitForPort(stderrPath);

      // 1. Verify email_accounts table created idempotently with RFC §3 schema
      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const cols = db.query("PRAGMA table_info(email_accounts)").all() as Array<{ name: string }>;
      db.close();
      const colNames = cols.map((c) => c.name);
      for (const reqCol of [
        "channel_account_id",
        "legacy_smtp_server_id",
        "auth_type",
        "from_email",
        "from_name",
        "smtp_host",
        "smtp_port",
        "smtp_security",
        "smtp_username",
        "imap_enabled",
        "imap_host",
        "imap_port",
        "imap_security",
        "imap_username",
        "sync_folders_json",
        "last_uidvalidity",
        "last_uid",
        "signature_text",
        "secret_ref",
        "created_at",
        "updated_at",
      ]) {
        expect(colNames).toContain(reqCol);
      }

      // 2. With 0 email accounts in DB, rsale-email-worker must NOT auto-start at boot
      expect(existsSync(bootLog)).toBe(false);

      // 3. Scope guards on HTTP /v1/rpc BEFORE & AFTER on-demand start
      // email.list requires read (inbox-only -> 403, read -> 200)
      const rList403 = await postRpc(port, "tok-inbox", { target: "email", op: "email.list", args: {} });
      expect(rList403.status).toBe(403);
      expect(rList403.body.error.required_scope).toBe("read");

      const rList200 = await postRpc(port, "tok-read", { target: "email", op: "email.list", args: {} });
      expect(rList200.status).toBe(200);
      expect(rList200.body.ok).toBe(true);
      expect(rList200.body.result.worker).toBe("email");
      expect(rList200.body.result.op).toBe("email.list");
      // Verify --data-dir and forwarded --secret-store/--secrets-dir were passed
      expect(rList200.body.result.argv).toContain("--data-dir");
      expect(rList200.body.result.argv).toContain(dataDir);
      expect(rList200.body.result.argv).toContain("--secret-store=file");
      expect(rList200.body.result.argv).toContain(`--secrets-dir=${join(dataDir, "sec")}`);

      // email.save / email.delete / email.testConnection require admin (read -> 403, write -> 403, admin -> 200)
      for (const op of ["email.save", "email.delete", "email.testConnection"]) {
        const denyRead = await postRpc(port, "tok-read", { target: "email", op, args: { fromEmail: "a@b.c" } });
        expect(denyRead.status).toBe(403);
        expect(denyRead.body.error.required_scope).toBe("admin");

        const denyWrite = await postRpc(port, "tok-write", { target: "email", op, args: { fromEmail: "a@b.c" } });
        expect(denyWrite.status).toBe(403);
        expect(denyWrite.body.error.required_scope).toBe("admin");

        const allowAdmin = await postRpc(port, "tok-admin", { target: "email", op, args: { fromEmail: "a@b.c" } });
        expect(allowAdmin.status).toBe(200);
        expect(allowAdmin.body.result.op).toBe(op);
      }

      // email.syncNow requires write or admin (read -> 403, write -> 200, admin -> 200)
      const denySync = await postRpc(port, "tok-read", { target: "email", op: "email.syncNow", args: {} });
      expect(denySync.status).toBe(403);
      expect(denySync.body.error.required_scope).toBe("write");

      const okSyncWrite = await postRpc(port, "tok-write", { target: "email", op: "email.syncNow", args: { channelAccountId: 11 } });
      expect(okSyncWrite.status).toBe(200);
      expect(okSyncWrite.body.result.op).toBe("email.syncNow");

      const okSyncAdmin = await postRpc(port, "tok-admin", { target: "email", op: "email.syncNow", args: { channelAccountId: 11 } });
      expect(okSyncAdmin.status).toBe(200);
      expect(okSyncAdmin.body.result.op).toBe("email.syncNow");

      // 4. Desktop NDJSON untargeted & target:"email" routing
      const desk1 = await d.rpc({ id: "em-1", op: "email.list", args: {} });
      expect(desk1.ok.worker).toBe("email");
      expect(desk1.ok.op).toBe("email.list");

      const desk2 = await d.rpc({ id: "em-2", target: "email", op: "email.testConnection", args: { host: "smtp.example.com" } });
      expect(desk2.ok.worker).toBe("email");
      expect(desk2.ok.op).toBe("email.testConnection");
    } finally {
      await d.shutdown();
    }
  }, 30000);

  test("auto-start with active email accounts, pause/resume supervision, accounts.list/health workerRunning/workerPid, email routing & push events", async () => {
    const dataDir = join(tmpRoot, "case2");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeClients(dataDir);
    const bootLog = join(tmpRoot, "case2-email-boots.jsonl");
    const stderrPath = join(tmpRoot, "case2-daemon.stderr");

    // Step 0: initialize base schema via one quick boot, then seed 2 email accounts + email_thread conv + attachment
    {
      const initD = new NdjsonProc(
        [daemonBin, "--desktop", "--data-dir", dataDir, "--port", "0", "--worker-bin", workerBin, "--wa-worker-bin", fakeWaBin],
        { stderrPath: join(tmpRoot, "case2-init.stderr") },
      );
      await initD.waitFor((m) => m.event === "daemon-channel-state");
      await initD.shutdown();
    }

    const now = new Date().toISOString();
    const db = new Database(join(dataDir, "rustsale.db"));
    db.run(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, label, color_tag, is_default, enabled, connection_status, created_at, updated_at)
       VALUES (11, 'email', 'email:sales@acme.test', 'Sales Mail', 'Sales Mail', 'blue', 1, 1, 'connected', ?, ?),
              (12, 'email', 'email:support@acme.test', 'Support Mail', 'Support Mail', 'emerald', 0, 1, 'connected', ?, ?)`,
      [now, now, now, now],
    );
    db.run(
      `INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
       VALUES (501, 11, 'thread:quote-1', 'email_thread', 'Báo giá Q4', 'active', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO messages (id, conversation_id, direction, content_type, text_content, status, ingested_at)
       VALUES (901, 501, 'inbound', 'text', 'Xin báo giá', 'delivered', ?)`,
      [now],
    );
    db.run(
      `INSERT INTO message_attachments (id, message_id, attachment_type, file_name, mime_type, created_at)
       VALUES (701, 901, 'document', 'spec.pdf', 'application/pdf', ?)`,
      [now],
    );
    db.close();

    // Boot daemon with --email-worker-bin flag (tests CLI flag precedence)
    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir", dataDir,
        "--port", "0",
        "--worker-bin", workerBin,
        "--wa-worker-bin", fakeWaBin,
        "--media-worker-bin", fakeMediaBin,
        "--email-worker-bin", fakeEmailBin,
      ],
      {
        stderrPath,
        env: { MOCK_EMAIL_BOOT_LOG: bootLog },
      },
    );

    try {
      await d.waitFor((m) => m.event === "daemon-channel-state");
      const port = await waitForPort(stderrPath);

      // 1. Auto-started exactly 1 rsale-email-worker process at boot
      await Bun.sleep(150);
      expect(existsSync(bootLog)).toBe(true);
      const bootLines = readFileSync(bootLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(bootLines.length).toBe(1);
      const emailPid1 = bootLines[0].pid as number;
      expect(emailPid1).toBeGreaterThan(0);
      expect(isPidAlive(emailPid1)).toBe(true);

      // 2. accounts.list & accounts.health reflect workerRunning=true & workerPid=emailPid1 for both email accounts
      const list1 = await postRpc(port, "tok-read", { target: "daemon", op: "accounts.list", args: { channel: "email" } });
      expect(list1.status).toBe(200);
      expect(list1.body.result.length).toBe(2);
      for (const acc of list1.body.result) {
        expect(acc.channel).toBe("email");
        expect(acc.workerRunning).toBe(true);
        expect(acc.workerPid).toBe(emailPid1);
        expect(acc.status).toBe("running");
      }

      const health1 = await postRpc(port, "tok-read", { target: "daemon", op: "accounts.health", args: { channel: "email" } });
      expect(health1.status).toBe(200);
      expect(health1.body.result.accounts.length).toBe(2);
      expect(health1.body.result.accounts[0].workerRunning).toBe(true);
      expect(health1.body.result.accounts[0].workerPid).toBe(emailPid1);
      expect(health1.body.result.accounts[0].pid).toBe(emailPid1);

      // 3. Routing sendMessage / sendBatch / startDirect / downloadAttachment / daemon.sendMessage / daemon.sendImage for email
      // 3a. HTTP daemon.sendMessage with subject, cc, replyTo -> routed to email worker with all fields preserved!
      const rDaemonSend = await postRpc(port, "tok-write", {
        target: "daemon",
        op: "daemon.sendMessage",
        args: {
          id: 501,
          text: "Gửi anh báo giá nhé",
          replyTo: 901,
          subject: "Re: Báo giá Q4",
          cc: "boss@acme.test,ops@acme.test",
        },
      });
      expect(rDaemonSend.status).toBe(200);
      expect(rDaemonSend.body.result.worker).toBe("email");
      expect(rDaemonSend.body.result.op).toBe("conversationActions.sendMessage");
      expect(rDaemonSend.body.result.args).toMatchObject({
        conversationId: 501,
        channelAccountId: 11,
        text: "Gửi anh báo giá nhé",
        replyToMessageId: 901,
        subject: "Re: Báo giá Q4",
        cc: "boss@acme.test,ops@acme.test",
      });

      // 3b. Direct conversationActions.sendMessage via conversationId (must bypass media sidecar and hit email worker!)
      const rSendMsg = await postRpc(port, "tok-write", {
        target: "engine",
        op: "conversationActions.sendMessage",
        args: {
          conversationId: 501,
          text: "Direct email reply",
          subject: "Re: Spec",
          cc: ["a@b.c"],
          replyToMessageId: 901,
          stagedAttachmentIds: ["stg-0"],
        },
      });
      expect(rSendMsg.status).toBe(200);
      expect(rSendMsg.body.result.worker).toBe("email");
      expect(rSendMsg.body.result.args.subject).toBe("Re: Spec");
      expect(rSendMsg.body.result.args.cc).toEqual(["a@b.c"]);
      expect(rSendMsg.body.result.args.stagedAttachmentIds).toEqual(["stg-0"]);

      // 3c. conversationActions.sendBatch via conversationId -> hits email worker with parts preserved!
      const rSendBatch = await postRpc(port, "tok-write", {
        target: "engine",
        op: "conversationActions.sendBatch",
        args: {
          conversationId: 501,
          parts: [{ clientPartId: "p-0", type: "attachment", stagedAttachmentId: "stg-1" }],
        },
      });
      expect(rSendBatch.status).toBe(200);
      expect(rSendBatch.body.result.worker).toBe("email");
      expect(rSendBatch.body.result.args.parts).toEqual([{ clientPartId: "p-0", type: "attachment", stagedAttachmentId: "stg-1" }]);

      // 3d. conversationNetwork.startDirect via channel:"email" + subject & cc -> hits email worker!
      const rStartDirect = await postRpc(port, "tok-write", {
        target: "engine",
        op: "conversationNetwork.startDirect",
        args: {
          channel: "email",
          phoneOrExternalId: "client@corp.test",
          displayName: "Client Corp",
          subject: "Hợp đồng mới",
          cc: "legal@acme.test",
          initialMessage: "Chào quý đối tác",
        },
      });
      expect(rStartDirect.status).toBe(200);
      expect(rStartDirect.body.result.worker).toBe("email");
      expect(rStartDirect.body.result.args).toMatchObject({
        channel: "email",
        phoneOrExternalId: "client@corp.test",
        subject: "Hợp đồng mới",
        cc: "legal@acme.test",
      });

      // 3e. conversationNetwork.downloadAttachment via attachmentId=701 -> hits email worker (bypasses media sidecar)!
      const rDlAtt = await postRpc(port, "tok-write", {
        target: "engine",
        op: "conversationNetwork.downloadAttachment",
        args: { attachmentId: 701 },
      });
      expect(rDlAtt.status).toBe(200);
      expect(rDlAtt.body.result.worker).toBe("email");
      expect(rDlAtt.body.result.args.attachmentId).toBe(701);

      // 3f. daemon.sendImage for email conversation -> stages via media sidecar then commits sendBatch to email worker!
      const allowDir = join(dataDir, "allowed-images");
      mkdirSync(allowDir, { recursive: true });
      const pngPath = join(allowDir, "quote.png");
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(pngPath, tinyPng);
      const rSendImg = await postRpc(port, "tok-write", {
        target: "daemon",
        op: "daemon.sendImage",
        args: { id: 501, paths: [pngPath], caption: "Đính kèm báo giá" },
      });
      expect(rSendImg.status).toBe(200);
      expect(rSendImg.body.result.worker).toBe("email");
      expect(rSendImg.body.result.op).toBe("conversationActions.sendBatch");
      expect(rSendImg.body.result.args.conversationId).toBe(501);
      expect(rSendImg.body.result.args.parts[0].stagedAttachmentId).toBe("stg-0");

      // 4. Push events from rsale-email-worker drained into BOTH Desktop NDJSON & HTTP daemon.events with channelAccountId
      const evBefore = await postRpc(port, "tok-read", { target: "daemon", op: "daemon.events", args: { since_seq: 0 } });
      const seqBefore = evBefore.body.result.latest_seq as number;

      const syncPush = await postRpc(port, "tok-write", {
        target: "email",
        op: "email.syncNow",
        args: { channelAccountId: 11, emitPush: true },
      });
      expect(syncPush.status).toBe(200);

      const deskDelta = await d.waitFor((m) => m.event === "conversation-message-delta" && m.channel === "email");
      expect(deskDelta.channelAccountId).toBe(11);

      const evAfter = await postRpc(port, "tok-read", { target: "daemon", op: "daemon.events", args: { since_seq: seqBefore } });
      expect(evAfter.status).toBe(200);
      const emailDelta = evAfter.body.result.events.find(
        (e: any) => e.event === "conversation-message-delta" && (e.channel === "email" || e.data?.channel === "email"),
      );
      expect(emailDelta).toBeTruthy();
      expect(emailDelta.channelAccountId ?? emailDelta.data?.channelAccountId).toBe(11);

      // 5. Pause account #11 while #12 stays active -> rsale-email-worker STAYS RUNNING with same PID!
      const pause11 = await postRpc(port, "tok-write", { target: "daemon", op: "accounts.pause", args: { id: 11 } });
      expect(pause11.status).toBe(200);
      expect(pause11.body.result.status).toBe("paused");
      expect(pause11.body.result.workerRunning).toBe(false);
      expect(pause11.body.result.workerPid).toBe(0);
      expect(isPidAlive(emailPid1)).toBe(true);

      const listAfterP11 = await postRpc(port, "tok-read", { target: "daemon", op: "accounts.list", args: { channel: "email" } });
      const a11 = listAfterP11.body.result.find((a: any) => a.id === 11);
      const a12 = listAfterP11.body.result.find((a: any) => a.id === 12);
      expect(a11.workerRunning).toBe(false);
      expect(a11.workerPid).toBe(0);
      expect(a12.workerRunning).toBe(true);
      expect(a12.workerPid).toBe(emailPid1);

      // Sending on paused account #11 must be rejected!
      const sendPaused = await postRpc(port, "tok-write", {
        target: "engine",
        op: "conversationActions.sendMessage",
        args: { conversationId: 501, text: "should fail" },
      });
      expect(sendPaused.status).not.toBe(200);

      // 6. Pause account #12 (now 0 active email accounts) -> rsale-email-worker STOPS CLEANLY (0 zombies)!
      const pause12 = await postRpc(port, "tok-write", { target: "daemon", op: "accounts.pause", args: { id: 12 } });
      expect(pause12.status).toBe(200);
      expect(pause12.body.result.workerRunning).toBe(false);
      await Bun.sleep(150);
      expect(isPidAlive(emailPid1)).toBe(false);
      const zombies = listChildren(d.proc.pid).filter((c) => c.state === "Z");
      expect(zombies.length).toBe(0);

      // 7. Resume account #11 -> rsale-email-worker AUTO-STARTS again (new PID > 0)!
      const res11 = await postRpc(port, "tok-write", { target: "daemon", op: "accounts.resume", args: { id: 11 } });
      expect(res11.status).toBe(200);
      expect(res11.body.result.status).toBe("running");
      expect(res11.body.result.workerRunning).toBe(true);
      const emailPid2 = res11.body.result.workerPid as number;
      expect(emailPid2).toBeGreaterThan(0);
      expect(emailPid2).not.toBe(emailPid1);
      expect(isPidAlive(emailPid2)).toBe(true);

      // 8. Pause account #11 again (stops worker), then call email.save -> auto-starts worker on-demand!
      await postRpc(port, "tok-write", { target: "daemon", op: "accounts.pause", args: { id: 11 } });
      await Bun.sleep(150);
      expect(isPidAlive(emailPid2)).toBe(false);

      const saveRes = await postRpc(port, "tok-admin", {
        target: "email",
        op: "email.save",
        args: { fromEmail: "new@acme.test", smtpHost: "smtp.acme.test", smtpPort: 587 },
      });
      expect(saveRes.status).toBe(200);
      expect(saveRes.body.result.worker).toBe("email");
      expect(saveRes.body.result.pid).toBeGreaterThan(0);
      expect(isPidAlive(saveRes.body.result.pid)).toBe(true);
    } finally {
      await d.shutdown();
    }
  }, 45000);
});
