// RS #599 §1: 16 MCP tools on stdio rsale-mcp and daemon /mcp, plus <data-dir>/cli.token auto-load.
// Real daemon + workers on a temp HOME and data-dir; no real data is touched.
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
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WORKER_BIN = process.env.RSALE_WORKER_BIN || "/opt/rsale/rsale-rul-worker";
const ENGINE_BIN =
  process.env.RSALE_ENGINE_BIN ||
  (existsSync("/opt/rsale/rsale-wa-worker") ? "/opt/rsale/rsale-wa-worker" : "/opt/rsale/rsale-engine");

const EMAIL_BIN = process.env.RSALE_EMAIL_WORKER_BIN || "/opt/rsale/rsale-email-worker";

const TOK_FULL = "tok-599-full-secret";
const TOK_RO = "tok-599-readonly-secret";
const NEW_TOOLS = [
  "accounts_list",
  "inbox_list",
  "chat_start",
  "templates_list",
  "campaigns_list",
  "dashboard_summary",
];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const root = mkdtempSync(join(tmpdir(), "rsale-599-"));
const home = join(root, "home");
const dataDir = join(home, ".local/share/rsale");
const tokenFile = join(dataDir, "cli.token");
const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home };

let mcpBin = "";
let daemon: ReturnType<typeof Bun.spawn>;
let baseUrl = "";

function build(script: string): string {
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4", script), join(root, "bin")], {
    cwd: REPO_ROOT,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString() + r.stdout.toString());
  return r.stdout.toString().trim().split("\n").pop()!;
}

function stdio(requests: unknown[], extraEnv: Record<string, string> = {}) {
  const r = Bun.spawnSync([mcpBin, "--stdio", "--api-url", baseUrl], {
    env: { ...env, ...extraEnv },
    stdin: Buffer.from(requests.map((q) => JSON.stringify(q) + "\n").join("")),
    timeout: 15_000,
  });
  return {
    exitCode: r.exitCode,
    stderr: r.stderr.toString(),
    replies: r.stdout.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

async function http(token: string, request: unknown) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(request),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const call = (name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

// The same tool call through both transports; returns each tool result text.
async function both(token: string, name: string, args: unknown = {}) {
  const s = stdio([call(name, args)], { RSALE_TOKEN: token }).replies[0];
  const h = (await http(token, call(name, args))).json;
  return [s, h].map((r) => ({
    isError: r.result?.isError ?? true,
    text: (r.result?.content?.[0]?.text ?? JSON.stringify(r.error)) as string,
  }));
}

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mcpBin = build("build-rul-mcp.sh");
  const daemonBin = build("build-rul-daemon.sh");
  // chat_start zalo needs a real Zalo worker; never rely on an installed /opt/rsale copy (absent on CI).
  const zaloBin = process.env.RSALE_ZALO_WORKER_BIN || build("build-rul-zalo-worker.sh");
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      {
        name: "full",
        sha256: sha(TOK_FULL),
        scopes: ["inbox", "timeline", "read", "crm_write", "send", "admin"],
        disabled: false,
      },
      { name: "readonly", sha256: sha(TOK_RO), scopes: ["inbox", "timeline", "read"], disabled: false },
    ]),
    { mode: 0o600 },
  );
  writeFileSync(tokenFile, TOK_FULL + "\n", { mode: 0o600 });

  const stderrPath = join(root, "daemon.stderr.log");
  daemon = Bun.spawn(
    [
      daemonBin,
      "--data-dir", dataDir,
      "--secret-store", "file",
      "--port", "0",
      "--worker-bin", WORKER_BIN,
      "--engine-bin", ENGINE_BIN,
      "--zalo-worker-bin", zaloBin,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: Bun.file(stderrPath),
      env: { ...env, RSALE_EMAIL_WORKER_BIN: EMAIL_BIN, RSALE_RATE_LIMIT_SEND_PER_MIN: "14" },
    },
  );
  const deadline = Date.now() + 10_000;
  while (!baseUrl && Date.now() < deadline) {
    await Bun.sleep(50);
    if (!existsSync(stderrPath)) continue;
    const m = readFileSync(stderrPath, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) baseUrl = m[1];
  }
  if (!baseUrl) throw new Error("daemon did not start");
}, 180_000);

