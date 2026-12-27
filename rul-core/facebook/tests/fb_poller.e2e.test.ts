import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-fb-poller.sh");

interface RecordedReq {
  method: string;
  path: string;
  query: string;
  auth: string | null;
  body: string;
}

/**
 * Seals a Facebook Page access token using the exact format of
 * `crates/rustsale-core/src/facebook/vault.rs` (`FacebookTokenVault::seal`):
 *   AAD = 8-byte little-endian `channel_account_id` || UTF-8 `page_id`
 *   Output = BASE64(12-byte nonce || ciphertext || 16-byte GCM tag)
 */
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

/** Initializes an isolated SQLite DB matching production `schema.sql` Facebook tables + CHECK constraints. */
function initFacebookDb(dbPath: string): Database {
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
      token_status TEXT NOT NULL DEFAULT 'valid' CHECK (token_status IN ('valid', 'invalid', 'expired', 'revoked')),
      granted_scopes_json TEXT NOT NULL DEFAULT '[]',
      last_validated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE facebook_scheduled_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_group_id TEXT NOT NULL,
      channel_account_id INTEGER NOT NULL,
      page_id TEXT NOT NULL,
      post_type TEXT NOT NULL CHECK (post_type IN ('status', 'link', 'photo', 'multi_photo', 'video', 'reel')),
      message TEXT NOT NULL,
      link_url TEXT,
      media_paths_json TEXT NOT NULL DEFAULT '[]',
      scheduling_mode TEXT NOT NULL DEFAULT 'meta' CHECK (scheduling_mode IN ('meta', 'local_queued')),
      scheduled_publish_time TEXT,
      publish_attempted_at TEXT,
      next_retry_at TEXT,
      remote_post_id TEXT,
      upload_session_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'publishing', 'scheduled_on_meta', 'published', 'failed', 'delivery_unknown', 'overdue_prompt')),
      retry_count INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT,
      claim_deadline TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE facebook_comment_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      page_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      post_ids_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      match_mode TEXT NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact', 'regex', 'all')),
      auto_like INTEGER NOT NULL DEFAULT 1 CHECK (auto_like IN (0, 1)),
      public_reply_template TEXT,
      private_reply_template TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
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
      like_status TEXT NOT NULL DEFAULT 'none' CHECK (like_status IN ('none', 'processing', 'success', 'failed')),
      public_reply_status TEXT NOT NULL DEFAULT 'none' CHECK (public_reply_status IN ('none', 'processing', 'success', 'failed')),
      private_reply_status TEXT NOT NULL DEFAULT 'none' CHECK (private_reply_status IN ('none', 'processing', 'success', 'failed', 'skipped', 'delivery_unknown')),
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

let tmpRoot = "";
let pollerBin = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs-356-e2e-"));
  const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
  if (prePoller && existsSync(prePoller)) {
    pollerBin = prePoller;
    return;
  }
  const buildOut = join(tmpRoot, "bin");
  const res = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `build-rul-fb-poller.sh failed (${res.exitCode}):\n${res.stderr.toString()}`,
    );
  }
  pollerBin = res.stdout.toString().trim().split("\n").pop()!;
  expect(existsSync(pollerBin)).toBe(true);
});

