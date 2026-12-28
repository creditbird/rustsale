import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_MCP = join(REPO_ROOT, "scripts/v4/build-rul-mcp.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

// 1x1 transparent PNG
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
// Large synthetic base64 (~640 KiB) to verify >512 KiB streaming path in pure Rul
const LARGE_PNG_B64 = TINY_PNG_B64.repeat(7000);

const TOKEN_FULL = "rs_test_full_scope_token_0001";
const TOKEN_INBOX_ONLY = "rs_test_inbox_only_token_0002";
const TOKEN_CRM_ONLY = "rs_test_crm_only_token_0003";
const TOKEN_RATE_LIMITED = "rs_test_ratelimit_token_0004";
const TOKEN_BAD = "rs_test_invalid_token_9999";

const SCOPES_BY_TOKEN: Record<string, Set<string>> = {
  [TOKEN_FULL]: new Set(["inbox", "timeline", "read", "crm_write", "send", "webhooks"]),
  [TOKEN_INBOX_ONLY]: new Set(["inbox"]),
  [TOKEN_CRM_ONLY]: new Set(["read", "crm_write"]),
  [TOKEN_RATE_LIMITED]: new Set(["inbox", "timeline", "read", "crm_write", "send"]),
};

const EXPECTED_TOOLS = [
  "inbox_unread",
  "read_timeline",
  "read_attachment",
  "mark_read",
  "send_message",
  "send_image",
  "leads_search",
  "lead_upsert",
  "deal_upsert",
  "ai_proposals",
  "accounts_list",
  "inbox_list",
  "chat_start",
  "templates_list",
  "campaigns_list",
  "dashboard_summary",
  "send_file",
  "webhooks",
];

// ---- Real rsale-rul-worker NDJSON client ----
class RulWorkerClient {
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  public handle = 0;

  constructor(workerBin: string, cwd: string) {
    this.proc = Bun.spawn([workerBin], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.reader = this.proc.stdout.getReader();
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const line = JSON.stringify({ id, op, args }) + "\n";
    this.proc.stdin.write(line);
    await this.proc.stdin.flush();
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const raw = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const parsed = JSON.parse(raw);
        if (parsed.id !== id) {
          throw new Error(`worker id mismatch: expected ${id}, got ${parsed.id}`);
        }
        return parsed;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("rsale-rul-worker closed stdout unexpectedly");
      this.buf += new TextDecoder().decode(value);
    }
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
      await this.proc.exited;
    } catch {
      this.proc.kill();
    }
  }
}

// ---- Stdio MCP client helper ----
class McpStdioClient {
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";

