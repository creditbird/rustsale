/**
 * RS #591: End-to-End Daemon + Email Worker Non-Blocking Latency & Pool Timeout Protection Suite.
 *
 * Verifies:
 *   1. Real `rsale-daemon` + real `rsale-rul-worker` + real `rsale-email-worker` syncing an 80-email
 *      slow mock IMAP mailbox (25ms/FETCH): concurrent HTTP requests `POST /v1/rpc` (`email.list`,
 *      `accounts.list`) and `GET /healthz` ALL succeed and respond <200ms while IMAP sync is active.
 *   2. `daemon_pool` protective short timeout (~8s, NOT 60s) on fast metadata ops (`email.list`)
 *      when an email worker hangs, and immediate recovery of `accounts.list` & `/healthz` (<200ms).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const BUILD_EMAIL = join(REPO_ROOT, "scripts/v4/build-rul-email-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core/db/legacy_schema.sql");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function createBaseDb(dataDir: string): Database {
  const db = new Database(join(dataDir, "rustsale.db"), { create: true });
  const sql = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of sql.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  return db;
}

function writeClients(dataDir: string) {
  const clients = [
    { name: "admin-cli", sha256: sha256Hex("tok-admin-591"), scopes: ["admin"] },
  ];
  writeFileSync(join(dataDir, "local-api-clients.json"), JSON.stringify(clients), { mode: 0o600 });
}

class SlowMockImap {
  server: net.Server;
  port = 0;
  uidValidity = 591999;
  msgs = new Map<number, Buffer>();
  fetchedUids: number[] = [];
  fetchDelayMs: number;
  private sockets = new Set<net.Socket>();

  constructor(fetchDelayMs = 25) {
    this.fetchDelayMs = fetchDelayMs;
    this.server = net.createServer((sock) => this.handleConn(sock));
  }

  addMail(uid: number, raw: string) {
    this.msgs.set(uid, Buffer.from(raw, "utf8"));
  }

  async start(): Promise<number> {
    await new Promise<void>((res) => this.server.listen(0, "127.0.0.1", res));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }

  async stop() {
    for (const s of this.sockets) {
      try {
        s.destroy();
      } catch {}
    }
    this.sockets.clear();
    await new Promise<void>((res) => this.server.close(() => res()));
  }

  private handleConn(sock: net.Socket) {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    let buf = "";
    let inIdle = false;
    let idleTag = "";
    let queue = Promise.resolve();

    const write = (s: string) => {
      if (!sock.destroyed) sock.write(s);
    };
    write("* OK Mock Daemon IMAP591 Ready\r\n");

    const processLine = async (line: string) => {
      if (sock.destroyed) return;
      if (inIdle) {
        if (line.toUpperCase().startsWith("DONE")) {
          inIdle = false;
          write(`${idleTag} OK IDLE terminated\r\n`);
        }
        return;
      }
      const sp = line.indexOf(" ");
      if (sp < 0) return;
      const tag = line.slice(0, sp);
      const rest = line.slice(sp + 1);
      const up = rest.toUpperCase();

      if (up.startsWith("CAPABILITY")) {
        write("* CAPABILITY IMAP4rev1 IDLE UIDPLUS\r\n");
        write(`${tag} OK CAPABILITY completed\r\n`);
      } else if (up.startsWith("LOGIN ")) {
        write(`${tag} OK LOGIN completed\r\n`);
      } else if (up.startsWith("SELECT ")) {
        write(`* ${this.msgs.size} EXISTS\r\n`);
        write(`* OK [UIDVALIDITY ${this.uidValidity}] UIDs valid\r\n`);
        write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
      } else if (up.startsWith("UID SEARCH")) {
        let minUid = 1;
        const m = /UID\s+(\d+):\*/i.exec(rest);
        if (m) minUid = Number(m[1]);
        const uids = [...this.msgs.keys()].filter((u) => u >= minUid).sort((a, b) => a - b);
        write(`* SEARCH${uids.length ? " " + uids.join(" ") : ""}\r\n`);
        write(`${tag} OK UID SEARCH completed\r\n`);
      } else if (up.startsWith("UID FETCH ")) {
        const m = /^UID FETCH (\d+)/i.exec(rest);
        const uid = m ? Number(m[1]) : 0;
        const raw = this.msgs.get(uid);
        if (this.fetchDelayMs > 0) await sleep(this.fetchDelayMs);
        if (sock.destroyed) return;
        this.fetchedUids.push(uid);
        if (raw) {
          write(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) BODY[] {${raw.length}}\r\n`);
          if (!sock.destroyed) sock.write(raw);
          write(")\r\n");
        }
        write(`${tag} OK UID FETCH completed\r\n`);
      } else if (up.startsWith("IDLE")) {
        inIdle = true;
        idleTag = tag;
        write("+ idling\r\n");
      } else if (up.startsWith("LOGOUT")) {
        write("* BYE logging out\r\n");
        write(`${tag} OK LOGOUT completed\r\n`);
        sock.end();
      } else {
        write(`${tag} OK\r\n`);
      }
    };

    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      while (true) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        queue = queue.then(() => processLine(line));
      }
    });
  }
}

class DaemonProc {
  proc: ReturnType<typeof Bun.spawn>;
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
  }

  async waitForPort(timeoutMs = 10000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(this.stderrPath)) {
        const txt = readFileSync(this.stderrPath, "utf8");
        const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) return Number(m[1]);
      }
      await sleep(40);
    }
    throw new Error(`Daemon did not start. stderr=${existsSync(this.stderrPath) ? readFileSync(this.stderrPath, "utf8") : ""}`);
  }

  async shutdown() {
    if (!this.closed) {
      this.closed = true;
      try {
        (this.proc.stdin as any).end();
      } catch {}
    }
    const ok = await Promise.race([
      this.proc.exited.then(() => true),
      sleep(3000).then(() => false),
    ]);
    if (!ok) {
      this.proc.kill("SIGKILL");
      await this.proc.exited;
    }
  }
}

function makeFakeWaWorker(dir: string): string {
  const p = join(dir, "mock-wa-591");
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
      process.stdout.write(JSON.stringify({ id: req.id, ok: { worker: "wa", op: req.op } }) + "\\n");
    }
    idx = buf.indexOf("\\n");
  }
}
`;
  writeFileSync(p, script, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function makeHungEmailWorker(dir: string): string {
  const p = join(dir, "mock-hung-email-591");
  const script = `#!/usr/bin/env bun
// Deliberately never responds to email.list to exercise daemon_pool fast-meta timeout protection.
const reader = Bun.stdin.stream().getReader();
while (true) {
  const { done } = await reader.read();
  if (done) break;
}
`;
  writeFileSync(p, script, "utf8");
  chmodSync(p, 0o755);
  return p;
}

async function postRpc(port: number, target: string, op: string, args: Record<string, unknown> = {}) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/v1/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer tok-admin-591",
    },
    body: JSON.stringify({ target, op, args }),
  });
  const body = (await res.json()) as any;
  return { status: res.status, body, ms: performance.now() - t0 };
}

