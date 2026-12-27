import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

function seedMessengerPage(
  db: Database,
  masterKey: Buffer,
  accountId: number,
  pageId: string,
  pageToken: string,
  displayName = `Page ${accountId}`,
): void {
  const now = "2026-12-16T00:00:00Z";
  db.query(
    `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
     VALUES (?, 'messenger', ?, ?, 1, 'connected', ?, ?)`,
  ).run(accountId, pageId, displayName, now, now);
  db.query(
    `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
     VALUES (?, ?, ?, 'valid', ?, ?)`,
  ).run(accountId, pageId, sealPageToken(masterKey, accountId, pageId, pageToken), now, now);
}

let pollerBin = "";
let tmpRoot = "";

function parsePollerLines(stdout: string): { events: Record<string, any>[]; ok: Record<string, any> | null; rawLines: string[] } {
  const rawLines = stdout
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const events: Record<string, any>[] = [];
  let ok: Record<string, any> | null = null;
  for (const line of rawLines) {
    const parsed = JSON.parse(line);
    if (parsed.event !== undefined) events.push(parsed);
    if (parsed.ok !== undefined) ok = parsed.ok;
  }
  return { events, ok, rawLines };
}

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

describe("rsale-fb-poller Messenger 1:1 Avatar Fetch E2E (#403)", () => {
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-fbav-e2e-"));
    const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
    if (prePoller && existsSync(prePoller)) {
      pollerBin = prePoller;
      return;
    }
    const res = Bun.spawnSync(["bash", BUILD_SCRIPT, join(tmpRoot, "bin")], {
      cwd: REPO_ROOT,
      env: cleanEnv(),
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

  test("(a) fetches GET /{psid}?fields=profile_pic (and name,profile_pic for blank/fallback names), stores trimmed HTTPS URL & updates profile_synced_at", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_HAPPY_SECRET_TOKEN_101";
    const pageId = "101001122";
    const psidNamed = "550000101";
    const psidBlank = "550000102";
    const psidFallback = "550000103";
    const dataDir = join(tmpRoot, "happy");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    seedMessengerPage(db, masterKey, 101, pageId, pageToken, "Shop Avatar");
    // Unrelated Zalo account sharing the same external_id must stay untouched
    db.query(
      `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (102, 'zalo', 'zalo-102', 'Zalo Other', 1, 'connected', ?, ?)`,
    ).run(seedTs, seedTs);
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('zalo', 102, 'zalo_uid', ?, 'Zalo Same ID', ?, ?)`,
    ).run(psidNamed, seedTs, seedTs);

    // Pre-seed two Messenger identities with blank & fallback display_name
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', 101, 'facebook_psid', ?, '', ?, ?),
              ('messenger', 101, 'facebook_psid', ?, 'Facebook User 550000103', ?, ?)`,
    ).run(psidBlank, seedTs, seedTs, psidFallback, seedTs, seedTs);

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
                id: "t_av_1",
                updated_time: "2026-12-17T01:00:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Shop Avatar" },
                    { id: psidNamed, name: "Nguyen Van An" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_av_1",
                      message: "Chao shop",
                      created_time: "2026-12-17T01:00:00+0000",
                      from: { id: psidNamed, name: "Nguyen Van An" },
                    },
                  ],
                },
              },
            ],
          });
        }

        if (url.pathname === `/v21.0/${psidNamed}`) {
          // Return escaped slashes (as Meta Graph API does) + whitespace + uppercase HTTPS
          return new Response(
            `{"id":"${psidNamed}","profile_pic":"  HTTPS:\\/\\/platform-lookaside.fbsbx.com\\/platform\\/profilepic\\/?asid=${psidNamed}&ext=1766500000  "}`,
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname === `/v21.0/${psidBlank}`) {
          return Response.json({
            id: psidBlank,
            name: "Tran Thi Binh",
            profile_pic: "https://scontent.xx.fbcdn.net/v/t1.30497-1/blank_avatar.jpg",
          });
        }
        if (url.pathname === `/v21.0/${psidFallback}`) {
          return Response.json({
            id: psidFallback,
            name: "Le Minh Chau",
            profile_pic: "https://scontent.xx.fbcdn.net/v/t1.30497-1/fallback_avatar.jpg",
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

      const parsed = parsePollerLines(res.stdout);
      expect(parsed.ok).not.toBeNull();
      const ok = parsed.ok!;
      expect(ok.messenger_pages_synced).toBe(1);
      expect(ok.messenger_messages_ingested).toBe(1);
      expect(JSON.parse(parsed.rawLines[parsed.rawLines.length - 1]!).ok).toBeDefined();

      // Verify profile invalidation events emitted BEFORE final {"ok":...}
      const convNamed = db
        .query(`SELECT id FROM channel_conversations WHERE external_thread_id = 't_av_1'`)
        .get() as any;
      expect(convNamed).toBeDefined();
      const profEvents = parsed.events.filter((e) => e.event === "conversation-invalidated");
      expect(profEvents).toHaveLength(3);
      for (const ev of profEvents) {
        expect(ev.data.leadId).toBeNull();
        expect(ev.data.channel).toBe("messenger");
        expect(ev.data.reason).toBe("profile");
        expect(ev.data.messageId).toBeNull();
      }
      expect(profEvents.map((e) => e.data.conversationId).sort((a: number, b: number) => a - b)).toEqual([
        0,
        0,
        convNamed.id,
      ]);

      // Verify exact Graph API paths & Bearer auth
      const reqNamed = requests.find((r) => r.path === `/v21.0/${psidNamed}`);
      expect(reqNamed).toBeDefined();
      expect(reqNamed!.method).toBe("GET");
      expect(reqNamed!.query).toBe("?fields=profile_pic");
      expect(reqNamed!.auth).toBe(`Bearer ${pageToken}`);

      const reqBlank = requests.find((r) => r.path === `/v21.0/${psidBlank}`);
      expect(reqBlank).toBeDefined();
      expect(reqBlank!.query).toBe("?fields=name,profile_pic");

      const reqFallback = requests.find((r) => r.path === `/v21.0/${psidFallback}`);
      expect(reqFallback).toBeDefined();
      expect(reqFallback!.query).toBe("?fields=name,profile_pic");

      // Verify DB rows
      const rowNamed = db
        .query(
          `SELECT display_name, avatar_url, profile_synced_at, profile_sync_error, profile_sync_attempts, next_profile_retry_at, updated_at
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 101 AND external_id = ?`,
        )
        .get(psidNamed) as any;
      expect(rowNamed.display_name).toBe("Nguyen Van An");
      expect(rowNamed.avatar_url).toBe(
        `https://platform-lookaside.fbsbx.com/platform/profilepic/?asid=${psidNamed}&ext=1766500000`,
      );
      expect(rowNamed.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(rowNamed.profile_sync_error).toBeNull();
      expect(rowNamed.profile_sync_attempts).toBe(0);
      expect(rowNamed.next_profile_retry_at).toBeNull();
      expect(rowNamed.updated_at).toBe(rowNamed.profile_synced_at);

      const rowBlank = db
        .query(
          `SELECT display_name, avatar_url, profile_synced_at
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 101 AND external_id = ?`,
        )
        .get(psidBlank) as any;
      expect(rowBlank.display_name).toBe("Tran Thi Binh");
      expect(rowBlank.avatar_url).toBe("https://scontent.xx.fbcdn.net/v/t1.30497-1/blank_avatar.jpg");
      expect(rowBlank.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      const rowFallback = db
        .query(
          `SELECT display_name, avatar_url, profile_synced_at
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 101 AND external_id = ?`,
        )
        .get(psidFallback) as any;
      expect(rowFallback.display_name).toBe("Le Minh Chau");
      expect(rowFallback.avatar_url).toBe("https://scontent.xx.fbcdn.net/v/t1.30497-1/fallback_avatar.jpg");

      // Cross-channel Zalo row must remain completely untouched
      const zaloRow = db
        .query(`SELECT avatar_url, profile_synced_at FROM channel_identities WHERE channel = 'zalo' AND external_id = ?`)
        .get(psidNamed) as any;
      expect(zaloRow.avatar_url).toBeNull();
      expect(zaloRow.profile_synced_at).toBeNull();
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("(b) skips PSIDs that already have avatar_url or were checked within 24h TTL, and retries stale (>24h) ones with 0 duplicate calls", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_TTL_TOKEN_202";
    const pageId = "202001122";
    const dataDir = join(tmpRoot, "ttl_skip");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));

    seedMessengerPage(db, masterKey, 202, pageId, pageToken, "Shop TTL");

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"); // 1h ago
    const recentSqlite = new Date(nowMs - 2 * 60 * 60 * 1000)
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, ""); // 2h ago in SQLite space format
    const staleIso = new Date(nowMs - 30 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"); // 30h ago
    const seedTs = "2026-12-01T00:00:00Z";

    // 1. Already has avatar_url -> must NEVER be called
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at)
       VALUES ('messenger', 202, 'facebook_psid', 'psid_has_avatar', 'Has Avatar', 'https://cdn.example.test/already.jpg', ?, ?)`,
    ).run(seedTs, seedTs);
    // 2. Missing avatar, checked 1h ago (ISO format) -> within 24h TTL -> must NOT be called
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, profile_synced_at, created_at, updated_at)
       VALUES ('messenger', 202, 'facebook_psid', 'psid_recent_iso', 'Recent ISO', ?, ?, ?)`,
    ).run(recentIso, seedTs, seedTs);
    // 3. Missing avatar, checked 2h ago (SQLite space format) -> within 24h TTL -> must NOT be called
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, profile_synced_at, created_at, updated_at)
       VALUES ('messenger', 202, 'facebook_psid', 'psid_recent_space', 'Recent Space', ?, ?, ?)`,
    ).run(recentSqlite, seedTs, seedTs);
    // 4. Missing avatar, checked 30h ago -> stale (>24h) -> MUST be fetched once
    db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, profile_synced_at, profile_sync_error, profile_sync_attempts, created_at, updated_at)
       VALUES ('messenger', 202, 'facebook_psid', 'psid_stale', 'Stale User', ?, 'http_500', 2, ?, ?)`,
    ).run(staleIso, seedTs, seedTs);

    const avatarHits: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        avatarHits.push(url.pathname + url.search);
        if (url.pathname === "/v21.0/psid_stale") {
          return Response.json({
            id: "psid_stale",
            profile_pic: "https://cdn.example.test/recovered_stale.jpg",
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

      // Tick 1: ONLY psid_stale should be called
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      expect(avatarHits).toEqual(["/v21.0/psid_stale?fields=profile_pic"]);

      const staleRow = db
        .query(
          `SELECT avatar_url, profile_sync_error, profile_sync_attempts, next_profile_retry_at
           FROM channel_identities WHERE external_id = 'psid_stale'`,
        )
        .get() as any;
      expect(staleRow.avatar_url).toBe("https://cdn.example.test/recovered_stale.jpg");
      expect(staleRow.profile_sync_error).toBeNull();
      expect(staleRow.profile_sync_attempts).toBe(0);
      expect(staleRow.next_profile_retry_at).toBeNull();

      // Tick 2: 0 avatar HTTP calls
      avatarHits.length = 0;
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      expect(avatarHits).toEqual([]);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("(c) enforces strict per-tick batch limit (8 PSIDs/tick across 20 missing identities)", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_BATCH_TOKEN_303";
    const pageId = "303001122";
    const dataDir = join(tmpRoot, "batch_limit");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    seedMessengerPage(db, masterKey, 303, pageId, pageToken, "Shop Batch");

    const ins = db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', 303, 'facebook_psid', ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 20; i++) {
      ins.run(`psid_batch_${String(i).padStart(2, "0")}`, `Customer ${i}`, seedTs, seedTs);
    }

    let tickHits: string[] = [];
    const seenAll = new Set<string>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        const psid = url.pathname.replace("/v21.0/", "");
        tickHits.push(psid);
        seenAll.add(psid);
        return Response.json({
          id: psid,
          profile_pic: `https://cdn.example.test/avatars/${psid}.jpg`,
        });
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

      const filledCount = () =>
        (
          db
            .query(
              `SELECT COUNT(*) AS c FROM channel_identities
               WHERE channel = 'messenger' AND channel_account_id = 303 AND avatar_url IS NOT NULL AND avatar_url != ''`,
            )
            .get() as any
        ).c as number;

      // Tick 1: strictly capped at 8
      tickHits = [];
      expect((await runPoller(args, env)).exitCode).toBe(0);
      expect(tickHits.length).toBe(8);
      expect(filledCount()).toBe(8);

      // Tick 2: next 8 (16 total)
      tickHits = [];
      expect((await runPoller(args, env)).exitCode).toBe(0);
      expect(tickHits.length).toBe(8);
      expect(filledCount()).toBe(16);

      // Tick 3: remaining 4 (20 total)
      tickHits = [];
      expect((await runPoller(args, env)).exitCode).toBe(0);
      expect(tickHits.length).toBe(4);
      expect(filledCount()).toBe(20);
      expect(seenAll.size).toBe(20);

      // Tick 4: 0 extra calls
      tickHits = [];
      expect((await runPoller(args, env)).exitCode).toBe(0);
      expect(tickHits.length).toBe(0);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("(d) isolates HTTP 400/403/429/500 & unsafe URLs (non-HTTPS, userinfo @, quotes/backtick, non-ASCII, empty), preserves main sync, and enforces negative-cache cooldown", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_NEGATIVE_SECRET_404";
    const pageId = "404001122";
    const dataDir = join(tmpRoot, "negative_cases");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    seedMessengerPage(db, masterKey, 404, pageId, pageToken, "Shop Negative");

    // Seed 13 negative cases (spans 2 ticks at 8/tick):
    // Tick 1 (8): 400, 403, 429, javascript:, data:, file://, http://, empty
    // Tick 2 (5): host@evil userinfo, user:pass@host userinfo, single quote, backtick, non-ASCII (>126)
    const cases = [
      { psid: "psid_err_400", name: "Err 400" },
      { psid: "psid_err_403", name: "Err 403" },
      { psid: "psid_err_429", name: "Err 429" },
      { psid: "psid_xss_js", name: "XSS JS" },
      { psid: "psid_xss_data", name: "XSS Data" },
      { psid: "psid_xss_file", name: "XSS File" },
      { psid: "psid_http_plain", name: "HTTP Plain" },
      { psid: "psid_empty_pic", name: "Empty Pic" },
      { psid: "psid_at_host_spoof", name: "At Host Spoof" },
      { psid: "psid_at_userpass", name: "At UserPass" },
      { psid: "psid_single_quote", name: "Single Quote" },
      { psid: "psid_backtick", name: "Backtick" },
      { psid: "psid_non_ascii", name: "Non ASCII" },
    ];
    const ins = db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', 404, 'facebook_psid', ?, ?, ?, ?)`,
    );
    for (const c of cases) {
      ins.run(c.psid, c.name, seedTs, seedTs);
    }

    const avatarReqs: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({
            data: [
              {
                id: "t_neg_main",
                updated_time: "2026-12-17T01:05:00+0000",
                participants: {
                  data: [
                    { id: pageId, name: "Shop Negative" },
                    { id: "psid_err_400", name: "Err 400" },
                  ],
                },
                messages: {
                  data: [
                    {
                      id: "m_neg_must_succeed",
                      message: "Main message must still ingest!",
                      created_time: "2026-12-17T01:05:00+0000",
                      from: { id: "psid_err_400", name: "Err 400" },
                    },
                  ],
                },
              },
            ],
          });
        }

        avatarReqs.push(url.pathname);
        switch (url.pathname) {
          case "/v21.0/psid_err_400":
            return new Response(
              JSON.stringify({ error: { message: `Unsupported get request ${pageToken}`, code: 100 } }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          case "/v21.0/psid_err_403":
            return new Response(JSON.stringify({ error: { message: "Forbidden", code: 10 } }), {
              status: 403,
              headers: { "content-type": "application/json" },
            });
          case "/v21.0/psid_err_429":
            return new Response(JSON.stringify({ error: { message: "Rate limit", code: 613 } }), {
              status: 429,
              headers: { "content-type": "application/json" },
            });
          case "/v21.0/psid_xss_js":
            return Response.json({ profile_pic: "javascript:alert(document.cookie)" });
          case "/v21.0/psid_xss_data":
            return Response.json({ profile_pic: "data:image/svg+xml,<svg onload=alert(1)>" });
          case "/v21.0/psid_xss_file":
            return Response.json({ profile_pic: "file:///etc/passwd" });
          case "/v21.0/psid_http_plain":
            return Response.json({ profile_pic: "http://cdn.insecure.test/pic.jpg" });
          case "/v21.0/psid_empty_pic":
            return Response.json({ profile_pic: "   " });
          case "/v21.0/psid_at_host_spoof":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net@evil.example/a.jpg" });
          case "/v21.0/psid_at_userpass":
            return Response.json({ profile_pic: "https://user:pass@scontent.fbcdn.net/a.jpg" });
          case "/v21.0/psid_single_quote":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/a'b.jpg" });
          case "/v21.0/psid_backtick":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/a`b.jpg" });
          case "/v21.0/psid_non_ascii":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/a\u00e1b.jpg" });
          default:
            return Response.json({ data: [] });
        }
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

      // Tick 1: main message ingest MUST succeed; first 8 negative cases recorded cleanly
      const r1 = await runPoller(args, env);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      expect(r1.stderr).not.toContain(pageToken);

      const j1 = JSON.parse(r1.stdout.trim()).ok;
      expect(j1.failed).toBe(0);
      expect(j1.messenger_messages_ingested).toBe(1);
      expect(avatarReqs.length).toBe(8);

      // Tick 2: remaining 5 security URL payloads (userinfo @, ', `, non-ASCII) processed & rejected
      avatarReqs.length = 0;
      const r2 = await runPoller(args, env);
      expect(r2.exitCode).toBe(0);
      expect(avatarReqs.length).toBe(5);

      // Page token must remain 'valid' (400 code 100 / 403 / 429 are NOT token expiry)
      const tokStatus = (
        db.query(`SELECT token_status FROM facebook_page_tokens WHERE page_id = ?`).get(pageId) as any
      ).token_status;
      expect(tokStatus).toBe("valid");

      // Check every single negative identity: avatar_url IS NULL, cooldown & error set, zero token leak
      const rows = db
        .query(
          `SELECT external_id, avatar_url, profile_synced_at, profile_sync_error, profile_sync_attempts, next_profile_retry_at
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 404 ORDER BY id ASC`,
        )
        .all() as any[];
      expect(rows.length).toBe(13);

      const byPsid = new Map(rows.map((r) => [r.external_id, r]));
      for (const r of rows) {
        expect(r.avatar_url).toBeNull();
        expect(r.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(r.next_profile_retry_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(r.next_profile_retry_at > r.profile_synced_at).toBe(true);
        expect(r.profile_sync_attempts).toBe(1);
        expect(r.profile_sync_error).not.toContain(pageToken);
      }

      expect(byPsid.get("psid_err_400").profile_sync_error).toBe("http_400");
      expect(byPsid.get("psid_err_403").profile_sync_error).toBe("http_403");
      expect(byPsid.get("psid_err_429").profile_sync_error).toBe("http_429");
      expect(byPsid.get("psid_xss_js").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_xss_data").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_xss_file").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_http_plain").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_empty_pic").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_at_host_spoof").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_at_userpass").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_single_quote").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_backtick").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_non_ascii").profile_sync_error).toBe("invalid_avatar_url");

      // Tick 3 immediately after: negative cache MUST suppress all 13 retries (0 HTTP calls)
      avatarReqs.length = 0;
      const r3 = await runPoller(args, env);
      expect(r3.exitCode).toBe(0);
      expect(avatarReqs).toEqual([]);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("(e) blocks unsafe PSID path traversal, trips 429 storm breaker after 2 hits, and stops on 401/190 token expiry", async () => {
    const masterKey = randomBytes(32);
    const token429 = "EAA_AVATAR_STORM429_SECRET_505";
    const token401 = "EAA_AVATAR_EXP401_SECRET_506";
    const dataDir = join(tmpRoot, "security_breakers");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    // Page 505: 1 malicious traversal PSID + 5 PSIDs that all return 429
    seedMessengerPage(db, masterKey, 505, "p_505", token429, "Page 429 Storm");
    const ins = db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', ?, 'facebook_psid', ?, ?, ?, ?)`,
    );
    ins.run(505, "../evil?token=1", "Bad PSID", seedTs, seedTs);
    for (let i = 1; i <= 5; i++) {
      ins.run(505, `psid_rl_${i}`, `RL ${i}`, seedTs, seedTs);
    }

    // Page 506: 3 PSIDs where the first returns HTTP 401 -> must mark expired & stop calling remaining 2
    seedMessengerPage(db, masterKey, 506, "p_506", token401, "Page 401 Avatar");
    for (let i = 1; i <= 3; i++) {
      ins.run(506, `psid_exp_${i}`, `Exp ${i}`, seedTs, seedTs);
    }

    const calledPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        calledPaths.push(url.pathname);
        if (url.pathname.endsWith("/conversations")) {
          return Response.json({ data: [] });
        }
        if (url.pathname.startsWith("/v21.0/psid_rl_")) {
          return new Response(JSON.stringify({ error: { message: "Too Many Requests", code: 613 } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.startsWith("/v21.0/psid_exp_")) {
          return new Response(
            JSON.stringify({ error: { message: `Invalid OAuth Bearer ${token401}`, code: 190 } }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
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
      expect(res.stdout).not.toContain(token429);
      expect(res.stdout).not.toContain(token401);
      expect(res.stderr).not.toContain(token401);

      // Traversal PSID must NEVER generate an HTTP request
      expect(calledPaths.some((p) => p.includes("evil"))).toBe(false);
      const badRow = db
        .query(`SELECT profile_sync_error, profile_synced_at FROM channel_identities WHERE external_id = '../evil?token=1'`)
        .get() as any;
      expect(badRow.profile_sync_error).toBe("invalid_psid");
      expect(badRow.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      // 429 storm breaker must stop after 2 hits (not 5)
      const rlCalls = calledPaths.filter((p) => p.startsWith("/v21.0/psid_rl_"));
      expect(rlCalls.length).toBe(2);

      // 401 on avatar fetch must abort after 1st PSID, mark token expired & redact secret
      const expCalls = calledPaths.filter((p) => p.startsWith("/v21.0/psid_exp_"));
      expect(expCalls.length).toBe(1);
      const p506Status = (
        db.query(`SELECT token_status FROM facebook_page_tokens WHERE page_id = 'p_506'`).get() as any
      ).token_status;
      expect(p506Status).toBe("expired");
      const p506Err = (
        db.query(`SELECT COALESCE(last_error, '') AS e FROM channel_accounts WHERE id = 506`).get() as any
      ).e as string;
      expect(p506Err).toContain("[REDACTED]");
      expect(p506Err).not.toContain(token401);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("(f) handles avatar timeout (network_error), invalid JSON, missing profile_pic, hostless/spaced/oversized https URLs without blocking main sync", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_TIMEOUT_EDGE_606";
    const pageId = "606001122";
    const dataDir = join(tmpRoot, "timeout_edges");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    seedMessengerPage(db, masterKey, 606, pageId, pageToken, "Page Edge");
    const ins = db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', 606, 'facebook_psid', ?, ?, ?, ?)`,
    );
    for (const psid of [
      "psid_timeout",
      "psid_bad_json",
      "psid_no_field",
      "psid_hostless",
      "psid_spaced",
      "psid_huge_url",
    ]) {
      ins.run(psid, `User ${psid}`, seedTs, seedTs);
    }

    const hugeUrl = `https://cdn.example.test/${"a".repeat(2100)}.jpg`;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        switch (url.pathname) {
          case "/v21.0/psid_timeout":
            await Bun.sleep(600);
            return Response.json({ profile_pic: "https://cdn.example.test/too_late.jpg" });
          case "/v21.0/psid_bad_json":
            return new Response("<html>502 Bad Gateway</html>", { status: 200 });
          case "/v21.0/psid_no_field":
            return Response.json({ id: "psid_no_field" });
          case "/v21.0/psid_hostless":
            return Response.json({ profile_pic: "https://" });
          case "/v21.0/psid_spaced":
            return Response.json({ profile_pic: "https://cdn.example.test/has space.jpg" });
          case "/v21.0/psid_huge_url":
            return Response.json({ profile_pic: hugeUrl });
          default:
            return Response.json({ data: [] });
        }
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
          "--timeout-ms",
          "200",
          "--graph-base-url",
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );

      expect(res.exitCode).toBe(0);
      const rows = db
        .query(
          `SELECT external_id, avatar_url, profile_synced_at, profile_sync_error, next_profile_retry_at
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 606`,
        )
        .all() as any[];
      const byPsid = new Map(rows.map((r) => [r.external_id, r]));

      for (const r of rows) {
        expect(r.avatar_url).toBeNull();
        expect(r.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(r.next_profile_retry_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      }
      expect(byPsid.get("psid_timeout").profile_sync_error).toBe("network_error");
      expect(byPsid.get("psid_bad_json").profile_sync_error).toBe("invalid_json");
      expect(byPsid.get("psid_no_field").profile_sync_error).toBe("empty_profile_pic");
      expect(byPsid.get("psid_hostless").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_spaced").profile_sync_error).toBe("invalid_avatar_url");
      expect(byPsid.get("psid_huge_url").profile_sync_error).toBe("invalid_avatar_url");
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test(
    "(g) hanging avatar server trips network_error breaker after 2 consecutive timeouts (~10s default cap), leaves remaining PSIDs untouched, and keeps main sync healthy",
    async () => {
      const masterKey = randomBytes(32);
      const pageToken = "EAA_AVATAR_HANG_BREAKER_707";
      const pageId = "707001122";
      const dataDir = join(tmpRoot, "hanging_server");
      mkdirSync(dataDir, { recursive: true });
      const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
      const seedTs = "2026-12-10T00:00:00Z";

      seedMessengerPage(db, masterKey, 707, pageId, pageToken, "Page Hang");
      const ins = db.query(
        `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
         VALUES ('messenger', 707, 'facebook_psid', ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 6; i++) {
        ins.run(`psid_hang_${i}`, `Hang User ${i}`, seedTs, seedTs);
      }

      const avatarReqs: string[] = [];
      const pendingResolvers: Array<() => void> = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === `/v21.0/${pageId}/conversations`) {
            return Response.json({
              data: [
                {
                  id: "t_hang_main",
                  updated_time: "2026-12-17T01:10:00+0000",
                  participants: {
                    data: [
                      { id: pageId, name: "Page Hang" },
                      { id: "psid_hang_1", name: "Hang User 1" },
                    ],
                  },
                  messages: {
                    data: [
                      {
                        id: "m_hang_main",
                        message: "Main sync succeeds despite hanging avatar endpoint",
                        created_time: "2026-12-17T01:10:00+0000",
                        from: { id: "psid_hang_1", name: "Hang User 1" },
                      },
                    ],
                  },
                },
              ],
            });
          }

          if (url.pathname.startsWith("/v21.0/psid_hang_")) {
            avatarReqs.push(url.pathname);
            await new Promise<void>((resolve) => {
              pendingResolvers.push(resolve);
            });
            return new Response("", { status: 504 });
          }
          return Response.json({ data: [] });
        },
      });

      try {
        // Run WITHOUT --timeout-ms so production default (5s avatar cap x 2-strike breaker ~= 10s) is measured directly.
        const t0 = performance.now();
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
        const elapsedMs = performance.now() - t0;

        expect(res.exitCode).toBe(0);
        expect(res.stdout).not.toContain(pageToken);
        expect(res.stderr).not.toContain(pageToken);

        const ok = JSON.parse(res.stdout.trim()).ok;
        expect(ok.failed).toBe(0);
        expect(ok.messenger_pages_synced).toBe(1);
        expect(ok.messenger_messages_ingested).toBe(1);

        // Circuit breaker MUST stop strictly after 2 consecutive network_error hits (never call PSIDs 3..6)
        expect(avatarReqs).toEqual(["/v21.0/psid_hang_1", "/v21.0/psid_hang_2"]);
        // Real wall-clock with default timeout cap: ~10s (2 x 5s), strictly bounded below 15s
        expect(elapsedMs).toBeGreaterThanOrEqual(8_500);
        expect(elapsedMs).toBeLessThan(15_000);

        const rows = db
          .query(
            `SELECT external_id, avatar_url, profile_synced_at, profile_sync_error, profile_sync_attempts, next_profile_retry_at
             FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 707 ORDER BY id ASC`,
          )
          .all() as any[];
        expect(rows.length).toBe(6);

        // First 2 PSIDs recorded network_error + cooldown
        for (const r of rows.slice(0, 2)) {
          expect(r.avatar_url).toBeNull();
          expect(r.profile_sync_error).toBe("network_error");
          expect(r.profile_sync_attempts).toBe(1);
          expect(r.profile_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
          expect(r.next_profile_retry_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
          expect(r.next_profile_retry_at > r.profile_synced_at).toBe(true);
        }

        // Remaining 4 PSIDs MUST remain completely untouched (not falsely flagged with errors)
        for (const r of rows.slice(2)) {
          expect(r.avatar_url).toBeNull();
          expect(r.profile_sync_error).toBeNull();
          expect(r.profile_sync_attempts).toBe(0);
          expect(r.profile_synced_at).toBeNull();
          expect(r.next_profile_retry_at).toBeNull();
        }
      } finally {
        for (const resolve of pendingResolvers) resolve();
        server.stop(true);
        db.close();
      }
    },
    30_000,
  );

  test("(h) resets network_error streak on HTTP response and still permits '@' inside URL path after authority", async () => {
    const masterKey = randomBytes(32);
    const pageToken = "EAA_AVATAR_STREAK_RESET_808";
    const pageId = "808001122";
    const dataDir = join(tmpRoot, "streak_reset");
    mkdirSync(dataDir, { recursive: true });
    const db = initFullMessengerDb(join(dataDir, "rustsale.db"));
    const seedTs = "2026-12-10T00:00:00Z";

    seedMessengerPage(db, masterKey, 808, pageId, pageToken, "Page Streak Reset");
    const ins = db.query(
      `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES ('messenger', 808, 'facebook_psid', ?, ?, ?, ?)`,
    );
    for (const psid of ["psid_sr_1_to", "psid_sr_2_ok", "psid_sr_3_to", "psid_sr_4_at_path"]) {
      ins.run(psid, `User ${psid}`, seedTs, seedTs);
    }

    const avatarReqs: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/v21.0/${pageId}/conversations`) {
          return Response.json({ data: [] });
        }
        avatarReqs.push(url.pathname);
        switch (url.pathname) {
          case "/v21.0/psid_sr_1_to":
          case "/v21.0/psid_sr_3_to":
            await Bun.sleep(450);
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/late.jpg" });
          case "/v21.0/psid_sr_2_ok":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/v/ok2.jpg" });
          case "/v21.0/psid_sr_4_at_path":
            return Response.json({ profile_pic: "https://scontent.fbcdn.net/v/@handle/ok4.jpg" });
          default:
            return Response.json({ data: [] });
        }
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
          "--timeout-ms",
          "180",
          "--graph-base-url",
          `http://127.0.0.1:${server.port}/v21.0`,
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64") }),
      );

      expect(res.exitCode).toBe(0);
      // All 4 PSIDs must be processed because HTTP 200 on psid_sr_2_ok resets the consecutive network_error streak
      expect(avatarReqs).toEqual([
        "/v21.0/psid_sr_1_to",
        "/v21.0/psid_sr_2_ok",
        "/v21.0/psid_sr_3_to",
        "/v21.0/psid_sr_4_at_path",
      ]);

      const rows = db
        .query(
          `SELECT external_id, avatar_url, profile_sync_error
           FROM channel_identities WHERE channel = 'messenger' AND channel_account_id = 808 ORDER BY id ASC`,
        )
        .all() as any[];
      const byPsid = new Map(rows.map((r) => [r.external_id, r]));

      expect(byPsid.get("psid_sr_1_to").profile_sync_error).toBe("network_error");
      expect(byPsid.get("psid_sr_2_ok").avatar_url).toBe("https://scontent.fbcdn.net/v/ok2.jpg");
      expect(byPsid.get("psid_sr_3_to").profile_sync_error).toBe("network_error");
      expect(byPsid.get("psid_sr_4_at_path").avatar_url).toBe("https://scontent.fbcdn.net/v/@handle/ok4.jpg");
      expect(byPsid.get("psid_sr_4_at_path").profile_sync_error).toBeNull();
    } finally {
      server.stop(true);
      db.close();
    }
  });
});