  constructor(bin: string, args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([bin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.reader = this.proc.stdout.getReader();
  }

  async sendRaw(line: string): Promise<void> {
    this.proc.stdin.write(line + "\n");
    await this.proc.stdin.flush();
  }

  async request(payload: unknown): Promise<any> {
    await this.sendRaw(JSON.stringify(payload));
    return await this.readLineJson();
  }

  async readLineJson(timeoutMs = 5000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const raw = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        return JSON.parse(raw);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timeout waiting for stdio MCP response (buf=${this.buf.slice(0, 200)})`);
      }
      const res = await Promise.race([
        this.reader.read(),
        new Promise<{ value: undefined; done: boolean; timedOut: true }>((res) =>
          setTimeout(() => res({ value: undefined, done: false, timedOut: true }), remaining),
        ),
      ]);
      if ((res as any).timedOut) {
        throw new Error(`timeout waiting for stdio MCP response (buf=${this.buf.slice(0, 200)})`);
      }
      if (res.done) throw new Error("rustsale-mcp stdio closed stdout unexpectedly");
      this.buf += new TextDecoder().decode(res.value);
    }
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
      await this.proc.exited;
    } catch {
      this.proc.kill();
    }
  }
}

let tmpRoot = "";
let mcpBin = "";
let workerBin = "";
let worker: RulWorkerClient;
let daemonServer: ReturnType<typeof Bun.serve>;
let daemonUrl = "";
let mcpHttpProc: Bun.Subprocess<"pipe", "pipe", "pipe">;
let mcpHttpUrl = "";
let tokenFileFull = "";
let tokenFileInbox = "";
let tokenFileRateLimit = "";
let rpcCallsSeen: Array<{ target: string; op: string; args: any; token: string }> = [];
let forceChunkedNext = false;

function requiredScope(target: string, op: string, args: any): string | null {
  if (target === "daemon") {
    switch (op) {
      case "daemon.inboxUnread":
        return "inbox";
      case "daemon.readTimeline":
      case "daemon.readAttachment":
        return "timeline";
      case "daemon.markRead":
        return "read";
      case "daemon.sendMessage":
      case "daemon.sendImage":
      case "daemon.sendFile":
        return "send";
      case "daemon.leadUpsert":
      case "daemon.dealUpsert":
        return "crm_write";
      case "webhooks.list":
      case "webhooks.create":
      case "webhooks.update":
      case "webhooks.delete":
      case "webhooks.test":
        return "webhooks";
    }
  }
  if (target === "worker") {
    switch (op) {
      case "ping":
      case "leads.page":
      case "ai.proposals":
        return "read";
      case "ai.editProposal":
        return "crm_write";
      case "ai.reviewProposal":
        return args?.decision === "reject" || args?.status === "REJECTED" ? "crm_write" : "send";
    }
  }
  return null;
}

async function waitForHttpReady(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<string> {
  const reader = proc.stderr.getReader();
  let acc = "";
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    acc += new TextDecoder().decode(value);
    const m = acc.match(/rsale-mcp listening on (http:\/\/[^\s]+)\/mcp/);
    if (m) {
      reader.releaseLock();
      return m[1];
    }
  }
  throw new Error(`rsale-mcp --http did not report ready port (stderr=${acc})`);
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-p3-elsu-e2e-"));
  const outDir = join(tmpRoot, "bin");
  const dataDir = join(tmpRoot, "data");
  await Bun.$`mkdir -p ${outDir} ${dataDir}`.quiet();

  // 1. Use prebuilt binaries when provided in CI, otherwise build real pure-Rul binaries outside repo
  const preMcp = process.env.RSALE_MCP_BIN || process.env.RUSTSALE_MCP_BIN;
  const preWorker = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
  mcpBin = preMcp && existsSync(preMcp) ? preMcp : (await Bun.$`${BUILD_MCP} ${outDir}`.text()).trim();
  workerBin = preWorker && existsSync(preWorker) ? preWorker : (await Bun.$`${BUILD_WORKER} ${outDir}`.text()).trim();
  expect(mcpBin).toContain("rsale-mcp");
  expect(workerBin).toContain("rsale-rul-worker");

  // 2. Start real rsale-rul-worker and open temp SQLite DB (creating full v4 schema)
  worker = new RulWorkerClient(workerBin, dataDir);
  const pingRes = await worker.call("ping");
  expect(pingRes.ok).toBe("pong");
  const openRes = await worker.call("db.open", { path: "rustsale.db", mode: "rw" });
  expect(openRes.ok?.h).toBeGreaterThan(0);
  worker.handle = openRes.ok.h;

  // Seed real lead via worker
  const addLead = await worker.call("leads.add", {
    h: worker.handle,
    name: "Nguyen Van An",
    company: "CreditBird Logistics",
    phone: "0909123456",
    email: "an@creditbird.test",
    status: "QUALIFIED",
    owner: "elsu",
    value: 15000000,
    currency: "VND",
  });
  expect(addLead.ok).toBeDefined();

  // Seed real AI proposals directly into temp SQLite DB so worker ai.* ops execute on real rows
  const db = new Database(join(dataDir, "rustsale.db"));
  db.run(
    `INSERT INTO ai_action_proposals (lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at)
     VALUES (1, 42, 'zalo', 'Chao anh An, em gui bao gia container', 'followup', 'PENDING', '2026-12-14T08:00:00Z'),
            (1, 42, 'zalo', 'Gui lich giao hang tuan sau', 'schedule', 'PENDING', '2026-12-14T08:05:00Z')`,
  );
  db.close();

  // Write token files (no token ever passed in argv!)
  tokenFileFull = join(tmpRoot, "token-full.txt");
  tokenFileInbox = join(tmpRoot, "token-inbox.txt");
  tokenFileRateLimit = join(tmpRoot, "token-rl.txt");
  writeFileSync(tokenFileFull, TOKEN_FULL + "\n", { mode: 0o600 });
  writeFileSync(tokenFileInbox, TOKEN_INBOX_ONLY + "\n", { mode: 0o600 });
  writeFileSync(tokenFileRateLimit, TOKEN_RATE_LIMITED + "\n", { mode: 0o600 });

  // 3. Start mock/harness daemon POST /v1/rpc on ephemeral loopback port (never 8787!)
  daemonServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") {
        return Response.json({ ok: true, status: "healthy", worker: true, engine: true, version: "0.1.0" });
      }
      if (url.pathname !== "/v1/rpc" || req.method !== "POST") {
        return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "not found" } }, { status: 404 });
      }
      const auth = req.headers.get("authorization") || "";
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      const scopes = SCOPES_BY_TOKEN[token];
      if (!scopes) {
        return Response.json(
          { ok: false, error: { code: "UNAUTHORIZED", message: "invalid or missing bearer token" } },
          { status: 401 },
        );
      }

      const body = (await req.json()) as { target: string; op: string; args?: any };
      const reqScope = requiredScope(body.target, body.op, body.args || {});
      if (!reqScope) {
        return Response.json(
          { ok: false, error: { code: "UNSUPPORTED_OP", message: `unsupported op ${body.op}` } },
          { status: 403 },
        );
      }
      if (!scopes.has(reqScope)) {
        return Response.json(
          { ok: false, error: { code: "FORBIDDEN", message: "insufficient scope", required_scope: reqScope } },
          { status: 403 },
        );
      }
      if (token === TOKEN_RATE_LIMITED && reqScope === "send") {
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: "RATE_LIMITED", message: "rate limit exceeded", retry_after_sec: 17 },
          }),
          {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "17" },
          },
        );
      }

      rpcCallsSeen.push({ target: body.target, op: body.op, args: body.args || {}, token });

      let result: any;
      if (body.target === "worker") {
        const wArgs = body.op === "ping" ? {} : { h: worker.handle, ...(body.args || {}) };
        const wr = await worker.call(body.op, wArgs);
        if (wr.err !== undefined) {
          return Response.json(
            { ok: false, error: { code: "WORKER_ERROR", message: String(wr.err) } },
            { status: 400 },
          );
        }
        result = wr.ok;
      } else if (body.target === "daemon") {
        const a = body.args || {};
        switch (body.op) {
          case "daemon.inboxUnread": {
            const allItems = [
              { id: 42, title: "Nguyen Van An", unreadCount: 3, channel: "zalo", account_id: 1, account_label: "Sales 01" },
              { id: 43, title: "Tran Thi Binh", unreadCount: 1, channel: "zalo", account_id: 2, account_label: "CSKH 02" },
              { id: 44, title: "John Doe", unreadCount: 2, channel: "whatsapp", account_id: 3, account_label: "WA UAE" },
              { id: 45, kind: "email_thread", title: "Re: Báo giá Q4", unreadCount: 1, channel: "email", account_id: 11, account_label: "Sales Mail" },
            ];
            let filtered = allItems;
            if (a.channel !== undefined) {
              filtered = filtered.filter((it) => it.channel === a.channel);
            }
            if (a.account_id !== undefined) {
              filtered = filtered.filter((it) => it.account_id === a.account_id);
            }
            const lim = typeof a.limit === "number" ? a.limit : 50;
            const sliced = filtered.slice(0, lim);
            result = {
              items: sliced,
              total: sliced.length,
              limit: lim,
            };
            break;
          }
          case "daemon.readTimeline":
            result =
              a.id === 45
                ? {
                    items: [{ id: 201, conversationId: 45, kind: "email_thread", subject: "Re: Báo giá Q4", text: "Xin gửi bảng giá chi tiết" }],
                    nextCursor: null,
                  }
                : {
                    items: [{ id: 101, conversationId: a.id, text: "Xin bao gia", atts: [{ id: 77, kind: "image" }] }],
                    nextCursor: "cur-101",
                  };
            break;
          case "daemon.readAttachment":
            result =
              a.attachment_id === 999
                ? {
                    attachment_id: 999,
                    mime_type: "image/png",
                    data_base64: LARGE_PNG_B64,
                    byte_length: 480000,
                  }
                : {
                    attachment_id: a.attachment_id,
                    mime_type: "image/png",
                    data_base64: TINY_PNG_B64,
                    byte_length: 68,
                  };
            break;
          case "daemon.markRead":
            result = { changed: 1, conversationIds: [a.id] };
            break;
          case "daemon.sendMessage":
            result = { id: 555, conversationId: a.id, text: a.text, replyTo: a.replyTo ?? null, status: "queued" };
            break;
          case "daemon.sendImage":
            result = { ok: true, conversationId: a.id, queued: a.paths.length, caption: a.caption ?? null };
            break;
          case "daemon.sendFile": {
            const firstPath = String(a.paths?.[0] ?? "");
            if (firstPath.includes("forbidden-dir")) {
              return Response.json(
                { ok: false, error: { code: "PATH_NOT_ALLOWED", message: "path outside allowed media directories" } },
                { status: 403 },
              );
            }
            if (firstPath.endsWith(".exe")) {
              return Response.json(
                { ok: false, error: { code: "FORBIDDEN_FILE_TYPE", message: "executable files are forbidden" } },
                { status: 400 },
              );
            }
            if (firstPath.endsWith(".xyz")) {
              return Response.json(
                { ok: false, error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "unsupported media type" } },
                { status: 415 },
              );
            }
            if (firstPath.includes("too-large")) {
              return Response.json(
                {
                  ok: false,
                  error: {
                    code: "FILE_TOO_LARGE_FOR_CHANNEL",
                    message: "file exceeds channel max size",
                    channel: "whatsapp",
                    max_bytes: 16777216,
                  },
                },
                { status: 413 },
              );
            }
            result = {
              ok: true,
              conversationId: a.id,
              queued: a.paths.length,
              caption: a.caption ?? null,
              as_document: a.as_document ?? false,
              channelAccountId: a.channelAccountId ?? null,
            };
            break;
          }
          case "daemon.leadUpsert":
            result = { id: a.id ?? 10, action: a.id ? "updated" : "created", name: a.name };
            break;
          case "daemon.dealUpsert":
            result = { id: a.id ?? 20, lead_id: a.lead_id, title: a.title, action: a.id ? "updated" : "created" };
            break;
          case "webhooks.list":
            result = {
              items: [
                {
                  id: 1,
                  name: "Sales Alert",
                  url: "https://hooks.example.test/sales",
                  enabled: true,
                  channels: a.channel ? [a.channel] : ["zalo", "whatsapp"],
                },
              ],
              filter: a,
            };
            break;
          case "webhooks.create":
            result = { id: 7, action: "created", name: a.name, url: a.url, enabled: a.enabled ?? true, received: a };
            break;
          case "webhooks.update":
            result = { id: a.id, action: "updated", received: a };
            break;
          case "webhooks.delete":
            result = { id: a.id, deleted: true };
            break;
          case "webhooks.test":
            result = { id: a.id, delivered: true, status: 200 };
            break;
        }
      }

      const payload = JSON.stringify({ ok: true, result });
      if (forceChunkedNext) {
        forceChunkedNext = false;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const half = Math.floor(payload.length / 2);
            controller.enqueue(encoder.encode(payload.slice(0, half)));
            controller.enqueue(encoder.encode(payload.slice(half)));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  daemonUrl = `http://127.0.0.1:${daemonServer.port}`;

  // 4. Start rustsale-mcp --http on ephemeral port (--port 0)
  mcpHttpProc = Bun.spawn([mcpBin, "--http", "--listen", "127.0.0.1", "--port", "0", "--api-url", daemonUrl], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  mcpHttpUrl = await waitForHttpReady(mcpHttpProc);
});

afterAll(async () => {
  try {
    mcpHttpProc?.kill();
    await mcpHttpProc?.exited;
  } catch {}
  try {
    daemonServer?.stop(true);
  } catch {}
  try {
    await worker?.close();
  } catch {}
  if (tmpRoot) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

async function postMcp(
  body: unknown,
  opts: { token?: string | null; origin?: string; rawAuth?: string; rawBody?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.rawAuth !== undefined) {
    headers["Authorization"] = opts.rawAuth;
  } else if (opts.token !== null) {
    headers["Authorization"] = `Bearer ${opts.token ?? TOKEN_FULL}`;
  }
  if (opts.origin !== undefined) {
    headers["Origin"] = opts.origin;
  }
  const resp = await fetch(`${mcpHttpUrl}/mcp`, {
    method: "POST",
    headers,
    body: opts.rawBody ?? JSON.stringify(body),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    headers: resp.headers,
    text,
    json: text ? JSON.parse(text) : null,
  };
}

describe("rsale-mcp Mode 1: stdio JSON-RPC 2.0", () => {
  test("handshake, version negotiation, notifications, ping, tools/list (exact 18 tools), and JSON-RPC errors", async () => {
    const client = new McpStdioClient(mcpBin, ["--stdio", "--api-url", daemonUrl, "--token-file", tokenFileFull]);
    try {
      // initialize default / 2025-06-18
      const init1 = await client.request({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      expect(init1.result.protocolVersion).toBe("2025-06-18");
      expect(init1.result.capabilities.tools).toEqual({});
      expect(init1.result.serverInfo.name).toBe("rsale-mcp");

      // backward compatible protocolVersion 2025-03-26 & 2024-11-05
      const init2 = await client.request({
        jsonrpc: "2.0",
        id: "str-id-2",
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      });
      expect(init2.id).toBe("str-id-2");
      expect(init2.result.protocolVersion).toBe("2025-03-26");

      const init3 = await client.request({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      });
      expect(init3.result.protocolVersion).toBe("2024-11-05");

      // notifications/initialized must emit ZERO stdout lines (next reply must be ping id:4!)
      await client.sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      const ping = await client.request({ jsonrpc: "2.0", id: 4, method: "ping" });
      expect(ping.id).toBe(4);
      expect(ping.result).toEqual({});

      // tools/list exact 18 tools
      const list = await client.request({ jsonrpc: "2.0", id: 5, method: "tools/list" });
      const names = list.result.tools.map((t: any) => t.name);
      expect(names).toEqual(EXPECTED_TOOLS);
      expect(list.result.tools.length).toBe(18);
      // RS #457 + #570 + #727 + #732: thin MCP — the whole tool catalogue stays within budget
      expect(JSON.stringify(list.result).length).toBeLessThanOrEqual(8000);
      const webhooksTool = list.result.tools.find((t: any) => t.name === "webhooks");
      expect(webhooksTool.inputSchema.required).toEqual(["action"]);
      expect(webhooksTool.inputSchema.additionalProperties).toBe(false);
      expect(webhooksTool.inputSchema.properties.action.enum).toEqual(["list", "upsert", "delete", "test"]);
      expect(webhooksTool.inputSchema.properties.debounce_ms).toEqual({ type: "integer", minimum: 0, maximum: 120000 });
      expect(webhooksTool.inputSchema.properties.max_wait_ms).toEqual({ type: "integer", minimum: 0, maximum: 180000 });
      const sendFileTool = list.result.tools.find((t: any) => t.name === "send_file");
      expect(sendFileTool.inputSchema.required).toEqual(["id", "paths"]);
      expect(sendFileTool.inputSchema.additionalProperties).toBe(false);
      expect(sendFileTool.inputSchema.properties.paths.minItems).toBe(1);
      expect(sendFileTool.inputSchema.properties.paths.maxItems).toBe(10);
      expect(sendFileTool.inputSchema.properties.as_document.type).toBe("boolean");
      expect(sendFileTool.inputSchema.properties.channel_account_id.type).toBe("integer");
      const inboxTool = list.result.tools.find((t: any) => t.name === "inbox_unread");
      expect(inboxTool.inputSchema.properties.limit).toEqual({ type: "integer", minimum: 1, maximum: 200 });
      expect(inboxTool.inputSchema.properties.account_id).toEqual({ type: "integer", minimum: 1 });
      expect(inboxTool.inputSchema.properties.channel).toEqual({
        type: "string",
        enum: ["zalo", "whatsapp", "telegram", "email", "messenger"],
      });
      for (const tool of list.result.tools) {
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }

      // JSON-RPC error codes
      await client.sendRaw("{not-valid-json");
      const parseErr = await client.readLineJson();
      expect(parseErr.error.code).toBe(-32700);

      const invReq = await client.request({ jsonrpc: "2.0", id: 6 });
      expect(invReq.error.code).toBe(-32600);

      const unkMethod = await client.request({ jsonrpc: "2.0", id: 7, method: "no/such/method" });
      expect(unkMethod.error.code).toBe(-32601);

      const unkTool = await client.request({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "nonexistent_tool", arguments: {} },
      });
      expect(unkTool.error.code).toBe(-32602);
    } finally {
      await client.close();
    }
  });

  test("RSALE_TOKEN_FILE (new name) is honoured like the legacy RUSTSALE_TOKEN_FILE", async () => {
    const client = new McpStdioClient(mcpBin, ["--api-url", daemonUrl], { RSALE_TOKEN_FILE: tokenFileFull });
    try {
      const init = await client.request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      expect(init.result.serverInfo.name).toBe("rsale-mcp");
    } finally {
      await client.close();
    }
  });

  test("all 10 original tools over stdio (real rsale-rul-worker SQLite + MCP image block + >512KiB streaming + chunked)", async () => {
    const client = new McpStdioClient(mcpBin, ["--api-url", daemonUrl], {
      RUSTSALE_TOKEN_FILE: tokenFileFull,
    });
    try {
      // 1. inbox_unread (with Transfer-Encoding: chunked from daemon!)
      forceChunkedNext = true;
      const r1 = await client.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { limit: 10 } },
      });
      expect(r1.result.isError).toBe(false);
      const r1Payload = JSON.parse(r1.result.content[0].text);
      expect(r1Payload.items[0].id).toBe(42);
      expect(r1Payload.items[0].account_id).toBe(1);
      expect(r1Payload.items[0].account_label).toBe("Sales 01");

      // 1b. RS #570 Wave 2: inbox_unread filtering by account_id & channel + validation
      const r1Acc = await client.request({
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { account_id: 2, limit: 5 } },
      });
      expect(r1Acc.result.isError).toBe(false);
      const r1AccBody = JSON.parse(r1Acc.result.content[0].text);
      expect(r1AccBody.items.length).toBe(1);
      expect(r1AccBody.items[0]).toMatchObject({ id: 43, channel: "zalo", account_id: 2, account_label: "CSKH 02" });

      const r1Ch = await client.request({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { channel: "whatsapp", limit: 5 } },
      });
      expect(r1Ch.result.isError).toBe(false);
      const r1ChBody = JSON.parse(r1Ch.result.content[0].text);
      expect(r1ChBody.items.length).toBe(1);
      expect(r1ChBody.items[0]).toMatchObject({ id: 44, channel: "whatsapp", account_id: 3, account_label: "WA UAE" });

      // 1c. RS #571 Wave 3: email_thread conversation via inbox_unread (channel="email" & account_id=11), read_timeline & send_message
      const r1Email = await client.request({
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: { channel: "email", account_id: 11, limit: 5 } },
      });
      expect(r1Email.result.isError).toBe(false);
      const r1EmailBody = JSON.parse(r1Email.result.content[0].text);
      expect(r1EmailBody.items.length).toBe(1);
      expect(r1EmailBody.items[0]).toMatchObject({
        id: 45,
        kind: "email_thread",
        channel: "email",
        account_id: 11,
        account_label: "Sales Mail",
      });

      const r2Email = await client.request({
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: { name: "read_timeline", arguments: { id: 45, limit: 10 } },
      });
      expect(r2Email.result.isError).toBe(false);
      expect(JSON.parse(r2Email.result.content[0].text).items[0]).toMatchObject({
        conversationId: 45,
        kind: "email_thread",
        subject: "Re: Báo giá Q4",
      });

      const r5Email = await client.request({
        jsonrpc: "2.0",
        id: 105,
        method: "tools/call",
        params: { name: "send_message", arguments: { id: 45, text: "Gửi anh bảng giá đính kèm ạ!" } },
      });
      expect(r5Email.result.isError).toBe(false);
      expect(JSON.parse(r5Email.result.content[0].text)).toMatchObject({
        conversationId: 45,
        text: "Gửi anh bảng giá đính kèm ạ!",
        status: "queued",
      });

      // Invalid account_id / channel rejected BEFORE hitting daemon
      const callsBeforeBad = rpcCallsSeen.length;
      for (const [idx, badArgs] of [
        { account_id: 0 },
        { account_id: -3 },
        { account_id: "2" },
        { account_id: 1.5 },
        { channel: "sms" },
        { channel: "ZALO" },
        { channel: "" },
        { channel: 123 },
      ].entries()) {
        const badRes = await client.request({
          jsonrpc: "2.0",
          id: 150 + idx,
          method: "tools/call",
          params: { name: "inbox_unread", arguments: badArgs },
        });
        expect(badRes.result.isError).toBe(true);
        expect(JSON.parse(badRes.result.content[0].text).code).toBe("INVALID_ARGUMENT");
      }
      expect(rpcCallsSeen.length).toBe(callsBeforeBad);

      // 2. read_timeline
      const r2 = await client.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_timeline", arguments: { id: 42, limit: 20 } },
      });
      expect(r2.result.isError).toBe(false);
      expect(JSON.parse(r2.result.content[0].text).items[0].atts[0].id).toBe(77);

      // 3a. read_attachment (standard MCP image block)
      const r3 = await client.request({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_attachment", arguments: { attachment_id: 77 } },
      });
      expect(r3.result.isError).toBe(false);
      expect(r3.result.content).toEqual([{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }]);

      // 3b. read_attachment large (>640 KiB base64 payload, exceeding 512 KiB json_tape cap!)
      const r3Big = await client.request({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "read_attachment", arguments: { attachment_id: 999 } },
      });
      expect(r3Big.result.isError).toBe(false);
      expect(r3Big.result.content[0].type).toBe("image");
      expect(r3Big.result.content[0].mimeType).toBe("image/png");
      expect(r3Big.result.content[0].data.length).toBe(LARGE_PNG_B64.length);
      expect(r3Big.result.content[0].data).toBe(LARGE_PNG_B64);

      // 4. mark_read
      const r4 = await client.request({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "mark_read", arguments: { id: 42 } },
      });
      expect(r4.result.isError).toBe(false);
      expect(JSON.parse(r4.result.content[0].text).changed).toBe(1);

      // 5. send_message
      const r5 = await client.request({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "send_message", arguments: { id: 42, text: "Chào anh An!", replyTo: 101 } },
      });
      expect(r5.result.isError).toBe(false);
      expect(JSON.parse(r5.result.content[0].text).text).toBe("Chào anh An!");