afterAll(() => {
  if (tmpRoot && existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("rsale-fb-poller pure-Rul E2E (#356)", () => {
  test("ELF64 binary has zero GTK4/WebKit/X11/libsecret shared library dependencies", () => {
    const ldd = Bun.spawnSync(["ldd", pollerBin], { stdout: "pipe", stderr: "pipe" });
    expect(ldd.exitCode).toBe(0);
    const out = ldd.stdout.toString();
    expect(out).not.toMatch(/not found/i);
    expect(out).not.toMatch(/libgtk|webkit|libX11|libwayland|libsecret/i);
    expect(out).toContain("libc.so.6");
    expect(out).toContain("libsqlite3.so.0");
    expect(out).toContain("libssl.so.3");
    expect(out).toContain("libcrypto.so.3");
  });

  test("rejects non-loopback http:// --graph-base-url and allows loopback", () => {
    const dataDir = mkdtempSync(join(tmpRoot, "http-guard-"));
    for (const badUrl of [
      "http://graph.facebook.com/v26.0",
      "http://192.168.1.10:8080",
      "http://evil.example.com",
      "ftp://127.0.0.1:8080",
    ]) {
      const r = Bun.spawnSync(
        [pollerBin, "--data-dir", dataDir, "--secret-store", "env", "--graph-base-url", badUrl, "--once"],
        { env: cleanEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("invalid --graph-base-url");
    }

    // Loopback http://127.0.0.1 and http://localhost are accepted (empty dir -> 0 pages)
    for (const okUrl of ["http://127.0.0.1:1", "http://localhost:1/v26.0"]) {
      const r = Bun.spawnSync(
        [pollerBin, "--data-dir", dataDir, "--secret-store", "env", "--graph-base-url", okUrl, "--once"],
        { env: cleanEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout.toString().trim());
      expect(parsed.ok.pages_polled).toBe(0);
    }
  });

  test("Vault decryption: AES-256-GCM env/file modes, 0600 & O_NOFOLLOW enforcement, tamper & AAD swap rejection", async () => {
    const masterKey = randomBytes(32);
    const keyB64 = masterKey.toString("base64");
    const pageToken = "EAA_SECRET_VAULT_TEST_TOKEN_998877_AZaz09";
    const sealed = sealPageToken(masterKey, 42, "page_vault_1", pageToken);

    const seenAuth: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenAuth.push(req.headers.get("authorization") ?? "");
        return Response.json({ data: [] });
      },
    });

    try {
      const dataDir = mkdtempSync(join(tmpRoot, "vault-"));
      const secretsDir = join(dataDir, "secrets");
      mkdirSync(secretsDir, { mode: 0o700 });
      const secretFile = join(secretsDir, "facebook_vault_key.secret");
      writeFileSync(secretFile, keyB64 + "\n", { mode: 0o600 });
      chmodSync(secretFile, 0o600);

      const db = initFacebookDb(join(dataDir, "rustsale.db"));
      db.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (42, 'facebook', 'Shop Vault')");
      db.run(
        `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
         VALUES (42, 'page_vault_1', ?, 'valid', datetime('now'), datetime('now'))`,
        [sealed],
      );
      db.run(
        `INSERT INTO facebook_comment_automations (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, is_enabled, created_at, updated_at)
         VALUES (42, 'page_vault_1', 'R1', '["post_v1"]', '["giá"]', 'contains', 1, 1, datetime('now'), datetime('now'))`,
      );
      db.close();

      // 1. --secret-store file with 0600 works and sends exact decrypted Bearer token
      const rFile = await runPoller([
        "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secretsDir,
        "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
      ]);
      expect(rFile.exitCode).toBe(0);
      expect(JSON.parse(rFile.stdout.trim()).ok.pages_polled).toBe(1);
      expect(seenAuth.at(-1)).toBe(`Bearer ${pageToken}`);
      expect(rFile.stdout).not.toContain(pageToken);
      expect(rFile.stderr).not.toContain(pageToken);

      // 2. --secret-store file with 0644 (world-readable) MUST BE REJECTED
      chmodSync(secretFile, 0o644);
      const rBadPerm = await runPoller([
        "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secretsDir,
        "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
      ]);
      expect(rBadPerm.exitCode).toBe(0);
      const jBadPerm = JSON.parse(rBadPerm.stdout.trim());
      expect(jBadPerm.ok.pages_polled).toBe(0);
      expect(jBadPerm.ok.failed).toBe(1);

      // 3. --secret-store file with symlink (O_NOFOLLOW) MUST BE REJECTED
      const realTarget = join(tmpRoot, "real-key-target");
      writeFileSync(realTarget, keyB64, { mode: 0o600 });
      chmodSync(realTarget, 0o600);
      rmSync(secretFile);
      symlinkSync(realTarget, secretFile);
      const rSymlink = await runPoller([
        "--data-dir", dataDir, "--secret-store", "file", "--secrets-dir", secretsDir,
        "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
      ]);
      expect(JSON.parse(rSymlink.stdout.trim()).ok.pages_polled).toBe(0);
      expect(JSON.parse(rSymlink.stdout.trim()).ok.failed).toBe(1);

      // 4. --secret-store env succeeds with valid key, fails with wrong key
      const rEnvOk = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      expect(JSON.parse(rEnvOk.stdout.trim()).ok.pages_polled).toBe(1);

      const wrongKeyB64 = randomBytes(32).toString("base64");
      const rEnvBad = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: wrongKeyB64 }),
      );
      expect(JSON.parse(rEnvBad.stdout.trim()).ok.pages_polled).toBe(0);
      expect(JSON.parse(rEnvBad.stdout.trim()).ok.failed).toBe(1);

      // 5. AAD row-swap (ciphertext sealed for account 42 / page_vault_1 placed in page_vault_2) MUST FAIL GCM auth
      const db2 = new Database(join(dataDir, "rustsale.db"));
      db2.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (43, 'facebook', 'Swapped')");
      db2.run(
        `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
         VALUES (43, 'page_vault_2', ?, 'valid', datetime('now'), datetime('now'))`,
        [sealed],
      );
      db2.run(
        `INSERT INTO facebook_comment_automations (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, is_enabled, created_at, updated_at)
         VALUES (43, 'page_vault_2', 'R2', '["post_v2"]', '[]', 'contains', 1, 1, datetime('now'), datetime('now'))`,
      );
      db2.close();

      const rSwap = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      const jSwap = JSON.parse(rSwap.stdout.trim());
      expect(jSwap.ok.pages_polled).toBe(1); // page_vault_1 succeeded
      expect(jSwap.ok.failed).toBe(1);       // page_vault_2 AAD mismatch rejected

      // 6. Tampered ciphertext bit-flip MUST FAIL GCM auth
      const rawSealed = Buffer.from(sealed, "base64");
      rawSealed[rawSealed.length - 1] ^= 0xff;
      const tampered = rawSealed.toString("base64");
      const db3 = new Database(join(dataDir, "rustsale.db"));
      db3.run("UPDATE facebook_page_tokens SET access_token_encrypted = ? WHERE page_id = 'page_vault_1'", [tampered]);
      db3.close();
      const rTamper = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      const jTamper = JSON.parse(rTamper.stdout.trim());
      expect(jTamper.ok.pages_polled).toBe(0);
      expect(jTamper.ok.failed).toBe(2); // both page_vault_1 (tampered) and page_vault_2 (AAD swap) rejected
    } finally {
      server.stop(true);
    }
  });

  test("Full E2E: 4 match modes, loop guard, 7-day window, idempotency, 3 actions, skipped/failed/delivery_unknown, timeout, chunked HTTP, Bearer redaction", async () => {
    const masterKey = randomBytes(32);
    const keyB64 = masterKey.toString("base64");
    const pageId = "page_1001";
    const pageToken = "EAA_LIVE_MOCK_PAGE_TOKEN_DO_NOT_LEAK_777";
    const sealed = sealPageToken(masterKey, 10, pageId, pageToken);

    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 8 * 86400 * 1000).toISOString();

    const recorded: RecordedReq[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const body = req.method === "POST" ? await req.text() : "";
        recorded.push({
          method: req.method,
          path: u.pathname,
          query: u.search,
          auth: req.headers.get("authorization"),
          body,
        });

        // Page published posts (global rule)
        if (req.method === "GET" && u.pathname === `/v26.0/${pageId}/published_posts`) {
          // Return chunked stream to verify chunked HTTP/1.1 decoding
          const payload = JSON.stringify({ data: [{ id: "post_global_1", created_time: nowIso }] });
          const stream = new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode(payload.slice(0, 15)));
              ctrl.enqueue(new TextEncoder().encode(payload.slice(15)));
              ctrl.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }

        // Comments for post_specific_1 (tests contains, all, exact, regex, loop guard, 7-day window, missing sender)
        if (req.method === "GET" && u.pathname === "/v26.0/post_specific_1/comments") {
          return Response.json({
            data: [
              // 1. Loop guard: sender is page itself -> MUST SKIP
              { id: "c_self", message: "GIÁ bao nhiêu", created_time: nowIso, from: { id: pageId, name: "My Page" } },
              // 2. Older than 7 days -> MUST SKIP
              { id: "c_old", message: "GIÁ bao nhiêu", created_time: oldIso, from: { id: "u_old", name: "Old User" } },
              // 3. Vietnamese case-insensitive 'contains' match -> all 3 actions succeed
              { id: "c_contains_ok", message: "Shop ơi BÁO GIÁ sản phẩm này", created_time: nowIso, from: { id: "u_1", name: "Minh Anh" } },
              // 4. 'exact' match + missing sender_psid -> like & pub succeed, private skipped (missing_sender_id)
              { id: "c_exact_nosender", message: "  INBOX  ", created_time: nowIso },
              // 5. 'all' match -> private reply returns permanent 400 with leaked token in error.message -> failed + REDACTED!
              { id: "c_all_400", message: "Mua sỉ Hà Nội ship nhanh", created_time: nowIso, from: { id: "u_400", name: "Lan" } },
              // 6. 'regex' match -> private reply returns 503 -> delivery_unknown
              { id: "c_regex_503", message: "SDT của mình 0912345678", created_time: nowIso, from: { id: "u_503", name: "Hùng" } },
              // 7. No rule matches
              { id: "c_nomatch", message: "Bài viết hay quá", created_time: nowIso, from: { id: "u_nm", name: "Tuấn" } },
            ],
          });
        }

        // Comments for post_global_1 (from /published_posts) -> private reply times out -> delivery_unknown
        if (req.method === "GET" && u.pathname === "/v26.0/post_global_1/comments") {
          return Response.json({
            data: [
              { id: "c_timeout", message: "tư vấn giúp mình", created_time: nowIso, from: { id: "u_tmo", name: "Dũng" } },
            ],
          });
        }

        // Comments for post_sched_1 (from local facebook_scheduled_posts status='published')
        if (req.method === "GET" && u.pathname === "/v26.0/post_sched_1/comments") {
          return Response.json({
            data: [
              { id: "c_sched_ok", message: "tư vấn nhé", created_time: nowIso, from: { id: "u_sched", name: "" } },
            ],
          });
        }

        // Actions: Likes
        if (req.method === "POST" && u.pathname.endsWith("/likes")) {
          return Response.json({ success: true });
        }
        // Actions: Public reply
        if (req.method === "POST" && u.pathname.endsWith("/comments")) {
          return Response.json({ id: "reply_ok" });
        }
        // Actions: Private reply
        if (req.method === "POST" && u.pathname === `/v26.0/${pageId}/messages`) {
          const parsed = JSON.parse(body);
          const cid = parsed.recipient?.comment_id;
          if (cid === "c_all_400") {
            return Response.json(
              {
                error: {
                  message: `Permanent rejection for token ${pageToken} and Bearer EAA_OTHER_SECRET_ABC`,
                  code: 10,
                },
              },
              { status: 400 },
            );
          }
          if (cid === "c_regex_503") {
            return Response.json({ error: { message: "Temporary Graph outage" } }, { status: 503 });
          }
          if (cid === "c_timeout") {
            await Bun.sleep(1500);
            return Response.json({ message_id: "late" });
          }
          return Response.json({ recipient_id: "rcp_1", message_id: "mid_1" });
        }

        return Response.json({ error: { message: "not found" } }, { status: 404 });
      },
    });

    try {
      const dataDir = mkdtempSync(join(tmpRoot, "e2e-full-"));
      const db = initFacebookDb(join(dataDir, "rustsale.db"));
      db.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (10, 'facebook', 'Shop E2E')");
      db.run(
        `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
         VALUES (10, ?, ?, 'valid', datetime('now'), datetime('now'))`,
        [pageId, sealed],
      );
      db.run(
        `INSERT INTO facebook_scheduled_posts
         (draft_group_id, channel_account_id, page_id, post_type, message, remote_post_id, idempotency_key, status, created_at, updated_at)
         VALUES ('dg1', 10, ?, 'status', 'Hello', 'post_sched_1', 'idem_1', 'published', datetime('now'), datetime('now'))`,
        [pageId],
      );

      // Rule 1 (post_specific_1, contains, Vietnamese uppercase/lowercase)
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
         VALUES (10, ?, 'R-contains', '["post_specific_1"]', '["báo giá"]', 'contains', 1, 'Chào {{name}}, check ib nhé!', 'Gửi {{sender_name}} bảng giá', 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      // Rule 2 (post_specific_1, exact)
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
         VALUES (10, ?, 'R-exact', '["post_specific_1"]', '["inbox"]', 'exact', 1, 'Chào {{name}}!', 'Ib riêng cho {{name}}', 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      // Rule 3 (post_specific_1, all)
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
         VALUES (10, ?, 'R-all', '["post_specific_1"]', '["mua sỉ","hà nội"]', 'all', 0, '', 'Nhắn sỉ cho {{name}}', 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      // Rule 4 (post_specific_1, regex)
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
         VALUES (10, ?, 'R-regex', '["post_specific_1"]', '["0[0-9]{9}"]', 'regex', 1, NULL, 'Đã nhận SĐT của {{name}}', 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      // Rule 5 (global post_ids_json='[]', contains "tư vấn")
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at)
         VALUES (10, ?, 'R-global', '[]', '["tư vấn"]', 'contains', 0, 'Xin chào {{name}}!', 'Tư vấn riêng cho {{name}}', 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      db.close();

      // Run Cycle 1 (timeout-ms 450 so c_timeout triggers socket timeout cleanly)
      const r1 = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`,
          "--timeout-ms", "450", "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(pageToken);
      expect(r1.stderr).not.toContain(pageToken);

      const s1 = JSON.parse(r1.stdout.trim()).ok;
      expect(s1.pages_polled).toBe(1);
      expect(s1.posts_scanned).toBe(3); // post_specific_1 + post_sched_1 + post_global_1
      expect(s1.comments_seen).toBe(9);
      expect(s1.matched).toBe(6);       // c_contains_ok, c_exact_nosender, c_all_400, c_regex_503, c_sched_ok, c_timeout
      expect(s1.liked).toBe(3);         // c_contains_ok, c_exact_nosender, c_regex_503
      expect(s1.public_replied).toBe(4);// c_contains_ok, c_exact_nosender, c_sched_ok, c_timeout
      expect(s1.private_replied).toBe(2);// c_contains_ok, c_sched_ok
      expect(s1.skipped).toBe(1);       // c_exact_nosender (missing_sender_id)
      expect(s1.failed).toBe(3);        // c_all_400 (400), c_regex_503 (503), c_timeout (timeout)

      // Inspect SQLite logs row by row!
      const checkDb = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const rows = checkDb.query("SELECT * FROM facebook_comment_logs ORDER BY id ASC").all() as Record<string, any>[];
      checkDb.close();
      const byId = Object.fromEntries(rows.map((r) => [r.comment_id, r]));

      expect(byId["c_self"]).toBeUndefined();
      expect(byId["c_old"]).toBeUndefined();
      expect(byId["c_nomatch"]).toBeUndefined();

      expect(byId["c_contains_ok"]).toMatchObject({
        like_status: "success",
        public_reply_status: "success",
        private_reply_status: "success",
        owner_id: null,
        claim_deadline: null,
      });
      expect(byId["c_exact_nosender"]).toMatchObject({
        like_status: "success",
        public_reply_status: "success",
        private_reply_status: "skipped",
        skip_reason: "missing_sender_id",
        owner_id: null,
      });
      expect(byId["c_all_400"]).toMatchObject({
        like_status: "none",
        public_reply_status: "none",
        private_reply_status: "failed",
        owner_id: null,
      });
      // Token MUST be strictly redacted from error_message!
      expect(byId["c_all_400"].error_message).toContain("[REDACTED]");
      expect(byId["c_all_400"].error_message).not.toContain(pageToken);
      expect(byId["c_all_400"].error_message).not.toContain("EAA_OTHER_SECRET_ABC");

      expect(byId["c_regex_503"]).toMatchObject({
        like_status: "success",
        public_reply_status: "none",
        private_reply_status: "delivery_unknown",
        owner_id: null,
      });
      expect(byId["c_timeout"]).toMatchObject({
        like_status: "none",
        public_reply_status: "success",
        private_reply_status: "delivery_unknown",
        owner_id: null,
      });
      expect(byId["c_sched_ok"]).toMatchObject({
        like_status: "none",
        public_reply_status: "success",
        private_reply_status: "success",
        owner_id: null,
      });

      // Verify template rendering ({{name}}, {{sender_name}}, fallback "bạn")
      const pubReplies = recorded.filter((r) => r.method === "POST" && r.path.endsWith("/comments"));
      const containsPub = pubReplies.find((r) => r.path.includes("/c_contains_ok/"));
      expect(JSON.parse(containsPub!.body).message).toBe("Chào Minh Anh, check ib nhé!");
      const fallbackPub = pubReplies.find((r) => r.path.includes("/c_sched_ok/"));
      expect(JSON.parse(fallbackPub!.body).message).toBe("Xin chào bạn!");
      const privReplies = recorded.filter((r) => r.method === "POST" && r.path.endsWith("/messages"));
      const containsPriv = privReplies.find((r) => JSON.parse(r.body).recipient.comment_id === "c_contains_ok");
      expect(JSON.parse(containsPriv!.body).message.text).toBe("Gửi Minh Anh bảng giá");

      // Run Cycle 2: IDEMPOTENCY check — ZERO new POST actions (including ZERO blind retry of delivery_unknown!)
      const postsBefore = recorded.filter((r) => r.method === "POST").length;
      const r2 = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`,
          "--timeout-ms", "450", "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      expect(r2.exitCode).toBe(0);
      const s2 = JSON.parse(r2.stdout.trim()).ok;
      expect(s2.matched).toBe(0);
      expect(s2.liked).toBe(0);
      expect(s2.public_replied).toBe(0);
      expect(s2.private_replied).toBe(0);
      expect(recorded.filter((r) => r.method === "POST").length).toBe(postsBefore);
    } finally {
      server.stop(true);
    }
  });

  test("OAuth error code 190 marks facebook_page_tokens.token_status = 'expired'", async () => {
    const masterKey = randomBytes(32);
    const keyB64 = masterKey.toString("base64");
    const pageId = "page_exp_190";
    const sealed = sealPageToken(masterKey, 20, pageId, "EAA_EXPIRED_TOKEN_190");

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json(
          { error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190 } },
          { status: 400 },
        );
      },
    });

    try {
      const dataDir = mkdtempSync(join(tmpRoot, "exp190-"));
      const db = initFacebookDb(join(dataDir, "rustsale.db"));
      db.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (20, 'facebook', 'Expired Shop')");
      db.run(
        `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
         VALUES (20, ?, ?, 'valid', datetime('now'), datetime('now'))`,
        [pageId, sealed],
      );
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, is_enabled, created_at, updated_at)
         VALUES (20, ?, 'R1', '["post_e1"]', '["giá"]', 'contains', 1, 1, datetime('now'), datetime('now'))`,
        [pageId],
      );
      db.close();

      const r = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      expect(r.exitCode).toBe(0);
      const checkDb = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const row = checkDb.query("SELECT token_status FROM facebook_page_tokens WHERE page_id = ?").get(pageId) as { token_status: string };
      checkDb.close();
      expect(row.token_status).toBe("expired");
    } finally {
      server.stop(true);
    }
  });

  test("HTTP 401 marks token expired & ReDoS >256-byte regex is safely rejected", async () => {
    const masterKey = randomBytes(32);
    const keyB64 = masterKey.toString("base64");
    const page1 = "page_401";
    const page2 = "page_redos";
    const sealed1 = sealPageToken(masterKey, 21, page1, "EAA_401_TOK");
    const sealed2 = sealPageToken(masterKey, 22, page2, "EAA_REDOS_TOK");

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("post_401")) {
          return new Response("Unauthorized", { status: 401 });
        }
        return Response.json({
          data: [
            { id: "c_redos_1", message: "aaaaaaaaaaaaaaaaaaaa", created_time: new Date().toISOString(), from: { id: "u_r", name: "User" } },
          ],
        });
      },
    });

    try {
      const dataDir = mkdtempSync(join(tmpRoot, "sec401-"));
      const db = initFacebookDb(join(dataDir, "rustsale.db"));
      db.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (21, 'facebook', 'S401'), (22, 'facebook', 'SReDoS')");
      db.run(
        `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
         VALUES (21, ?, ?, 'valid', datetime('now'), datetime('now')),
                (22, ?, ?, 'valid', datetime('now'), datetime('now'))`,
        [page1, sealed1, page2, sealed2],
      );
      const longPattern = "a".repeat(260);
      db.run(
        `INSERT INTO facebook_comment_automations
         (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, is_enabled, created_at, updated_at)
         VALUES (21, ?, 'R401', '["post_401"]', '["a"]', 'contains', 1, 1, datetime('now'), datetime('now')),
                (22, ?, 'RReDoS', '["post_redos"]', ?, 'regex', 1, 1, datetime('now'), datetime('now'))`,
        [page1, page2, JSON.stringify([longPattern])],
      );
      db.close();

      const r = await runPoller(
        [
          "--data-dir", dataDir, "--secret-store", "env",
          "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`, "--once",
        ],
        cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
      );
      expect(r.exitCode).toBe(0);
      const stats = JSON.parse(r.stdout.trim()).ok;
      expect(stats.matched).toBe(0); // >256-byte regex pattern must NOT match

      const checkDb = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const r401 = checkDb.query("SELECT token_status FROM facebook_page_tokens WHERE page_id = ?").get(page1) as { token_status: string };
      const rRedos = checkDb.query("SELECT token_status FROM facebook_page_tokens WHERE page_id = ?").get(page2) as { token_status: string };
      checkDb.close();
      expect(r401.token_status).toBe("expired");
      expect(rRedos.token_status).toBe("valid");
    } finally {
      server.stop(true);
    }
  });

  test("--loop mode runs multiple poll cycles with 0 FD leak and exits cleanly (0) on SIGTERM", async () => {
    const masterKey = randomBytes(32);
    const keyB64 = masterKey.toString("base64");
    const pageId = "page_loop_1";
    const sealed = sealPageToken(masterKey, 30, pageId, "EAA_LOOP_TOKEN");

    let pollHits = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        pollHits += 1;
        return Response.json({ data: [] });
      },
    });

    const dataDir = mkdtempSync(join(tmpRoot, "loop-fd-"));
    const db = initFacebookDb(join(dataDir, "rustsale.db"));
    db.run("INSERT INTO channel_accounts (id, channel, display_name) VALUES (30, 'facebook', 'Loop Shop')");
    db.run(
      `INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (30, ?, ?, 'valid', datetime('now'), datetime('now'))`,
      [pageId, sealed],
    );
    db.run(
      `INSERT INTO facebook_comment_automations
       (channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, is_enabled, created_at, updated_at)
       VALUES (30, ?, 'R-loop', '["post_l1"]', '["giá"]', 'contains', 1, 1, datetime('now'), datetime('now'))`,
      [pageId],
    );
    db.close();

    const proc = Bun.spawn(
      [
        pollerBin, "--data-dir", dataDir, "--secret-store", "env",
        "--graph-base-url", `http://127.0.0.1:${server.port}/v26.0`,
        "--loop", "--interval-ms", "80",
      ],
      {
        env: cleanEnv({ RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: keyB64 }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      // Wait for at least 2 poll cycles
      const t0 = Date.now();
      while (pollHits < 2 && Date.now() - t0 < 5000) await Bun.sleep(40);
      expect(pollHits).toBeGreaterThanOrEqual(2);

      const fds1 = readdirSync(`/proc/${proc.pid}/fd`).length;

      // Wait for at least 4 more cycles
      const targetHits = pollHits + 4;
      const t1 = Date.now();
      while (pollHits < targetHits && Date.now() - t1 < 5000) await Bun.sleep(40);
      expect(pollHits).toBeGreaterThanOrEqual(targetHits);

      const fds2 = readdirSync(`/proc/${proc.pid}/fd`).length;
      expect(fds2).toBeLessThanOrEqual(fds1); // Zero FD leak!

      // Send SIGTERM and verify clean exit 0 quickly
      const termStart = Date.now();
      proc.kill("SIGTERM");
      const code = await Promise.race([proc.exited, Bun.sleep(3000).then(() => -999)]);
      expect(code).toBe(0);
      expect(Date.now() - termStart).toBeLessThan(2000);
    } finally {
      try { proc.kill("SIGKILL"); } catch { /* already exited */ }
      server.stop(true);
    }
  });
});
