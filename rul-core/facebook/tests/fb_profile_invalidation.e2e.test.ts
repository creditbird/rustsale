/**
 * RS-V4 #437 (Track 2): Real 2-End Facebook Messenger Profile Enrichment & Invalidation E2E
 *
 * Compiles and executes BOTH real pure-Rul binaries on isolated temporary SQLite DBs:
 *   1. `rsale-fb-poller --data-dir <tmp> --secret-store env --once` against a local mock Graph API.
 *   2. `rsale-rul-worker` over real NDJSON stdio RPC (`db.open`, `conversations.inboxTop`).
 *
 * Verifies:
 *   - Ca 1: 1:1 Messenger conversation with `display_name = NULL` or `'Facebook User ...'` and
 *     `avatar_url = NULL` -> `inboxTop` initially returns `Unknown (<psid>)` / `'Facebook User ...'`
 *     with `avatarUrl: null` -> poller enriches `{name, profile_pic}`, syncs `channel_conversations.title`,
 *     emits `conversation-invalidated` (`reason: "profile"`, `conversationId: <id>`) BEFORE `{"ok":...}`,
 *     and `inboxTop` immediately returns `title: name` + `avatarUrl`.
 *   - Ca 2: Identity already has valid `avatar_url` but missing/fallback `display_name` -> `AV_PICK`
 *     selects it, requests `?fields=name,profile_pic`, updates `display_name` (and direct conversation
 *     fallback `title`) even when Graph omits `profile_pic` / returns blank / unchanged `profile_pic`,
 *     preserves existing `avatar_url`, never records `empty_profile_pic`, emits `conversation-invalidated`
 *     (`reason: "profile"`, with `conversationId: 0` fallback for orphan identities).
 *   - Ca 3: HTTP error / empty body / invalid JSON / SSRF or unsafe scheme URL / no actual field change
 *     -> strictly 0 `conversation-invalidated` lines, negative-cache backoff preserved, zero DB corruption.
 *
 * Zero Rust. Never touches `~/.local/share/` production DBs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_POLLER_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-fb-poller.sh");
const BUILD_WORKER_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

type Json = Record<string, any>;

function sealPageToken(
  masterKey: Buffer,
  channelAccountId: number,
  pageId: string,
  plainToken: string,
): string {
  const nonce = randomBytes(12);
  const aadId = Buffer.alloc(8);
  aadId.writeBigInt64LE(BigInt(channelAccountId), 0);
  const aad = Buffer.concat([aadId, Buffer.from(pageId, "utf8")]);
  const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plainToken, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]).toString("base64");
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "DBUS_SESSION_BUS_ADDRESS") continue;
    if (k.startsWith("RUSTSALE_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function parsePollerLines(stdout: string): { events: Json[]; ok: Json | null; rawLines: string[] } {
  const rawLines = stdout
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const events: Json[] = [];
  let ok: Json | null = null;
  for (const line of rawLines) {
    const parsed = JSON.parse(line);
    if (parsed.event !== undefined) events.push(parsed);
    if (parsed.ok !== undefined) ok = parsed.ok;
  }
  return { events, ok, rawLines };
}

class RulWorkerClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buf = "";
  private nextId = 1;

  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], {
      cwd,
      env: cleanEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("rsale-rul-worker closed stdout unexpectedly");
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  async call(op: string, args: Json = {}): Promise<any> {
    const id = this.nextId++;
    const stdin = this.proc.stdin as any;
    stdin.write(`${JSON.stringify({ id, op, args })}\n`);
    stdin.flush?.();
    const parsed = JSON.parse(await this.readLine());
    expect(parsed.id).toBe(id);
    if (parsed.err !== undefined) {
      throw new Error(`worker op ${op} failed: ${JSON.stringify(parsed.err)}`);
    }
    return parsed.ok;
  }

  async close(): Promise<void> {
    try { (this.proc.stdin as any).end(); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
    await this.proc.exited;
  }
}

let tmpRoot = "";
let pollerBin = "";
let workerBin = "";

async function runPoller(
  args: string[],
  env: Record<string, string> = cleanEnv(),
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([pollerBin, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function seedDirectConversation(
  db: Database,
  opts: {
    accountId: number;
    psid: string;
    displayName: string | null;
    avatarUrl: string | null;
    threadId: string;
    convTitle: string | null;
    msgText: string;
    msgTs: string;
  },
): { identityId: number; conversationId: number } {
  const insIdent = db
    .query(
      `INSERT INTO channel_identities
         (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
       VALUES ('messenger', ?, 'facebook_psid', ?, ?, ?, ?, ?)`,
    )
    .run(opts.accountId, opts.psid, opts.displayName, opts.avatarUrl, opts.msgTs, opts.msgTs);
  const identityId = Number(insIdent.lastInsertRowid);

  const insConv = db
    .query(
      `INSERT INTO channel_conversations
         (channel_account_id, external_thread_id, kind, title, status, last_message_at, last_synced_at, created_at, updated_at)
       VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?, ?)`,
    )
    .run(opts.accountId, opts.threadId, opts.convTitle, opts.msgTs, opts.msgTs, opts.msgTs, opts.msgTs);
  const conversationId = Number(insConv.lastInsertRowid);

  db.query(
    `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
     VALUES (?, ?, 'member', ?)`,
  ).run(conversationId, identityId, opts.msgTs);

  db.query(
    `INSERT INTO messages
       (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
     VALUES (?, ?, 'inbound', ?, 'text', ?, '{}', ?, ?, 'received')`,
  ).run(conversationId, identityId, `m_${opts.threadId}`, opts.msgText, opts.msgTs, opts.msgTs);

  return { identityId, conversationId };
}

describe("RS #437: FB Messenger profile enrichment + conversation-invalidated 2-End E2E", () => {
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-fb-prof-inv-"));

    const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
    if (prePoller && existsSync(prePoller)) {
      pollerBin = prePoller;
    } else {
      const pollerBuild = Bun.spawnSync(["bash", BUILD_POLLER_SCRIPT, join(tmpRoot, "bin-poller")], {
        cwd: REPO_ROOT,
        env: cleanEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (pollerBuild.exitCode !== 0) {
        throw new Error(`build-rul-fb-poller.sh failed:\n${pollerBuild.stderr.toString()}`);
      }
      pollerBin = pollerBuild.stdout.toString().trim().split("\n").pop()!.trim();
    }
    expect(existsSync(pollerBin)).toBe(true);

    const preWorker = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
    if (preWorker && existsSync(preWorker)) {
      workerBin = preWorker;
    } else {
      const workerBuild = Bun.spawnSync(["bash", BUILD_WORKER_SCRIPT, join(tmpRoot, "bin-worker")], {
        cwd: REPO_ROOT,
        env: cleanEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (workerBuild.exitCode !== 0) {
        throw new Error(`build-rul-worker.sh failed:\n${workerBuild.stderr.toString()}`);
      }
      workerBin = workerBuild.stdout.toString().trim().split("\n").pop()!.trim();
    }
    expect(existsSync(workerBin)).toBe(true);
  });

  afterAll(() => {
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Ca 1: NULL / 'Facebook User ...' display_name + NULL avatar -> inboxTop Unknown -> enrich -> conversation-invalidated before ok -> inboxTop shows real name + avatarUrl", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RS437_CA1_TOKEN";
    const pageId = "page_437_ca1";
    const dataDir = join(tmpRoot, "ca1");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const seedTs = "2026-12-18T02:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (4371, 'messenger', ?, 'Shop Ca1', 1, 'connected', ?, ?)`,
    ).run(pageId, seedTs, seedTs);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4371, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4371, pageId, pageToken), seedTs, seedTs);

    const c1 = seedDirectConversation(db, {
      accountId: 4371,
      psid: "550043701",
      displayName: null,
      avatarUrl: null,
      threadId: "t_ca1_null",
      convTitle: null,
      msgText: "Em hoi san pham moi",
      msgTs: "2026-12-18T02:10:00Z",
    });
    const c2 = seedDirectConversation(db, {
      accountId: 4371,
      psid: "550043702",
      displayName: "Facebook User 550043702",
      avatarUrl: null,
      threadId: "t_ca1_fallback",
      convTitle: "Facebook User 550043702",
      msgText: "Shop tu van giup em",
      msgTs: "2026-12-18T02:05:00Z",
    });

    // 1. Verify initial rsale-rul-worker inboxTop shows fallback titles & null avatarUrl
    const before = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
    expect(before.total).toBe(2);
    expect(before.items[0].title).toBe("Unknown (550043701)");
    expect(before.items[0].avatarUrl).toBeNull();
    expect(before.items[1].title).toBe("Facebook User 550043702");
    expect(before.items[1].avatarUrl).toBeNull();

    const profileReqs: Array<{ path: string; query: string }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        profileReqs.push({ path: url.pathname, query: url.search });
        if (url.pathname === "/v26.0/550043701") {
          return Response.json({
            id: "550043701",
            name: "Nguyen Minh Tu",
            profile_pic: "https://cdn.example.test/avatars/tu.jpg",
          });
        }
        if (url.pathname === "/v26.0/550043702") {
          return Response.json({
            id: "550043702",
            name: "Le Thi Mai",
            profile_pic: "https://cdn.example.test/avatars/mai.jpg",
          });
        }
        return Response.json({ data: [] });
      },
    });

    const pollerArgs = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const pollerEnv = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });

    try {
      // 2. Run real rsale-fb-poller --once
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      expect(r1.stderr).not.toContain(pageToken);

      expect(profileReqs).toEqual([
        { path: "/v26.0/550043701", query: "?fields=name,profile_pic" },
        { path: "/v26.0/550043702", query: "?fields=name,profile_pic" },
      ]);

      // Verify NDJSON order: 2 conversation-invalidated lines STRICTLY BEFORE final {"ok":...}
      const p1 = parsePollerLines(r1.stdout);
      expect(p1.rawLines).toHaveLength(3);
      expect(JSON.parse(p1.rawLines[0]!)).toEqual({
        event: "conversation-invalidated",
        data: {
          conversationId: c1.conversationId,
          leadId: null,
          channel: "messenger",
          reason: "profile",
          messageId: null,
        },
      });
      expect(JSON.parse(p1.rawLines[1]!)).toEqual({
        event: "conversation-invalidated",
        data: {
          conversationId: c2.conversationId,
          leadId: null,
          channel: "messenger",
          reason: "profile",
          messageId: null,
        },
      });
      expect(JSON.parse(p1.rawLines[2]!).ok).toBeDefined();

      // Verify channel_conversations.title synced cleanly in DB
      const title1 = (db.query(`SELECT title FROM channel_conversations WHERE id = ?`).get(c1.conversationId) as any).title;
      const title2 = (db.query(`SELECT title FROM channel_conversations WHERE id = ?`).get(c2.conversationId) as any).title;
      expect(title1).toBe("Nguyen Minh Tu");
      expect(title2).toBe("Le Thi Mai");

      // 3. Verify real rsale-rul-worker inboxTop now returns real names + avatarUrls!
      const after = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
      expect(after.total).toBe(2);
      expect(after.items[0].title).toBe("Nguyen Minh Tu");
      expect(after.items[0].avatarUrl).toBe("https://cdn.example.test/avatars/tu.jpg");
      expect(after.items[1].title).toBe("Le Thi Mai");
      expect(after.items[1].avatarUrl).toBe("https://cdn.example.test/avatars/mai.jpg");

      // 4. Tick 2: already enriched -> 0 Graph profile calls, 0 invalidation lines
      profileReqs.length = 0;
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      expect(profileReqs).toEqual([]);
      const p2 = parsePollerLines(r2.stdout);
      expect(p2.events).toEqual([]);
      expect(p2.rawLines).toHaveLength(1);
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });

  test("Ca 2: Identity already has valid avatar_url but missing/fallback display_name -> enriches name, preserves avatar_url, syncs fallback title only, emits conversation-invalidated (with 0 fallback for orphan)", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RS437_CA2_TOKEN";
    const pageId = "page_437_ca2";
    const dataDir = join(tmpRoot, "ca2");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const seedTs = "2026-12-18T02:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (4372, 'messenger', ?, 'Shop Ca2', 1, 'connected', ?, ?)`,
    ).run(pageId, seedTs, seedTs);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4372, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4372, pageId, pageToken), seedTs, seedTs);

    // A: has avatar, display_name=NULL, conv title=NULL; Graph returns ONLY {name} (no profile_pic)
    const cA = seedDirectConversation(db, {
      accountId: 4372,
      psid: "550043711",
      displayName: null,
      avatarUrl: "https://cdn.example.test/existing_a.jpg",
      threadId: "t_ca2_a",
      convTitle: null,
      msgText: "Tin nhan A",
      msgTs: "2026-12-18T02:30:00Z",
    });
    // B: has avatar, display_name='Facebook User ...', conv title='Facebook User ...'; Graph returns {name, profile_pic: "   "}
    const cB = seedDirectConversation(db, {
      accountId: 4372,
      psid: "550043712",
      displayName: "Facebook User 550043712",
      avatarUrl: "https://cdn.example.test/existing_b.jpg",
      threadId: "t_ca2_b",
      convTitle: "Facebook User 550043712",
      msgText: "Tin nhan B",
      msgTs: "2026-12-18T02:20:00Z",
    });
    // C: has avatar, display_name='', conv title='Custom VIP Thread' (must be preserved!); Graph returns {name, same profile_pic}
    const cC = seedDirectConversation(db, {
      accountId: 4372,
      psid: "550043713",
      displayName: "",
      avatarUrl: "https://cdn.example.test/existing_c.jpg",
      threadId: "t_ca2_c",
      convTitle: "Custom VIP Thread",
      msgText: "Tin nhan C",
      msgTs: "2026-12-18T02:10:00Z",
    });
    // D: orphan identity (no direct conversation) with avatar_url & display_name=NULL -> must emit conversationId: 0
    db.query(
      `INSERT INTO channel_identities
         (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
       VALUES ('messenger', 4372, 'facebook_psid', '550043714', NULL, 'https://cdn.example.test/existing_orphan.jpg', ?, ?)`,
    ).run(seedTs, seedTs);

    const before = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
    expect(before.total).toBe(3);
    expect(before.items[0].title).toBe("Unknown (550043711)");
    expect(before.items[0].avatarUrl).toBe("https://cdn.example.test/existing_a.jpg");
    expect(before.items[1].title).toBe("Facebook User 550043712");
    expect(before.items[1].avatarUrl).toBe("https://cdn.example.test/existing_b.jpg");

    const profileReqs: Array<{ path: string; query: string }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        profileReqs.push({ path: url.pathname, query: url.search });
        switch (url.pathname) {
          case "/v26.0/550043711":
            return Response.json({ id: "550043711", name: "  Tran Quoc Bao  " });
          case "/v26.0/550043712":
            return Response.json({ id: "550043712", name: "Pham Thu Ha", profile_pic: "   " });
          case "/v26.0/550043713":
            return Response.json({
              id: "550043713",
              name: "Vo Thanh Dat",
              profile_pic: "https://cdn.example.test/existing_c.jpg",
            });
          case "/v26.0/550043714":
            return Response.json({ id: "550043714", name: "Orphan Enriched" });
          default:
            return Response.json({ data: [] });
        }
      },
    });

    const pollerArgs = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const pollerEnv = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });

    try {
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);

      expect(profileReqs).toEqual([
        { path: "/v26.0/550043711", query: "?fields=name,profile_pic" },
        { path: "/v26.0/550043712", query: "?fields=name,profile_pic" },
        { path: "/v26.0/550043713", query: "?fields=name,profile_pic" },
        { path: "/v26.0/550043714", query: "?fields=name,profile_pic" },
      ]);

      const p1 = parsePollerLines(r1.stdout);
      expect(p1.rawLines).toHaveLength(5);
      expect(JSON.parse(p1.rawLines[4]!).ok).toBeDefined();
      expect(p1.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: cA.conversationId, leadId: null, channel: "messenger", reason: "profile", messageId: null },
        },
        {
          event: "conversation-invalidated",
          data: { conversationId: cB.conversationId, leadId: null, channel: "messenger", reason: "profile", messageId: null },
        },
        {
          event: "conversation-invalidated",
          data: { conversationId: cC.conversationId, leadId: null, channel: "messenger", reason: "profile", messageId: null },
        },
        {
          event: "conversation-invalidated",
          data: { conversationId: 0, leadId: null, channel: "messenger", reason: "profile", messageId: null },
        },
      ]);

      // Verify ALL 4 identities kept original avatar_url, updated display_name, and have NULL error (NOT empty_profile_pic!)
      const rows = db
        .query(
          `SELECT external_id, display_name, avatar_url, profile_sync_error, profile_sync_attempts, next_profile_retry_at
           FROM channel_identities WHERE channel_account_id = 4372 ORDER BY id ASC`,
        )
        .all() as any[];
      expect(rows).toEqual([
        {
          external_id: "550043711",
          display_name: "Tran Quoc Bao",
          avatar_url: "https://cdn.example.test/existing_a.jpg",
          profile_sync_error: null,
          profile_sync_attempts: 0,
          next_profile_retry_at: null,
        },
        {
          external_id: "550043712",
          display_name: "Pham Thu Ha",
          avatar_url: "https://cdn.example.test/existing_b.jpg",
          profile_sync_error: null,
          profile_sync_attempts: 0,
          next_profile_retry_at: null,
        },
        {
          external_id: "550043713",
          display_name: "Vo Thanh Dat",
          avatar_url: "https://cdn.example.test/existing_c.jpg",
          profile_sync_error: null,
          profile_sync_attempts: 0,
          next_profile_retry_at: null,
        },
        {
          external_id: "550043714",
          display_name: "Orphan Enriched",
          avatar_url: "https://cdn.example.test/existing_orphan.jpg",
          profile_sync_error: null,
          profile_sync_attempts: 0,
          next_profile_retry_at: null,
        },
      ]);

      // Verify channel_conversations.title: fallback titles updated, custom non-fallback title preserved
      const titleOf = (cid: number) =>
        (db.query(`SELECT title FROM channel_conversations WHERE id = ?`).get(cid) as any).title;
      expect(titleOf(cA.conversationId)).toBe("Tran Quoc Bao");
      expect(titleOf(cB.conversationId)).toBe("Pham Thu Ha");
      expect(titleOf(cC.conversationId)).toBe("Custom VIP Thread");

      // Verify real rsale-rul-worker inboxTop reflects enriched display names + preserved avatars
      const after = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
      expect(after.items.map((it: any) => ({ title: it.title, avatarUrl: it.avatarUrl }))).toEqual([
        { title: "Tran Quoc Bao", avatarUrl: "https://cdn.example.test/existing_a.jpg" },
        { title: "Pham Thu Ha", avatarUrl: "https://cdn.example.test/existing_b.jpg" },
        { title: "Vo Thanh Dat", avatarUrl: "https://cdn.example.test/existing_c.jpg" },
      ]);

      // Tick 2: 0 Graph calls & 0 events
      profileReqs.length = 0;
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      expect(profileReqs).toEqual([]);
      expect(parsePollerLines(r2.stdout).events).toEqual([]);
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });

  test("Ca 3: HTTP errors, empty body, invalid JSON, SSRF/unsafe URLs, and no-op responses emit strictly 0 conversation-invalidated lines", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RS437_CA3_TOKEN";
    const pageId = "page_437_ca3";
    const dataDir = join(tmpRoot, "ca3");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const seedTs = "2026-12-18T02:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (4373, 'messenger', ?, 'Shop Ca3', 1, 'connected', ?, ?)`,
    ).run(pageId, seedTs, seedTs);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4373, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4373, pageId, pageToken), seedTs, seedTs);

    const negCases = [
      { psid: "550043721", dn: null, av: null, tid: "t_ca3_1" },
      { psid: "550043722", dn: null, av: null, tid: "t_ca3_2" },
      { psid: "550043723", dn: null, av: null, tid: "t_ca3_3" },
      { psid: "550043724", dn: null, av: null, tid: "t_ca3_4" },
      { psid: "550043725", dn: null, av: null, tid: "t_ca3_5" },
      { psid: "550043726", dn: null, av: null, tid: "t_ca3_6" },
      { psid: "550043727", dn: null, av: "https://cdn.example.test/same.jpg", tid: "t_ca3_7" },
      { psid: "550043728", dn: "Facebook User 550043728", av: "https://cdn.example.test/same2.jpg", tid: "t_ca3_8" },
    ];
    for (let i = 0; i < negCases.length; i++) {
      const c = negCases[i]!;
      seedDirectConversation(db, {
        accountId: 4373,
        psid: c.psid,
        displayName: c.dn,
        avatarUrl: c.av,
        threadId: c.tid,
        convTitle: c.dn,
        msgText: `Neg ${i + 1}`,
        msgTs: `2026-12-18T02:0${i}:00Z`,
      });
    }

    const hitPsids: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        hitPsids.push(url.pathname);
        switch (url.pathname) {
          case "/v26.0/550043721":
            return new Response("Internal Server Error", { status: 500 });
          case "/v26.0/550043722":
            return Response.json({ error: { message: "Bad request", code: 100 } }, { status: 400 });
          case "/v26.0/550043723":
            return new Response("", { status: 200 });
          case "/v26.0/550043724":
            return new Response("<html>not-json</html>", { status: 200 });
          case "/v26.0/550043725":
            // Unsafe HTTP/metadata SSRF URL alongside a name -> MUST reject & emit 0 events
            return Response.json({ name: "Should Not Emit", profile_pic: "http://169.254.169.254/latest/meta-data/" });
          case "/v26.0/550043726":
            return Response.json({ name: "XSS User", profile_pic: "javascript:alert(1)" });
          case "/v26.0/550043727":
            // Already has same avatar_url, Graph returns NO name & unchanged profile_pic -> 0 field change!
            return Response.json({ id: "550043727", profile_pic: "https://cdn.example.test/same.jpg" });
          case "/v26.0/550043728":
            // Graph returns only fallback "Facebook User ..." name & blank -> 0 real change!
            return Response.json({ id: "550043728", name: "Facebook User 550043728" });
          default:
            return Response.json({ data: [] });
        }
      },
    });

    const pollerArgs = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const pollerEnv = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });

    try {
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      expect(hitPsids).toHaveLength(8);

      // Strictly 0 conversation-invalidated lines (stdout is a single JSON summary line)
      const p1 = parsePollerLines(r1.stdout);
      expect(p1.events).toEqual([]);
      expect(p1.rawLines).toHaveLength(1);
      expect(p1.ok).not.toBeNull();
      expect(p1.ok!.failed).toBe(0);

      // Verify DB state & negative-cache cooldowns
      const rows = db
        .query(
          `SELECT external_id, display_name, avatar_url, profile_sync_error, profile_sync_attempts, next_profile_retry_at
           FROM channel_identities WHERE channel_account_id = 4373 ORDER BY id ASC`,
        )
        .all() as any[];
      const byPsid = new Map(rows.map((r) => [r.external_id, r]));

      expect(byPsid.get("550043721").profile_sync_error).toBe("http_500");
      expect(byPsid.get("550043722").profile_sync_error).toBe("http_400");
      expect(byPsid.get("550043723").profile_sync_error).toBe("empty_body");
      expect(byPsid.get("550043724").profile_sync_error).toBe("invalid_json");
      expect(byPsid.get("550043725").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("550043725").avatar_url).toBeNull();
      expect(byPsid.get("550043725").display_name).toBeNull();
      expect(byPsid.get("550043726").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("550043726").avatar_url).toBeNull();
      expect(byPsid.get("550043726").display_name).toBeNull();
      expect(byPsid.get("550043727").avatar_url).toBe("https://cdn.example.test/same.jpg");
      expect(byPsid.get("550043727").display_name).toBeNull();
      expect(byPsid.get("550043727").profile_sync_error).toBe("empty_profile");
      expect(byPsid.get("550043728").avatar_url).toBe("https://cdn.example.test/same2.jpg");
      expect(byPsid.get("550043728").display_name).toBe("Facebook User 550043728");
      expect(byPsid.get("550043728").profile_sync_error).toBe("empty_profile");

      for (const r of rows) {
        expect(r.profile_sync_attempts).toBe(1);
        expect(r.next_profile_retry_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      }

      // Tick 2: negative cache suppresses all 8 retries -> 0 HTTP hits, 0 events
      hitPsids.length = 0;
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      expect(hitPsids).toEqual([]);
      expect(parsePollerLines(r2.stdout).events).toEqual([]);

      // Real rsale-rul-worker inboxTop remains healthy & unchanged
      const inbox = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
      expect(inbox.total).toBe(8);
      const item727 = inbox.items.find((it: any) => it.title === "Unknown (550043727)");
      expect(item727).toBeDefined();
      expect(item727.avatarUrl).toBe("https://cdn.example.test/same.jpg");
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });

  test("Ca 4: Live /conversations ingest without participant name + name-only enrichment when avatar_url is NULL both sync title, emit profile invalidation, and show in inboxTop", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RS437_CA4_TOKEN";
    const pageId = "page_437_ca4";
    const dataDir = join(tmpRoot, "ca4");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const seedTs = "2026-12-18T02:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (4374, 'messenger', ?, 'Shop Ca4', 1, 'connected', ?, ?)`,
    ).run(pageId, seedTs, seedTs);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4374, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4374, pageId, pageToken), seedTs, seedTs);

    // Pre-seed one conv with display_name=NULL & avatar_url=NULL where Graph returns ONLY {name} (private/no avatar)
    const cNameOnly = seedDirectConversation(db, {
      accountId: 4374,
      psid: "550043741",
      displayName: null,
      avatarUrl: null,
      threadId: "t_ca4_name_only",
      convTitle: null,
      msgText: "Khach khong co avatar",
      msgTs: "2026-12-18T02:15:00Z",
    });

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          return Response.json({
            data: [
              {
                id: "t_ca4_live",
                updated_time: "2026-12-18T02:20:00+0000",
                participants: {
                  data: [{ id: pageId, name: "Shop Ca4" }, { id: "550043742" }],
                },
                messages: {
                  data: [
                    {
                      id: "m_ca4_live_1",
                      message: "Chao shop tu live sync",
                      created_time: "2026-12-18T02:20:00+0000",
                      from: { id: "550043742" },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (url.pathname === "/v26.0/550043741") {
          return Response.json({ id: "550043741", name: "Hoang Gia Huy" });
        }
        if (url.pathname === "/v26.0/550043742") {
          return Response.json({
            id: "550043742",
            name: "Dang Ngoc Anh",
            profile_pic: "https://cdn.example.test/avatars/ngocanh.jpg",
          });
        }
        return Response.json({ data: [] });
      },
    });

    const pollerArgs = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const pollerEnv = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });

    try {
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);

      const liveConv = db
        .query(`SELECT id, title FROM channel_conversations WHERE external_thread_id = 't_ca4_live'`)
        .get() as any;
      expect(liveConv).toBeDefined();
      expect(liveConv.title).toBe("Dang Ngoc Anh");

      const nameOnlyTitle = (
        db.query(`SELECT title FROM channel_conversations WHERE id = ?`).get(cNameOnly.conversationId) as any
      ).title;
      expect(nameOnlyTitle).toBe("Hoang Gia Huy");

      const p1 = parsePollerLines(r1.stdout);
      expect(p1.ok).not.toBeNull();
      expect(p1.ok!.messenger_messages_ingested).toBe(1);
      expect(JSON.parse(p1.rawLines[p1.rawLines.length - 1]!).ok).toBeDefined();

      const profEvents = p1.events.filter(
        (e) => e.event === "conversation-invalidated" && e.data?.reason === "profile",
      );
      expect(profEvents).toHaveLength(2);
      expect(profEvents.map((e) => e.data.conversationId).sort((a: number, b: number) => a - b)).toEqual(
        [cNameOnly.conversationId, liveConv.id].sort((a, b) => a - b),
      );

      // Verify name-only identity has NULL error (not empty_profile_pic) and updated display_name
      const nameOnlyIdent = db
        .query(`SELECT display_name, avatar_url, profile_sync_error, profile_synced_at FROM channel_identities WHERE external_id = '550043741'`)
        .get() as any;
      expect(nameOnlyIdent.display_name).toBe("Hoang Gia Huy");
      expect(nameOnlyIdent.avatar_url).toBeNull();
      expect(nameOnlyIdent.profile_sync_error).toBeNull();
      expect(nameOnlyIdent.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      // Verify real rsale-rul-worker inboxTop shows both enriched names (and avatar where available)
      const inbox = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 20 });
      expect(inbox.items.map((it: any) => ({ title: it.title, avatarUrl: it.avatarUrl }))).toEqual([
        { title: "Dang Ngoc Anh", avatarUrl: "https://cdn.example.test/avatars/ngocanh.jpg" },
        { title: "Hoang Gia Huy", avatarUrl: null },
      ]);

      // Tick 2: within 24h TTL -> 0 invalidation events
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      expect(parsePollerLines(r2.stdout).events).toEqual([]);
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });
});
