// RS #732 Track 2: End-to-end tests for rsale-daemon webhooks control plane:
// - scope `webhooks` (bit 8 = 256) and `admin` (511) on POST /v1/rpc and POST /mcp
// - 401/403 + required_scope:"webhooks" enforcement for readonly/crm/send tokens
// - clientName injection on webhooks.create (HTTP bearer client + desktop)
// - redacted audit.jsonl (0 URL, 0 signing_secret, 0 body leaks)
// - --desktop stdio routing (webhooks.*)
// - in-process POST /mcp tool #18 `webhooks` (list, upsert create/update, delete, test + validation)
// - auto-boot of slot 8 (rsale-webhook-worker) when agent_webhooks has enabled=1, plus RSALE_WEBHOOK_WORKER_BIN
// - fast GET /healthz (< 50ms)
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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localBin, WORKER_ENV } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WORKER_BIN = localBin("WORKER");
const ENGINE_BIN = process.env.RSALE_ENGINE_BIN || localBin("WA_WORKER");

const TOK_ADMIN = "tok-732-admin-secret";
const TOK_WH = "tok-732-webhooks-secret";
const TOK_RO = "tok-732-readonly-secret";
const TOK_CRM = "tok-732-crm-secret";
const TOK_SEND = "tok-732-send-secret";
const SECRET_URL = "https://hooks.example.test/ultra-secret-path-999";
const SECRET_KEY = "whsec_super_secret_token_999";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const root = mkdtempSync(join(tmpdir(), "rsale-732-wh-"));
const home = join(root, "home");
const dataDir = join(home, ".local/share/rsale");
const fakeLog = join(root, "fake-worker.jsonl");
const fakeWorkerBin = join(root, "fake-rsale-webhook-worker");
const stderrPath = join(root, "daemon.stderr.log");

let daemonBin = "";
let daemon: ReturnType<typeof Bun.spawn>;
let baseUrl = "";

function writeFakeWebhookWorker(binPath: string) {
  const py = `#!/usr/bin/env python3
import json, os, sys

log_path = os.environ.get("FAKE_WH_LOG", "")
def log(rec):
    if log_path:
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\\n")

log({"event": "boot", "argv": sys.argv[1:], "pid": os.getpid()})

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id", 0)
    op = req.get("op", "")
    args = req.get("args") or {}
    log({"event": "rpc", "id": rid, "op": op, "args": args})
    if op == "webhooks.list":
        reply = {"id": rid, "ok": {"items": [{"id": 42, "name": "Sales Hook", "enabled": True}], "filter": args}}
    elif op == "webhooks.create":
        if args.get("name") == "FORCE_ERR":
            reply = {"id": rid, "err": {"code": -100, "message": "invalid webhook url"}}
        else:
            reply = {
                "id": rid,
                "ok": {
                    "id": 42,
                    "name": args.get("name"),
                    "url": args.get("url"),
                    "clientName": args.get("clientName"),
                    "enabled": args.get("enabled", True),
                    "hasSecret": bool(args.get("signing_secret")),
                },
            }
    elif op == "webhooks.update":
        reply = {"id": rid, "ok": {"id": args.get("id"), "updated": True, "args": args}}
    elif op == "webhooks.delete":
        reply = {"id": rid, "ok": {"id": args.get("id"), "deleted": True}}
    elif op == "webhooks.test":
        reply = {"id": rid, "ok": {"id": args.get("id"), "delivered": True, "status": 200}}
    else:
        reply = {"id": rid, "err": {"code": -104, "message": f"unknown op {op}"}}
    sys.stdout.write(json.dumps(reply) + "\\n")
    sys.stdout.flush()
`;
  writeFileSync(binPath, py, { mode: 0o755 });
  chmodSync(binPath, 0o755);
}

function buildDaemon(): string {
  const pre = process.env.RSALE_DAEMON_BIN || process.env.RUSTSALE_DAEMON_BIN;
  if (pre && existsSync(pre)) return pre;
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh"), join(root, "bin")], {
    cwd: REPO_ROOT,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString() + r.stdout.toString());
  return r.stdout.toString().trim().split("\n").pop()!;
}

