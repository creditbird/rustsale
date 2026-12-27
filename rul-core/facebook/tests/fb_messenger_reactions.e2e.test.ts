/**
 * RS-V4 #432 (Track R2): Real 2-End Facebook Messenger Reactions Sync E2E
 *
 * Compiles and executes BOTH real pure-Rul binaries on isolated temporary SQLite DBs:
 *   1. `rsale-fb-poller --data-dir <tmp> --secret-store env --once` against a local mock Graph API.
 *   2. `rsale-rul-worker` over NDJSON stdio RPC (`db.open`, `conversations.timeline`).
 *
 * Verifies:
 *   - Graph API `/conversations?fields=...` includes `,reactions`.
 *   - Parses BOTH `reactions: { data: [...] }` AND direct array `reactions: [...]` (plus `users: [...]`).
 *   - Prioritizes `emoji` over `reaction`; normalizes `LOVE`/`CARE`->`heart`, `SAD`->`cry`,
 *     `LIKE`->`like`, `HAHA`->`haha`, `WOW`->`wow`, `ANGRY`->`angry`; preserves Unicode emojis.
 *   - Actor resolution: `user.id` -> fallback `user.name` -> fallback `'fb_user'`.
 *   - Upsert idempotency into `message_reactions` (`count=1`, `removed_at=NULL`, no duplicates).
 *   - Emits `conversation-invalidated` (`reason: "reaction"`, `channel: "messenger"`, `conversationId`, `messageId`)
 *     on new/changed reactions, and suppresses spurious events on idempotent re-syncs.
 *   - Real `rsale-rul-worker` `conversations.timeline` returns synced `reactions` AND `actions.react = false`.
 *   - Incremental reaction added to an ALREADY-SYNCED message updates DB, emits `conversation-invalidated`,
 *     records `messenger_updated_conversation_ids`, and shows in `conversations.timeline`.
 *   - Re-activating a previously soft-deleted (`removed_at IS NOT NULL`) reaction restores `removed_at = NULL`
 *     and emits `conversation-invalidated`.
 *   - Graceful fallback when Graph API rejects `,reactions` with HTTP 400 (error code 100): retries without
 *     `,reactions`, syncs messages cleanly, and does NOT expire token.
 *   - Legacy minimal DB (missing `message_reactions` table) auto-creates table and syncs reactions cleanly.
 *   - Regression: messages without `reactions` (absent / null / empty) emit 0 `conversation-invalidated` lines
 *     and keep stdout strictly single-line `{"ok":{...}}`.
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

describe("RS #432: FB Messenger Reactions 2-End E2E (rsale-fb-poller -> rsale-rul-worker)", () => {
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-fb-react-e2e-"));

    const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
    if (prePoller && existsSync(prePoller)) {
      pollerBin = prePoller;
    } else {
      const pollerOutDir = join(tmpRoot, "bin-poller");
      const pollerBuild = Bun.spawnSync(["bash", BUILD_POLLER_SCRIPT, pollerOutDir], {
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
      const workerOutDir = join(tmpRoot, "bin-worker");
      const workerBuild = Bun.spawnSync(["bash", BUILD_WORKER_SCRIPT, workerOutDir], {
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

  test("syncs reactions ({data:[...]}, direct [...], users:[...]), normalizes labels, emits conversation-invalidated, is idempotent, handles incremental & re-activated reactions, and reads via rsale-rul-worker", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_REACTIONS_E2E_TOKEN_432";
    const pageId = "page_rx_432";
    const dataDir = join(tmpRoot, "run-rx-main");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const now = "2026-12-18T01:00:00Z";

    db.query(
      `INSERT INTO channel_accounts
         (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status, created_at, updated_at)
       VALUES (201, 'messenger', ?, 'Shop React 432', ?, 1, 'connected', ?, ?)`,
    ).run(pageId, pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens
         (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (201, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 201, pageId, pageToken), now, now);

    const seenQueries: string[] = [];
    let phase: "initial" | "incremental_reaction" = "initial";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          seenQueries.push(url.search);
          if (phase === "initial") {
            return Response.json({
              data: [
                {
                  id: "t_rx_1",
                  updated_time: "2026-12-18T02:00:00+0000",
                  participants: {
                    data: [
                      { id: pageId, name: "Shop React 432" },
                      { id: "psid_anna", name: "Anna Tran" },
                    ],
                  },
                  messages: {
                    data: [
                      {
                        id: "m_rx_obj",
                        message: "Shop oi sp nay con hang khong?",
                        created_time: "2026-12-18T01:50:00+0000",
                        from: { id: "psid_anna", name: "Anna Tran" },
                        // Shape 1: { data: [...] } with emoji priority, label normalization, actor fallbacks
                        reactions: {
                          data: [
                            { reaction: "LOVE", emoji: "❤️", user: { id: "psid_anna", name: "Anna Tran" } },
                            { reaction: "CARE", user: { name: "Bob Fallback" } },
                            { reaction: "SAD", user: {} },
                            { reaction: "HAHA", user: { id: "psid_anna" } },
                            { reaction: "   ", emoji: "   ", user: { id: "ignored_blank" } },
                          ],
                        },
                      },
                      {
                        id: "m_rx_arr",
                        message: "Da con chi oi!",
                        created_time: "2026-12-18T01:55:00+0000",
                        from: { id: pageId, name: "Shop React 432" },
                        // Shape 2: direct array [...] + Shape 3: users array
                        reactions: [
                          { reaction: "LIKE", emoji: "👍", user: { id: pageId, name: "Shop React 432" } },
                          { reaction: "WOW", user: { id: "psid_anna" } },
                          { reaction: "ANGRY", users: [{ id: "psid_c1" }, { name: "Carol Name" }] },
                          { reaction: "LOVE" }, // no user object -> fallback 'fb_user'
                        ],
                      },
                      {
                        id: "m_rx_empty",
                        message: "Tin khong co reaction",
                        created_time: "2026-12-18T02:00:00+0000",
                        from: { id: "psid_anna", name: "Anna Tran" },
                        reactions: { data: [] },
                      },
                    ],
                  },
                },
              ],
            });
          }

          // Phase 2: updated_time advances; NO new messages, only a NEW reaction on m_rx_empty!
          return Response.json({
            data: [
              {
                id: "t_rx_1",
                updated_time: "2026-12-18T02:10:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Shop React 432" },
                    { id: "psid_anna", name: "Anna Tran" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_rx_empty",
                      message: "Tin khong co reaction",
                      created_time: "2026-12-18T02:00:00+0000",
                      from: { id: "psid_anna", name: "Anna Tran" },
                      reactions: {
                        data: [{ reaction: "LIKE", user: { id: "psid_anna", name: "Anna Tran" } }],
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (url.pathname.startsWith("/v26.0/psid_")) {
          return Response.json({ profile_pic: "https://cdn.example.test/av.jpg" });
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
      // --- Run 1: Initial sync with reactions ---
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      expect(r1.stderr).not.toContain(pageToken);

      // Verify Graph API query included `,reactions`
      expect(seenQueries.length).toBeGreaterThanOrEqual(1);
      expect(seenQueries[0]).toContain(",reactions");

      const p1 = parsePollerLines(r1.stdout);
      expect(p1.ok).not.toBeNull();
      expect(p1.ok!.messenger_pages_synced).toBe(1);
      expect(p1.ok!.messenger_messages_ingested).toBe(3);

      const convRow = db.query("SELECT id FROM channel_conversations WHERE external_thread_id = 't_rx_1'").get() as any;
      const convId = convRow.id as number;
      expect(p1.ok!.messenger_updated_conversation_ids).toEqual([convId]);

      const msgRows = db
        .query("SELECT id, provider_message_id FROM messages WHERE conversation_id = ?")
        .all(convId) as Array<{ id: number; provider_message_id: string }>;
      const midByPmid = new Map(msgRows.map((m) => [m.provider_message_id, m.id]));
      const idObj = midByPmid.get("m_rx_obj")!;
      const idArr = midByPmid.get("m_rx_arr")!;
      const idEmpty = midByPmid.get("m_rx_empty")!;

      // Verify conversation-invalidated events emitted for m_rx_obj and m_rx_arr (NOT m_rx_empty!),
      // plus 1 profile invalidation event emitted when psid_anna's avatar_url is enriched (RS #437).
      const inv1 = p1.events.filter((e) => e.event === "conversation-invalidated");
      const rxInv1 = inv1.filter((e) => e.data?.reason === "reaction");
      const profInv1 = inv1.filter((e) => e.data?.reason === "profile");
      expect(rxInv1).toHaveLength(2);
      expect(rxInv1.map((e) => e.data)).toEqual([
        { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idObj },
        { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idArr },
      ]);
      expect(profInv1).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "profile", messageId: null },
        },
      ]);

      // Verify exact DB rows in message_reactions
      const rxRows = db
        .query(
          `SELECT message_id, actor_external_id, reaction, count, reacted_at, removed_at
           FROM message_reactions ORDER BY message_id ASC, actor_external_id ASC, reaction ASC`,
        )
        .all() as any[];
      expect(rxRows).toHaveLength(9);
      for (const r of rxRows) {
        expect(r.count).toBe(1);
        expect(r.removed_at).toBeNull();
        expect(String(r.reacted_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      }

      const rxOf = (mid: number) =>
        rxRows.filter((r) => r.message_id === mid).map((r) => `${r.actor_external_id}:${r.reaction}`);
      expect(rxOf(idObj)).toEqual([
        "Bob Fallback:heart",
        "fb_user:cry",
        "psid_anna:haha",
        "psid_anna:❤️",
      ]);
      expect(rxOf(idArr)).toEqual([
        "Carol Name:angry",
        "fb_user:heart",
        `${pageId}:👍`,
        "psid_anna:wow",
        "psid_c1:angry",
      ]);
      expect(rxOf(idEmpty)).toEqual([]);

      // Verify REAL rsale-rul-worker `conversations.timeline` reads reactions AND gates actions.react = false!
      const tl1 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl1.items).toHaveLength(3);
      for (const item of tl1.items as Json[]) {
        expect(item.channel).toBe("messenger");
        expect(item.actions.react).toBe(false);
      }
      const tlObj = (tl1.items as Json[]).find((m) => m.id === idObj)!;
      expect(tlObj.reactions.map((g: Json) => ({ icon: g.reactionIcon, count: g.count }))).toEqual([
        { icon: "cry", count: 1 },
        { icon: "haha", count: 1 },
        { icon: "heart", count: 1 },
        { icon: "❤️", count: 1 },
      ]);
      const tlArr = (tl1.items as Json[]).find((m) => m.id === idArr)!;
      const angryGrp = tlArr.reactions.find((g: Json) => g.reactionIcon === "angry");
      expect(angryGrp.count).toBe(2);
      const thumbsGrp = tlArr.reactions.find((g: Json) => g.reactionIcon === "👍");
      expect(thumbsGrp.count).toBe(1);
      expect(thumbsGrp.includesMe).toBe(true); // matched self_external_id = pageId!

      // --- Run 2: Force full re-scan (clear last_synced_at) -> strict idempotency (0 dupes, 0 events!) ---
      db.exec("UPDATE channel_conversations SET last_synced_at = NULL");
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      const p2 = parsePollerLines(r2.stdout);
      expect(p2.events).toHaveLength(0);
      expect(p2.rawLines).toHaveLength(1);
      expect(p2.ok!.messenger_messages_ingested).toBe(0);
      expect(p2.ok!.messenger_updated_conversation_ids).toEqual([]);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions").get() as any).c).toBe(9);

      // --- Run 3: Re-activating a soft-removed reaction restores removed_at = NULL & emits event ---
      db.run(
        "UPDATE message_reactions SET removed_at = '2026-12-18T02:01:00Z' WHERE message_id = ? AND actor_external_id = 'psid_anna' AND reaction = 'haha'",
        [idObj],
      );
      db.exec("UPDATE channel_conversations SET last_synced_at = NULL");
      const r3 = await runPoller(pollerArgs, pollerEnv);
      expect(r3.exitCode).toBe(0);
      const p3 = parsePollerLines(r3.stdout);
      expect(p3.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idObj },
        },
      ]);
      expect(p3.ok!.messenger_updated_conversation_ids).toEqual([convId]);
      const restored = db
        .query("SELECT removed_at, count FROM message_reactions WHERE message_id = ? AND actor_external_id = 'psid_anna' AND reaction = 'haha'")
        .get(idObj) as any;
      expect(restored.removed_at).toBeNull();
      expect(restored.count).toBe(1);

      // --- Run 4: Incremental reaction added to ALREADY-EXISTING message (0 new messages!) ---
      phase = "incremental_reaction";
      const r4 = await runPoller(pollerArgs, pollerEnv);
      expect(r4.exitCode).toBe(0);
      const p4 = parsePollerLines(r4.stdout);
      expect(p4.ok!.messenger_messages_ingested).toBe(0);
      expect(p4.ok!.messenger_updated_conversation_ids).toEqual([convId]);
      expect(p4.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idEmpty },
        },
      ]);

      const tlAfter = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      const tlEmptyAfter = (tlAfter.items as Json[]).find((m) => m.id === idEmpty)!;
      expect(tlEmptyAfter.reactions).toHaveLength(1);
      expect(tlEmptyAfter.reactions[0].reactionIcon).toBe("like");
      expect(tlEmptyAfter.reactions[0].count).toBe(1);
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });

  test("graceful fallback on HTTP 400 error code 100 (nonexisting field reactions) + regression without reactions", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_FALLBACK_400_TOKEN";
    const pageId = "page_fallback_400";
    const dataDir = join(tmpRoot, "run-fallback-400");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    // Minimal legacy DB WITHOUT message_reactions table (verifies ensure_schema creates it cleanly)
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, display_name TEXT, last_error TEXT);
      CREATE TABLE facebook_page_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT, channel_account_id INTEGER NOT NULL UNIQUE,
        page_id TEXT NOT NULL UNIQUE, access_token_encrypted TEXT NOT NULL,
        token_status TEXT NOT NULL DEFAULT 'valid', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE facebook_comment_automations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, channel_account_id INTEGER NOT NULL,
        page_id TEXT NOT NULL, rule_name TEXT NOT NULL, post_ids_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]', match_mode TEXT NOT NULL DEFAULT 'contains',
        auto_like INTEGER NOT NULL DEFAULT 1, public_reply_template TEXT, private_reply_template TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE facebook_comment_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, comment_id TEXT NOT NULL UNIQUE, page_id TEXT NOT NULL,
        post_id TEXT, sender_psid TEXT NOT NULL, sender_name TEXT, comment_text TEXT, automation_id INTEGER,
        like_status TEXT NOT NULL DEFAULT 'none', public_reply_status TEXT NOT NULL DEFAULT 'none',
        private_reply_status TEXT NOT NULL DEFAULT 'none', owner_id TEXT, claim_deadline TEXT,
        skip_reason TEXT, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    const now = "2026-12-18T01:00:00Z";
    db.query("INSERT INTO channel_accounts (id, channel, display_name) VALUES (1, 'messenger', 'Legacy Fallback Page')").run();
    db.query(
      "INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at) VALUES (1, ?, ?, 'valid', ?, ?)",
    ).run(pageId, sealPageToken(masterKey, 1, pageId, pageToken), now, now);

    const queries: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          queries.push(url.search);
          if (url.search.includes("reactions")) {
            return Response.json(
              { error: { message: "(#100) Tried accessing nonexisting field (reactions) on node type (Message)", code: 100 } },
              { status: 400 },
            );
          }
          return Response.json({
            data: [
              {
                id: "t_fb_no_rx",
                updated_time: "2026-12-18T03:00:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Legacy Fallback Page" },
                    { id: "psid_plain", name: "Khach Khong React" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_plain_1",
                      message: "Tin nhan binh thuong khong co reactions field",
                      created_time: "2026-12-18T03:00:00+0000",
                      from: { id: "psid_plain", name: "Khach Khong React" },
                      reactions: null,
                    },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    });

    try {
      const res = await runPoller(
        [
          "--data-dir",
          dataDir,
          "--secret-store",
          "env",
          "--once",
          "--graph-base-url",
          `http://127.0.0.1:${server.port}/v26.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).not.toContain(pageToken);
      expect(res.stderr).not.toContain(pageToken);

      // Must have tried `,reactions` first, then fallen back cleanly to legacy query without `,reactions`
      expect(queries).toHaveLength(2);
      expect(queries[0]).toContain(",reactions");
      expect(queries[1]).not.toContain("reactions");

      // Regression: 0 reactions -> strictly single-line JSON `{"ok":{...}}` with 0 event lines
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.ok.messenger_pages_synced).toBe(1);
      expect(parsed.ok.messenger_messages_ingested).toBe(1);
      expect(parsed.ok.messenger_updated_conversation_ids).toHaveLength(1);

      // Token must STILL be 'valid' (HTTP 400 code 100 is NOT auth expiry)
      const tok = db.query("SELECT token_status FROM facebook_page_tokens WHERE page_id = ?").get(pageId) as any;
      expect(tok.token_status).toBe("valid");

      // message_reactions table must exist (created by ensure_schema) and have 0 rows
      const rxCnt = db.query("SELECT COUNT(*) c FROM message_reactions").get() as any;
      expect(rxCnt.c).toBe(0);
      const msgCnt = db.query("SELECT COUNT(*) c FROM messages").get() as any;
      expect(msgCnt.c).toBe(1);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("RS #435 2-End: reaction removal, remove-all, re-react, and users.paging.next guard reflect live in rsale-rul-worker conversations.timeline", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_REACTIONS_435_2END_TOKEN";
    const pageId = "page_rx_435";
    const dataDir = join(tmpRoot, "run-rx-435-2end");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const now = "2026-12-18T01:00:00Z";

    db.query(
      `INSERT INTO channel_accounts
         (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status, created_at, updated_at)
       VALUES (435, 'messenger', ?, 'Shop React 435', ?, 1, 'connected', ?, ?)`,
    ).run(pageId, pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens
         (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (435, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 435, pageId, pageToken), now, now);

    let step: "seed" | "partial_remove" | "users_paginated" | "remove_all" | "re_react" = "seed";
    let updatedTime = "2026-12-18T04:00:00+0000";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          let rxPayload: any;
          if (step === "seed") {
            rxPayload = [
              { reaction: "ANGRY", users: [{ id: "psid_c1" }, { name: "Carol Name" }] },
              { reaction: "LOVE", emoji: "❤️", user: { id: "psid_anna", name: "Anna Tran" } },
            ];
          } else if (step === "partial_remove") {
            // psid_c1 unreacts ANGRY; Carol Name:angry + psid_anna:❤️ stay
            rxPayload = [
              { reaction: "ANGRY", users: [{ name: "Carol Name" }] },
              { reaction: "LOVE", emoji: "❤️", user: { id: "psid_anna", name: "Anna Tran" } },
            ];
          } else if (step === "users_paginated") {
            // users object has paging.next -> partial snapshot! Upsert psid_new:angry, MUST NOT delete Carol Name:angry or psid_anna:❤️
            rxPayload = [
              {
                reaction: "ANGRY",
                users: {
                  data: [{ id: "psid_new" }],
                  paging: { next: "https://graph.facebook.com/v26.0/m_435_2e/reactions/users?after=p2" },
                },
              },
            ];
          } else if (step === "remove_all") {
            rxPayload = { data: [] };
          } else {
            rxPayload = { data: [{ reaction: "ANGRY", user: { id: "psid_c1" } }] };
          }
          return Response.json({
            data: [
              {
                id: "t_435_2e",
                updated_time: updatedTime,
                participants: {
                  data: [
                    { id: pageId, name: "Shop React 435" },
                    { id: "psid_anna", name: "Anna Tran" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_435_2e",
                      message: "Kiem tra go reaction 2-end",
                      created_time: "2026-12-18T03:55:00+0000",
                      from: { id: "psid_anna", name: "Anna Tran" },
                      reactions: rxPayload,
                    },
                  ],
                },
              },
            ],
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
      // 1) Seed: angry(2) + ❤️(1)
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      const convId = (db.query("SELECT id FROM channel_conversations WHERE external_thread_id = 't_435_2e'").get() as any).id as number;
      const msgId = (db.query("SELECT id FROM messages WHERE provider_message_id = 'm_435_2e'").get() as any).id as number;

      const tl1 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl1.items[0].reactions.map((g: Json) => ({ icon: g.reactionIcon, count: g.count }))).toEqual([
        { icon: "angry", count: 2 },
        { icon: "❤️", count: 1 },
      ]);

      // 2) Partial remove (1 of 2 actors removes angry) -> timeline drops angry count 2 -> 1
      step = "partial_remove";
      updatedTime = "2026-12-18T04:05:00+0000";
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      const p2 = parsePollerLines(r2.stdout);
      expect(p2.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: msgId },
        },
      ]);
      const tl2 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl2.items[0].reactions.map((g: Json) => ({ icon: g.reactionIcon, count: g.count }))).toEqual([
        { icon: "angry", count: 1 },
        { icon: "❤️", count: 1 },
      ]);
      expect(tl2.items[0].reactions[0].actors.map((a: Json) => a.externalId)).toEqual(["Carol Name"]);

      // 3) users.paging.next guard -> adds psid_new:angry without removing Carol Name or psid_anna
      step = "users_paginated";
      updatedTime = "2026-12-18T04:10:00+0000";
      const r3 = await runPoller(pollerArgs, pollerEnv);
      expect(r3.exitCode).toBe(0);
      const tl3 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl3.items[0].reactions.map((g: Json) => ({ icon: g.reactionIcon, count: g.count }))).toEqual([
        { icon: "angry", count: 2 },
        { icon: "❤️", count: 1 },
      ]);

      // 4) Remove all ({ data: [] }) -> timeline reactions becomes []
      step = "remove_all";
      updatedTime = "2026-12-18T04:15:00+0000";
      const r4 = await runPoller(pollerArgs, pollerEnv);
      expect(r4.exitCode).toBe(0);
      const p4 = parsePollerLines(r4.stdout);
      expect(p4.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: msgId },
        },
      ]);
      const tl4 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl4.items[0].reactions).toEqual([]);

      // 5) Re-react psid_c1:angry -> timeline restores angry(1)
      step = "re_react";
      updatedTime = "2026-12-18T04:20:00+0000";
      const r5 = await runPoller(pollerArgs, pollerEnv);
      expect(r5.exitCode).toBe(0);
      const p5 = parsePollerLines(r5.stdout);
      expect(p5.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: msgId },
        },
      ]);
      const tl5 = await worker.call("conversations.timeline", { h: dbHandle, conversationId: convId, limit: 50 });
      expect(tl5.items[0].reactions.map((g: Json) => ({ icon: g.reactionIcon, count: g.count }))).toEqual([
        { icon: "angry", count: 1 },
      ]);
      expect(tl5.items[0].reactions[0].actors.map((a: Json) => a.externalId)).toEqual(["psid_c1"]);
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });
});
