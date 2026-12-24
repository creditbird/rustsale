// RS #600: agent.* RPCs of a real daemon (HTTP /v1/rpc and --desktop stdio), which runs the real
// rsale-cli beside it. Temp HOME and data-dir; no real data or client config is touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { WORKER_ENV } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TOK_ADMIN = "tok-600-admin-secret";
const TOK_RO = "tok-600-readonly-secret";
// every scope except admin: the widest token that must still be refused
const TOK_WIDE = "tok-600-wide-secret";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const root = mkdtempSync(join(tmpdir(), "rsale-600-"));
const home = join(root, "home");
const dataDir = join(home, ".local/share/rsale");
const cursorDir = join(home, ".cursor");
const cursorCfg = join(cursorDir, "mcp.json");
const env: Record<string, string> = { ...WORKER_ENV, PATH: process.env.PATH ?? "", HOME: home };

let daemonBin = "";
let cliBin = "";
let daemon: ReturnType<typeof Bun.spawn>;
let baseUrl = "";
let port = 0;

function build(script: string): string {
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4", script), join(root, "bin")], {
    cwd: REPO_ROOT,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString() + r.stdout.toString());
  return r.stdout.toString().trim().split("\n").pop()!;
}

async function start(
  bin: string,
  stderrName: string,
  dir = dataDir,
  extraEnv: Record<string, string> = {},
  cwd?: string,
) {
  const stderrPath = join(root, stderrName);
  const proc = Bun.spawn([bin, "--data-dir", dir, "--secret-store", "file", "--port", "0"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(stderrPath),
    env: { ...env, ...extraEnv },
    ...(cwd ? { cwd } : {}),
  });
  const deadline = Date.now() + 10_000;
  let url = "";
  while (!url && Date.now() < deadline) {
    await Bun.sleep(50);
    if (!existsSync(stderrPath)) continue;
    url = readFileSync(stderrPath, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
  }
  if (!url) throw new Error("daemon did not start");
  return { proc, url };
}

async function rpc(token: string, op: string, args: unknown = {}, headers: Record<string, string> = {}, url = baseUrl) {
  const res = await fetch(`${url}/v1/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ id: 1, target: "daemon", op, args }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function ok(op: string, args: unknown = {}) {
  const r = await rpc(TOK_ADMIN, op, args);
  expect(r.json.ok).toBe(true);
  expect(r.status).toBe(200);
  return r.json.result;
}

// One --desktop session: sends the requests, returns the replies in id order.
async function desktop(requests: { op: string; args?: unknown }[]) {
  const proc = Bun.spawn([daemonBin, "--desktop", "--data-dir", dataDir, "--secret-store", "file", "--port", "0"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const reader = proc.stdout.getReader();
  const replies = new Map<number, any>();
  let buf = "";
  const timer = setTimeout(() => proc.kill("SIGKILL"), 20_000);
  requests.forEach((q, i) =>
    proc.stdin.write(JSON.stringify({ id: i + 1, target: "daemon", op: q.op, args: q.args ?? {} }) + "\n"),
  );
  proc.stdin.flush();
  while (replies.size < requests.length) {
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
  return requests.map((_, i) => replies.get(i + 1));
}

const tree = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    // *.lock are the daemon's own startup locks; they can appear at any moment
    .filter((p) => !/\/(rsale\.db|audit\.jsonl|secrets\/)|\.lock$/.test(p))
    .sort();
const mode = (p: string) => statSync(p).mode & 0o777;

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { other: { command: "other-mcp" } } }));
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      { name: "boss", sha256: sha(TOK_ADMIN), scopes: ["admin"], disabled: false },
      { name: "readonly", sha256: sha(TOK_RO), scopes: ["inbox", "timeline", "read"], disabled: false },
      {
        name: "wide",
        sha256: sha(TOK_WIDE),
        scopes: ["inbox", "timeline", "read", "crm_write", "send", "write:campaigns"],
        disabled: false,
      },
    ]),
    { mode: 0o600 },
  );
  daemonBin = build("build-rul-daemon.sh");
  cliBin = build("build-rul-cli.sh");
  ({ proc: daemon, url: baseUrl } = await start(daemonBin, "daemon.stderr.log"));
  port = Number(new URL(baseUrl).port);
}, 240_000);

afterAll(async () => {
  daemon?.kill("SIGTERM");
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

describe("RS #600 agent.*", () => {
  test("status, tokens.list and printConfig write nothing under HOME", async () => {
    const before = tree(home);
    const status = await ok("agent.status");
    expect(status.daemon).toEqual({ reachable: true, port });
    expect(status.endpoints.mcp).toBe(`http://127.0.0.1:${port}/mcp`);
    expect(status.clients.find((c: any) => c.id === "cursor").registered).toBe(false);
    expect(Array.isArray(await ok("agent.tokens.list"))).toBe(true);
    for (const client of ["claude-desktop", "claude-code", "cursor", "codex", "opencode", "openmausbot", "http"]) {
      const { text } = await ok("agent.printConfig", { client });
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("127.0.0.1:8787");
    }
    expect(tree(home)).toEqual(before);
  });

  test("scoped tokens are refused, even one with every scope but admin", async () => {
    const before = tree(home);
    for (const token of [TOK_RO, TOK_WIDE]) {
      for (const op of ["agent.status", "agent.setup", "agent.tokens.create"]) {
        const r = await rpc(token, op, { name: "x", preset: "full", clients: ["cursor"], registerMcp: true });
        expect(r.status).toBe(403);
        expect(r.json.error.code).toBe("FORBIDDEN");
      }
    }
    expect(tree(home)).toEqual(before);
  });

  // /v1/rpc has no Origin filter (only /mcp does): it relies on the bearer and sends no CORS headers.
  // agent.* must stay exactly on that rule, so a web page without a token gets nothing.
  test("Origin handling is the same as for every other /v1/rpc op", async () => {
    const headers = { Origin: "https://evil.example" };
    const agent = await rpc(TOK_ADMIN, "agent.status", {}, headers);
    const other = await rpc(TOK_ADMIN, "daemon.status", {}, headers);
    expect(agent.status).toBe(other.status);
    const anon = await rpc("", "agent.status", {}, headers);
    expect(anon.status).toBe(401);
  });

  test("unknown agent op answers unsupported_op", async () => {
    const r = await rpc(TOK_ADMIN, "agent.nope");
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe("UNSUPPORTED_OP");
    expect(r.json.error.rpc_code).toBe(-104);
  });

  test("tokens.create returns the raw token once; it works, is revocable and never logged", async () => {
    const made = await ok("agent.tokens.create", { name: "bot-600", preset: "readonly" });
    expect(made.token.length).toBeGreaterThan(20);
    expect(made.scopes).not.toContain("admin");
    const registry = join(dataDir, "local-api-clients.json");
    expect(mode(registry)).toBe(0o600);
    expect(readFileSync(registry, "utf8")).not.toContain(made.token);

    const listed = await rpc(TOK_ADMIN, "agent.tokens.list");
    expect(JSON.stringify(listed.json)).not.toContain(made.token);
    expect(listed.json.result.find((t: any) => t.name === "bot-600").createdAt).not.toBe("");

    // the running daemon knows the new token, and it is still a scoped one
    expect((await rpc(made.token, "agent.status")).status).toBe(403);

    expect(await ok("agent.tokens.revoke", { name: "bot-600" })).toEqual({ ok: true });
    expect((await rpc(made.token, "agent.status")).status).toBe(401);

    const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(audit).toContain("agent.tokens.create");
    for (const secret of [made.token, TOK_ADMIN, TOK_RO]) {
      expect(audit).not.toContain(secret);
      expect(readFileSync(join(root, "daemon.stderr.log"), "utf8")).not.toContain(secret);
    }
  });

  // Alice QA on PR #612 (M1): revoked entries must neither use up the 64 slots nor ever come back.
  test("64 token limit: revoked entries free their slot, never revive, and TOKEN_LIMIT is explicit", async () => {
    const registry = join(dataDir, "local-api-clients.json");
    const saved = readFileSync(registry, "utf8");
    const write = (list: unknown[]) => writeFileSync(registry, JSON.stringify(list), { mode: 0o600 });
    const boss = { name: "boss", sha256: sha(TOK_ADMIN), scopes: ["admin"], disabled: false };
    const entry = (name: string, disabled = false) => ({ name, sha256: sha(name), scopes: ["read"], disabled });
    try {
      // 70 revoked entries (as `rsale-cli token revoke` leaves them) ahead of the new one
      write([boss, ...Array.from({ length: 70 }, (_, i) => entry(`old-${i}`, true))]);
      const made = await ok("agent.tokens.create", { name: "late", preset: "readonly" });
      expect((await rpc(made.token, "agent.status")).status).toBe(403);
      expect(JSON.parse(readFileSync(registry, "utf8")).map((c: any) => c.name)).toEqual(["boss", "late"]);

      write([boss, ...Array.from({ length: 63 }, (_, i) => entry(`live-${i}`))]);
      const full = await rpc(TOK_ADMIN, "agent.tokens.create", { name: "one-more", preset: "readonly" });
      expect(full.json.ok).toBe(false);
      expect(full.json.error.code).toBe("TOKEN_LIMIT");
      expect(JSON.parse(readFileSync(registry, "utf8")).length).toBe(64);

      expect(await ok("agent.tokens.revoke", { name: "live-0" })).toEqual({ ok: true });
      expect(JSON.parse(readFileSync(registry, "utf8")).some((c: any) => c.name === "live-0")).toBe(false);
      expect((await rpc("live-0", "agent.status")).status).toBe(401);
      const again = await ok("agent.tokens.create", { name: "live-0", preset: "readonly" });
      expect((await rpc(again.token, "agent.status")).status).toBe(403);
      expect((await rpc("live-0", "agent.status")).status).toBe(401);

      // a malformed entry reusing a slot must not inherit the hash that was there before
      write([boss, entry("ghost")]);
      expect((await rpc("ghost", "agent.status")).status).toBe(403);
      write([boss, { name: "broken", sha256: "x", scopes: ["read"], disabled: false }]);
      expect((await rpc("ghost", "agent.status")).status).toBe(401);
      write([boss, entry("ghost", true), { name: "broken2", sha256: "x", scopes: ["read"], disabled: false }]);
      expect((await rpc("ghost", "agent.status")).status).toBe(401);
    } finally {
      writeFileSync(registry, saved, { mode: 0o600 });
    }
  });

  test("setup keeps a .bak, preserves other MCP servers and writes secrets 0600", async () => {
    const original = readFileSync(cursorCfg, "utf8");
    const done = await ok("agent.setup", {
      preset: "readonly",
      clients: ["cursor"],
      installSkills: true,
      registerMcp: true,
    });
    expect(done.ok).toBe(true);
    const entry = done.mcp.find((m: any) => m.client === "cursor");
    expect(readFileSync(entry.backup, "utf8")).toBe(original);
    const merged = JSON.parse(readFileSync(cursorCfg, "utf8"));
    expect(merged.mcpServers.other).toEqual({ command: "other-mcp" });
    expect(Object.keys(merged.mcpServers).length).toBe(2);
    for (const p of [cursorCfg, entry.backup, join(dataDir, "cli.token"), join(dataDir, "local-api-clients.json")]) {
      expect(mode(p)).toBe(0o600);
    }
    const token = readFileSync(join(dataDir, "cli.token"), "utf8").trim();
    expect(readFileSync(join(dataDir, "audit.jsonl"), "utf8")).not.toContain(token);
    const status = await ok("agent.status");
    expect(status.token.present).toBe(true);
    expect(status.clients.find((c: any) => c.id === "cursor").registered).toBe(true);
  });

  // RS #624: the daemon wraps the line in an envelope that `rsale-cli agent rpc` reads up to 64 KiB.
  // Lines that no longer fit got back a reply without an id, so the app saw no reply at all.
  test("--desktop stdio: every agent.* line length around the 64 KiB limit is answered with its id", async () => {
    const lengths = Array.from({ length: 65_538 - 65_300 + 1 }, (_, i) => 65_300 + i);
    const requests = lengths.map((len, i) => {
      const q = { op: "agent.nope", args: { p: "" } };
      // the line desktop() writes for this request
      const empty = JSON.stringify({ id: i + 1, target: "daemon", op: q.op, args: q.args }).length;
      q.args.p = "x".repeat(len - empty);
      return q;
    });
    const replies = await desktop(requests);
    const seen = replies.map((r) => r?.err?.message ?? "no reply");
    const fits = seen.lastIndexOf("unsupported operation") + 1;
    expect(fits).toBeGreaterThan(0);
    expect(lengths[fits]).toBeLessThanOrEqual(65_536);
    expect(seen.slice(0, fits).every((m) => m === "unsupported operation")).toBe(true);
    // up to the line limit the envelope is what overflows; past it the line itself is refused
    const tooLarge = lengths.filter((len) => len <= 65_536).length;
    expect(seen.slice(fits, tooLarge).every((m) => m === "agent request too large")).toBe(true);
    expect(seen.slice(tooLarge)).toEqual(["invalid request", "invalid request"]);
  }, 60_000);

  // RS #630: over HTTP the same overflow came back as 502 "worker or engine unavailable".
  test("HTTP: every agent.* body length around the 64 KiB limit gets 400 with the reason, never 502", async () => {
    const send = async (len: number) => {
      const empty = JSON.stringify({ id: 1, target: "daemon", op: "agent.nope", args: { p: "" } });
      const body = empty.replace('"p":""', `"p":"${"x".repeat(len - empty.length)}"`);
      expect(body.length).toBe(len);
      const res = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOK_ADMIN}` },
        body,
      });
      return { len, status: res.status, message: ((await res.json()) as any).error?.message as string };
    };
    const seen: Awaited<ReturnType<typeof send>>[] = [];
    for (let len = 65_300; len <= 65_538; len++) seen.push(await send(len));
    seen.push(await send(70_000));

    expect(seen.filter((r) => r.status !== 400)).toEqual([]);
    const fits = seen.findIndex((r) => r.message !== "unsupported operation");
    expect(fits).toBeGreaterThan(0);
    expect(seen[fits].len).toBeLessThanOrEqual(65_536);
    expect(seen.slice(fits).filter((r) => r.message !== "agent request too large")).toEqual([]);
  }, 60_000);

  test("--desktop stdio: {id,ok} replies, and {code:-104} for an unknown op", async () => {
    const [status, made, nope] = await desktop([
      { op: "agent.status" },
      { op: "agent.tokens.create", args: { name: "desk-600", preset: "crm" } },
      { op: "agent.nope" },
    ]);
    expect(status.ok.daemon.reachable).toBe(true);
    expect(status.ok.daemon.port).toBeGreaterThan(0);
    expect(made.ok.token.length).toBeGreaterThan(20);
    expect(nope.err.code).toBe(-104);
  });

  test("a daemon without rsale-cli answers unsupported_op", async () => {
    const lone = join(root, "lone");
    mkdirSync(lone, { recursive: true });
    const bin = join(lone, "rsale-daemon");
    copyFileSync(daemonBin, bin);
    chmodSync(bin, 0o755);
    // its own data dir: the main daemon holds the single-owner lock of the shared one
    const loneData = join(lone, "data");
    mkdirSync(loneData, { recursive: true, mode: 0o700 });
    copyFileSync(join(dataDir, "local-api-clients.json"), join(loneData, "local-api-clients.json"));
    const missingCli = join(lone, "missing-rsale-cli");
    // RSALE_CLI_BIN disables fallback to sibling or /opt/rsale/rsale-cli
    const d = await start(bin, "lone.stderr.log", loneData, { RSALE_CLI_BIN: missingCli });
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, d.url);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("UNSUPPORTED_OP");
      expect(r.json.error.rpc_code).toBe(-104);
    } finally {
      d.proc.kill("SIGTERM");
      await d.proc.exited;
    }

    // Even when a real rsale-cli sits right beside rsale-daemon, a missing RSALE_CLI_BIN must not fall back
    const dOverride = await start(daemonBin, "override-missing.stderr.log", loneData, { RSALE_CLI_BIN: missingCli });
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, dOverride.url);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("UNSUPPORTED_OP");
      expect(r.json.error.rpc_code).toBe(-104);
    } finally {
      dOverride.proc.kill("SIGTERM");
      await dOverride.proc.exited;
    }
  });

  test("RSALE_CLI_BIN runs the configured rsale-cli even without a sibling binary", async () => {
    const lone = join(root, "lone-with-env");
    mkdirSync(lone, { recursive: true });
    const bin = join(lone, "rsale-daemon");
    copyFileSync(daemonBin, bin);
    chmodSync(bin, 0o755);
    const loneData = join(lone, "data");
    mkdirSync(loneData, { recursive: true, mode: 0o700 });
    copyFileSync(join(dataDir, "local-api-clients.json"), join(loneData, "local-api-clients.json"));
    const d = await start(bin, "lone-env.stderr.log", loneData, { RSALE_CLI_BIN: cliBin });
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, d.url);
      expect(r.status).toBe(200);
      expect(r.json.ok).toBe(true);
      expect(r.json.result.daemon).toEqual({ reachable: true, port: Number(new URL(d.url).port) });
    } finally {
      d.proc.kill("SIGTERM");
      await d.proc.exited;
    }

    // Empty RSALE_CLI_BIN keeps the default lookup (sibling rsale-cli beside rsale-daemon)
    const dEmpty = await start(daemonBin, "empty-env.stderr.log", loneData, { RSALE_CLI_BIN: "" });
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, dEmpty.url);
      expect(r.status).toBe(200);
      expect(r.json.ok).toBe(true);
      expect(r.json.result.daemon).toEqual({ reachable: true, port: Number(new URL(dEmpty.url).port) });
    } finally {
      dEmpty.proc.kill("SIGTERM");
      await dEmpty.proc.exited;
    }
  });

  test("RSALE_CLI_BIN rejects bare name even when rsale-cli is executable on PATH", async () => {
    const lone = join(root, "lone-bare-name");
    mkdirSync(lone, { recursive: true });
    const bin = join(lone, "rsale-daemon");
    copyFileSync(daemonBin, bin);
    chmodSync(bin, 0o755);
    const loneData = join(lone, "data");
    mkdirSync(loneData, { recursive: true, mode: 0o700 });
    copyFileSync(join(dataDir, "local-api-clients.json"), join(loneData, "local-api-clients.json"));
    const pathWithCli = `${dirname(cliBin)}:${process.env.PATH ?? ""}`;

    // Bare name "rsale-cli" must be rejected (UNSUPPORTED_OP), even when cwd and PATH both have executable rsale-cli
    const dBare = await start(
      bin,
      "lone-bare.stderr.log",
      loneData,
      { PATH: pathWithCli, RSALE_CLI_BIN: "rsale-cli" },
      dirname(cliBin),
    );
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, dBare.url);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("UNSUPPORTED_OP");
      expect(r.json.error.rpc_code).toBe(-104);
    } finally {
      dBare.proc.kill("SIGTERM");
      await dBare.proc.exited;
    }

    // Even when a real rsale-cli sits beside rsale-daemon, a relative RSALE_CLI_BIN must not fall back
    const dSibling = await start(
      daemonBin,
      "sibling-bare.stderr.log",
      loneData,
      { PATH: pathWithCli, RSALE_CLI_BIN: "rsale-cli" },
      dirname(cliBin),
    );
    try {
      const r = await rpc(TOK_ADMIN, "agent.status", {}, {}, dSibling.url);
      expect(r.json.ok).toBe(false);
      expect(r.json.error.code).toBe("UNSUPPORTED_OP");
      expect(r.json.error.rpc_code).toBe(-104);
    } finally {
      dSibling.proc.kill("SIGTERM");
      await dSibling.proc.exited;
    }
  });
});