afterAll(async () => {
  daemon?.kill("SIGTERM");
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

describe("RS #599 MCP", () => {
  test("tools/list is identical on both transports, 16 tools, under 2200 tokens", async () => {
    const s = stdio([LIST]).replies[0].result;
    const h = (await http(TOK_FULL, LIST)).json.result;
    expect(s).toEqual(h);
    expect(s.tools.length).toBe(16);
    expect(s.tools.slice(10).map((t: any) => t.name)).toEqual(NEW_TOOLS);
    const bytes = Buffer.byteLength(JSON.stringify(s));
    console.log(`tools/list: ${bytes} bytes, ~${Math.ceil(bytes / 4)} tokens`);
    expect(bytes / 4).toBeLessThan(2200);
  });

  test("auto-token: reads <data-dir>/cli.token with no other config, never prints it", () => {
    const r = stdio([call("accounts_list")]);
    expect(r.exitCode).toBe(0);
    expect(r.replies[0].result.isError).toBe(false);
    expect(r.stderr).not.toContain(TOK_FULL);

    const viaDataDir = stdio([call("accounts_list")], { HOME: join(root, "nohome"), RSALE_DATA_DIR: dataDir });
    expect(viaDataDir.replies[0].result.isError).toBe(false);
  });

  test("auto-token: env token wins over the file", () => {
    const r = stdio([call("chat_start", { channel: "zalo", target: "0900000000", text: "x" })], {
      RSALE_TOKEN: TOK_RO,
    });
    expect(r.replies[0].result.isError).toBe(true);
    expect(r.replies[0].result.content[0].text).toContain("FORBIDDEN");
  });

  test("auto-token: refuses group/other-readable files and symlinks", () => {
    try {
      for (const mode of [0o640, 0o604, 0o660]) {
        chmodSync(tokenFile, mode);
        const r = stdio([call("accounts_list")]);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain("refusing cli.token");
        expect(r.stderr).not.toContain(TOK_FULL);
        expect(r.replies.length).toBe(0);
      }
      unlinkSync(tokenFile);
      const target = join(root, "elsewhere.token");
      writeFileSync(target, TOK_FULL, { mode: 0o600 });
      symlinkSync(target, tokenFile);
      const r = stdio([call("accounts_list")]);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("refusing cli.token");
    } finally {
      rmSync(tokenFile, { force: true });
      writeFileSync(tokenFile, TOK_FULL + "\n", { mode: 0o600 });
    }
  });

  test("new read tools succeed for a readonly token", async () => {
    for (const [name, args] of [
      ["accounts_list", {}],
      ["accounts_list", { channel: "email", status: "active" }],
      ["inbox_list", {}],
      ["inbox_list", { channel: "zalo", limit: 5 }],
      ["templates_list", {}],
      ["campaigns_list", { limit: 5 }],
      ["dashboard_summary", { since: "30" }],
    ] as const) {
      for (const r of await both(TOK_RO, name, args)) {
        expect({ name, args, ...r }).toMatchObject({ isError: false });
      }
    }
  });

  test("readonly token cannot chat_start or send_message (403 scope)", async () => {
    for (const [name, args] of [
      ["chat_start", { channel: "email", target: "a@example.test", text: "hi" }],
      ["send_message", { id: 1, text: "hi" }],
    ] as const) {
      for (const r of await both(TOK_RO, name, args)) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain("FORBIDDEN");
        expect(r.text).toContain("send");
      }
    }
  });

  test("bad arguments are rejected before any send", async () => {
    for (const [name, args] of [
      ["chat_start", { channel: "email", text: "hi" }],
      ["chat_start", { target: "a@example.test", text: "hi" }],
      ["send_message", { id: 1, text: "hi", channel_account_id: -1 }],
    ] as const) {
      for (const r of await both(TOK_FULL, name, args)) expect({ name, ...r }).toMatchObject({ isError: true });
    }
  });

  test("chat_start reaches the channel worker with channel, target and text", async () => {
    for (const args of [{ target: "0900000000" }, { phone: "0900000000" }]) {
      const r = stdio([call("chat_start", { channel: "zalo", text: "hi", ...args })], { RSALE_TOKEN: TOK_FULL });
      expect(r.replies[0].result.content[0].text).toContain("account_disconnected");
    }
  });

  test("email chat_start and send_message forward subject, cc and channel_account_id", async () => {
    const saved = (await (
      await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOK_FULL}` },
        body: JSON.stringify({
          target: "engine",
          op: "email.save",
          args: {
            fromEmail: "me@example.test",
            smtpHost: "127.0.0.1",
            smtpPort: 1, // nothing listens: the message is stored, delivery fails locally
            smtpSecurity: "NONE",
            smtpUsername: "me@example.test",
            password: "pw",
            imapEnabled: false,
          },
        }),
      })
    ).json()) as any;
    const acc = saved.result.channelAccountId;

    const started = await both(TOK_FULL, "chat_start", {
      channel: "email",
      target: "a@example.test",
      text: "start-599",
      subject: "Subj start",
      cc: "b@example.test",
      channel_account_id: acc,
    });
    const conversationId = JSON.parse(started[0].text).conversationId;
    expect(conversationId).toBeGreaterThan(0);
    await both(TOK_FULL, "send_message", {
      id: conversationId,
      text: "reply-599",
      subject: "Subj reply",
      cc: "c@example.test",
      channel_account_id: acc,
    });

    const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const rows = db.query("SELECT text_content AS text, content_json AS json FROM messages ORDER BY id").all() as any[];
    db.close();
    const sent = rows.map((r) => ({ text: r.text, ...JSON.parse(r.json) }));
    expect(sent.map((m) => [m.text, m.subject, m.cc])).toEqual([
      ["start-599", "Subj start", "b@example.test"],
      ["start-599", "Subj start", "b@example.test"],
      ["reply-599", "Subj reply", "c@example.test"],
      ["reply-599", "Subj reply", "c@example.test"],
    ]);
  });

  // Alice QA on PR #605, B3: an explicit data dir without a usable token must not fall back to HOME's token.
  test("RSALE_DATA_DIR without a usable token exits 2 instead of using another token", () => {
    const empty = join(root, "no-token");
    mkdirSync(empty, { recursive: true });
    const blank = join(root, "blank-token");
    mkdirSync(blank, { recursive: true });
    writeFileSync(join(blank, "cli.token"), "\n", { mode: 0o600 });
    for (const dir of [join(root, "does-not-exist"), empty, blank, tokenFile, "/" + "x".repeat(3000)]) {
      for (const key of ["RSALE_DATA_DIR", "RUSTSALE_DATA_DIR"]) {
        const r = stdio([call("accounts_list")], { [key]: dir });
        expect({ key, dir: dir.slice(0, 80), code: r.exitCode, replies: r.replies }).toMatchObject({ code: 2, replies: [] });
        expect(r.stderr).toContain("not falling back");
      }
    }
    // An explicit token still wins over a broken data dir.
    const ok = stdio([call("accounts_list")], { RSALE_DATA_DIR: empty, RSALE_TOKEN: TOK_FULL });
    expect(ok.replies[0].result.isError).toBeFalsy();
  });

  // Alice QA on PR #605, B4: chats that are not linked to a lead must be listed without any filter.
  test("inbox_list without filters includes every unread chat, linked to a lead or not", async () => {
    const db = new Database(join(dataDir, "rustsale.db"));
    const acc = (db.query("SELECT id FROM channel_accounts ORDER BY id LIMIT 1").get() as any).id;
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      const row = db
        .query(
          "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, is_manual_unread, created_at, updated_at) VALUES (?1, ?2, 'direct', 1, datetime('now'), datetime('now')) RETURNING id",
        )
        .get(acc, `b4-${i}@example.test`) as any;
      ids.push(row.id);
    }
    db.close();
    const listed = async (name: string, args: unknown) =>
      (await both(TOK_RO, name, args)).map((r) => (JSON.parse(r.text).items as any[]).map((c) => c.conversationId));
    for (const args of [{}, { limit: 200 }, { channel: "email" }, { account_id: acc }]) {
      for (const got of await listed("inbox_list", args)) expect(got).toEqual(expect.arrayContaining(ids));
    }
    for (const got of await listed("inbox_unread", {})) expect(got).toEqual(expect.arrayContaining(ids));
  });

  // Keep last: exhausts the send bucket (14/min).
  test("chat_start and send_message pass scope with a full token and share the send rate limit", async () => {
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      for (const r of await both(TOK_FULL, "chat_start", {
        channel: "email",
        target: "a@example.test",
        text: "hi",
        subject: "s",
        cc: "b@example.test",
        channel_account_id: 999,
      })) {
        expect(r.text).not.toContain("FORBIDDEN");
        expect(r.text).not.toContain("UNAUTHORIZED");
        seen.push(r.text);
      }
    }
    expect(seen.some((t) => t.includes("RATE_LIMITED"))).toBe(true);

    const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    // Same audit policy as the original tools: send-scope calls and denials are recorded, plain reads are not.
    for (const status of ["denied_403", "rate_limited"]) expect(audit).toContain(status);
    expect(audit).toContain("conversationNetwork.startDirect");
    expect(audit).not.toContain(TOK_FULL);
    expect(audit).not.toContain(TOK_RO);
  });
});