      // 6. send_image (valid absolute path)
      const r6 = await client.request({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "send_image",
          arguments: { id: 42, paths: ["/tmp/rustsale-allowed-images/quote.png"], caption: "Báo giá" },
        },
      });
      expect(r6.result.isError).toBe(false);
      expect(JSON.parse(r6.result.content[0].text).queued).toBe(1);

      // 6b. RS #727: send_file over stdio (as_document + channel_account_id + caption -> daemon.sendFile)
      const r6f = await client.request({
        jsonrpc: "2.0",
        id: 601,
        method: "tools/call",
        params: {
          name: "send_file",
          arguments: {
            id: 42,
            paths: ["/tmp/demo.mp4", "/tmp/spec.pdf"],
            caption: "Demo video + spec",
            as_document: true,
            channel_account_id: 7,
          },
        },
      });
      expect(r6f.result.isError).toBe(false);
      expect(JSON.parse(r6f.result.content[0].text)).toEqual({
        ok: true,
        conversationId: 42,
        queued: 2,
        caption: "Demo video + spec",
        as_document: true,
        channelAccountId: 7,
      });
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "daemon.sendFile",
        args: {
          id: 42,
          paths: ["/tmp/demo.mp4", "/tmp/spec.pdf"],
          caption: "Demo video + spec",
          as_document: true,
          channelAccountId: 7,
        },
      });

      // 6c. RS #727: send_file structured error forwarding over stdio
      for (const [errId, badPath, expectedCode] of [
        [602, "/tmp/too-large-wa.mp4", "FILE_TOO_LARGE_FOR_CHANNEL"],
        [603, "/tmp/payload.exe", "FORBIDDEN_FILE_TYPE"],
        [604, "/tmp/unknown.xyz", "UNSUPPORTED_MEDIA_TYPE"],
        [605, "/tmp/forbidden-dir/a.pdf", "PATH_NOT_ALLOWED"],
      ] as const) {
        const er = await client.request({
          jsonrpc: "2.0",
          id: errId,
          method: "tools/call",
          params: { name: "send_file", arguments: { id: 42, paths: [badPath] } },
        });
        expect(er.result.isError).toBe(true);
        const body = JSON.parse(er.result.content[0].text);
        expect(body.code).toBe(expectedCode);
        if (expectedCode === "FILE_TOO_LARGE_FOR_CHANNEL") {
          expect(body.channel).toBe("whatsapp");
          expect(body.max_bytes).toBe(16777216);
        }
      }

      // 7. leads_search -> REAL rsale-rul-worker SQLite leads.page!
      const r7 = await client.request({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "leads_search", arguments: { query: "nguyen van an", status: "QUALIFIED", limit: 10 } },
      });
      expect(r7.result.isError).toBe(false);
      const leadsPage = JSON.parse(r7.result.content[0].text);
      expect(leadsPage.items.length).toBe(1);
      expect(leadsPage.items[0].name).toBe("Nguyen Van An");

      // 8. lead_upsert
      const r8 = await client.request({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "lead_upsert", arguments: { name: "Tran Thi Binh", phone: "0912345678", value: 9900000 } },
      });
      expect(r8.result.isError).toBe(false);
      expect(JSON.parse(r8.result.content[0].text).action).toBe("created");

      // 9. deal_upsert
      const r9 = await client.request({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "deal_upsert", arguments: { lead_id: 1, title: "Hop dong Q4", value: 50000000, stage: "PROPOSAL" } },
      });
      expect(r9.result.isError).toBe(false);
      expect(JSON.parse(r9.result.content[0].text).title).toBe("Hop dong Q4");

      // 10. ai_proposals -> list, edit, reject, approve against REAL rsale-rul-worker SQLite!
      const r10List = await client.request({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "ai_proposals", arguments: { action: "list", status: "PENDING", limit: 10 } },
      });
      expect(r10List.result.isError).toBe(false);
      const proposals = JSON.parse(r10List.result.content[0].text);
      expect(proposals.length).toBe(2);

      const r10Edit = await client.request({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "ai_proposals",
          arguments: { action: "edit", proposal_id: 1, edited_text: "Chao anh An, em gui bao gia moi nhat" },
        },
      });
      expect(r10Edit.result.isError).toBe(false);
      expect(JSON.parse(r10Edit.result.content[0].text)).toBe(true);

      const r10Approve = await client.request({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "ai_proposals", arguments: { action: "approve", proposal_id: 1 } },
      });
      expect(r10Approve.result.isError).toBe(false);
      expect(JSON.parse(r10Approve.result.content[0].text)).toBe(true);

      const r10Reject = await client.request({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "ai_proposals", arguments: { action: "reject", proposal_id: 2 } },
      });
      expect(r10Reject.result.isError).toBe(false);
      expect(JSON.parse(r10Reject.result.content[0].text)).toBe(true);

      // 18. RS #732: webhooks (list, upsert create & update, delete, test)
      const whList = await client.request({
        jsonrpc: "2.0",
        id: 1801,
        method: "tools/call",
        params: { name: "webhooks", arguments: { action: "list", enabled: true, channel: "zalo" } },
      });
      expect(whList.result.isError).toBe(false);
      expect(JSON.parse(whList.result.content[0].text).items[0].channels).toEqual(["zalo"]);
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "webhooks.list",
        args: { enabled: true, channel: "zalo" },
      });

      const whCreate = await client.request({
        jsonrpc: "2.0",
        id: 1802,
        method: "tools/call",
        params: {
          name: "webhooks",
          arguments: {
            action: "upsert",
            name: "Inbound Hook",
            url: "https://hooks.example.test/inbound",
            signing_secret: "whsec_test_1234",
            enabled: true,
            channels: ["zalo", "whatsapp"],
            account_ids: [1, 2],
            include_groups: false,
            conversation_ids: [42],
            sender_external_ids: ["ext-1"],
            project_code: "DEMO",
            debounce_ms: 1500,
            max_wait_ms: 10000,
          },
        },
      });
      expect(whCreate.result.isError).toBe(false);
      expect(JSON.parse(whCreate.result.content[0].text).action).toBe("created");
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "webhooks.create",
      });

      const whUpdate = await client.request({
        jsonrpc: "2.0",
        id: 1803,
        method: "tools/call",
        params: {
          name: "webhooks",
          arguments: {
            action: "upsert",
            id: 7,
            enabled: false,
            clear_signing_secret: true,
          },
        },
      });
      expect(whUpdate.result.isError).toBe(false);
      expect(JSON.parse(whUpdate.result.content[0].text).action).toBe("updated");
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "webhooks.update",
        args: { id: 7, enabled: false, clear_signing_secret: true },
      });

      const whTest = await client.request({
        jsonrpc: "2.0",
        id: 1804,
        method: "tools/call",
        params: { name: "webhooks", arguments: { action: "test", id: 7 } },
      });
      expect(whTest.result.isError).toBe(false);
      expect(JSON.parse(whTest.result.content[0].text).delivered).toBe(true);
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "webhooks.test",
        args: { id: 7 },
      });

      const whDel = await client.request({
        jsonrpc: "2.0",
        id: 1805,
        method: "tools/call",
        params: { name: "webhooks", arguments: { action: "delete", id: 7 } },
      });
      expect(whDel.result.isError).toBe(false);
      expect(JSON.parse(whDel.result.content[0].text).deleted).toBe(true);
      expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
        target: "daemon",
        op: "webhooks.delete",
        args: { id: 7 },
      });
    } finally {
      await client.close();
    }
  });

  test("stdio security guards: 401/403/429 and send_image/send_file path-traversal/NUL/bounds/additionalProperties", async () => {
    // Scope 403 via inbox-only token
    const inboxClient = new McpStdioClient(mcpBin, ["--api-url", daemonUrl, "--token-file", tokenFileInbox]);
    try {
      const okInbox = await inboxClient.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: {} },
      });
      expect(okInbox.result.isError).toBe(false);

      const deniedSend = await inboxClient.request({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "send_message", arguments: { id: 42, text: "blocked" } },
      });
      expect(deniedSend.result.isError).toBe(true);
      expect(JSON.parse(deniedSend.result.content[0].text).code).toBe("FORBIDDEN");

      // send_image traversal & NUL & count guards block BEFORE daemon is ever called!
      const beforeCount = rpcCallsSeen.length;
      const badCases = [
        [],
        Array.from({ length: 21 }, (_, i) => `/tmp/img-${i}.png`),
        ["relative/img.png"],
        ["/tmp/../etc/passwd"],
        ["/tmp/allowed/.."],
        ["/tmp/a\u0000.png"],
      ];
      for (let i = 0; i < badCases.length; i++) {
        const res = await inboxClient.request({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: { name: "send_image", arguments: { id: 42, paths: badCases[i] } },
        });
        expect(res.result.isError).toBe(true);
        expect(JSON.parse(res.result.content[0].text).code).toBe("INVALID_ARGUMENT");
      }
      // Also test JSON-escaped \u002e\u002e traversal!
      await inboxClient.sendRaw(
        '{"jsonrpc":"2.0","id":199,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":["/tmp/\\u002e\\u002e/etc/passwd"]}}}',
      );
      const escRes = await inboxClient.readLineJson();
      expect(escRes.result.isError).toBe(true);
      expect(JSON.parse(escRes.result.content[0].text).code).toBe("INVALID_ARGUMENT");

      // RS #727: send_file pre-daemon guards (relative, .., \u002e\u002e, NUL, empty, >10, additionalProperties, bad types)
      const badSendFileArgs: Array<Record<string, unknown>> = [
        { id: 42, paths: [] },
        { id: 42, paths: Array.from({ length: 11 }, (_, i) => `/tmp/f-${i}.pdf`) },
        { id: 42, paths: ["relative/file.pdf"] },
        { id: 42, paths: ["/tmp/../etc/passwd"] },
        { id: 42, paths: ["/tmp/allowed/.."] },
        { id: 42, paths: ["/tmp/a\u0000.pdf"] },
        { id: 42, paths: ["/tmp/a.pdf"], unknown_extra: true },
        { id: 0, paths: ["/tmp/a.pdf"] },
        { id: -1, paths: ["/tmp/a.pdf"] },
        { id: 42, paths: ["/tmp/a.pdf"], as_document: "true" },
        { id: 42, paths: ["/tmp/a.pdf"], channel_account_id: 0 },
        { id: 42, paths: ["/tmp/a.pdf"], channel_account_id: "7" },
      ];
      for (let i = 0; i < badSendFileArgs.length; i++) {
        const res = await inboxClient.request({
          jsonrpc: "2.0",
          id: 200 + i,
          method: "tools/call",
          params: { name: "send_file", arguments: badSendFileArgs[i] },
        });
        expect(res.result.isError).toBe(true);
        expect(JSON.parse(res.result.content[0].text).code).toBe("INVALID_ARGUMENT");
      }
      await inboxClient.sendRaw(
        '{"jsonrpc":"2.0","id":299,"method":"tools/call","params":{"name":"send_file","arguments":{"id":42,"paths":["/tmp/\\u002e\\u002e/etc/passwd"]}}}',
      );
      const escSf = await inboxClient.readLineJson();
      expect(escSf.result.isError).toBe(true);
      expect(JSON.parse(escSf.result.content[0].text).code).toBe("INVALID_ARGUMENT");
      expect(rpcCallsSeen.length).toBe(beforeCount);

      // send_file requires send scope -> 403 FORBIDDEN for inbox-only token
      const denySf = await inboxClient.request({
        jsonrpc: "2.0",
        id: 300,
        method: "tools/call",
        params: { name: "send_file", arguments: { id: 42, paths: ["/tmp/a.pdf"] } },
      });
      expect(denySf.result.isError).toBe(true);
      expect(JSON.parse(denySf.result.content[0].text).code).toBe("FORBIDDEN");

      // RS #732: webhooks pre-daemon validation & scope guards over stdio
      const beforeWh = rpcCallsSeen.length;
      const badWebhookArgs: Array<Record<string, unknown>> = [
        {},
        { action: "invalid" },
        { action: "delete" },
        { action: "delete", id: 0 },
        { action: "test" },
        { action: "test", id: -1 },
        { action: "upsert", name: "OnlyName" },
        { action: "upsert", url: "https://hooks.example.test/no-name" },
        { action: "upsert", name: "BadChan", url: "https://hooks.example.test/a", channels: ["sms"] },
        { action: "list", channel: "sms" },
        { action: "upsert", name: "BadDeb", url: "https://hooks.example.test/a", debounce_ms: 120001 },
        { action: "upsert", name: "BadMax", url: "https://hooks.example.test/a", max_wait_ms: 180001 },
        { action: "list", extra_field: 1 },
      ];
      for (let i = 0; i < badWebhookArgs.length; i++) {
        const res = await inboxClient.request({
          jsonrpc: "2.0",
          id: 310 + i,
          method: "tools/call",
          params: { name: "webhooks", arguments: badWebhookArgs[i] },
        });
        expect(res.result.isError).toBe(true);
        expect(JSON.parse(res.result.content[0].text).code).toBe("INVALID_ARGUMENT");
      }
      expect(rpcCallsSeen.length).toBe(beforeWh);

      const denyWh = await inboxClient.request({
        jsonrpc: "2.0",
        id: 340,
        method: "tools/call",
        params: { name: "webhooks", arguments: { action: "list" } },
      });
      expect(denyWh.result.isError).toBe(true);
      expect(JSON.parse(denyWh.result.content[0].text)).toMatchObject({
        code: "FORBIDDEN",
        required_scope: "webhooks",
      });
    } finally {
      await inboxClient.close();
    }

    // 401 via invalid RUSTSALE_LOCAL_API_TOKEN env
    const badClient = new McpStdioClient(mcpBin, ["--api-url", daemonUrl], {
      RUSTSALE_LOCAL_API_TOKEN: TOKEN_BAD,
    });
    try {
      const r401 = await badClient.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "inbox_unread", arguments: {} },
      });
      expect(r401.result.isError).toBe(true);
      expect(JSON.parse(r401.result.content[0].text).code).toBe("UNAUTHORIZED");
    } finally {
      await badClient.close();
    }

    // 429 rate-limit in stdio
    const rlClient = new McpStdioClient(mcpBin, ["--api-url", daemonUrl, "--token-file", tokenFileRateLimit]);
    try {
      const r429 = await rlClient.request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send_message", arguments: { id: 42, text: "spam" } },
      });
      expect(r429.result.isError).toBe(true);
      expect(JSON.parse(r429.result.content[0].text).code).toBe("RATE_LIMITED");
    } finally {
      await rlClient.close();
    }
  });
});

