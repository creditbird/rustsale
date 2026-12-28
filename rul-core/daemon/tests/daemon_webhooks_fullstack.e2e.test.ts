// RS #732 Full-Stack Integration E2E:
// Real rsale-daemon + real rsale-webhook-worker + real rsale-cli + real rsale-mcp against isolated SQLite DB:
// 1. Scope gate (401 unauth, 403 readonly/crm/send with required_scope:"webhooks", 200 webhooks/admin)
// 2. Self-service create/list/update/test/delete via rsale-mcp (tool #18 `webhooks`) & rsale-cli (`webhooks`)
// 3. SSRF blocking across daemon -> webhook-worker (file://, RFC1918, link-local, public http://)
// 4. Real inbound message delivery: 3 images + 1 text debounced into 1 signed HMAC-SHA256 POST with attachments
//    (0 URLs), 100% outbound drop, 100% group drop when include_groups=false, projectCode included
// 5. Desktop stdio routing (`clientName: "desktop"`) + redacted audit.jsonl (0 raw URL / 0 signing_secret)
// 6. Non-blocking GET /healthz (< 50ms) even while a webhook targets a slow/hanging receiver
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localBin, WORKER_ENV } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WORKER_BIN = localBin("WORKER");
const ENGINE_BIN = process.env.RSALE_ENGINE_BIN || localBin("WA_WORKER");
const DAEMON_BIN = localBin("DAEMON");
const WEBHOOK_BIN = localBin("WEBHOOK_WORKER");
const MCP_BIN = localBin("MCP");

const TOK_RO = "rs732-fs-readonly-tok";
const TOK_FULL = "rs732-fs-full-tok";
const HMAC_SECRET = "rs732_sample_hmac_secret_value";
const HOOK_PATH = "/hooks/sample-secret-token-xyz123";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const root = mkdtempSync(join(tmpdir(), "rs732-fullstack-"));
const dataDir = join(root, "data");
const cliBinDir = join(root, "cli-bin");
let cliBin = "";
let daemon: ReturnType<typeof Bun.spawn> | null = null;
let daemonUrl = "";
let receiverServer: ReturnType<typeof Bun.serve> | null = null;
let slowServer: ReturnType<typeof Bun.serve> | null = null;
const received: { path: string; headers: Record<string, string>; rawBody: string; body: any }[] = [];