async function startDaemon(
  dir: string,
  stderrFile: string,
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
) {
  const proc = Bun.spawn(
    [
      daemonBin,
      "--data-dir", dir,
      "--secret-store", "file",
      "--port", "0",
      "--worker-bin", WORKER_BIN,
      "--engine-bin", ENGINE_BIN,
      ...extraArgs,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: Bun.file(stderrFile),
      env: { ...WORKER_ENV, PATH: process.env.PATH ?? "", HOME: home, ...extraEnv },
    },
  );
  const deadline = Date.now() + 10_000;
  let url = "";
  while (!url && Date.now() < deadline) {
    await Bun.sleep(40);
    if (!existsSync(stderrFile)) continue;
    url = readFileSync(stderrFile, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
  }
  if (!url) throw new Error(`daemon did not start: ${existsSync(stderrFile) ? readFileSync(stderrFile, "utf8") : ""}`);
  return { proc, url };
}

async function rpc(token: string | null, op: string, args: unknown = {}, url = baseUrl) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${url}/v1/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: 1, target: "daemon", op, args }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function mcp(token: string | null, payload: unknown, url = baseUrl) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  return { status: res.status, json: (await res.json()) as any };
}

function readLogLines(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFakeWebhookWorker(fakeWorkerBin);
  daemonBin = buildDaemon();
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      { name: "boss-admin", sha256: sha(TOK_ADMIN), scopes: ["admin"], disabled: false },
      { name: "wh-agent", sha256: sha(TOK_WH), scopes: ["inbox", "webhooks"], disabled: false },
      { name: "ro-agent", sha256: sha(TOK_RO), scopes: ["inbox", "timeline", "read"], disabled: false },
      { name: "crm-agent", sha256: sha(TOK_CRM), scopes: ["inbox", "timeline", "read", "crm_write"], disabled: false },
      { name: "send-agent", sha256: sha(TOK_SEND), scopes: ["inbox", "timeline", "read", "crm_write", "send"], disabled: false },
    ]),
    { mode: 0o600 },
  );
  ({ proc: daemon, url: baseUrl } = await startDaemon(
    dataDir,
    stderrPath,
    ["--webhook-worker-bin", fakeWorkerBin],
    { FAKE_WH_LOG: fakeLog },
  ));
}, 180_000);