async function getHealthz(port: number) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  const body = (await res.json()) as any;
  return { status: res.status, body, ms: performance.now() - t0 };
}

let tmpRoot = "";
let daemonBin = "";
let workerBin = "";
let emailBin = "";
let fakeWaBin = "";
let hungEmailBin = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs591-daemon-"));
  const binDir = join(tmpRoot, "bin");
  mkdirSync(binDir, { recursive: true });

  const b1 = Bun.spawnSync(["bash", BUILD_DAEMON, binDir], { stdout: "pipe", stderr: "pipe" });
  if (b1.exitCode !== 0) throw new Error(`build-rul-daemon failed: ${b1.stderr.toString()}`);
  daemonBin = b1.stdout.toString().trim();

  const b2 = Bun.spawnSync(["bash", BUILD_WORKER, binDir], { stdout: "pipe", stderr: "pipe" });
  if (b2.exitCode !== 0) throw new Error(`build-rul-worker failed: ${b2.stderr.toString()}`);
  workerBin = b2.stdout.toString().trim();

  const b3 = Bun.spawnSync(["bash", BUILD_EMAIL, binDir], { stdout: "pipe", stderr: "pipe" });
  if (b3.exitCode !== 0) throw new Error(`build-rul-email-worker failed: ${b3.stderr.toString()}`);
  emailBin = b3.stdout.toString().trim();

  fakeWaBin = makeFakeWaWorker(binDir);
  hungEmailBin = makeHungEmailWorker(binDir);
}, 120000);