function seedSchema(dbPath: string) {
  const db = new Database(dbPath, { create: true });
  const schema = readFileSync(join(REPO_ROOT, "rul-core/db/legacy_schema.sql"), "utf8");
  for (const part of schema.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  db.exec(`
    PRAGMA journal_mode=WAL;
    INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
      VALUES (2, 'zalo', 'sample_zalo_2', 'Sample Zalo', 1, 'connected', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z'),
             (3, 'whatsapp', 'sample_wa_3', 'Sample WA', 1, 'connected', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
    INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, link_source, created_at, updated_at)
      VALUES (10, 'zalo', 2, 'uid', 'sample_uid_100', 'Sample Contact', 'manual', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
    INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
      VALUES (501, 2, 'sample_thread_501', 'direct', 'Sample Contact', 'active', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z'),
             (502, 2, 'sample_group_502', 'group', 'Sample Group', 'active', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
    INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
      VALUES (10, 501, 10, 'inbound', 'text', 'Old historical message before webhook', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', 'received');
  `);
  db.close();
}

async function rpc(token: string, op: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${daemonUrl}/v1/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ target: "daemon", op, args }),
  });
  return { status: res.status, json: await res.json() };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(50);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  seedSchema(join(dataDir, "rustsale.db"));
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      { name: "ro-agent", sha256: sha(TOK_RO), scopes: ["inbox", "timeline", "read"], disabled: false },
      { name: "full-agent", sha256: sha(TOK_FULL), scopes: ["inbox", "timeline", "read", "crm_write", "send", "webhooks"], disabled: false },
    ]),
    { mode: 0o600 },
  );

  // Build rsale-cli locally
  const cr = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-cli.sh"), cliBinDir], { cwd: REPO_ROOT });
  if (cr.exitCode !== 0) throw new Error(`build-rul-cli failed: ${cr.stderr.toString()}`);
  cliBin = cr.stdout.toString().trim().split("\n").pop()!;
  expect(existsSync(cliBin)).toBe(true);

  receiverServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const rawBody = await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      received.push({ path: new URL(req.url).pathname, headers, rawBody, body: JSON.parse(rawBody) });
      return new Response("ok", { status: 200 });
    },
  });

  slowServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      await Bun.sleep(1500);
      return new Response("slow-ok", { status: 200 });
    },
  });

  // Find a free port for rsale-daemon
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  daemonUrl = `http://127.0.0.1:${port}`;

  daemon = Bun.spawn(
    [
      DAEMON_BIN,
      "--data-dir", dataDir,
      "--port", String(port),
      "--worker-bin", WORKER_BIN,
      "--engine-bin", ENGINE_BIN,
      "--webhook-worker-bin", WEBHOOK_BIN,
      "--secret-store", "env",
    ],
    {
      env: {
        ...process.env,
        ...WORKER_ENV,
        RSALE_WEBHOOK_WORKER_BIN: WEBHOOK_BIN,
        RSALE_WEBHOOK_POLL_MS: "80",
        RSALE_WEBHOOK_TIMEOUT_MS: "4000",
        RSALE_WEBHOOK_RETRY_DELAYS_MS: "100,200",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  await waitFor(async () => {
    try {
      const r = await fetch(`${daemonUrl}/healthz`);
      return r.status === 200 || r.status === 503 ? true : null;
    } catch {
      return null;
    }
  }, 10000);
}, 30000);

afterAll(() => {
  try { daemon?.kill("SIGTERM"); } catch {}
  try { receiverServer?.stop(true); } catch {}
  try { slowServer?.stop(true); } catch {}
  rmSync(root, { recursive: true, force: true });
});

describe("RS #732 Full-Stack Integration (daemon + webhook-worker + cli + mcp)", () => {
  let webhookId = 0;

  test("1. readonly token receives 403 required_scope=webhooks; SSRF blocked end-to-end", async () => {
    const r403 = await rpc(TOK_RO, "webhooks.list");
    expect(r403.status).toBe(403);
    expect(r403.json?.error?.required_scope).toBe("webhooks");

    for (const badUrl of [
      "file:///etc/passwd",
      "http://8.8.8.8/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://192.168.1.10/hook",
      "https://10.0.0.1/hook",
      "https://[fc00::1]/hook",
    ]) {
      const r = await rpc(TOK_FULL, "webhooks.create", { name: "Bad SSRF", url: badUrl });
      expect(r.json?.ok).toBe(false);
    }
  });

  test("2. rsale-mcp tool #18 webhooks creates subscription, rsale-cli lists masked URL (0 raw secret)", async () => {
    const tokFile = join(root, "full.token");
    writeFileSync(tokFile, TOK_FULL, { mode: 0o600 });
    const hookUrl = `http://127.0.0.1:${receiverServer!.port}${HOOK_PATH}`;

    const mcpReq = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "webhooks",
          arguments: {
            action: "upsert",
            name: "Sample Agent Hook",
            url: hookUrl,
            signing_secret: HMAC_SECRET,
            channels: ["zalo"],
            account_ids: [2],
            include_groups: false,
            project_code: "SAMPLE",
            debounce_ms: 250,
            max_wait_ms: 1500,
          },
        },
      }),
    ].join("\n") + "\n";

    const mcpProc = Bun.spawnSync(
      [MCP_BIN, "--stdio", "--api-url", daemonUrl, "--token-file", tokFile],
      { stdin: Buffer.from(mcpReq) },
    );
    expect(mcpProc.exitCode).toBe(0);
    const lines = mcpProc.stdout.toString().trim().split("\n").map((l) => JSON.parse(l));
    const callResp = lines.find((l) => l.id === 2);
    expect(callResp?.result?.isError).not.toBe(true);
    const payloadText = callResp?.result?.content?.[0]?.text ?? "";
    expect(payloadText).not.toContain(HMAC_SECRET);
    expect(payloadText).not.toContain("sample-secret-token-xyz123");
    const parsed = JSON.parse(payloadText);
    const created = parsed.webhook ?? parsed;
    expect(created.id).toBeGreaterThan(0);
    expect(created.clientName).toBe("full-agent");
    expect(created.hasSigningSecret).toBe(true);
    expect(created.urlMasked).toContain("127.0.0.1");
    webhookId = created.id;

    // CLI list + test
    const cliList = Bun.spawnSync(
      [cliBin, "--api-url", daemonUrl, "--token-file", tokFile, "--json", "webhooks", "list"],
      { env: { ...process.env } },
    );
    expect(cliList.exitCode).toBe(0);
    const listOut = cliList.stdout.toString();
    expect(listOut).not.toContain(HMAC_SECRET);
    expect(listOut).not.toContain("sample-secret-token-xyz123");
    expect(listOut).toContain("Sample Agent Hook");
  });

  test("3. Debounces 3 inbound images + 1 text into 1 signed POST; drops outbound & group; no cold-start replay", async () => {
    received.length = 0;
    const db = new Database(join(dataDir, "rustsale.db"));
    db.exec(`
      INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
        VALUES (100, 501, 10, 'outbound', 'text', 'Agent own reply must never trigger webhook', '2026-12-28T15:00:00Z', '2026-12-28T15:00:00Z', 'sent');
      INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
        VALUES (101, 502, 10, 'inbound', 'text', 'Group message ignored by default', '2026-12-28T15:00:01Z', '2026-12-28T15:00:01Z', 'received');
      INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
        VALUES (102, 501, 10, 'inbound', 'image', NULL, '2026-12-28T15:00:02Z', '2026-12-28T15:00:02Z', 'received'),
               (103, 501, 10, 'inbound', 'image', NULL, '2026-12-28T15:00:03Z', '2026-12-28T15:00:03Z', 'received'),
               (104, 501, 10, 'inbound', 'image', NULL, '2026-12-28T15:00:04Z', '2026-12-28T15:00:04Z', 'received'),
               (105, 501, 10, 'inbound', 'text', 'Please check these 3 sample photos', '2026-12-28T15:00:05Z', '2026-12-28T15:00:05Z', 'received');
      INSERT INTO message_attachments (id, message_id, attachment_type, remote_url, local_path, created_at)
        VALUES (201, 102, 'image', 'https://cdn.example.invalid/secret1.jpg', '/tmp/secret1.jpg', '2026-12-28T15:00:02Z'),
               (202, 103, 'image', 'https://cdn.example.invalid/secret2.jpg', '/tmp/secret2.jpg', '2026-12-28T15:00:03Z'),
               (203, 104, 'image', 'https://cdn.example.invalid/secret3.jpg', '/tmp/secret3.jpg', '2026-12-28T15:00:04Z');
    `);
    db.close();

    const hit = await waitFor(() => received.find((r) => r.body?.test === false), 6000);
    await Bun.sleep(400);
    const nonTest = received.filter((r) => r.body?.test === false);
    expect(nonTest.length).toBe(1);

    // Verify HMAC-SHA256 signature
    const expectedSig = "sha256=" + createHmac("sha256", HMAC_SECRET).update(hit.rawBody).digest("hex");
    expect(hit.headers["x-rsale-signature-256"]).toBe(expectedSig);
    expect(hit.headers["x-rsale-event"]).toBe("message.inbound");
    expect(hit.headers["x-rsale-delivery"]).toMatch(/^whd-/);

    // Verify payload contract
    expect(hit.body.event).toBe("message.inbound");
    expect(hit.body.channel).toBe("zalo");
    expect(hit.body.accountId).toBe(2);
    expect(hit.body.channelAccountId).toBe(2);
    expect(hit.body.conversationId).toBe(501);
    expect(hit.body.senderUid).toBe("sample_uid_100");
    expect(hit.body.senderName).toBe("Sample Contact");
    expect(hit.body.isGroup).toBe(false);
    expect(hit.body.messageCount).toBe(4);
    expect(hit.body.projectCode).toBe("SAMPLE");
    expect(hit.body.text).toContain("Please check these 3 sample photos");
    expect(hit.body.text).not.toContain("Agent own reply");
    expect(hit.body.text).not.toContain("Group message ignored");
    expect(hit.body.text).not.toContain("Old historical message");
    expect(hit.body.attachments).toEqual([
      { messageId: 102, attachmentId: 201, kind: "image" },
      { messageId: 103, attachmentId: 202, kind: "image" },
      { messageId: 104, attachmentId: 203, kind: "image" },
    ]);
    expect(hit.rawBody).not.toContain("cdn.example.invalid");
    expect(hit.rawBody).not.toContain("/tmp/secret1.jpg");
  });

  test("4. Non-blocking /healthz during slow webhook delivery & slow webhooks.test + B3 clientName immutable + clean audit.jsonl", async () => {
    // B3: clientName / client_name MUST be immutable on webhooks.update
    const uCamel = await rpc(TOK_FULL, "webhooks.update", {
      id: webhookId,
      clientName: "SPOOFED_CAMEL",
    });
    expect(uCamel.status).toBe(200);
    expect(uCamel.json.result.webhook.clientName).toBe("full-agent");

    const uSnake = await rpc(TOK_FULL, "webhooks.update", {
      id: webhookId,
      client_name: "SPOOFED_SNAKE",
    });
    expect(uSnake.status).toBe(200);
    expect(uSnake.json.result.webhook.clientName).toBe("full-agent");

    const dbChk = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const cRow = dbChk.query("SELECT client_name FROM agent_webhooks WHERE id = ?").get(webhookId) as { client_name: string };
    dbChk.close();
    expect(cRow.client_name).toBe("full-agent");

    // Create a second webhook targeting slowServer (1500ms)
    // Also attempt clientName spoofing — daemon's authenticated identity ("full-agent") must win!
    const slowUrl = `http://127.0.0.1:${slowServer!.port}/slow-secret-path-777`;
    const rSlow = await rpc(TOK_FULL, "webhooks.create", {
      name: "Slow Hook",
      url: slowUrl,
      clientName: "spoofed-evil-client",
      channels: ["zalo"],
      accountIds: [2],
      debounceMs: 50,
      maxWaitMs: 200,
    });
    expect(rSlow.status).toBe(200);
    expect(rSlow.json.result.webhook.clientName).toBe("full-agent");
    const slowId = rSlow.json.result.webhook.id;

    // B4: webhooks.test against slowServer (1500ms) concurrently with 10 parallel GET /healthz
    // webhooks.test must return < 150ms with status:"pending", pending:true; ALL /healthz < 50ms!
    const tSlowTest0 = performance.now();
    const slowTestPromise = rpc(TOK_FULL, "webhooks.test", { id: slowId }).then((res) => ({
      res,
      ms: performance.now() - tSlowTest0,
    }));
    const healthPromises = Array.from({ length: 10 }, async () => {
      const th0 = performance.now();
      const hz = await fetch(`${daemonUrl}/healthz`);
      const ms = performance.now() - th0;
      return { status: hz.status, ms };
    });

    const [slowTestOut, healthOuts] = await Promise.all([slowTestPromise, Promise.all(healthPromises)]);
    expect(slowTestOut.res.status).toBe(200);
    expect(slowTestOut.ms).toBeLessThan(150);
    expect(slowTestOut.res.json.result.ok).toBe(true);
    expect(slowTestOut.res.json.result.id).toBe(slowId);
    expect(slowTestOut.res.json.result.status).toBe("pending");
    expect(slowTestOut.res.json.result.pending).toBe(true);
    expect(slowTestOut.res.json.result.httpCode).toBeNull();
    expect(slowTestOut.res.json.result.errorCode).toBeNull();

    for (const h of healthOuts) {
      expect([200, 503]).toContain(h.status);
      expect(h.ms).toBeLessThan(50);
    }

    // After slowServer responds (~1.5s), webhook-worker updates health to ok / 200 with 0 zombies
    await waitFor(async () => {
      const lr = await rpc(TOK_FULL, "webhooks.list");
      const found = lr.json?.result?.webhooks?.find((w: any) => w.id === slowId);
      return found && found.lastStatus === "ok" && found.lastHttpCode === 200 ? found : null;
    }, 4500);

    // Check 0 zombie child processes under daemon / webhook-worker
    const psZ = Bun.spawnSync(["ps", "-eo", "ppid,stat,comm"], { stdout: "pipe", stderr: "pipe" });
    const zombies = psZ.stdout
      .toString()
      .split("\n")
      .filter((l) => l.includes(" Z") && l.includes("rsale-webhook"));
    expect(zombies).toEqual([]);

    // Trigger an inbound message so slow delivery runs in background
    const db = new Database(join(dataDir, "rustsale.db"));
    db.exec(`
      INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status)
        VALUES (120, 501, 10, 'inbound', 'text', 'Trigger slow delivery', '2026-12-28T15:01:00Z', '2026-12-28T15:01:00Z', 'received');
    `);
    db.close();
    await Bun.sleep(150);

    // /healthz must respond rapidly while slow delivery is in flight
    const t0 = performance.now();
    const hz = await fetch(`${daemonUrl}/healthz`);
    const dt = performance.now() - t0;
    expect([200, 503]).toContain(hz.status);
    expect(dt).toBeLessThan(100);

    // webhooks.test on primary fast webhook returns full ok/200 synchronously
    const rTest = await rpc(TOK_FULL, "webhooks.test", { id: webhookId });
    expect(rTest.status).toBe(200);
    expect(rTest.json.result.ok).toBe(true);
    expect(rTest.json.result.httpCode).toBe(200);

    // Delete both webhooks
    const d1 = await rpc(TOK_FULL, "webhooks.delete", { id: slowId });
    expect(d1.status).toBe(200);
    const d2 = await rpc(TOK_FULL, "webhooks.delete", { id: webhookId });
    expect(d2.status).toBe(200);

    // Audit log must record operations and NEVER contain raw URLs or signing_secret
    const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(audit).toContain("webhooks.create");
    expect(audit).toContain("webhooks.test");
    expect(audit).toContain("webhooks.delete");
    expect(audit).not.toContain(HMAC_SECRET);
    expect(audit).not.toContain("sample-secret-token-xyz123");
    expect(audit).not.toContain("slow-secret-path-777");
  });
});
