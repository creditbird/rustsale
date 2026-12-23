/**
 * RS #591: Non-blocking Stateful Chunked IMAP Sync, Incremental Cursor Checkpoint,
 * and `providerAccountKey` in `conversations.directChatAccounts` E2E Regression Suite.
 *
 * Verifies:
 *   1. Large slow mock IMAP mailbox (80 emails, 25ms/FETCH) syncing in background:
 *      concurrent `email.list` & `ping` RPCs ALWAYS respond <100ms while sync is actively running,
 *      and `email.syncNow` on large mailbox returns promptly after 1 batch while ticks finish the rest.
 *   2. Non-blocking chunked HTML v2 backfill (60 legacy emails, 20ms/FETCH):
 *      `email.list` & `ping` respond <100ms during active backfill, all 60 messages upgraded to htmlVersion:2.
 *   3. Crash/kill mid-sync (SIGKILL) -> SQLite `email_accounts.last_uid` already advanced incrementally
 *      (`firstUid <= last_uid < finalUid`); restarted worker resumes strictly from `last_uid + 1`
 *      with ZERO duplicate UID fetches and ZERO duplicate messages in DB.
 *   4. `conversations.directChatAccounts` on `rsale-rul-worker` includes `providerAccountKey`
 *      for all 4 enabled channels (`zalo`, `whatsapp`, `telegram`, `email`).
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const BUILD_CORE_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";
let coreBin = "";

function createBaseDb(dataDir: string): Database {
  const db = new Database(join(dataDir, "rustsale.db"), { create: true });
  const sql = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of sql.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  return db;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

class SlowMockImap {
  server: net.Server;
  port = 0;
  uidValidity = 777591;
  msgs = new Map<number, Buffer>();
  fetchedUids: number[] = [];
  searchCommands: string[] = [];
  fetchDelayMs: number;
  user: string;
  pass: string;
  private sockets = new Set<net.Socket>();

  constructor(user: string, pass: string, fetchDelayMs = 25) {
    this.user = user;
    this.pass = pass;
    this.fetchDelayMs = fetchDelayMs;
    this.server = net.createServer((sock) => this.handleConn(sock));
  }

  addMail(uid: number, raw: string) {
    this.msgs.set(uid, Buffer.from(raw, "utf8"));
  }

  resetStats() {
    this.fetchedUids = [];
    this.searchCommands = [];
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
    write("* OK Mock IMAP591 Ready\r\n");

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
        this.searchCommands.push(rest);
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
        if (this.fetchDelayMs > 0) {
          await sleep(this.fetchDelayMs);
        }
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

class NdjsonClient {
  proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, (msg: any) => void>();
  events: any[] = [];
  stderr = "";
  private closed = false;

  constructor(bin: string, args: string[], env: Record<string, string> = {}, cwd?: string) {
    this.proc = Bun.spawn([bin, ...args], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.pumpStdout();
    this.pumpStderr();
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
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            const obj = JSON.parse(line);
            if (obj.event) {
              this.events.push(obj);
            } else if (typeof obj.id === "number" && this.pending.has(obj.id)) {
              const fn = this.pending.get(obj.id)!;
              this.pending.delete(obj.id);
              fn(obj);
            }
          }
          nl = buf.indexOf("\n");
        }
      }
    } catch {}
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.stderr += dec.decode(value, { stream: true });
      }
    } catch {}
  }

  call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`RPC ${op} timed out after ${timeoutMs}ms (stderr=${this.stderr})`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(t);
        res(msg);
      });
      const stdin = this.proc.stdin as any;
      stdin.write(JSON.stringify({ id, op, args }) + "\n");
      stdin.flush?.();
    });
  }

  async stop() {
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

  async killHard() {
    this.closed = true;
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }
}

function makeRawEmail(uid: number, opts?: { html?: boolean; tag?: string }): string {
  const tag = opts?.tag ?? "sync";
  if (opts?.html) {
    const html = `<html><body><h1>Backfill #${uid}</h1><p>Content for ${tag}-${uid}</p></body></html>`;
    return [
      `From: Sender ${uid} <sender${uid}@example.test>`,
      "To: inbox@rsale.test",
      `Subject: RS591 HTML ${tag} #${uid}`,
      "Date: Wed, 23 Dec 2026 10:00:00 +0700",
      `Message-ID: <rs591-${tag}-${uid}@example.test>`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "",
      html,
      "",
    ].join("\r\n");
  }
  return [
    `From: Customer ${uid} <cust${uid}@example.test>`,
    "To: inbox@rsale.test",
    `Subject: RS591 Msg #${uid}`,
    "Date: Wed, 23 Dec 2026 10:00:00 +0700",
    `Message-ID: <rs591-${tag}-${uid}@example.test>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    `Hello from message UID ${uid}`,
    "",
  ].join("\r\n");
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs591-email-"));
  const outEmail = join(tmpRoot, "bin-email");
  const outCore = join(tmpRoot, "bin-core");
  mkdirSync(outEmail, { recursive: true });
  mkdirSync(outCore, { recursive: true });

  const b1 = Bun.spawnSync(["bash", BUILD_EMAIL_SCRIPT, outEmail], { stdout: "pipe", stderr: "pipe" });
  if (b1.exitCode !== 0) throw new Error(`build-rul-email-worker failed: ${b1.stderr.toString()}`);
  emailBin = b1.stdout.toString().trim();

  const b2 = Bun.spawnSync(["bash", BUILD_CORE_SCRIPT, outCore], { stdout: "pipe", stderr: "pipe" });
  if (b2.exitCode !== 0) throw new Error(`build-rul-worker failed: ${b2.stderr.toString()}`);
  coreBin = b2.stdout.toString().trim();
}, 120000);

afterAll(() => {
  if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #591: Non-blocking Chunked IMAP Sync, Cursor Checkpoint & directChatAccounts", () => {
  test("1. Non-blocking chunked incremental sync & HTML v2 backfill keep email.list & ping <100ms while syncing 80 slow emails", async () => {
    const dataDir = join(tmpRoot, "case1-nonblock");
    mkdirSync(dataDir, { recursive: true });
    createBaseDb(dataDir).close();

    const imap = new SlowMockImap("inbox@rsale.test", "pw-591", 25);
    const totalMails = 80;
    for (let u = 101; u <= 100 + totalMails; u++) {
      imap.addMail(u, makeRawEmail(u, { html: true, tag: "inc" }));
    }
    const imapPort = await imap.start();

    const worker = new NdjsonClient(emailBin, ["--data-dir", dataDir, "--secret-store", "file", "--stdio"]);
    try {
      const saved = await worker.call("email.save", {
        fromEmail: "inbox@rsale.test",
        fromName: "RSale Inbox",
        smtpHost: "127.0.0.1",
        smtpPort: 2525,
        smtpSecurity: "NONE",
        smtpUsername: "inbox@rsale.test",
        password: "pw-591",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort,
        imapSecurity: "NONE",
        imapUsername: "inbox@rsale.test",
      });
      expect(saved.err).toBeUndefined();
      const accId = saved.ok.channelAccountId;

      // Kick off sync via email.syncNow — must return promptly (1 chunk of 8 emails, NOT all 80!)
      const tSync0 = performance.now();
      const syncRes = await worker.call("email.syncNow", { accountId: accId });
      const syncElapsed = performance.now() - tSync0;
      expect(syncRes.err).toBeUndefined();
      expect(syncRes.ok.syncedAccounts).toBe(1);
      expect(syncRes.ok.fetchedMessages).toBeGreaterThanOrEqual(1);
      expect(syncRes.ok.fetchedMessages).toBeLessThanOrEqual(10);
      expect(syncElapsed).toBeLessThan(800);

      // Now background ticks are syncing the remaining ~72 emails (72 * 25ms = ~1.8s).
      // Fire 6 rounds of email.list + ping WHILE IMAP FETCH is actively in progress!
      const listLatencies: number[] = [];
      const pingLatencies: number[] = [];
      let midSyncObservations = 0;

      for (let r = 0; r < 6; r++) {
        await sleep(120);
        const fetchedBefore = imap.fetchedUids.length;
        if (fetchedBefore > 0 && fetchedBefore < totalMails) midSyncObservations++;

        const t0 = performance.now();
        const lres = await worker.call("email.list", {});
        const dtList = performance.now() - t0;
        expect(lres.err).toBeUndefined();
        expect(Array.isArray(lres.ok)).toBe(true);
        expect(lres.ok.length).toBe(1);
        listLatencies.push(dtList);

        const t1 = performance.now();
        const pres = await worker.call("ping", {});
        const dtPing = performance.now() - t1;
        expect(pres.ok?.pong).toBe(true);
        pingLatencies.push(dtPing);
      }

      const maxList = Math.max(...listLatencies);
      const maxPing = Math.max(...pingLatencies);
      console.log(
        `RS #591 worker RPC during active 80-email sync: midSyncObs=${midSyncObservations}, email.list max=${maxList.toFixed(1)}ms, ping max=${maxPing.toFixed(1)}ms, syncNow=${syncElapsed.toFixed(1)}ms`,
      );
      expect(midSyncObservations).toBeGreaterThanOrEqual(3);
      expect(maxList).toBeLessThan(100);
      expect(maxPing).toBeLessThan(100);

      // Wait for background chunked sync to finish all 80 emails cleanly
      const deadline = Date.now() + 10000;
      let finalLastUid = 0;
      while (Date.now() < deadline) {
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const row = db.query("SELECT last_uid FROM email_accounts WHERE channel_account_id = ?").get(accId) as any;
        db.close();
        finalLastUid = row?.last_uid ?? 0;
        if (finalLastUid >= 100 + totalMails) break;
        await sleep(80);
      }
      expect(finalLastUid).toBe(100 + totalMails);

      const dbCheck = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const msgCount = (dbCheck.query("SELECT COUNT(*) AS c FROM messages").get() as any).c;
      dbCheck.close();
      expect(msgCount).toBe(totalMails);

      // Now downgrade 60 messages to legacy v1 (no htmlVersion:2) and run chunked HTML v2 backfill!
      const dbRw = new Database(join(dataDir, "rustsale.db"));
      dbRw.run(
        `UPDATE messages SET content_json = '{"subject":"legacy","from":"a@b.test","to":"inbox@rsale.test"}' WHERE id IN (SELECT id FROM messages ORDER BY id DESC LIMIT 60)`,
      );
      dbRw.run(`DELETE FROM app_metadata WHERE key = ?`, [`email.html_v2_backfilled.${accId}`]);
      dbRw.close();

      imap.fetchDelayMs = 20;
      imap.resetStats();

      const tBf0 = performance.now();
      const bfRes = await worker.call("email.syncNow", { accountId: accId, backfillHtml: true, backfillLimit: 60 });
      const bfElapsed = performance.now() - tBf0;
      expect(bfRes.err).toBeUndefined();
      expect(bfRes.ok.backfilledMessages).toBeGreaterThanOrEqual(1);
      expect(bfRes.ok.backfilledMessages).toBeLessThanOrEqual(10);
      expect(bfElapsed).toBeLessThan(800);

      // Verify RPC latency stays <100ms during active HTML v2 backfill ticks
      const bfListLats: number[] = [];
      let bfMidObs = 0;
      for (let r = 0; r < 4; r++) {
        await sleep(100);
        if (imap.fetchedUids.length > 0 && imap.fetchedUids.length < 60) bfMidObs++;
        const t0 = performance.now();
        const lres = await worker.call("email.list", {});
        bfListLats.push(performance.now() - t0);
        expect(lres.err).toBeUndefined();
      }
      const maxBfList = Math.max(...bfListLats);
      console.log(
        `RS #591 worker RPC during active 60-email HTML v2 backfill: midObs=${bfMidObs}, email.list max=${maxBfList.toFixed(1)}ms`,
      );
      expect(bfMidObs).toBeGreaterThanOrEqual(2);
      expect(maxBfList).toBeLessThan(100);

      // Wait for background backfill ticks to complete all 60 upgrades & set marker
      const bfDeadline = Date.now() + 10000;
      let upgradedAll = false;
      while (Date.now() < bfDeadline) {
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const rem = (
          db.query(`SELECT COUNT(*) AS c FROM messages WHERE content_json NOT LIKE '%"htmlVersion":2%'`).get() as any
        ).c;
        const marker = db.query(`SELECT value FROM app_metadata WHERE key = ?`).get(`email.html_v2_backfilled.${accId}`) as any;
        db.close();
        if (rem === 0 && marker?.value === "1") {
          upgradedAll = true;
          break;
        }
        await sleep(80);
      }
      expect(upgradedAll).toBe(true);
    } finally {
      await worker.stop();
      await imap.stop();
    }
  }, 30000);

  test("2. Mid-sync SIGKILL preserves per-batch last_uid checkpoint and restart resumes strictly from last_uid + 1 without duplicate fetches", async () => {
    const dataDir = join(tmpRoot, "case2-checkpoint");
    mkdirSync(dataDir, { recursive: true });
    createBaseDb(dataDir).close();

    const imap = new SlowMockImap("resume@rsale.test", "pw-resume", 25);
    const firstUid = 5001;
    const totalMails = 80;
    const finalUid = firstUid + totalMails - 1; // 5080
    for (let u = firstUid; u <= finalUid; u++) {
      imap.addMail(u, makeRawEmail(u, { tag: "ckpt" }));
    }
    const imapPort = await imap.start();

    // Worker #1: save account, let chunked sync progress past >=2 batches (>=16 UIDs), then SIGKILL mid-sync!
    const w1 = new NdjsonClient(emailBin, ["--data-dir", dataDir, "--secret-store", "file", "--stdio"]);
    let accId = 0;
    try {
      const saved = await w1.call("email.save", {
        fromEmail: "resume@rsale.test",
        fromName: "Resume Test",
        smtpHost: "127.0.0.1",
        smtpPort: 2525,
        smtpSecurity: "NONE",
        smtpUsername: "resume@rsale.test",
        password: "pw-resume",
        imapEnabled: true,
        imapHost: "127.0.0.1",
        imapPort,
        imapSecurity: "NONE",
        imapUsername: "resume@rsale.test",
      });
      expect(saved.err).toBeUndefined();
      accId = saved.ok.channelAccountId;

      // Trigger first batch and let background ticks run until DB last_uid advances past 2 batches
      await w1.call("email.syncNow", { accountId: accId });
      const waitMid = Date.now() + 6000;
      let midUid = 0;
      while (Date.now() < waitMid) {
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const r = db.query("SELECT last_uid FROM email_accounts WHERE channel_account_id = ?").get(accId) as any;
        db.close();
        midUid = r?.last_uid ?? 0;
        if (midUid >= firstUid + 15 && midUid < finalUid - 10) break;
        await sleep(40);
      }
      expect(midUid).toBeGreaterThanOrEqual(firstUid + 15);
      expect(midUid).toBeLessThan(finalUid);

      // Abrupt SIGKILL mid-sync!
      await w1.killHard();
    } catch (e) {
      await w1.killHard();
      throw e;
    }

    // Read checkpointed cursor from SQLite right after SIGKILL
    const dbMid = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const rowMid = dbMid
      .query("SELECT last_uidvalidity, last_uid FROM email_accounts WHERE channel_account_id = ?")
      .get(accId) as any;
    dbMid.close();

    const checkpointUid = Number(rowMid.last_uid);
    expect(Number(rowMid.last_uidvalidity)).toBe(imap.uidValidity);
    expect(checkpointUid).toBeGreaterThan(firstUid);
    expect(checkpointUid).toBeLessThan(finalUid);
    console.log(`RS #591 mid-sync SIGKILL checkpoint: last_uid=${checkpointUid} (range ${firstUid}..${finalUid})`);

    // Reset mock IMAP fetch counters and spawn Worker #2 on the same dataDir
    imap.resetStats();
    imap.fetchDelayMs = 5;
    const w2 = new NdjsonClient(emailBin, ["--data-dir", dataDir, "--secret-store", "file", "--stdio"]);
    try {
      // Wait for Worker #2's background sync to resume and finish up to finalUid
      const deadline = Date.now() + 10000;
      let finalDbUid = 0;
      while (Date.now() < deadline) {
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const r = db.query("SELECT last_uid FROM email_accounts WHERE channel_account_id = ?").get(accId) as any;
        db.close();
        finalDbUid = Number(r?.last_uid ?? 0);
        if (finalDbUid >= finalUid) break;
        await sleep(50);
      }
      expect(finalDbUid).toBe(finalUid);

      // Assert Worker #2 resumed strictly from checkpointUid + 1 with ZERO re-fetches of <= checkpointUid!
      expect(imap.fetchedUids.length).toBeGreaterThan(0);
      const minResumedUid = Math.min(...imap.fetchedUids);
      expect(minResumedUid).toBe(checkpointUid + 1);
      const reFetched = imap.fetchedUids.filter((u) => u <= checkpointUid);
      expect(reFetched).toEqual([]);
      expect(imap.searchCommands.some((c) => c.includes(`UID ${checkpointUid + 1}:*`))).toBe(true);

      // Verify exact total message count in DB (0 duplicates, 0 lost messages)
      const dbEnd = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const msgCnt = (dbEnd.query("SELECT COUNT(*) AS c FROM messages").get() as any).c;
      dbEnd.close();
      expect(msgCnt).toBe(totalMails);
    } finally {
      await w2.stop();
      await imap.stop();
    }
  }, 30000);

  test("3. conversations.directChatAccounts on rsale-rul-worker returns providerAccountKey for zalo, whatsapp, telegram, and email", async () => {
    const dataDir = join(tmpRoot, "case3-direct-chat-accounts");
    mkdirSync(dataDir, { recursive: true });

    const worker = new NdjsonClient(coreBin, [], {}, dataDir);
    try {
      const opened = await worker.call("db.open", { path: "rustsale.db", mode: "rw" });
      expect(opened.err).toBeUndefined();
      const h = opened.ok.h;

      // Seed enabled accounts for all 4 supported channels + 1 disabled account
      const db = new Database(join(dataDir, "rustsale.db"));
      db.run("PRAGMA ignore_check_constraints = ON");
      const now = "2026-12-23T10:00:00.000Z";
      const rows = [
        ["zalo", "zalo-uid-1001", "Zalo Sales", "connected", 1],
        ["whatsapp", "84901234567@s.whatsapp.net", "WA Support", "connected", 1],
        ["telegram", "tg-user-8899", "Telegram Ops", "connected", 1],
        ["email", "sales@creditbird.test", "Sales Email", "connected", 1],
        ["email", "disabled@creditbird.test", "Disabled Email", "disconnected", 0],
      ] as const;
      for (const [ch, pkey, dname, status, en] of rows) {
        db.run(
          `INSERT INTO channel_accounts (channel, provider_account_key, display_name, connection_status, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [ch, pkey, dname, status, en, now, now],
        );
      }
      db.close();

      const res = await worker.call("conversations.directChatAccounts", { h });
      expect(res.err).toBeUndefined();
      expect(Array.isArray(res.ok)).toBe(true);
      expect(res.ok.length).toBe(4);

      const byChannel = new Map<string, any>(res.ok.map((a: any) => [a.channel, a]));
      expect(byChannel.get("zalo")).toMatchObject({
        channel: "zalo",
        displayName: "Zalo Sales",
        connectionStatus: "connected",
        providerAccountKey: "zalo-uid-1001",
      });
      expect(byChannel.get("whatsapp")).toMatchObject({
        channel: "whatsapp",
        displayName: "WA Support",
        connectionStatus: "connected",
        providerAccountKey: "84901234567@s.whatsapp.net",
      });
      expect(byChannel.get("telegram")).toMatchObject({
        channel: "telegram",
        displayName: "Telegram Ops",
        connectionStatus: "connected",
        providerAccountKey: "tg-user-8899",
      });
      expect(byChannel.get("email")).toMatchObject({
        channel: "email",
        displayName: "Sales Email",
        connectionStatus: "connected",
        providerAccountKey: "sales@creditbird.test",
      });
    } finally {
      await worker.stop();
    }
  }, 15000);
});