afterAll(() => {
  if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #591: rsale-daemon Non-Blocking Email Sync Latency & Fast-Op Timeout Protection", () => {
  test("1. Real daemon + real email-worker during active 80-email IMAP sync: email.list, accounts.list & /healthz ALL respond <200ms", async () => {
    const dataDir = join(tmpRoot, "case1-live-sync");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    createBaseDb(dataDir).close();
    writeClients(dataDir);

    const imap = new SlowMockImap(25);
    const totalMails = 80;
    for (let u = 201; u <= 200 + totalMails; u++) {
      imap.addMail(
        u,
        [
          `From: Lead ${u} <lead${u}@example.test>`,
          "To: team@rsale.test",
          `Subject: Daemon RS591 #${u}`,
          "Date: Wed, 23 Dec 2026 10:00:00 +0700",
          `Message-ID: <daemon-rs591-${u}@example.test>`,
          "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=UTF-8",
          "",
          `Daemon sync body ${u}`,
          "",
        ].join("\r\n"),
      );
    }
    const imapPort = await imap.start();

    const d = new DaemonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir", dataDir,
        "--port", "0",
        "--secret-store", "file",
        "--secrets-dir", join(dataDir, "sec"),
        "--worker-bin", workerBin,
        "--wa-worker-bin", fakeWaBin,
      ],
      {
        stderrPath: join(tmpRoot, "case1-daemon.stderr"),
        env: { RSALE_EMAIL_WORKER_BIN: emailBin },
      },
    );

    try {
      const port = await d.waitForPort();

      const saved = await postRpc(port, "email", "email.save", {
        fromEmail: "team@rsale.test",
        fromName: "RSale Team",
        smtpHost: "127.0.0.1",
        smtpPort: 2525,
        smtpSecurity: "NONE",
        smtpUsername: "team@rsale.test",
        password: "pw-daemon-591",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort,
        imapSecurity: "NONE",
        imapUsername: "team@rsale.test",
      });
      expect(saved.status).toBe(200);
      expect(saved.body.ok).toBe(true);
      const accId = saved.body.result.channelAccountId;

      // Start chunked sync on 80-email mailbox
      const syncStart = await postRpc(port, "email", "email.syncNow", { accountId: accId });
      expect(syncStart.status).toBe(200);
      expect(syncStart.body.ok).toBe(true);
      expect(syncStart.body.result.fetchedMessages).toBeLessThanOrEqual(10);

      // While background chunked sync is actively running, call email.list, accounts.list, and /healthz!
      const emLats: number[] = [];
      const accLats: number[] = [];
      const hzLats: number[] = [];
      let activeObs = 0;

      for (let i = 0; i < 5; i++) {
        await sleep(140);
        if (imap.fetchedUids.length > 0 && imap.fetchedUids.length < totalMails) activeObs++;

        const [rEm, rAcc, rHz] = await Promise.all([
          postRpc(port, "email", "email.list", {}),
          postRpc(port, "daemon", "accounts.list", {}),
          getHealthz(port),
        ]);

        expect(rEm.status).toBe(200);
        expect(rEm.body.ok).toBe(true);
        expect(rEm.body.result.length).toBe(1);

        expect(rAcc.status).toBe(200);
        expect(rAcc.body.ok).toBe(true);
        expect(rAcc.body.result.length).toBe(1);

        expect(rHz.status).toBe(200);
        expect(rHz.body.ok).toBe(true);

        emLats.push(rEm.ms);
        accLats.push(rAcc.ms);
        hzLats.push(rHz.ms);
      }

      const maxEm = Math.max(...emLats);
      const maxAcc = Math.max(...accLats);
      const maxHz = Math.max(...hzLats);
      console.log(
        `RS #591 daemon HTTP during active 80-email sync: activeObs=${activeObs}, email.list max=${maxEm.toFixed(1)}ms, accounts.list max=${maxAcc.toFixed(1)}ms, /healthz max=${maxHz.toFixed(1)}ms`,
      );
      expect(activeObs).toBeGreaterThanOrEqual(3);
      expect(maxEm).toBeLessThan(200);
      expect(maxAcc).toBeLessThan(200);
      expect(maxHz).toBeLessThan(200);

      // Verify full sync finishes and updates last_uid to final UID 280
      const deadline = Date.now() + 10000;
      let finalUid = 0;
      while (Date.now() < deadline) {
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const r = db.query("SELECT last_uid FROM email_accounts WHERE channel_account_id = ?").get(accId) as any;
        db.close();
        finalUid = Number(r?.last_uid ?? 0);
        if (finalUid >= 200 + totalMails) break;
        await sleep(80);
      }
      expect(finalUid).toBe(200 + totalMails);
    } finally {
      await d.shutdown();
      await imap.stop();
    }
  }, 30000);

  test("2. daemon_pool enforces short protective timeout (~8s, not 60s) on stalled email.list while accounts.list & /healthz stay fast", async () => {
    const dataDir = join(tmpRoot, "case2-timeout");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    createBaseDb(dataDir).close();
    writeClients(dataDir);

    const d = new DaemonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir", dataDir,
        "--port", "0",
        "--secret-store", "file",
        "--secrets-dir", join(dataDir, "sec"),
        "--worker-bin", workerBin,
        "--wa-worker-bin", fakeWaBin,
      ],
      {
        stderrPath: join(tmpRoot, "case2-daemon.stderr"),
        env: { RSALE_EMAIL_WORKER_BIN: hungEmailBin },
      },
    );

    try {
      const port = await d.waitForPort();

      // email.list to hung worker must fail in ~8s (strictly <12s, nowhere near 60s!)
      const stalled = await postRpc(port, "email", "email.list", {});
      console.log(`RS #591 hung email.list timed out in ${stalled.ms.toFixed(0)}ms (status=${stalled.status})`);
      expect(stalled.body.ok).toBe(false);
      expect(stalled.ms).toBeGreaterThanOrEqual(7500);
      expect(stalled.ms).toBeLessThan(12000);

      // Immediately after timeout, accounts.list and /healthz must respond <200ms!
      const rAcc = await postRpc(port, "daemon", "accounts.list", {});
      const rHz = await getHealthz(port);
      expect(rAcc.status).toBe(200);
      expect(rAcc.body.ok).toBe(true);
      expect(rAcc.ms).toBeLessThan(200);
      expect(rHz.status).toBe(200);
      expect(rHz.body.ok).toBe(true);
      expect(rHz.ms).toBeLessThan(200);
    } finally {
      await d.shutdown();
    }
  }, 25000);
});