afterAll(async () => {
  daemon?.kill("SIGTERM");
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

describe("RS #732 rsale-daemon webhooks control plane", () => {
  test("GET /healthz responds 200 OK under 50ms", async () => {
    // Warm up TCP once, then measure
    const w = await fetch(`${baseUrl}/healthz`);
    expect(w.status).toBe(200);
    await w.text();

    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/healthz`);
    const dt = performance.now() - t0;
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(dt).toBeLessThan(50);
  });

  test("401 without token and 403 + required_scope:webhooks for readonly, crm, and send tokens", async () => {
    for (const op of ["webhooks.list", "webhooks.create", "webhooks.update", "webhooks.delete", "webhooks.test"]) {
      const noTok = await rpc(null, op, { id: 1 });
      expect(noTok.status).toBe(401);
      expect(noTok.json.error.code).toBe("UNAUTHORIZED");

      const badTok = await rpc("tok-invalid-999", op, { id: 1 });
      expect(badTok.status).toBe(401);

      for (const tok of [TOK_RO, TOK_CRM, TOK_SEND]) {
        const denied = await rpc(tok, op, { id: 1, name: "x", url: "https://hooks.example.test/x" });
        expect(denied.status).toBe(403);
        expect(denied.json.error).toMatchObject({
          code: "FORBIDDEN",
          required_scope: "webhooks",
        });
      }
    }
  });

  test("webhooks.{list,create,update,delete,test} work for webhooks and admin scopes with clientName injection", async () => {
    // webhooks scope
    const list1 = await rpc(TOK_WH, "webhooks.list", { enabled: true, channel: "zalo" });
    expect(list1.status).toBe(200);
    expect(list1.json.ok).toBe(true);
    expect(list1.json.result.items[0].id).toBe(42);
    expect(list1.json.result.filter).toEqual({ enabled: true, channel: "zalo" });

    const created = await rpc(TOK_WH, "webhooks.create", {
      name: "Inbound Sales",
      url: SECRET_URL,
      signing_secret: SECRET_KEY,
      channels: ["zalo", "whatsapp"],
      enabled: true,
    });
    expect(created.status).toBe(200);
    expect(created.json.ok).toBe(true);
    expect(created.json.result.id).toBe(42);
    expect(created.json.result.clientName).toBe("wh-agent");
    expect(created.json.result.hasSecret).toBe(true);

    // admin scope also grants webhooks (511 includes bit 8 = 256)
    const createdAdmin = await rpc(TOK_ADMIN, "webhooks.create", {
      name: "Admin Hook",
      url: SECRET_URL,
      signing_secret: SECRET_KEY,
    });
    expect(createdAdmin.status).toBe(200);
    expect(createdAdmin.json.result.clientName).toBe("boss-admin");

    // failed create should return 400 and write empty target in audit
    const failedCreate = await rpc(TOK_WH, "webhooks.create", {
      name: "FORCE_ERR",
      url: SECRET_URL,
      signing_secret: SECRET_KEY,
    });
    expect(failedCreate.status).toBe(400);
    expect(failedCreate.json.ok).toBe(false);

    const updated = await rpc(TOK_WH, "webhooks.update", {
      id: 42,
      url: SECRET_URL,
      signing_secret: SECRET_KEY,
      enabled: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.result.updated).toBe(true);

    const tested = await rpc(TOK_ADMIN, "webhooks.test", { id: 42 });
    expect(tested.status).toBe(200);
    expect(tested.json.result.delivered).toBe(true);

    const deleted = await rpc(TOK_WH, "webhooks.delete", { id: 42 });
    expect(deleted.status).toBe(200);
    expect(deleted.json.result.deleted).toBe(true);

    // Verify worker received --data-dir <dataDir>
    const logs = readLogLines(fakeLog);
    const boot = logs.find((l) => l.event === "boot");
    expect(boot).toBeDefined();
    expect(boot.argv).toEqual(["--data-dir", dataDir]);
  });

  test("audit.jsonl records webhooks ops + 401/403 with zero URL or signing_secret leaks", () => {
    const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    const stderrRaw = readFileSync(stderrPath, "utf8");

    // ZERO secret/URL leaks in audit or stderr
    for (const secret of [SECRET_URL, SECRET_KEY, TOK_ADMIN, TOK_WH, TOK_RO, TOK_CRM, TOK_SEND]) {
      expect(auditRaw).not.toContain(secret);
      expect(stderrRaw).not.toContain(secret);
    }

    const entries = auditRaw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    // Check 401 (written at HTTP auth gate as op:http.auth) and 403 entries exist with scope webhooks
    expect(entries.some((e) => e.status === "denied_401" && e.op === "http.auth")).toBe(true);
    expect(entries.some((e) => e.status === "denied_403" && e.scope === "webhooks" && e.op === "webhooks.create")).toBe(true);

    // Check create (ok -> target webhook:42, error -> target ""), update, test, delete
    expect(entries.some((e) => e.op === "webhooks.create" && e.status === "ok" && e.scope === "webhooks" && e.target === "webhook:42")).toBe(true);
    expect(entries.some((e) => e.op === "webhooks.create" && e.status === "error" && e.scope === "webhooks" && e.target === "")).toBe(true);
    expect(entries.some((e) => e.op === "webhooks.update" && e.status === "ok" && e.scope === "webhooks" && e.target === "webhook:42")).toBe(true);
    expect(entries.some((e) => e.op === "webhooks.test" && e.status === "ok" && e.scope === "webhooks" && e.target === "webhook:42")).toBe(true);
    expect(entries.some((e) => e.op === "webhooks.delete" && e.status === "ok" && e.scope === "webhooks" && e.target === "webhook:42")).toBe(true);
  });

  test("POST /mcp in-process tool #18 webhooks: list, upsert (create/update), delete, test, scope 403 & validation", async () => {
    const listTools = await mcp(TOK_WH, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(listTools.status).toBe(200);
    const tools = listTools.json.result.tools;
    expect(tools.length).toBe(18);
    expect(tools[17].name).toBe("webhooks");
    expect(tools[17].inputSchema.additionalProperties).toBe(false);
    expect(tools[17].inputSchema.required).toEqual(["action"]);

    // send-only token lacks webhooks scope -> isError:true with FORBIDDEN + required_scope:webhooks
    const denied = await mcp(TOK_SEND, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "list" } },
    });
    expect(denied.status).toBe(200);
    expect(denied.json.result.isError).toBe(true);
    expect(JSON.parse(denied.json.result.content[0].text)).toMatchObject({
      code: "FORBIDDEN",
      required_scope: "webhooks",
    });

    // Validation errors rejected before sidecar call
    for (const [idx, badArgs] of [
      {},
      { action: "bogus" },
      { action: "delete" },
      { action: "test", id: 0 },
      { action: "upsert", name: "NoUrl" },
      { action: "upsert", url: "https://hooks.example.test/no-name" },
      { action: "list", channel: "sms" },
      { action: "list", extra: true },
    ].entries()) {
      const r = await mcp(TOK_WH, {
        jsonrpc: "2.0",
        id: 10 + idx,
        method: "tools/call",
        params: { name: "webhooks", arguments: badArgs },
      });
      expect(r.status).toBe(200);
      expect(r.json.result.isError).toBe(true);
      expect(JSON.parse(r.json.result.content[0].text).code).toBe("INVALID_ARGUMENT");
    }

    // Valid list, upsert(create), upsert(update), test, delete
    const rList = await mcp(TOK_WH, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "list", enabled: true } },
    });
    expect(rList.json.result.isError).toBe(false);
    expect(JSON.parse(rList.json.result.content[0].text).items[0].id).toBe(42);

    const rCreate = await mcp(TOK_WH, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "webhooks",
        arguments: {
          action: "upsert",
          name: "MCP Hook",
          url: SECRET_URL,
          signing_secret: SECRET_KEY,
          channels: ["zalo"],
          debounce_ms: 500,
          max_wait_ms: 5000,
        },
      },
    });
    expect(rCreate.json.result.isError).toBe(false);
    const createdBody = JSON.parse(rCreate.json.result.content[0].text);
    expect(createdBody.id).toBe(42);
    expect(createdBody.clientName).toBe("wh-agent");

    const rUpdate = await mcp(TOK_WH, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "webhooks",
        arguments: { action: "upsert", id: 42, enabled: false, clear_signing_secret: true },
      },
    });
    expect(rUpdate.json.result.isError).toBe(false);
    expect(JSON.parse(rUpdate.json.result.content[0].text).updated).toBe(true);

    const rTest = await mcp(TOK_ADMIN, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "test", id: 42 } },
    });
    expect(rTest.json.result.isError).toBe(false);
    expect(JSON.parse(rTest.json.result.content[0].text).delivered).toBe(true);

    const rDel = await mcp(TOK_WH, {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "webhooks", arguments: { action: "delete", id: 42 } },
    });
    expect(rDel.json.result.isError).toBe(false);
    expect(JSON.parse(rDel.json.result.content[0].text).deleted).toBe(true);

    // Ensure MCP calls also never leaked URL or signing_secret into audit.jsonl
    const auditAfterMcp = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(auditAfterMcp).not.toContain(SECRET_URL);
    expect(auditAfterMcp).not.toContain(SECRET_KEY);
  });

  test("--desktop stdio routes webhooks.* without Bearer token and injects clientName:desktop", async () => {
    const deskDir = join(root, "desktop-data");
    const deskLog = join(root, "desktop-wh.jsonl");
    mkdirSync(deskDir, { recursive: true, mode: 0o700 });

    const proc = Bun.spawn(
      [
        daemonBin,
        "--desktop",
        "--data-dir", deskDir,
        "--secret-store", "file",
        "--port", "0",
        "--worker-bin", WORKER_BIN,
        "--engine-bin", ENGINE_BIN,
        "--webhook-worker-bin", fakeWorkerBin,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...WORKER_ENV, PATH: process.env.PATH ?? "", HOME: home, FAKE_WH_LOG: deskLog },
      },
    );
    const reader = proc.stdout.getReader();
    const replies = new Map<number, any>();
    let buf = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
    const reqs = [
      { id: 1, target: "daemon", op: "webhooks.list", args: {} },
      { id: 2, target: "daemon", op: "webhooks.create", args: { name: "Desktop Hook", url: "https://hooks.example.test/desk" } },
      { id: 3, target: "daemon", op: "webhooks.update", args: { id: 42, enabled: false } },
      { id: 4, target: "daemon", op: "webhooks.test", args: { id: 42 } },
      { id: 5, target: "daemon", op: "webhooks.delete", args: { id: 42 } },
    ];
    for (const q of reqs) proc.stdin.write(JSON.stringify(q) + "\n");
    proc.stdin.flush();

    while (replies.size < reqs.length) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (typeof msg.id === "number") replies.set(msg.id, msg);
      }
    }
    clearTimeout(timer);
    proc.stdin.end();
    proc.kill("SIGTERM");
    await proc.exited;

    expect(replies.get(1)?.ok?.items?.[0]?.id).toBe(42);
    expect(replies.get(2)?.ok?.clientName).toBe("desktop");
    expect(replies.get(3)?.ok?.updated).toBe(true);
    expect(replies.get(4)?.ok?.delivered).toBe(true);
    expect(replies.get(5)?.ok?.deleted).toBe(true);
  });

  test("auto-boot slot 8 on startup when agent_webhooks has enabled=1 (via RSALE_WEBHOOK_WORKER_BIN), and skip when enabled=0", async () => {
    // Case A: enabled=0 only -> worker should NOT auto-boot
    const dirOff = join(root, "autoboot-off");
    const logOff = join(root, "autoboot-off.jsonl");
    mkdirSync(dirOff, { recursive: true, mode: 0o700 });
    const dbOff = new Database(join(dirOff, "rustsale.db"));
    dbOff.run("CREATE TABLE agent_webhooks (id INTEGER PRIMARY KEY, name TEXT, enabled INTEGER NOT NULL DEFAULT 1)");
    dbOff.run("INSERT INTO agent_webhooks (name, enabled) VALUES ('Disabled Hook', 0)");
    dbOff.close();

    const dOff = await startDaemon(dirOff, join(root, "autoboot-off.stderr.log"), [], {
      RSALE_WEBHOOK_WORKER_BIN: fakeWorkerBin,
      FAKE_WH_LOG: logOff,
    });
    try {
      await Bun.sleep(250);
      expect(readLogLines(logOff).length).toBe(0);
    } finally {
      dOff.proc.kill("SIGTERM");
      await dOff.proc.exited;
    }

    // Case B: enabled=1 -> worker MUST auto-boot immediately before any RPC
    const dirOn = join(root, "autoboot-on");
    const logOn = join(root, "autoboot-on.jsonl");
    mkdirSync(dirOn, { recursive: true, mode: 0o700 });
    const dbOn = new Database(join(dirOn, "rustsale.db"));
    dbOn.run("CREATE TABLE agent_webhooks (id INTEGER PRIMARY KEY, name TEXT, enabled INTEGER NOT NULL DEFAULT 1)");
    dbOn.run("INSERT INTO agent_webhooks (name, enabled) VALUES ('Active Hook', 1)");
    dbOn.close();

    const dOn = await startDaemon(dirOn, join(root, "autoboot-on.stderr.log"), [], {
      RSALE_WEBHOOK_WORKER_BIN: fakeWorkerBin,
      FAKE_WH_LOG: logOn,
    });
    try {
      const deadline = Date.now() + 5000;
      let bootRec: any = null;
      while (Date.now() < deadline && !bootRec) {
        bootRec = readLogLines(logOn).find((l) => l.event === "boot");
        if (!bootRec) await Bun.sleep(50);
      }
      expect(bootRec).toBeDefined();
      expect(bootRec.argv).toEqual(["--data-dir", dirOn]);
    } finally {
      dOn.proc.kill("SIGTERM");
      await dOn.proc.exited;
    }
  });
});
