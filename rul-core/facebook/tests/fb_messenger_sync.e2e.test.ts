import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-fb-poller.sh");
const LEGACY_SCHEMA_PATH = join(REPO_ROOT, "rul-core/db/legacy_schema.sql");

interface RecordedReq {
  method: string;
  path: string;
  query: string;
  auth: string | null;
}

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

/**
 * Initializes an isolated SQLite DB from the exact production `rul-core/db/legacy_schema.sql`
 * so tests run against the real RustSale v4 schema, CHECK constraints, and unique indexes.
 */
function initFullMessengerDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = OFF;");
  const rawSql = readFileSync(LEGACY_SCHEMA_PATH, "utf8");
  for (const chunk of rawSql.split("-- @@")) {
    const stmt = chunk.trim();
    if (!stmt || stmt.startsWith("--")) continue;
    db.exec(stmt);
  }
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

/**
 * Legacy minimal DB matching old `fb_poller.e2e.test.ts` (no `enabled` column on
 * `channel_accounts`, no Messenger conversation/message tables).
 */
function initMinimalLegacyDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      display_name TEXT
    );
    CREATE TABLE facebook_page_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL UNIQUE,
      page_id TEXT NOT NULL UNIQUE,
      access_token_encrypted TEXT NOT NULL,
      token_status TEXT NOT NULL DEFAULT 'valid',
      granted_scopes_json TEXT NOT NULL DEFAULT '[]',
      last_validated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE facebook_comment_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      page_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      post_ids_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      match_mode TEXT NOT NULL DEFAULT 'contains',
      auto_like INTEGER NOT NULL DEFAULT 1,
      public_reply_template TEXT,
      private_reply_template TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE facebook_comment_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      post_id TEXT,
      sender_psid TEXT NOT NULL,
      sender_name TEXT,
      comment_text TEXT,
      automation_id INTEGER,
      like_status TEXT NOT NULL DEFAULT 'none',
      public_reply_status TEXT NOT NULL DEFAULT 'none',
      private_reply_status TEXT NOT NULL DEFAULT 'none',
      owner_id TEXT,
      claim_deadline TEXT,
      skip_reason TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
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

let pollerBin = "";
let tmpRoot = "";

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