describe("rsale-mcp Mode 2: Streamable HTTP POST /mcp (2025-06-18)", () => {
  test("healthz, 404, 405, Origin 403 guard, and Bearer 401 guard", async () => {
    const hz = await fetch(`${mcpHttpUrl}/healthz`);
    expect(hz.status).toBe(200);
    expect((await hz.json()).status).toBe("healthy");

    const r404 = await fetch(`${mcpHttpUrl}/other`, { method: "POST" });
    expect(r404.status).toBe(404);

    const r405 = await fetch(`${mcpHttpUrl}/mcp`, { method: "GET" });
    expect(r405.status).toBe(405);

    // Forbidden Origin matrix (must return 403!)
    for (const badOrigin of [
      "https://evil.example",
      "http://localhost.evil.com",
      "http://127.0.0.1.evil.com:8788",
      "http://localhost@evil.com",
      "http://[::1].evil.com",
      "null",
    ]) {
      const r = await postMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: badOrigin });
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("FORBIDDEN");
    }

    // Allowed Origin matrix (must return 200!)
    for (const goodOrigin of [
      "http://localhost",
      "http://localhost:3000",
      "https://127.0.0.1:8788",
      "http://[::1]:8788",
    ]) {
      const r = await postMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: goodOrigin });
      expect(r.status).toBe(200);
      expect(r.json.result).toEqual({});
    }

    // Missing / malformed / invalid Bearer token -> 401 Unauthorized
    const noAuth = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize" }, { token: null });
    expect(noAuth.status).toBe(401);

    const basicAuth = await postMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { rawAuth: "Basic dGVzdDp0ZXN0" });
    expect(basicAuth.status).toBe(401);

    const badInit = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize" }, { token: TOKEN_BAD });
    expect(badInit.status).toBe(401);

    const badList = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { token: TOKEN_BAD });
    expect(badList.status).toBe(401);

    const badCall = await postMcp(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inbox_unread", arguments: {} } },
      { token: TOKEN_BAD },
    );
    expect(badCall.status).toBe(401);
  });

  test("handshake, 202 notification, tools/list, and all 10 original tools over HTTP POST /mcp", async () => {
    const init = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(init.status).toBe(200);
    expect(init.json.result.protocolVersion).toBe("2025-06-18");

    const notif = await postMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notif.status).toBe(202);
    expect(notif.text).toBe("");

    const list = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.status).toBe(200);
    expect(list.json.result.tools.map((t: any) => t.name)).toEqual(EXPECTED_TOOLS);

    // 1. inbox_unread (unfiltered + RS #570 account_id/channel filters + validation)
    const t1 = await postMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { limit: 5 } },
    });
    expect(t1.status).toBe(200);
    const t1Body = JSON.parse(t1.json.result.content[0].text);
    expect(t1Body.total).toBe(4);
    expect(t1Body.items[0].account_id).toBe(1);
    expect(t1Body.items[0].account_label).toBe("Sales 01");

    const t1Filtered = await postMcp({
      jsonrpc: "2.0",
      id: 110,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { channel: "zalo", account_id: 2, limit: 10 } },
    });
    expect(t1Filtered.status).toBe(200);
    expect(t1Filtered.json.result.isError).toBe(false);
    const t1FBody = JSON.parse(t1Filtered.json.result.content[0].text);
    expect(t1FBody.items.length).toBe(1);
    expect(t1FBody.items[0]).toMatchObject({ id: 43, account_id: 2, account_label: "CSKH 02" });

    // RS #571 Wave 3: HTTP MCP email_thread inbox_unread + read_timeline + send_message
    const t1Email = await postMcp({
      jsonrpc: "2.0",
      id: 113,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { channel: "email", limit: 5 } },
    });
    expect(t1Email.status).toBe(200);
    expect(t1Email.json.result.isError).toBe(false);
    const t1EmailBody = JSON.parse(t1Email.json.result.content[0].text);
    expect(t1EmailBody.items.length).toBe(1);
    expect(t1EmailBody.items[0]).toMatchObject({
      id: 45,
      kind: "email_thread",
      channel: "email",
      account_id: 11,
      account_label: "Sales Mail",
    });

    const t2Email = await postMcp({
      jsonrpc: "2.0",
      id: 114,
      method: "tools/call",
      params: { name: "read_timeline", arguments: { id: 45 } },
    });
    expect(t2Email.status).toBe(200);
    expect(JSON.parse(t2Email.json.result.content[0].text).items[0].kind).toBe("email_thread");

    const t5Email = await postMcp({
      jsonrpc: "2.0",
      id: 115,
      method: "tools/call",
      params: { name: "send_message", arguments: { id: 45, text: "Reply to email thread via HTTP MCP" } },
    });
    expect(t5Email.status).toBe(200);
    expect(JSON.parse(t5Email.json.result.content[0].text)).toMatchObject({
      conversationId: 45,
      status: "queued",
    });

    const beforeInvalidHttp = rpcCallsSeen.length;
    const t1BadAcc = await postMcp({
      jsonrpc: "2.0",
      id: 111,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { account_id: 0 } },
    });
    expect(t1BadAcc.status).toBe(200);
    expect(t1BadAcc.json.result.isError).toBe(true);
    expect(JSON.parse(t1BadAcc.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");

    const t1BadCh = await postMcp({
      jsonrpc: "2.0",
      id: 112,
      method: "tools/call",
      params: { name: "inbox_unread", arguments: { channel: "discord" } },
    });
    expect(t1BadCh.status).toBe(200);
    expect(t1BadCh.json.result.isError).toBe(true);
    expect(JSON.parse(t1BadCh.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    expect(rpcCallsSeen.length).toBe(beforeInvalidHttp);

    // 2. read_timeline
    const t2 = await postMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "read_timeline", arguments: { id: 42 } },
    });
    expect(t2.status).toBe(200);
    expect(JSON.parse(t2.json.result.content[0].text).nextCursor).toBe("cur-101");

    // RS #600: tools/list declares `before` as an object (nextCursor) and the object reaches the daemon unchanged
    const tl = await postMcp({ jsonrpc: "2.0", id: 120, method: "tools/list" });
    const rt = tl.json.result.tools.find((x: any) => x.name === "read_timeline");
    expect(rt.inputSchema.properties.before.type).toBe("object");
    const t2c = await postMcp({
      jsonrpc: "2.0",
      id: 121,
      method: "tools/call",
      params: { name: "read_timeline", arguments: { id: 42, before: { occurredAt: "2026-12-26T10:00:00Z", messageId: 77 } } },
    });
    expect(t2c.status).toBe(200);
    expect(rpcCallsSeen[rpcCallsSeen.length - 1].args.before).toEqual({ occurredAt: "2026-12-26T10:00:00Z", messageId: 77 });

    // 3. read_attachment (image block + large >640KiB image block)
    const t3 = await postMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "read_attachment", arguments: { attachment_id: 77 } },
    });
    expect(t3.status).toBe(200);
    expect(t3.json.result.content).toEqual([{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }]);

    const t3Big = await postMcp({
      jsonrpc: "2.0",
      id: 130,
      method: "tools/call",
      params: { name: "read_attachment", arguments: { attachment_id: 999 } },
    });
    expect(t3Big.status).toBe(200);
    expect(t3Big.json.result.content[0].type).toBe("image");
    expect(t3Big.json.result.content[0].data.length).toBe(LARGE_PNG_B64.length);

    // 4. mark_read
    const t4 = await postMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "mark_read", arguments: { id: 42 } },
    });
    expect(t4.status).toBe(200);
    expect(JSON.parse(t4.json.result.content[0].text).changed).toBe(1);

    // 5. send_message
    const t5 = await postMcp({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "send_message", arguments: { id: 42, text: "Hello via HTTP MCP" } },
    });
    expect(t5.status).toBe(200);
    expect(JSON.parse(t5.json.result.content[0].text).status).toBe("queued");

    // 6. send_image
    const t6 = await postMcp({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "send_image", arguments: { id: 42, paths: ["/tmp/rustsale-allowed-images/a.jpg"] } },
    });
    expect(t6.status).toBe(200);
    expect(JSON.parse(t6.json.result.content[0].text).queued).toBe(1);

    // 6b. RS #727: send_file over Streamable HTTP POST /mcp
    const t6f = await postMcp({
      jsonrpc: "2.0",
      id: 160,
      method: "tools/call",
      params: {
        name: "send_file",
        arguments: {
          id: 42,
          paths: ["/tmp/clip.mp4", "/tmp/doc.pdf"],
          caption: "HTTP Demo",
          as_document: true,
          channel_account_id: 9,
        },
      },
    });
    expect(t6f.status).toBe(200);
    expect(t6f.json.result.isError).toBe(false);
    expect(JSON.parse(t6f.json.result.content[0].text)).toEqual({
      ok: true,
      conversationId: 42,
      queued: 2,
      caption: "HTTP Demo",
      as_document: true,
      channelAccountId: 9,
    });
    expect(rpcCallsSeen[rpcCallsSeen.length - 1]).toMatchObject({
      target: "daemon",
      op: "daemon.sendFile",
      args: {
        id: 42,
        paths: ["/tmp/clip.mp4", "/tmp/doc.pdf"],
        caption: "HTTP Demo",
        as_document: true,
        channelAccountId: 9,
      },
    });

    // 7. leads_search (real worker)
    const t7 = await postMcp({
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: { name: "leads_search", arguments: { query: "creditbird" } },
    });
    expect(t7.status).toBe(200);
    expect(JSON.parse(t7.json.result.content[0].text).items[0].company).toBe("CreditBird Logistics");

    // 8. lead_upsert
    const t8 = await postMcp({
      jsonrpc: "2.0",
      id: 18,
      method: "tools/call",
      params: { name: "lead_upsert", arguments: { id: 1, name: "Nguyen Van An Updated" } },
    });
    expect(t8.status).toBe(200);
    expect(JSON.parse(t8.json.result.content[0].text).action).toBe("updated");

    // 9. deal_upsert
    const t9 = await postMcp({
      jsonrpc: "2.0",
      id: 19,
      method: "tools/call",
      params: { name: "deal_upsert", arguments: { lead_id: 1, title: "Deal HTTP" } },
    });
    expect(t9.status).toBe(200);
    expect(JSON.parse(t9.json.result.content[0].text).title).toBe("Deal HTTP");

    // 10. ai_proposals (real worker)
    const t10 = await postMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "ai_proposals", arguments: { action: "list", status: "ALL" } },
    });
    expect(t10.status).toBe(200);
    expect(JSON.parse(t10.json.result.content[0].text).length).toBe(2);

    // 18. RS #732: webhooks over Streamable HTTP POST /mcp
    const t18List = await postMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "list" } },
    });
    expect(t18List.status).toBe(200);
    expect(t18List.json.result.isError).toBe(false);
    expect(JSON.parse(t18List.json.result.content[0].text).items.length).toBe(1);

    const t18Upsert = await postMcp({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "webhooks",
        arguments: { action: "upsert", name: "HTTP Hook", url: "https://hooks.example.test/http" },
      },
    });
    expect(t18Upsert.status).toBe(200);
    expect(JSON.parse(t18Upsert.json.result.content[0].text).action).toBe("created");
  });

  test("HTTP per-caller Authorization forwarding: scope 403, rate-limit 429 + Retry-After, and send_image/send_file guards", async () => {
    // Narrow-scope token (inbox only): initialize & inbox_unread succeed, read_attachment/send_message fail with FORBIDDEN
    const initNarrow = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize" }, { token: TOKEN_INBOX_ONLY });
    expect(initNarrow.status).toBe(200);

    const okInbox = await postMcp(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "inbox_unread", arguments: {} } },
      { token: TOKEN_INBOX_ONLY },
    );
    expect(okInbox.status).toBe(200);
    expect(okInbox.json.result.isError).toBe(false);

    const denyAttach = await postMcp(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_attachment", arguments: { attachment_id: 77 } } },
      { token: TOKEN_INBOX_ONLY },
    );
    expect(denyAttach.status).toBe(200);
    expect(denyAttach.json.result.isError).toBe(true);
    expect(JSON.parse(denyAttach.json.result.content[0].text).code).toBe("FORBIDDEN");

    // CRM-only token: ai_proposals list works, ai_proposals approve (requires send!) is denied FORBIDDEN
    const denyApprove = await postMcp(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ai_proposals", arguments: { action: "approve", proposal_id: 1 } } },
      { token: TOKEN_CRM_ONLY },
    );
    expect(denyApprove.status).toBe(200);
    expect(denyApprove.json.result.isError).toBe(true);
    expect(JSON.parse(denyApprove.json.result.content[0].text).required_scope).toBe("send");

    // Rate-limited token -> HTTP 429 + Retry-After header preserved!
    const rl = await postMcp(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "send_message", arguments: { id: 42, text: "hi" } } },
      { token: TOKEN_RATE_LIMITED },
    );
    expect(rl.status).toBe(429);
    expect(rl.headers.get("retry-after")).toBe("17");
    expect(rl.json.error.code).toBe("RATE_LIMITED");

    // Path traversal blocked at MCP layer BEFORE reaching daemon
    const beforeCalls = rpcCallsSeen.length;
    const trav = await postMcp({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "send_image", arguments: { id: 42, paths: ["/tmp/../etc/shadow"] } },
    });
    expect(trav.status).toBe(200);
    expect(trav.json.result.isError).toBe(true);
    expect(JSON.parse(trav.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");

    // RS #727: send_file pre-daemon guards over HTTP
    for (const [idx, badArgs] of [
      { id: 42, paths: ["rel/a.pdf"] },
      { id: 42, paths: ["/tmp/../etc/shadow"] },
      { id: 42, paths: ["/tmp/a\u0000.pdf"] },
      { id: 42, paths: [] },
      { id: 42, paths: Array.from({ length: 11 }, (_, i) => `/tmp/f-${i}.pdf`) },
      { id: 42, paths: ["/tmp/a.pdf"], extra_prop: 1 },
    ].entries()) {
      const r = await postMcp({
        jsonrpc: "2.0",
        id: 70 + idx,
        method: "tools/call",
        params: { name: "send_file", arguments: badArgs },
      });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(JSON.parse(r.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    }
    const escHttp = await postMcp(null, {
      rawBody:
        '{"jsonrpc":"2.0","id":79,"method":"tools/call","params":{"name":"send_file","arguments":{"id":42,"paths":["/tmp/\\u002e\\u002e/etc/shadow"]}}}',
    });
    expect(escHttp.status).toBe(200);
    expect(escHttp.json.result.isError).toBe(true);
    expect(JSON.parse(escHttp.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    expect(rpcCallsSeen.length).toBe(beforeCalls);

    // RS #727: send_file structured error forwarding + 403 scope + 429 rate-limit over HTTP
    for (const [id, p, code] of [
      [80, "/tmp/too-large-wa.mp4", "FILE_TOO_LARGE_FOR_CHANNEL"],
      [81, "/tmp/run.exe", "FORBIDDEN_FILE_TYPE"],
      [82, "/tmp/forbidden-dir/a.pdf", "PATH_NOT_ALLOWED"],
    ] as const) {
      const r = await postMcp({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "send_file", arguments: { id: 42, paths: [p] } },
      });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(JSON.parse(r.json.result.content[0].text).code).toBe(code);
    }
    const sf403 = await postMcp(
      { jsonrpc: "2.0", id: 83, method: "tools/call", params: { name: "send_file", arguments: { id: 42, paths: ["/tmp/a.pdf"] } } },
      { token: TOKEN_INBOX_ONLY },
    );
    expect(sf403.status).toBe(200);
    expect(sf403.json.result.isError).toBe(true);
    expect(JSON.parse(sf403.json.result.content[0].text).code).toBe("FORBIDDEN");

    const sf429 = await postMcp(
      { jsonrpc: "2.0", id: 84, method: "tools/call", params: { name: "send_file", arguments: { id: 42, paths: ["/tmp/a.pdf"] } } },
      { token: TOKEN_RATE_LIMITED },
    );
    expect(sf429.status).toBe(429);
    expect(sf429.headers.get("retry-after")).toBe("17");
    expect(sf429.json.error.code).toBe("RATE_LIMITED");

    // RS #732: webhooks 403 scope guard & validation over HTTP
    const wh403 = await postMcp(
      { jsonrpc: "2.0", id: 85, method: "tools/call", params: { name: "webhooks", arguments: { action: "list" } } },
      { token: TOKEN_CRM_ONLY },
    );
    expect(wh403.status).toBe(200);
    expect(wh403.json.result.isError).toBe(true);
    expect(JSON.parse(wh403.json.result.content[0].text)).toMatchObject({
      code: "FORBIDDEN",
      required_scope: "webhooks",
    });

    const whBad = await postMcp({
      jsonrpc: "2.0",
      id: 86,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "upsert", name: "MissingUrl" } },
    });
    expect(whBad.status).toBe(200);
    expect(whBad.json.result.isError).toBe(true);
    expect(JSON.parse(whBad.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
  });
});