describe("rsale-fb-poller Messenger Graph API sync E2E (#390)", () => {
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-fbms-e2e-"));
    const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
    if (prePoller && existsSync(prePoller)) {
      pollerBin = prePoller;
      return;
    }
    const res = Bun.spawnSync(["bash", BUILD_SCRIPT], {
      cwd: REPO_ROOT,
      env: cleanEnv({ OUT_DIR: join(tmpRoot, "bin") }),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `build-rul-fb-poller.sh failed (${res.exitCode}):\nSTDOUT:\n${res.stdout.toString()}\nSTDERR:\n${res.stderr.toString()}`,
      );
    }
    const lines = res.stdout.toString().trim().split("\n");
    pollerBin = lines[lines.length - 1]!.trim();
    expect(existsSync(pollerBin)).toBe(true);
  });

  afterAll(() => {
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("offline backfill: inbound + outbound + attachments (image/video/audio/file) + sticker + shares + JSON contract", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SUPER_SECRET_MESSENGER_BACKFILL_TOKEN_001";
    const pageId = "9900112233";
    const customerPsid = "7700112233";
    const dataDir = join(tmpRoot, "backfill");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (10, 'messenger', ?, 'Shop Alpha', 1, 'connected', ?, ?)`,
    ).run(pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (10, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 10, pageId, pageToken), now, now);

    const requests: RecordedReq[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push({
          method: req.method,
          path: url.pathname,
          query: url.search,
          auth: req.headers.get("authorization"),
        });

        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({
            data: [
              {
                id: "t_100001",
                updated_time: "2026-12-16T05:30:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Shop Alpha" },
                    { id: customerPsid, name: "Nguyen Van A" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_inbound_text",
                      message: "Shop oi bao gia giup em",
                      created_time: "2026-12-16T12:10:00+0700",
                      from: { id: customerPsid, name: "Nguyen Van A" },
                      to: { data: [{ id: pageId, name: "Shop Alpha" }] },
                    },
                    {
                      id: "m_outbound_reply",
                      message: "Chao anh, ben em gui bao gia nhe",
                      created_time: "2026-12-16T05:15:00+0000",
                      from: { id: pageId, name: "Shop Alpha" },
                      to: { data: [{ id: customerPsid, name: "Nguyen Van A" }] },
                    },
                    {
                      id: "m_image_att",
                      message: "",
                      created_time: "2026-12-16T05:20:00+0000",
                      from: { id: customerPsid, name: "Nguyen Van A" },
                      attachments: {
                        data: [
                          {
                            id: "att_img_1",
                            mime_type: "image/jpeg",
                            name: "product.jpg",
                            size: 42100,
                            image_data: {
                              url: "https://cdn.example.test/product.jpg",
                            },
                          },
                          {
                            id: "att_vid_1",
                            mime_type: "video/mp4",
                            name: "demo.mp4",
                            size: 980000,
                            video_data: {
                              url: "https://cdn.example.test/demo.mp4",
                            },
                          },
                          {
                            id: "att_aud_1",
                            mime_type: "audio/mpeg",
                            name: "voice.mp3",
                            size: 12000,
                            file_url: "https://cdn.example.test/voice.mp3",
                          },
                          {
                            id: "att_doc_1",
                            mime_type: "application/pdf",
                            name: "invoice.pdf",
                            size: 55000,
                            file_url: "https://cdn.example.test/invoice.pdf",
                          },
                        ],
                      },
                    },
                    {
                      id: "m_sticker_only",
                      message: "",
                      created_time: "2026-12-16T05:25:00+0000",
                      from: { id: customerPsid, name: "Nguyen Van A" },
                      sticker: "https://cdn.example.test/sticker_thumbsup.png",
                    },
                    {
                      id: "m_share_link",
                      message: "Xem link nay nhe",
                      created_time: "2026-12-16T05:30:00+0000",
                      from: { id: customerPsid, name: "Nguyen Van A" },
                      shares: {
                        data: [
                          {
                            id: "share_1",
                            name: "Catalog 2026",
                            link: "https://shop.example.test/catalog",
                          },
                        ],
                      },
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
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );

      expect(res.exitCode).toBe(0);
      expect(res.stdout).not.toContain(pageToken);
      expect(res.stderr).not.toContain(pageToken);

      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.ok).toBeDefined();
      // Preserve all 9 legacy comment-automation fields
      expect(parsed.ok.pages_polled).toBe(0);
      expect(parsed.ok.posts_scanned).toBe(0);
      expect(parsed.ok.comments_seen).toBe(0);
      expect(parsed.ok.matched).toBe(0);
      expect(parsed.ok.liked).toBe(0);
      expect(parsed.ok.public_replied).toBe(0);
      expect(parsed.ok.private_replied).toBe(0);
      expect(parsed.ok.skipped).toBe(0);
      expect(parsed.ok.failed).toBe(0);

      // Verify 4 new additive Messenger sync fields
      expect(parsed.ok.messenger_pages_synced).toBe(1);
      expect(parsed.ok.messenger_conversations_checked).toBe(1);
      expect(parsed.ok.messenger_messages_ingested).toBe(5);
      expect(Array.isArray(parsed.ok.messenger_updated_conversation_ids)).toBe(true);
      expect(parsed.ok.messenger_updated_conversation_ids.length).toBe(1);

      const convId = parsed.ok.messenger_updated_conversation_ids[0] as number;
      expect(typeof convId).toBe("number");
      expect(convId).toBeGreaterThan(0);

      // Verify Authorization header was Bearer <pageToken>
      const convReq = requests.find((r) => r.path.endsWith("/conversations"));
      expect(convReq).toBeDefined();
      expect(convReq!.auth).toBe(`Bearer ${pageToken}`);

      // Verify channel_identities
      const identities = db
        .query(
          `SELECT channel, channel_account_id, identity_namespace, external_id, display_name
           FROM channel_identities ORDER BY external_id`,
        )
        .all() as any[];
      expect(identities.length).toBeGreaterThanOrEqual(1);
      const custIdent = identities.find((i) => i.external_id === customerPsid);
      expect(custIdent).toBeDefined();
      expect(custIdent.channel).toBe("messenger");
      expect(custIdent.channel_account_id).toBe(10);
      expect(custIdent.identity_namespace).toBe("facebook_psid");
      expect(custIdent.display_name).toBe("Nguyen Van A");

      // Verify channel_conversations
      const conv = db
        .query(`SELECT * FROM channel_conversations WHERE id = ?`)
        .get(convId) as any;
      expect(conv).toBeDefined();
      expect(conv.channel_account_id).toBe(10);
      expect(conv.external_thread_id).toBe("t_100001");
      expect(conv.kind).toBe("direct");
      expect(conv.title).toBe("Nguyen Van A");
      expect(conv.status).toBe("active");
      expect(conv.last_synced_at).toBe("2026-12-16T05:30:00Z");
      expect(conv.last_message_at).toBe("2026-12-16T05:30:00Z");

      // Verify conversation_participants
      const parts = db
        .query(`SELECT * FROM conversation_participants WHERE conversation_id = ?`)
        .all(convId) as any[];
      expect(parts.length).toBeGreaterThanOrEqual(1);

      // Verify messages
      const msgs = db
        .query(
          `SELECT id, provider_message_id, direction, content_type, text_content, content_json, provider_timestamp, status
           FROM messages WHERE conversation_id = ? ORDER BY provider_timestamp ASC`,
        )
        .all(convId) as any[];
      expect(msgs.length).toBe(5);

      const mIn = msgs.find((m) => m.provider_message_id === "m_inbound_text");
      expect(mIn.direction).toBe("inbound");
      expect(mIn.status).toBe("received");
      expect(mIn.content_type).toBe("text");
      expect(mIn.text_content).toBe("Shop oi bao gia giup em");
      // +0700 converted to canonical UTC Z (12:10+0700 -> 05:10:00Z)
      expect(mIn.provider_timestamp).toBe("2026-12-16T05:10:00Z");

      const mOut = msgs.find((m) => m.provider_message_id === "m_outbound_reply");
      expect(mOut.direction).toBe("outbound");
      expect(mOut.status).toBe("sent");
      expect(mOut.content_type).toBe("text");
      expect(mOut.text_content).toBe("Chao anh, ben em gui bao gia nhe");
      expect(mOut.provider_timestamp).toBe("2026-12-16T05:15:00Z");

      const mAtt = msgs.find((m) => m.provider_message_id === "m_image_att");
      expect(mAtt.direction).toBe("inbound");
      expect(mAtt.content_type).toBe("image");

      const mSticker = msgs.find((m) => m.provider_message_id === "m_sticker_only");
      expect(mSticker.content_type).toBe("sticker");
      expect(mSticker.content_json).toContain("sticker_thumbsup.png");

      const mShare = msgs.find((m) => m.provider_message_id === "m_share_link");
      expect(mShare.content_type).toBe("text");
      expect(mShare.text_content).toBe("Xem link nay nhe");

      // Verify message_attachments across all messages
      const attRows = db
        .query(
          `SELECT m.provider_message_id, a.attachment_type, a.mime_type, a.file_name, a.size_bytes, a.remote_url
           FROM message_attachments a
           JOIN messages m ON m.id = a.message_id
           ORDER BY a.id ASC`,
        )
        .all() as any[];
      expect(attRows.length).toBe(6);

      const attTypes = attRows.map((a) => `${a.provider_message_id}:${a.attachment_type}`);
      expect(attTypes).toContain("m_image_att:image");
      expect(attTypes).toContain("m_image_att:video");
      expect(attTypes).toContain("m_image_att:audio");
      expect(attTypes).toContain("m_image_att:file");
      expect(attTypes).toContain("m_sticker_only:sticker");
      expect(attTypes).toContain("m_share_link:share");

      const imgRow = attRows.find((a) => a.attachment_type === "image");
      expect(imgRow.remote_url).toBe("https://cdn.example.test/product.jpg");
      expect(imgRow.file_name).toBe("product.jpg");
      expect(imgRow.size_bytes).toBe(42100);

      const shareRow = attRows.find((a) => a.attachment_type === "share");
      expect(shareRow.remote_url).toBe("https://shop.example.test/catalog");
      expect(shareRow.file_name).toBe("Catalog 2026");
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("minimal legacy DB compatibility (missing channel_accounts.enabled & Messenger tables)", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_LEGACY_DB_COMPAT_TOKEN";
    const pageId = "8800112233";
    const dataDir = join(tmpRoot, "legacy_compat");
    mkdirSync(dataDir, { recursive: true });
    const db = initMinimalLegacyDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, display_name) VALUES (1, 'messenger', 'Legacy Page')`,
    ).run();
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (1, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 1, pageId, pageToken), now, now);

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({
            data: [
              {
                id: "t_legacy_1",
                updated_time: "2026-12-16T06:00:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Legacy Page" },
                    { id: "psid_leg_1", name: "Khach Cu" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_leg_1",
                      message: "Test legacy schema bootstrap",
                      created_time: "2026-12-16T06:00:00+0000",
                      from: { id: "psid_leg_1", name: "Khach Cu" },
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
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.ok.messenger_pages_synced).toBe(1);
      expect(parsed.ok.messenger_messages_ingested).toBe(1);
      expect(parsed.ok.messenger_updated_conversation_ids.length).toBe(1);

      const cols = db.query(`PRAGMA table_info(channel_accounts)`).all() as any[];
      expect(cols.some((c) => c.name === "enabled")).toBe(true);

      const count = (db.query(`SELECT COUNT(*) AS c FROM messages`).get() as any).c;
      expect(count).toBe(1);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("updated_time checkpoint skip avoids redundant message pagination & ingests incremental updates only", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_CHECKPOINT_TOKEN";
    const pageId = "7711223344";
    const dataDir = join(tmpRoot, "checkpoint");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (20, 'messenger', ?, 'Shop Beta', 1, 'connected', ?, ?)`,
    ).run(pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (20, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 20, pageId, pageToken), now, now);

    let phase = 1;
    let msgNextHits = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${server.port}/v21.0`;
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          if (phase <= 2) {
            return Response.json({
              data: [
                {
                  id: "t_cp_1",
                  updated_time: "2026-12-16T05:00:00+0000",
                  participants: { data: [{ id: "u_1", name: "User One" }] },
                  messages: {
                    data: [
                      {
                        id: "m_cp_1",
                        message: "First",
                        created_time: "2026-12-16T05:00:00+0000",
                        from: { id: "u_1", name: "User One" },
                      },
                    ],
                    paging: { next: `${base}/t_cp_1/messages?after=cur1` },
                  },
                },
                {
                  id: "t_cp_2",
                  updated_time: "2026-12-16T04:00:00+0000",
                  participants: { data: [{ id: "u_2", name: "User Two" }] },
                  messages: {
                    data: [
                      {
                        id: "m_cp_2",
                        message: "Second",
                        created_time: "2026-12-16T04:00:00+0000",
                        from: { id: "u_2", name: "User Two" },
                      },
                    ],
                  },
                },
              ],
            });
          }
          // Phase 3: t_cp_1 has newer updated_time + 1 new message; t_cp_2 unchanged
          return Response.json({
            data: [
              {
                id: "t_cp_1",
                updated_time: "2026-12-16T05:10:00+0000",
                participants: { data: [{ id: "u_1", name: "User One" }] },
                messages: {
                  data: [
                    {
                      id: "m_cp_1_new",
                      message: "Follow-up",
                      created_time: "2026-12-16T05:10:00+0000",
                      from: { id: "u_1", name: "User One" },
                    },
                    {
                      id: "m_cp_1",
                      message: "First",
                      created_time: "2026-12-16T05:00:00+0000",
                      from: { id: "u_1", name: "User One" },
                    },
                  ],
                },
              },
              {
                id: "t_cp_2",
                updated_time: "2026-12-16T04:00:00+0000",
                participants: { data: [{ id: "u_2", name: "User Two" }] },
                messages: {
                  data: [
                    {
                      id: "m_cp_2",
                      message: "Second",
                      created_time: "2026-12-16T04:00:00+0000",
                      from: { id: "u_2", name: "User Two" },
                    },
                  ],
                },
              },
            ],
          });
        }

        if (url.pathname === "/v21.0/t_cp_1/messages") {
          msgNextHits++;
          return Response.json({
            data: [
              {
                id: "m_cp_1_older",
                message: "Older page 2",
                created_time: "2026-12-16T04:50:00+0000",
                from: { id: "u_1", name: "User One" },
              },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    });

    try {
      const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
      const args = [
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--once",
        "--graph-base-url",
        `http://127.0.0.1:${server.port}/v21.0`,
      ];

      // Run 1: full initial sync (including 1 message pagination call)
      phase = 1;
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      const j1 = JSON.parse(r1.stdout.trim()).ok;
      expect(j1.messenger_conversations_checked).toBe(2);
      expect(j1.messenger_messages_ingested).toBe(3);
      expect(j1.messenger_updated_conversation_ids.length).toBe(2);
      expect(msgNextHits).toBe(1);

      // Run 2: same updated_time -> checkpoint skips both conversations, 0 extra pagination calls
      phase = 2;
      msgNextHits = 0;
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      const j2 = JSON.parse(r2.stdout.trim()).ok;
      expect(j2.messenger_conversations_checked).toBe(2);
      expect(j2.messenger_messages_ingested).toBe(0);
      expect(j2.messenger_updated_conversation_ids).toEqual([]);
      expect(msgNextHits).toBe(0);

      // Run 3: only t_cp_1 advanced -> only 1 new message ingested, only t_cp_1 ID returned
      phase = 3;
      const r3 = await runPoller(args, env);
      expect(r3.exitCode).toBe(0);
      const j3 = JSON.parse(r3.stdout.trim()).ok;
      expect(j3.messenger_messages_ingested).toBe(1);
      const conv1Id = (
        db
          .query(`SELECT id FROM channel_conversations WHERE external_thread_id = 't_cp_1'`)
          .get() as any
      ).id;
      expect(j3.messenger_updated_conversation_ids).toEqual([conv1Id]);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("bounded pagination (max 5 conversation pages, max 4 message pages) & strict 2x idempotency", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_PAGINATION_IDEMP_TOKEN";
    const pageId = "6611223344";
    const dataDir = join(tmpRoot, "pagination");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (30, 'messenger', ?, 'Shop Gamma', 1, 'connected', ?, ?)`,
    ).run(pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (30, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 30, pageId, pageToken), now, now);

    let convPageCalls = 0;
    let msgPageCalls = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${server.port}/v21.0`;

        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          convPageCalls++;
          const pg = Number(url.searchParams.get("page") ?? "1");
          // Offer 6 conversation pages; poller must cap at 5
          const next = pg < 6 ? `${base}/${pageId}/conversations?page=${pg + 1}` : undefined;
          const convObj: any = {
            id: `t_pg_${pg}`,
            updated_time: `2026-12-16T0${pg}:00:00+0000`,
            participants: { data: [{ id: `psid_pg_${pg}`, name: `Customer ${pg}` }] },
            messages: {
              data: [
                {
                  id: `m_pg_${pg}_1`,
                  message: `Conv page ${pg} msg 1`,
                  created_time: `2026-12-16T0${pg}:00:00+0000`,
                  from: { id: `psid_pg_${pg}`, name: `Customer ${pg}` },
                  attachments: {
                    data: [
                      {
                        id: `att_pg_${pg}`,
                        mime_type: "image/png",
                        name: `pic_${pg}.png`,
                        image_data: { url: `https://cdn.example.test/pic_${pg}.png` },
                      },
                    ],
                  },
                },
              ],
            },
          };
          // Give page 1's conversation 5 message pages total (1 embedded + 4 next links); poller must cap at 4 total (1 + 3 next)
          if (pg === 1) {
            convObj.messages.paging = { next: `${base}/t_pg_1/messages?mp=2` };
          }
          return Response.json({
            data: [convObj],
            ...(next ? { paging: { next } } : {}),
          });
        }

        if (url.pathname === "/v21.0/t_pg_1/messages") {
          msgPageCalls++;
          const mp = Number(url.searchParams.get("mp") ?? "2");
          const next = mp < 5 ? `${base}/t_pg_1/messages?mp=${mp + 1}` : undefined;
          return Response.json({
            data: [
              {
                id: `m_pg_1_${mp}`,
                message: `Extra message page ${mp}`,
                created_time: `2026-12-16T00:5${mp}:00+0000`,
                from: { id: "psid_pg_1", name: "Customer 1" },
              },
            ],
            ...(next ? { paging: { next } } : {}),
          });
        }

        return Response.json({ data: [] });
      },
    });

    try {
      const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
      const args = [
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--once",
        "--graph-base-url",
        `http://127.0.0.1:${server.port}/v21.0`,
      ];

      // Run 1: 5 conversation pages (1 msg each = 5) + 3 message next pages on t_pg_1 (= 3) => 8 messages total
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      const j1 = JSON.parse(r1.stdout.trim()).ok;
      expect(convPageCalls).toBe(5);
      expect(msgPageCalls).toBe(3);
      expect(j1.messenger_conversations_checked).toBe(5);
      expect(j1.messenger_messages_ingested).toBe(8);
      expect(j1.messenger_updated_conversation_ids.length).toBe(5);

      const snapshotCounts = () => ({
        identities: (db.query(`SELECT COUNT(*) AS c FROM channel_identities`).get() as any).c,
        convs: (db.query(`SELECT COUNT(*) AS c FROM channel_conversations`).get() as any).c,
        parts: (db.query(`SELECT COUNT(*) AS c FROM conversation_participants`).get() as any).c,
        msgs: (db.query(`SELECT COUNT(*) AS c FROM messages`).get() as any).c,
        atts: (db.query(`SELECT COUNT(*) AS c FROM message_attachments`).get() as any).c,
      });
      const before = snapshotCounts();
      expect(before.convs).toBe(5);
      expect(before.msgs).toBe(8);
      expect(before.atts).toBe(5);

      // Force full re-scan by clearing last_synced_at, then run 2nd time -> strict idempotency (0 duplicates)
      db.exec(`UPDATE channel_conversations SET last_synced_at = NULL`);
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      const j2 = JSON.parse(r2.stdout.trim()).ok;
      expect(j2.messenger_messages_ingested).toBe(0);
      expect(j2.messenger_updated_conversation_ids).toEqual([]);
      expect(snapshotCounts()).toEqual(before);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("SSRF guard blocks cross-origin, cross-port, cross-scheme, userinfo @, and metadata paging.next URLs", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SSRF_SECRET_TOKEN_999";
    const pageId = "5511223344";
    const dataDir = join(tmpRoot, "ssrf");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (40, 'messenger', ?, 'Shop SSRF', 1, 'connected', ?, ?)`,
    ).run(pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (40, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 40, pageId, pageToken), now, now);

    // Sentinel server on a DIFFERENT port: must NEVER receive any request!
    let sentinelHits = 0;
    const sentinel = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        sentinelHits++;
        return Response.json({ stolen: true });
      },
    });

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({
            data: [
              {
                id: "t_ssrf_port",
                updated_time: "2026-12-16T05:00:00+0000",
                participants: { data: [{ id: "u_s1", name: "S1" }] },
                messages: {
                  data: [
                    {
                      id: "m_s1",
                      message: "Valid msg 1",
                      created_time: "2026-12-16T05:00:00+0000",
                      from: { id: "u_s1", name: "S1" },
                    },
                  ],
                  paging: { next: `http://127.0.0.1:${sentinel.port}/v21.0/steal_port` },
                },
              },
              {
                id: "t_ssrf_userinfo",
                updated_time: "2026-12-16T05:01:00+0000",
                participants: { data: [{ id: "u_s2", name: "S2" }] },
                messages: {
                  data: [
                    {
                      id: "m_s2",
                      message: "Valid msg 2",
                      created_time: "2026-12-16T05:01:00+0000",
                      from: { id: "u_s2", name: "S2" },
                    },
                  ],
                  paging: {
                    next: `http://127.0.0.1:${server.port}@127.0.0.1:${sentinel.port}/v21.0/steal_userinfo`,
                  },
                },
              },
              {
                id: "t_ssrf_metadata",
                updated_time: "2026-12-16T05:02:00+0000",
                participants: { data: [{ id: "u_s3", name: "S3" }] },
                messages: {
                  data: [
                    {
                      id: "m_s3",
                      message: "Valid msg 3",
                      created_time: "2026-12-16T05:02:00+0000",
                      from: { id: "u_s3", name: "S3" },
                    },
                  ],
                  paging: { next: "http://169.254.169.254/latest/meta-data/" },
                },
              },
              {
                id: "t_ssrf_scheme",
                updated_time: "2026-12-16T05:03:00+0000",
                participants: { data: [{ id: "u_s4", name: "S4" }] },
                messages: {
                  data: [
                    {
                      id: "m_s4",
                      message: "Valid msg 4",
                      created_time: "2026-12-16T05:03:00+0000",
                      from: { id: "u_s4", name: "S4" },
                    },
                  ],
                  paging: { next: `https://127.0.0.1:${server.port}/v21.0/wrong_scheme` },
                },
              },
            ],
            // Root conversation paging.next also tries SSRF to sentinel
            paging: { next: `http://127.0.0.1:${sentinel.port}/v21.0/steal_root` },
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
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );

      expect(res.exitCode).toBe(0);
      expect(sentinelHits).toBe(0);
      expect(res.stdout).not.toContain(pageToken);
      expect(res.stderr).not.toContain(pageToken);

      const j = JSON.parse(res.stdout.trim()).ok;
      expect(j.messenger_conversations_checked).toBe(4);
      expect(j.messenger_messages_ingested).toBe(4);
      expect(j.messenger_updated_conversation_ids.length).toBe(4);
    } finally {
      server.stop(true);
      sentinel.stop(true);
      db.close();
    }
  });

  test("HTTP 401 & Graph error 190 mark token_status='expired', redact Bearer token, skip disabled/expired pages, handle 404 gracefully", async () => {
    const masterKey = randomBytes(32);
    const token401 = "EAA_SECRET_401_SHOULD_NEVER_LEAK";
    const token190 = "EAA_SECRET_190_SHOULD_NEVER_LEAK";
    const token404 = "EAA_SECRET_404_SHOULD_NEVER_LEAK";
    const tokenDisabled = "EAA_SECRET_DISABLED_NEVER_CALLED";
    const dataDir = join(tmpRoot, "errors");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    // Account 51: returns HTTP 401
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (51, 'messenger', 'p_401', 'Page 401', 1, 'connected', ?, ?)`,
    ).run(now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (51, 'p_401', ?, 'valid', ?, ?)`,
    ).run(sealPageToken(masterKey, 51, "p_401", token401), now, now);

    // Account 52: returns Graph error 190 (with token echoed in error body to test redaction)
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (52, 'messenger', 'p_190', 'Page 190', 1, 'connected', ?, ?)`,
    ).run(now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (52, 'p_190', ?, 'valid', ?, ?)`,
    ).run(sealPageToken(masterKey, 52, "p_190", token190), now, now);

    // Account 53: returns HTTP 404 (must handle gracefully, keep valid, failed=0)
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (53, 'messenger', 'p_404', 'Page 404', 1, 'connected', ?, ?)`,
    ).run(now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (53, 'p_404', ?, 'valid', ?, ?)`,
    ).run(sealPageToken(masterKey, 53, "p_404", token404), now, now);

    // Account 54: disabled (enabled=0) -> must never be called
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (54, 'messenger', 'p_disabled', 'Page Disabled', 0, 'connected', ?, ?)`,
    ).run(now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (54, 'p_disabled', ?, 'valid', ?, ?)`,
    ).run(sealPageToken(masterKey, 54, "p_disabled", tokenDisabled), now, now);

    // Account 55: already revoked -> must never be called
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (55, 'messenger', 'p_revoked', 'Page Revoked', 1, 'connected', ?, ?)`,
    ).run(now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (55, 'p_revoked', ?, 'revoked', ?, ?)`,
    ).run(sealPageToken(masterKey, 55, "p_revoked", tokenDisabled), now, now);

    const calledPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        calledPaths.push(url.pathname);
        if (url.pathname === "/v21.0/p_401/conversations") {
          return new Response(
            JSON.stringify({
              error: { message: `Unauthorized Bearer ${token401}`, code: 401 },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname === "/v21.0/p_190/conversations") {
          return new Response(
            JSON.stringify({
              error: {
                message: `Error validating access token: ${token190}`,
                type: "OAuthException",
                code: 190,
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname === "/v21.0/p_404/conversations") {
          return new Response("Not Found", { status: 404 });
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
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );

      expect(res.exitCode).toBe(0);
      const j = JSON.parse(res.stdout.trim()).ok;
      // 404 & token errors must not break comment automation `failed` counter
      expect(j.failed).toBe(0);
      expect(j.messenger_messages_ingested).toBe(0);
      expect(j.messenger_updated_conversation_ids).toEqual([]);

      // Disabled and revoked pages must never be requested
      expect(calledPaths.some((p) => p.includes("p_disabled"))).toBe(false);
      expect(calledPaths.some((p) => p.includes("p_revoked"))).toBe(false);

      // Verify token_status transitions in DB
      const statusOf = (pid: string) =>
        (
          db
            .query(`SELECT token_status FROM facebook_page_tokens WHERE page_id = ?`)
            .get(pid) as any
        ).token_status;
      expect(statusOf("p_401")).toBe("expired");
      expect(statusOf("p_190")).toBe("expired");
      expect(statusOf("p_404")).toBe("valid");
      expect(statusOf("p_disabled")).toBe("valid");
      expect(statusOf("p_revoked")).toBe("revoked");

      // Zero Bearer token leakage in stdout, stderr, or channel_accounts.last_error
      const allSecrets = [token401, token190, token404, tokenDisabled];
      const err401 = (
        db.query(`SELECT COALESCE(last_error, '') AS e FROM channel_accounts WHERE id = 51`).get() as any
      ).e as string;
      const err190 = (
        db.query(`SELECT COALESCE(last_error, '') AS e FROM channel_accounts WHERE id = 52`).get() as any
      ).e as string;
      expect(err401).toContain("[REDACTED]");
      expect(err190).toContain("[REDACTED]");
      const allLastErrors = (
        db.query(`SELECT COALESCE(last_error, '') AS e FROM channel_accounts`).all() as any[]
      )
        .map((r) => r.e)
        .join("\n");
      for (const secret of allSecrets) {
        expect(res.stdout).not.toContain(secret);
        expect(res.stderr).not.toContain(secret);
        expect(allLastErrors).not.toContain(secret);
      }
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("caps messenger_updated_conversation_ids at 50, normalizes TZ day/year rollover, escapes content_json, and resets per cycle in --loop", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_EDGE_CASES_TOKEN_007";
    const pageId = "4411223344";
    const dataDir = join(tmpRoot, "edge_cases");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-16T00:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (60, 'messenger', ?, 'Shop Edge', 1, 'connected', ?, ?)`,
    ).run(pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (60, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 60, pageId, pageToken), now, now);

    // 55 conversations in one page -> messenger_updated_conversation_ids must be capped at 50
    const manyConvs = Array.from({ length: 55 }, (_, i) => ({
      id: `t_cap_${i + 1}`,
      updated_time: "2026-01-01T02:00:00+0700",
      participants: { data: [{ id: `psid_cap_${i + 1}`, name: `Cap User ${i + 1}` }] },
      messages: {
        data: [
          {
            id: `m_cap_${i + 1}`,
            message: i === 0 ? 'Quote "hi" \\ slash\nnewline' : `Hello ${i + 1}`,
            created_time: "2026-01-01T02:00:00+0700",
            from: { id: `psid_cap_${i + 1}`, name: `Cap User ${i + 1}` },
          },
        ],
      },
    }));

    let loopPhase = false;
    let loopHits = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          if (loopPhase) {
            loopHits++;
            if (loopHits >= 2) {
              return Response.json({
                data: [
                  {
                    id: "t_cap_1",
                    updated_time: "2026-01-01T03:00:00+0700",
                    participants: { data: [{ id: "psid_cap_1", name: "Cap User 1" }] },
                    messages: {
                      data: [
                        {
                          id: "m_loop_live_1",
                          message: "Arrived while in --loop",
                          created_time: "2026-01-01T03:00:00+0700",
                          from: { id: "psid_cap_1", name: "Cap User 1" },
                        },
                      ],
                    },
                  },
                ],
              });
            }
          }
          return Response.json({ data: manyConvs });
        }
        return Response.json({ data: [] });
      },
    });

    try {
      const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
      const res = await runPoller(
        [
          "--data-dir",
          dataDir,
          "--secret-store",
          "env",
          "--once",
          "--graph-base-url",
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        env,
      );
      expect(res.exitCode).toBe(0);
      const j = JSON.parse(res.stdout.trim()).ok;
      expect(j.messenger_conversations_checked).toBe(55);
      expect(j.messenger_messages_ingested).toBe(55);
      expect(j.messenger_updated_conversation_ids.length).toBe(50);
      // Verify uniqueness of returned conversation IDs
      expect(new Set(j.messenger_updated_conversation_ids).size).toBe(50);

      // Verify TZ year/month/day rollover: 2026-01-01T02:00:00+0700 -> 2025-12-31T19:00:00Z
      const m0 = db
        .query(`SELECT text_content, content_json, provider_timestamp FROM messages WHERE provider_message_id = 'm_cap_1'`)
        .get() as any;
      expect(m0.provider_timestamp).toBe("2025-12-31T19:00:00Z");
      const parsedContentJson = JSON.parse(m0.content_json);
      expect(parsedContentJson.text).toBe('Quote "hi" \\ slash\nnewline');

      // Run in --loop mode across multiple cycles: verify live message ingest, 0 FD leak, and clean SIGTERM exit 0
      loopPhase = true;
      const proc = Bun.spawn(
        [
          pollerBin,
          "--data-dir",
          dataDir,
          "--secret-store",
          "env",
          "--graph-base-url",
          `http://127.0.0.1:${server.port}/v21.0`,
          "--loop",
          "--interval-ms",
          "80",
        ],
        { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );

      try {
        const t0 = Date.now();
        while (loopHits < 2 && Date.now() - t0 < 4000) await Bun.sleep(40);
        expect(loopHits).toBeGreaterThanOrEqual(2);
        const fds1 = readdirSync(`/proc/${proc.pid}/fd`).length;

        const targetHits = loopHits + 3;
        const t1 = Date.now();
        while (loopHits < targetHits && Date.now() - t1 < 4000) await Bun.sleep(40);
        expect(loopHits).toBeGreaterThanOrEqual(targetHits);
        const fds2 = readdirSync(`/proc/${proc.pid}/fd`).length;
        expect(fds2).toBeLessThanOrEqual(fds1);

        proc.kill("SIGTERM");
        const exitCode = await Promise.race([proc.exited, Bun.sleep(3000).then(() => -999)]);
        expect(exitCode).toBe(0);

        const liveMsg = db
          .query(`SELECT text_content, provider_timestamp FROM messages WHERE provider_message_id = 'm_loop_live_1'`)
          .get() as any;
        expect(liveMsg).toBeDefined();
        expect(liveMsg.text_content).toBe("Arrived while in --loop");
        expect(liveMsg.provider_timestamp).toBe("2025-12-31T20:00:00Z");
      } finally {
        try { proc.kill("SIGKILL"); } catch { /* already exited */ }
      }
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("RS #435: reaction removal lifecycle (upsert -> partial remove -> swap -> remove all -> re-react -> strict idempotency & cross-message isolation)", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RX_REMOVAL_435_TOKEN_1";
    const pageId = "4351001001";
    const dataDir = join(tmpRoot, "rs435_rx_removal");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-18T01:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status, created_at, updated_at)
       VALUES (4351, 'messenger', ?, 'Shop RX 435', ?, 1, 'connected', ?, ?)`,
    ).run(pageId, pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4351, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4351, pageId, pageToken), now, now);

    const parseLines = (stdout: string) => {
      const rawLines = stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean);
      const events: any[] = [];
      let ok: any = null;
      for (const line of rawLines) {
        const obj = JSON.parse(line);
        if (obj.event !== undefined) events.push(obj);
        if (obj.ok !== undefined) ok = obj.ok;
      }
      return { rawLines, events, ok };
    };

    let phase: "upsert" | "remove_one" | "swap" | "remove_all" | "re_react" = "upsert";
    let threadUpdatedTime = "2026-12-18T02:00:00+0000";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          const baseParticipants = {
            data: [
              { id: pageId, name: "Shop RX 435" },
              { id: "psid_u1", name: "Minh Anh" },
            ],
          };
          let msgs: any[] = [];
          if (phase === "upsert") {
            msgs = [
              {
                id: "m_435_a",
                message: "Chao shop!",
                created_time: "2026-12-18T01:50:00+0000",
                from: { id: "psid_u1", name: "Minh Anh" },
                // Includes real Graph paging.cursors WITHOUT paging.next -> still complete snapshot
                reactions: {
                  data: [
                    { reaction: "LOVE", emoji: "❤️", user: { id: "psid_u1", name: "Minh Anh" } },
                    { reaction: "HAHA", user: { id: "psid_u1", name: "Minh Anh" } },
                    { reaction: "LIKE", emoji: "👍", user: { id: "psid_u2", name: "Khach 2" } },
                  ],
                  paging: { cursors: { before: "cur_b", after: "cur_a" } },
                },
              },
              {
                id: "m_435_b",
                message: "Tin khac trong cung thread",
                created_time: "2026-12-18T01:55:00+0000",
                from: { id: pageId, name: "Shop RX 435" },
                reactions: [
                  { reaction: "WOW", user: { id: "psid_u1" } },
                  { reaction: "ANGRY", user: { id: "psid_u2" } },
                ],
              },
            ];
          } else if (phase === "remove_one") {
            // Only m_435_a appears in this delta; psid_u1 removed HAHA. m_435_b omitted -> untouched!
            msgs = [
              {
                id: "m_435_a",
                message: "Chao shop!",
                created_time: "2026-12-18T01:50:00+0000",
                from: { id: "psid_u1", name: "Minh Anh" },
                reactions: {
                  data: [
                    { reaction: "LOVE", emoji: "❤️", user: { id: "psid_u1", name: "Minh Anh" } },
                    { reaction: "LIKE", emoji: "👍", user: { id: "psid_u2", name: "Khach 2" } },
                  ],
                  paging: { cursors: { before: "cur_b2", after: "cur_a2" } },
                },
              },
            ];
          } else if (phase === "swap") {
            // psid_u2 swaps 👍 -> SAD (cry)
            msgs = [
              {
                id: "m_435_a",
                message: "Chao shop!",
                created_time: "2026-12-18T01:50:00+0000",
                from: { id: "psid_u1", name: "Minh Anh" },
                reactions: {
                  data: [
                    { reaction: "LOVE", emoji: "❤️", user: { id: "psid_u1", name: "Minh Anh" } },
                    { reaction: "SAD", user: { id: "psid_u2", name: "Khach 2" } },
                  ],
                },
              },
            ];
          } else if (phase === "remove_all") {
            // m_435_a uses { data: [] }, m_435_b uses direct []
            msgs = [
              {
                id: "m_435_a",
                message: "Chao shop!",
                created_time: "2026-12-18T01:50:00+0000",
                from: { id: "psid_u1", name: "Minh Anh" },
                reactions: { data: [] },
              },
              {
                id: "m_435_b",
                message: "Tin khac trong cung thread",
                created_time: "2026-12-18T01:55:00+0000",
                from: { id: pageId, name: "Shop RX 435" },
                reactions: [],
              },
            ];
          } else if (phase === "re_react") {
            // Re-react previously soft-removed reactions on m_435_a (psid_u1:haha + psid_u2:👍)
            msgs = [
              {
                id: "m_435_a",
                message: "Chao shop!",
                created_time: "2026-12-18T01:50:00+0000",
                from: { id: "psid_u1", name: "Minh Anh" },
                reactions: {
                  data: [
                    { reaction: "HAHA", user: { id: "psid_u1", name: "Minh Anh" } },
                    { reaction: "LIKE", emoji: "👍", user: { id: "psid_u2", name: "Khach 2" } },
                  ],
                },
              },
            ];
          }
          return Response.json({
            data: [{ id: "t_435_1", updated_time: threadUpdatedTime, participants: baseParticipants, messages: { data: msgs } }],
          });
        }
        return Response.json({ data: [] });
      },
    });

    const args = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
    const activeOf = (mid: number) =>
      (
        db
          .query(
            "SELECT actor_external_id, reaction FROM message_reactions WHERE message_id = ? AND removed_at IS NULL ORDER BY actor_external_id, reaction",
          )
          .all(mid) as Array<{ actor_external_id: string; reaction: string }>
      ).map((r) => `${r.actor_external_id}:${r.reaction}`);
    const removedOf = (mid: number) =>
      (
        db
          .query(
            "SELECT actor_external_id, reaction, removed_at FROM message_reactions WHERE message_id = ? AND removed_at IS NOT NULL ORDER BY actor_external_id, reaction",
          )
          .all(mid) as Array<{ actor_external_id: string; reaction: string; removed_at: string }>
      );

    try {
      // 1) Initial upsert
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      const p1 = parseLines(r1.stdout);
      expect(p1.ok.messenger_messages_ingested).toBe(2);

      const convId = (db.query("SELECT id FROM channel_conversations WHERE external_thread_id = 't_435_1'").get() as any).id as number;
      const idA = (db.query("SELECT id FROM messages WHERE provider_message_id = 'm_435_a'").get() as any).id as number;
      const idB = (db.query("SELECT id FROM messages WHERE provider_message_id = 'm_435_b'").get() as any).id as number;

      expect(activeOf(idA)).toEqual(["psid_u1:haha", "psid_u1:❤️", "psid_u2:👍"]);
      expect(activeOf(idB)).toEqual(["psid_u1:wow", "psid_u2:angry"]);
      expect(p1.events.filter((e) => e.data?.reason === "reaction").map((e) => e.data.messageId)).toEqual([idA, idB]);

      // 2) Partial remove: remove 1 reaction (psid_u1:haha) on m_435_a; m_435_b untouched
      phase = "remove_one";
      threadUpdatedTime = "2026-12-18T02:05:00+0000";
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      const p2 = parseLines(r2.stdout);
      expect(p2.ok.messenger_messages_ingested).toBe(0);
      expect(p2.ok.messenger_updated_conversation_ids).toEqual([convId]);
      expect(p2.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idA },
        },
      ]);
      expect(activeOf(idA)).toEqual(["psid_u1:❤️", "psid_u2:👍"]);
      const rem2 = removedOf(idA);
      expect(rem2).toHaveLength(1);
      expect(rem2[0]!.actor_external_id).toBe("psid_u1");
      expect(rem2[0]!.reaction).toBe("haha");
      expect(rem2[0]!.removed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(activeOf(idB)).toEqual(["psid_u1:wow", "psid_u2:angry"]);
      expect(removedOf(idB)).toHaveLength(0);

      // 3) Strict idempotency after partial removal (force re-scan via last_synced_at = NULL)
      db.exec("UPDATE channel_conversations SET last_synced_at = NULL");
      const r3 = await runPoller(args, env);
      expect(r3.exitCode).toBe(0);
      const p3 = parseLines(r3.stdout);
      expect(p3.events).toHaveLength(0);
      expect(p3.rawLines).toHaveLength(1);
      expect(p3.ok.messenger_updated_conversation_ids).toEqual([]);
      expect(removedOf(idA)[0]!.removed_at).toBe(rem2[0]!.removed_at);

      // 4) Emoji swap by same actor: psid_u2 swaps 👍 -> cry (single invalidation event for idA)
      phase = "swap";
      threadUpdatedTime = "2026-12-18T02:10:00+0000";
      const r4 = await runPoller(args, env);
      expect(r4.exitCode).toBe(0);
      const p4 = parseLines(r4.stdout);
      expect(p4.ok.messenger_updated_conversation_ids).toEqual([convId]);
      expect(p4.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idA },
        },
      ]);
      expect(activeOf(idA)).toEqual(["psid_u1:❤️", "psid_u2:cry"]);
      expect(removedOf(idA).map((r) => `${r.actor_external_id}:${r.reaction}`)).toEqual(["psid_u1:haha", "psid_u2:👍"]);

      // 5) Remove ALL reactions ({ data: [] } on m_435_a, direct [] on m_435_b)
      phase = "remove_all";
      threadUpdatedTime = "2026-12-18T02:15:00+0000";
      const r5 = await runPoller(args, env);
      expect(r5.exitCode).toBe(0);
      const p5 = parseLines(r5.stdout);
      expect(p5.ok.messenger_updated_conversation_ids).toEqual([convId]);
      expect(p5.events.map((e) => e.data)).toEqual([
        { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idA },
        { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idB },
      ]);
      expect(activeOf(idA)).toEqual([]);
      expect(activeOf(idB)).toEqual([]);
      expect(removedOf(idA)).toHaveLength(4);
      expect(removedOf(idB)).toHaveLength(2);

      // 6) Idempotent re-sync when 0 active reactions remain
      db.exec("UPDATE channel_conversations SET last_synced_at = NULL");
      const r6 = await runPoller(args, env);
      expect(r6.exitCode).toBe(0);
      const p6 = parseLines(r6.stdout);
      expect(p6.events).toHaveLength(0);
      expect(p6.rawLines).toHaveLength(1);
      expect(p6.ok.messenger_updated_conversation_ids).toEqual([]);

      // 7) Re-react (thả lại reaction đã gỡ: psid_u1:haha & psid_u2:👍)
      phase = "re_react";
      threadUpdatedTime = "2026-12-18T02:20:00+0000";
      const r7 = await runPoller(args, env);
      expect(r7.exitCode).toBe(0);
      const p7 = parseLines(r7.stdout);
      expect(p7.ok.messenger_updated_conversation_ids).toEqual([convId]);
      expect(p7.events).toEqual([
        {
          event: "conversation-invalidated",
          data: { conversationId: convId, leadId: null, channel: "messenger", reason: "reaction", messageId: idA },
        },
      ]);
      expect(activeOf(idA)).toEqual(["psid_u1:haha", "psid_u2:👍"]);
      expect(removedOf(idA).map((r) => `${r.actor_external_id}:${r.reaction}`)).toEqual(["psid_u1:❤️", "psid_u2:cry"]);
      expect(activeOf(idB)).toEqual([]);
      // Zero duplicate rows created on re-react (still 4 total rows for idA, 2 for idB)
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE message_id = ?").get(idA) as any).c).toBe(4);

      // 8) Idempotent re-sync after re-react
      db.exec("UPDATE channel_conversations SET last_synced_at = NULL");
      const r8 = await runPoller(args, env);
      expect(r8.exitCode).toBe(0);
      const p8 = parseLines(r8.stdout);
      expect(p8.events).toHaveLength(0);
      expect(p8.rawLines).toHaveLength(1);
      expect(p8.ok.messenger_updated_conversation_ids).toEqual([]);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("RS #435: safety guards preserve active reactions on missing field, null/{}, inline error, paging.next, unknown schema, HTTP 400 fallback & HTTP 500", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RX_GUARD_435_TOKEN_2";
    const pageId = "4352002002";
    const dataDir = join(tmpRoot, "rs435_rx_guards");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-18T01:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status, created_at, updated_at)
       VALUES (4352, 'messenger', ?, 'Shop RX Guard', ?, 1, 'connected', ?, ?)`,
    ).run(pageId, pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4352, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4352, pageId, pageToken), now, now);

    const parseLines = (stdout: string) => {
      const rawLines = stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean);
      const events: any[] = [];
      let ok: any = null;
      for (const line of rawLines) {
        const obj = JSON.parse(line);
        if (obj.event !== undefined) events.push(obj);
        if (obj.ok !== undefined) ok = obj.ok;
      }
      return { rawLines, events, ok };
    };

    let guardMode: "seed" | "missing_null_emptyobj" | "error_paging_unknown" | "http400_fallback" | "http500" = "seed";
    let updatedTime = "2026-12-18T03:00:00+0000";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          if (guardMode === "http500") {
            return Response.json({ error: { message: "Internal error", code: 2 } }, { status: 500 });
          }
          if (guardMode === "http400_fallback") {
            if (url.search.includes("reactions")) {
              return Response.json(
                { error: { message: "(#100) Tried accessing nonexisting field (reactions)", code: 100 } },
                { status: 400 },
              );
            }
            // Even if a degraded legacy endpoint somehow returns reactions: [], fallback flag must block removal!
            return Response.json({
              data: [
                {
                  id: "t_guard_1",
                  updated_time: updatedTime,
                  participants: { data: [{ id: pageId, name: "Shop RX Guard" }, { id: "psid_g1", name: "Guard User" }] },
                  messages: {
                    data: [
                      {
                        id: "m_g_1",
                        message: "Tin 1",
                        created_time: "2026-12-18T02:50:00+0000",
                        from: { id: "psid_g1", name: "Guard User" },
                        reactions: { data: [] },
                      },
                      {
                        id: "m_g_2",
                        message: "Tin 2",
                        created_time: "2026-12-18T02:51:00+0000",
                        from: { id: "psid_g1", name: "Guard User" },
                      },
                    ],
                  },
                },
              ],
            });
          }

          let msgs: any[] = [];
          if (guardMode === "seed") {
            msgs = [
              {
                id: "m_g_1",
                message: "Tin 1",
                created_time: "2026-12-18T02:50:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                reactions: { data: [{ reaction: "LOVE", user: { id: "psid_g1" } }] },
              },
              {
                id: "m_g_2",
                message: "Tin 2",
                created_time: "2026-12-18T02:51:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                reactions: { data: [{ reaction: "LIKE", emoji: "👍", user: { id: "psid_g2" } }] },
              },
              {
                id: "m_g_3",
                message: "Tin 3",
                created_time: "2026-12-18T02:52:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                reactions: { data: [{ reaction: "WOW", user: { id: "psid_g3" } }] },
              },
            ];
          } else if (guardMode === "missing_null_emptyobj") {
            msgs = [
              {
                id: "m_g_1",
                message: "Tin 1",
                created_time: "2026-12-18T02:50:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                // reactions key omitted completely
              },
              {
                id: "m_g_2",
                message: "Tin 2",
                created_time: "2026-12-18T02:51:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                reactions: null,
              },
              {
                id: "m_g_3",
                message: "Tin 3",
                created_time: "2026-12-18T02:52:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                reactions: {},
              },
            ];
          } else if (guardMode === "error_paging_unknown") {
            msgs = [
              {
                id: "m_g_1",
                message: "Tin 1",
                created_time: "2026-12-18T02:50:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                // Inline error object inside reactions
                reactions: { error: { message: "permission missing", code: 200 }, data: [] },
              },
              {
                id: "m_g_2",
                message: "Tin 2",
                created_time: "2026-12-18T02:51:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                // Paginated reactions (paging.next present) -> upsert new item, NEVER delete un-fetched psid_g2:👍
                reactions: {
                  data: [{ reaction: "HAHA", user: { id: "psid_g_page1" } }],
                  paging: { next: "https://graph.facebook.com/v26.0/m_g_2/reactions?after=page2" },
                },
              },
              {
                id: "m_g_3",
                message: "Tin 3",
                created_time: "2026-12-18T02:52:00+0000",
                from: { id: "psid_g1", name: "Guard User" },
                // Non-empty array with unknown/unparseable schema -> must NOT wipe existing reaction
                reactions: { data: [{ unknown_future_field: "xyz" }] },
              },
            ];
          }
          return Response.json({
            data: [
              {
                id: "t_guard_1",
                updated_time: updatedTime,
                participants: { data: [{ id: pageId, name: "Shop RX Guard" }, { id: "psid_g1", name: "Guard User" }] },
                messages: { data: msgs },
              },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    });

    const args = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
    const allActive = () =>
      (
        db
          .query(
            `SELECT m.provider_message_id pmid, mr.actor_external_id actor, mr.reaction
             FROM message_reactions mr
             JOIN messages m ON m.id = mr.message_id
             WHERE mr.removed_at IS NULL
             ORDER BY m.provider_message_id, mr.actor_external_id, mr.reaction`,
          )
          .all() as Array<{ pmid: string; actor: string; reaction: string }>
      ).map((r) => `${r.pmid}|${r.actor}:${r.reaction}`);

    try {
      // Seed 3 active reactions across 3 messages
      const rSeed = await runPoller(args, env);
      expect(rSeed.exitCode).toBe(0);
      expect(allActive()).toEqual(["m_g_1|psid_g1:heart", "m_g_2|psid_g2:👍", "m_g_3|psid_g3:wow"]);
      const idG2 = (db.query("SELECT id FROM messages WHERE provider_message_id = 'm_g_2'").get() as any).id as number;

      // Guard A: missing key, null, {} -> 0 removals, 0 events
      guardMode = "missing_null_emptyobj";
      updatedTime = "2026-12-18T03:05:00+0000";
      const rA = await runPoller(args, env);
      expect(rA.exitCode).toBe(0);
      const pA = parseLines(rA.stdout);
      expect(pA.events).toHaveLength(0);
      expect(pA.ok.messenger_updated_conversation_ids).toEqual([]);
      expect(allActive()).toEqual(["m_g_1|psid_g1:heart", "m_g_2|psid_g2:👍", "m_g_3|psid_g3:wow"]);

      // Guard B: inline error, paging.next (partial), unknown schema -> 0 removals; paging page-1 item still upserted
      guardMode = "error_paging_unknown";
      updatedTime = "2026-12-18T03:10:00+0000";
      const rB = await runPoller(args, env);
      expect(rB.exitCode).toBe(0);
      const pB = parseLines(rB.stdout);
      expect(pB.events.map((e) => e.data.messageId)).toEqual([idG2]);
      expect(allActive()).toEqual([
        "m_g_1|psid_g1:heart",
        "m_g_2|psid_g2:👍",
        "m_g_2|psid_g_page1:haha",
        "m_g_3|psid_g3:wow",
      ]);

      // Guard C: HTTP 400 fallback without `,reactions` -> 0 removals, 0 events, token stays valid
      guardMode = "http400_fallback";
      updatedTime = "2026-12-18T03:15:00+0000";
      const rC = await runPoller(args, env);
      expect(rC.exitCode).toBe(0);
      const pC = parseLines(rC.stdout);
      expect(pC.events).toHaveLength(0);
      expect(pC.ok.messenger_updated_conversation_ids).toEqual([]);
      expect(allActive()).toEqual([
        "m_g_1|psid_g1:heart",
        "m_g_2|psid_g2:👍",
        "m_g_2|psid_g_page1:haha",
        "m_g_3|psid_g3:wow",
      ]);
      const tok = db.query("SELECT token_status FROM facebook_page_tokens WHERE page_id = ?").get(pageId) as any;
      expect(tok.token_status).toBe("valid");

      // Guard D: HTTP 500 Graph error -> 0 removals, 0 events
      guardMode = "http500";
      updatedTime = "2026-12-18T03:20:00+0000";
      const rD = await runPoller(args, env);
      expect(rD.exitCode).toBe(0);
      const pD = parseLines(rD.stdout);
      expect(pD.events).toHaveLength(0);
      expect(allActive()).toEqual([
        "m_g_1|psid_g1:heart",
        "m_g_2|psid_g2:👍",
        "m_g_2|psid_g_page1:haha",
        "m_g_3|psid_g3:wow",
      ]);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NOT NULL").get() as any).c).toBe(0);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("RS #435 B1/N1 regression: unusable user/users (null, [], {}, {data:[]}) & empty labels disable reconcile with 0 removed_at and 0 fake fb_user rows", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_SECRET_RX_B1_REG_435_TOKEN_3";
    const pageId = "4353003003";
    const dataDir = join(tmpRoot, "rs435_rx_b1_reg");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const now = "2026-12-18T01:00:00Z";

    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, self_external_id, enabled, connection_status, created_at, updated_at)
       VALUES (4353, 'messenger', ?, 'Shop RX B1 Guard', ?, 1, 'connected', ?, ?)`,
    ).run(pageId, pageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (4353, ?, ?, 'valid', ?, ?)`,
    ).run(pageId, sealPageToken(masterKey, 4353, pageId, pageToken), now, now);

    const parseLines = (stdout: string) => {
      const rawLines = stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean);
      const events: any[] = [];
      let ok: any = null;
      for (const line of rawLines) {
        const obj = JSON.parse(line);
        if (obj.event !== undefined) events.push(obj);
        if (obj.ok !== undefined) ok = obj.ok;
      }
      return { rawLines, events, ok };
    };

    let mode: "seed" | "b1_primary" | "b1_secondary" | "positive_control" = "seed";
    let updatedTime = "2026-12-18T05:00:00+0000";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v26.0/${pageId}/conversations`) {
          let msgs: any[] = [];
          if (mode === "seed") {
            msgs = [
              {
                id: "m_b1_1",
                message: "Tin B1-1",
                created_time: "2026-12-18T04:50:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "WOW", user: { id: "psid_b1" } }] },
              },
              {
                id: "m_b1_2",
                message: "Tin B1-2",
                created_time: "2026-12-18T04:51:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "LOVE", user: { id: "psid_b2" } }] },
              },
              {
                id: "m_b1_3",
                message: "Tin B1-3",
                created_time: "2026-12-18T04:52:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "HAHA", user: { id: "psid_b3" } }] },
              },
              {
                id: "m_b1_4",
                message: "Tin B1-4",
                created_time: "2026-12-18T04:53:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "ANGRY", user: { id: "psid_b4" } }] },
              },
              {
                id: "m_b1_5",
                message: "Tin B1-5",
                created_time: "2026-12-18T04:54:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: {
                  data: [
                    { reaction: "LOVE", user: { id: "psid_b5_keep" } },
                    { reaction: "WOW", user: { id: "psid_b5_other" } },
                  ],
                },
              },
            ];
          } else if (mode === "b1_primary") {
            // Exact B1 + N1 regression matrix:
            // - m_b1_1: {reaction:"WOW", users:null}
            // - m_b1_2: {reaction:"LOVE", users:[]}
            // - m_b1_3: {reaction:"HAHA", users:{}}
            // - m_b1_4: {reaction:"ANGRY", user:null}
            // - m_b1_5: valid item + empty normalized label item (N1)
            msgs = [
              {
                id: "m_b1_1",
                message: "Tin B1-1",
                created_time: "2026-12-18T04:50:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "WOW", users: null }] },
              },
              {
                id: "m_b1_2",
                message: "Tin B1-2",
                created_time: "2026-12-18T04:51:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "LOVE", users: [] }] },
              },
              {
                id: "m_b1_3",
                message: "Tin B1-3",
                created_time: "2026-12-18T04:52:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "HAHA", users: {} }] },
              },
              {
                id: "m_b1_4",
                message: "Tin B1-4",
                created_time: "2026-12-18T04:53:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "ANGRY", user: null }] },
              },
              {
                id: "m_b1_5",
                message: "Tin B1-5",
                created_time: "2026-12-18T04:54:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: {
                  data: [
                    { reaction: "LOVE", user: { id: "psid_b5_keep" } },
                    { reaction: "   ", emoji: "   ", user: { id: "psid_b5_other" } },
                  ],
                },
              },
            ];
          } else if (mode === "b1_secondary") {
            // Additional malformed actor shapes + mixed valid + users:null + bare empty label
            msgs = [
              {
                id: "m_b1_1",
                message: "Tin B1-1",
                created_time: "2026-12-18T04:50:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "WOW", users: { data: [] } }] },
              },
              {
                id: "m_b1_2",
                message: "Tin B1-2",
                created_time: "2026-12-18T04:51:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "LOVE", users: { data: null } }] },
              },
              {
                id: "m_b1_3",
                message: "Tin B1-3",
                created_time: "2026-12-18T04:52:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "HAHA", users: [null] }] },
              },
              {
                id: "m_b1_4",
                message: "Tin B1-4",
                created_time: "2026-12-18T04:53:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "ANGRY", user: "not_an_object" }] },
              },
              {
                id: "m_b1_5",
                message: "Tin B1-5",
                created_time: "2026-12-18T04:54:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: {
                  data: [
                    { reaction: "LOVE", user: { id: "psid_b5_keep" } },
                    { reaction: "WOW", users: null },
                  ],
                },
              },
            ];
          } else {
            // Positive control:
            // - m_b1_6 omits BOTH user & users keys -> anonymous fb_user fallback STILL works
            // - m_b1_4 sends explicit empty data:[] -> legitimate removal STILL works
            msgs = [
              {
                id: "m_b1_4",
                message: "Tin B1-4",
                created_time: "2026-12-18T04:53:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [] },
              },
              {
                id: "m_b1_6",
                message: "Tin B1-6 anonymous",
                created_time: "2026-12-18T04:55:00+0000",
                from: { id: "psid_b1", name: "User B1" },
                reactions: { data: [{ reaction: "LOVE" }] },
              },
            ];
          }
          return Response.json({
            data: [
              {
                id: "t_b1_guard",
                updated_time: updatedTime,
                participants: {
                  data: [
                    { id: pageId, name: "Shop RX B1 Guard" },
                    { id: "psid_b1", name: "User B1" },
                  ],
                },
                messages: { data: msgs },
              },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    });

    const args = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];
    const env = cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") });
    const allActive = () =>
      (
        db
          .query(
            `SELECT m.provider_message_id pmid, mr.actor_external_id actor, mr.reaction
             FROM message_reactions mr
             JOIN messages m ON m.id = mr.message_id
             WHERE mr.removed_at IS NULL
             ORDER BY m.provider_message_id, mr.actor_external_id, mr.reaction`,
          )
          .all() as Array<{ pmid: string; actor: string; reaction: string }>
      ).map((r) => `${r.pmid}|${r.actor}:${r.reaction}`);

    const expectedSeeded = [
      "m_b1_1|psid_b1:wow",
      "m_b1_2|psid_b2:heart",
      "m_b1_3|psid_b3:haha",
      "m_b1_4|psid_b4:angry",
      "m_b1_5|psid_b5_keep:heart",
      "m_b1_5|psid_b5_other:wow",
    ];

    try {
      // 1) Seed 6 active reactions across 5 messages
      const rSeed = await runPoller(args, env);
      expect(rSeed.exitCode).toBe(0);
      expect(allActive()).toEqual(expectedSeeded);

      // 2) Primary B1 + N1 cases: users:null, users:[], users:{}, user:null, empty label
      mode = "b1_primary";
      updatedTime = "2026-12-18T05:05:00+0000";
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      const p1 = parseLines(r1.stdout);
      expect(p1.events).toHaveLength(0);
      expect(p1.ok.messenger_updated_conversation_ids).toEqual([]);
      expect(allActive()).toEqual(expectedSeeded);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NOT NULL").get() as any).c).toBe(0);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE actor_external_id = 'fb_user'").get() as any).c).toBe(0);

      // 3) Secondary malformed actor shapes: users:{data:[]}, users:{data:null}, users:[null], user:"str", mixed valid+users:null
      mode = "b1_secondary";
      updatedTime = "2026-12-18T05:10:00+0000";
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      const p2 = parseLines(r2.stdout);
      expect(p2.events).toHaveLength(0);
      expect(p2.ok.messenger_updated_conversation_ids).toEqual([]);
      expect(allActive()).toEqual(expectedSeeded);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NOT NULL").get() as any).c).toBe(0);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE actor_external_id = 'fb_user'").get() as any).c).toBe(0);

      // 4) Positive control: absent user+users still falls back to fb_user; explicit data:[] still removes
      mode = "positive_control";
      updatedTime = "2026-12-18T05:15:00+0000";
      const r3 = await runPoller(args, env);
      expect(r3.exitCode).toBe(0);
      expect(allActive()).toEqual([
        "m_b1_1|psid_b1:wow",
        "m_b1_2|psid_b2:heart",
        "m_b1_3|psid_b3:haha",
        "m_b1_5|psid_b5_keep:heart",
        "m_b1_5|psid_b5_other:wow",
        "m_b1_6|fb_user:heart",
      ]);
      expect((db.query("SELECT COUNT(*) c FROM message_reactions WHERE removed_at IS NOT NULL").get() as any).c).toBe(1);
    } finally {
      server.stop(true);
      db.close();
    }
  });
});
