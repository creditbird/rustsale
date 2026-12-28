// RS #599: `rsale-cli agent status|setup|print-config|skill` (rul-core/cli/cli_agent.rul).
// Every run uses a fresh temp HOME and an explicit env, so the real ~ is never read or written.
// Run: bun test rul-core/cli/rsale_cli_agent.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const TMP = mkdtempSync(join(tmpdir(), "rsale-agent-test-"));
const OUT = join(TMP, "out");
const BIN = join(OUT, "rsale-cli");
const SKILL = readFileSync(join(ROOT, "skills/rsale/SKILL.md"), "utf8");
const MCP = { command: "/usr/bin/rsale-mcp", args: ["--stdio"] };
let n = 0;

beforeAll(() => {
  const p = Bun.spawnSync(["bash", join(ROOT, "scripts/v4/build-rul-cli.sh"), OUT], {
    env: { ...process.env, PATH: `${join(homedir(), ".cargo/bin")}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(`build failed: ${p.stderr}${p.stdout}`);
}, 300_000);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

function world(env: Record<string, string> = {}) {
  const home = join(TMP, `h${n++}`);
  mkdirSync(home, { recursive: true });
  const data = join(home, ".local/share/rsale");
  // --api-url points at a closed port: a test must never reach a real daemon on 8787
  const run = (...args: string[]) => {
    const p = Bun.spawnSync([BIN, "--api-url", "http://127.0.0.1:1", ...args], { env: { PATH: "/usr/bin:/bin", HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const put = (rel: string, body: string) => { const f = join(home, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, body); return f; };
  const read = (rel: string) => readFileSync(join(home, rel), "utf8");
  const token = () => readFileSync(join(data, "cli.token"), "utf8").trim();
  const clients = () => JSON.parse(readFileSync(join(data, "local-api-clients.json"), "utf8"));
  return { home, data, run, put, read, token, clients };
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const mode = (f: string) => statSync(f).mode & 0o777;

describe("agent skill / print-config", () => {
  test("skill prints the embedded copy of skills/rsale/SKILL.md", () => {
    const r = world({ RSALE_SKILL_FILE: "/nonexistent" }).run("agent", "skill");
    expect(r.code).toBe(0);
    expect(r.out).toBe(SKILL);
  });
  test("skill prefers RSALE_SKILL_FILE", () => {
    const w = world();
    const f = w.put("s.md", "custom skill\n");
    const p = Bun.spawnSync([BIN, "agent", "skill"], { env: { HOME: w.home, RSALE_SKILL_FILE: f } });
    expect(p.stdout.toString()).toBe("custom skill\n");
  });
  test("print-config for every client", () => {
    const w = world();
    for (const c of ["claude-desktop", "claude-code", "cursor", "openmausbot"])
      expect(JSON.parse(w.run("agent", "print-config", "--client", c).out)).toEqual({ mcpServers: { rsale: MCP } });
    expect(w.run("agent", "print-config", "--client", "codex").out).toBe('[mcp_servers.rsale]\ncommand = "/usr/bin/rsale-mcp"\nargs = ["--stdio"]\n');
    expect(JSON.parse(w.run("agent", "print-config", "--client", "opencode").out).mcp.rsale.command).toEqual(["/usr/bin/rsale-mcp", "--stdio"]);
    expect(JSON.parse(w.run("agent", "print-config", "--client", "http").out).mcpServers.rsale.url).toBe("http://127.0.0.1:8787/mcp");
    expect(w.run("agent", "print-config", "--client", "vim").code).toBe(2);
    expect(existsSync(w.data)).toBe(false);
  });
  test("usage errors", () => {
    const w = world();
    expect(w.run("agent").code).toBe(2);
    expect(w.run("agent", "bogus").code).toBe(2);
    expect(w.run("agent", "setup", "--preset", "root").code).toBe(2);
    expect(w.run("agent", "setup", "--name", "a b").code).toBe(2);
    expect(w.run("agent", "setup", "--register-mcp", "vim").code).toBe(2);
    expect(existsSync(w.data)).toBe(false);
  });
});

describe("agent setup", () => {
  const presets: [string[], string[]][] = [
    [["--preset", "readonly"], ["inbox", "timeline", "read"]],
    [[], ["inbox", "timeline", "read", "crm_write"]],
    [["--preset", "full"], ["inbox", "timeline", "read", "crm_write", "send", "webhooks"]],
  ];
  for (const [flags, scopes] of presets) {
    test(`preset ${flags[1] ?? "default (crm)"}: scopes, 0600, no raw token in output`, () => {
      const w = world();
      const r = w.run("agent", "setup", ...flags);
      expect(r.code).toBe(0);
      const t = w.token();
      expect(t).toMatch(/^rs_[0-9a-f]{64}$/);
      expect(r.out + r.err).not.toContain(t);
      expect(JSON.parse(r.out)).toMatchObject({ ok: true, client: "rsale-agent", scopes, token: "created" });
      expect(w.clients()).toEqual([{ name: "rsale-agent", sha256: sha(t), scopes, disabled: false }]);
      expect(mode(join(w.data, "cli.token"))).toBe(0o600);
      expect(mode(join(w.data, "local-api-clients.json"))).toBe(0o600);
      expect(mode(w.data)).toBe(0o700);
    });
  }
  test("second run keeps the token; a preset change rotates it; other clients are kept", () => {
    const w = world();
    const other = { name: "bot", sha256: "0".repeat(64), scopes: ["inbox"], disabled: false };
    w.put(".local/share/rsale/local-api-clients.json", JSON.stringify([other]));
    w.run("agent", "setup");
    const t = w.token(), reg = w.read(".local/share/rsale/local-api-clients.json");
    expect(JSON.parse(w.run("agent", "setup").out).token).toBe("unchanged");
    expect(w.token()).toBe(t);
    expect(w.read(".local/share/rsale/local-api-clients.json")).toBe(reg);
    expect(JSON.parse(w.run("agent", "setup", "--preset", "full").out).token).toBe("created");
    expect(w.token()).not.toBe(t);
    expect(w.clients().map((c: any) => c.name)).toEqual(["bot", "rsale-agent"]);
    expect(w.clients()[0]).toEqual(other);
  });
  test("--show-token is the only way to print the token", () => {
    const w = world();
    const r = JSON.parse(w.run("agent", "setup", "--show-token").out);
    expect(r.rawToken).toBe(w.token());
  });
  test("--data-dir and --name", () => {
    const w = world();
    const d = join(w.home, "custom/dir");
    expect(w.run("agent", "setup", "--data-dir", d, "--name", "my.bot").code).toBe(0);
    expect(existsSync(join(d, "cli.token"))).toBe(true);
    expect(JSON.parse(readFileSync(join(d, "local-api-clients.json"), "utf8"))[0].name).toBe("my.bot");
    expect(existsSync(w.data)).toBe(false);
  });
  test("a legacy rustsale-v4 data dir is reused when rsale does not exist", () => {
    const w = world();
    mkdirSync(join(w.home, ".local/share/rustsale-v4"), { recursive: true });
    expect(w.run("agent", "setup").code).toBe(0);
    expect(existsSync(join(w.home, ".local/share/rustsale-v4/cli.token"))).toBe(true);
    expect(existsSync(w.data)).toBe(false);
  });
  test("symlinked cli.token or clients file is refused and the target untouched", () => {
    for (const file of ["cli.token", "local-api-clients.json"]) {
      const w = world();
      const victim = w.put("victim", "keep me");
      mkdirSync(w.data, { recursive: true });
      symlinkSync(victim, join(w.data, file));
      const r = w.run("agent", "setup");
      expect(r.code).toBe(1);
      expect(r.out + r.err).toContain("SYMLINK");
      expect(readFileSync(victim, "utf8")).toBe("keep me");
      expect(readdirSync(w.data)).toEqual([file]);
    }
  });
  test("a broken clients file is refused and left as it is", () => {
    for (const body of ["{not json", '{"a":1}', "[1]"]) {
      const w = world();
      w.put(".local/share/rsale/local-api-clients.json", body);
      const r = w.run("agent", "setup");
      expect(r.code).toBe(1);
      expect(r.out + r.err).toContain("BAD_REGISTRY");
      expect(w.read(".local/share/rsale/local-api-clients.json")).toBe(body);
      expect(existsSync(join(w.data, "cli.token"))).toBe(false);
    }
  });
});

describe("agent setup --register-mcp", () => {
  test("merges into detected clients only, keeps other servers, backs up, idempotent", () => {
    const w = world();
    const cc = JSON.stringify({ numStartups: 7, mcpServers: { other: { command: "x" } } });
    w.put(".claude.json", cc);
    mkdirSync(join(w.home, ".cursor"));
    w.put(".config/opencode/opencode.json", JSON.stringify({ theme: "t", mcp: { o: { type: "local", command: ["o"] } } }));
    const toml = 'model = "m"\n[mcp_servers.other]\ncommand = "o"\n';
    w.put(".codex/config.toml", toml);
    const r = w.run("agent", "setup", "--register-mcp", "auto");
    expect(r.code).toBe(0);
    const mcp = JSON.parse(r.out).mcp;
    expect(mcp.map((m: any) => [m.client, m.action])).toEqual([["claude-code", "registered"], ["cursor", "registered"], ["codex", "registered"], ["opencode", "registered"]]);
    expect(JSON.parse(w.read(".claude.json"))).toEqual({ numStartups: 7, mcpServers: { other: { command: "x" }, rsale: MCP } });
    expect(JSON.parse(w.read(".cursor/mcp.json"))).toEqual({ mcpServers: { rsale: MCP } });
    expect(JSON.parse(w.read(".config/opencode/opencode.json")).mcp.o.command).toEqual(["o"]);
    expect(JSON.parse(w.read(".config/opencode/opencode.json")).mcp.rsale.command).toEqual(["/usr/bin/rsale-mcp", "--stdio"]);
    expect(w.read(".codex/config.toml").startsWith(toml)).toBe(true);
    expect(w.read(".codex/config.toml").match(/\[mcp_servers\.rsale\]/g)!.length).toBe(1);
    expect(existsSync(join(w.home, ".config/Claude"))).toBe(false);
    const bak = mcp[0].backup;
    expect(readFileSync(bak, "utf8")).toBe(cc);
    expect(mode(bak)).toBe(0o600);
    expect(mcp[1].backup).toBeNull();

    const snap = [".claude.json", ".cursor/mcp.json", ".codex/config.toml", ".config/opencode/opencode.json"].map(w.read);
    const files = readdirSync(w.home);
    const again = JSON.parse(w.run("agent", "setup", "--register-mcp", "auto").out);
    expect(again.mcp.every((m: any) => m.action === "unchanged" && m.backup === null)).toBe(true);
    expect([".claude.json", ".cursor/mcp.json", ".codex/config.toml", ".config/opencode/opencode.json"].map(w.read)).toEqual(snap);
    expect(readdirSync(w.home)).toEqual(files);
  });
  test("an explicit client list creates the missing config", () => {
    const w = world();
    expect(w.run("agent", "setup", "--register-mcp", "claude-desktop").code).toBe(0);
    expect(JSON.parse(w.read(".config/Claude/claude_desktop_config.json"))).toEqual({ mcpServers: { rsale: MCP } });
  });
  test("a custom --data-dir is passed to the MCP server", () => {
    const w = world();
    const d = join(w.home, "d");
    w.run("agent", "setup", "--data-dir", d, "--register-mcp", "cursor");
    expect(JSON.parse(w.read(".cursor/mcp.json")).mcpServers.rsale.env).toEqual({ RSALE_DATA_DIR: d });
  });
  test("broken JSON is refused and left as it is", () => {
    for (const body of ["{bad", "// c\n{}", "[1]", '{"mcpServers":1}']) {
      const w = world();
      w.put(".cursor/mcp.json", body);
      const r = w.run("agent", "setup", "--register-mcp", "cursor");
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out).mcp[0].action).toBe("refused-invalid-json");
      expect(w.read(".cursor/mcp.json")).toBe(body);
      expect(readdirSync(join(w.home, ".cursor"))).toEqual(["mcp.json"]);
    }
  });
  test("a symlinked config is refused and its target untouched", () => {
    const w = world();
    const victim = w.put("victim.json", "{}");
    mkdirSync(join(w.home, ".cursor"));
    symlinkSync(victim, join(w.home, ".cursor/mcp.json"));
    const r = w.run("agent", "setup", "--register-mcp", "cursor");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).mcp[0].action).toBe("refused-symlink");
    expect(readFileSync(victim, "utf8")).toBe("{}");
  });
  test("a large config survives the merge", () => {
    const w = world();
    const big = { projects: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`/p/${i}`, { history: ["x".repeat(500), "tiếng Việt 🎉"] }])) };
    w.put(".claude.json", JSON.stringify(big));
    expect(w.run("agent", "setup", "--register-mcp", "claude-code").code).toBe(0);
    expect(JSON.parse(w.read(".claude.json"))).toEqual({ ...big, mcpServers: { rsale: MCP } });
  });
});

// Alice QA on PR #605: regressions for B1 (unreadable config overwritten) and B2 (broken Codex TOML).
describe("agent setup --register-mcp never destroys a config", () => {
  const toml = (body: string) =>
    Bun.spawnSync(["python3", "-I", "-c", "import sys,tomllib; tomllib.loads(sys.stdin.read())"], { stdin: Buffer.from(body) }).exitCode === 0;

  for (const [client, rel] of [["claude-code", ".claude.json"], ["cursor", ".cursor/mcp.json"], ["codex", ".codex/config.toml"]] as const) {
    test(`B1: an unreadable ${rel} is refused, not replaced`, () => {
      const w = world();
      mkdirSync(join(w.home, client === "claude-code" ? ".claude" : dirname(rel)), { recursive: true });
      const body = client === "codex" ? 'model = "keep"\n' : '{"keep":1}';
      const f = w.put(rel, body);
      chmodSync(f, 0o000);
      try {
        for (const which of [client, "auto"]) {
          const r = w.run("agent", "setup", "--register-mcp", which);
          expect(r.code).toBe(1);
          expect(JSON.parse(r.out).mcp[0]).toMatchObject({ client, action: "refused-unreadable", backup: null });
        }
      } finally {
        chmodSync(f, 0o600);
      }
      expect(readFileSync(f, "utf8")).toBe(body);
      expect(mode(f)).toBe(0o600);
    });
  }

  test("B1: a config inside a directory that cannot be searched is refused", () => {
    const w = world();
    const f = w.put(".cursor/mcp.json", '{"keep":1}');
    chmodSync(dirname(f), 0o000);
    try {
      const r = w.run("agent", "setup", "--register-mcp", "cursor");
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out).mcp[0].action).toBe("refused-unreadable");
    } finally {
      chmodSync(dirname(f), 0o700);
    }
    expect(readFileSync(f, "utf8")).toBe('{"keep":1}');
  });

  const cases: [string, string, "unchanged" | "refused-unsupported-toml" | "registered"][] = [
    ["inline table in [mcp_servers]", '[mcp_servers]\nrsale = { command = "x" }\n', "unchanged"],
    ["dotted key in [mcp_servers]", '[mcp_servers]\n"rsale".command = "x"\n', "unchanged"],
    ["root inline table with rsale", 'mcp_servers = { rsale = { command = "x" } }\n', "unchanged"],
    ["root inline table without rsale", 'mcp_servers = { other = { command = "x" } }\n', "refused-unsupported-toml"],
    ["root dotted key", 'mcp_servers.rsale.command = "x"\n', "unchanged"],
    ["spaced header", '[ mcp_servers . rsale ] # mine\ncommand = "x"\n', "unchanged"],
    ["quoted header", '["mcp_servers".\'rsale\']\ncommand = "x"\n', "unchanged"],
    ["array of tables", '[[mcp_servers]]\nname = "x"\n', "refused-unsupported-toml"],
    ["header inside a multi-line string", 'note = """\n[mcp_servers.rsale]\n"""\n', "refused-unsupported-toml"],
    ["rsale key outside [mcp_servers]", '[other]\nrsale = 1\n', "refused-unsupported-toml"],
    ["commented header", '# [mcp_servers.rsale]\n#rsale = {}\nmodel = "m"\n', "registered"],
    ["CRLF with another server", '[mcp_servers.other]\r\ncommand = "o"\r\n', "registered"],
  ];
  for (const [name, body, action] of cases) {
    test(`B2: codex ${name} -> ${action}, TOML stays valid`, () => {
      const w = world();
      w.put(".codex/config.toml", body);
      const r = w.run("agent", "setup", "--register-mcp", "codex");
      const entry = JSON.parse(r.out).mcp[0];
      expect(entry.action).toBe(action);
      const after = w.read(".codex/config.toml");
      expect(toml(after)).toBe(true);
      const status = JSON.parse(w.run("--json", "agent", "status").out);
      const reg = status.clients.find((c: any) => c.id === "codex").registered;
      if (action === "registered") {
        expect(r.code).toBe(0);
        expect(after.startsWith(body)).toBe(true);
        expect(reg).toBe(true);
      } else {
        expect(after).toBe(body);
        expect(r.code).toBe(action === "unchanged" ? 0 : 1);
        expect(reg).toBe(action === "unchanged");
      }
      if (action === "refused-unsupported-toml") {
        expect(entry.paste).toContain("[mcp_servers.rsale]\n");
        expect(toml(entry.paste)).toBe(true);
      }
    });
  }

  test("B2: a commented header alone is not reported as registered", () => {
    const w = world();
    w.put(".codex/config.toml", "# [mcp_servers.rsale]\n");
    const status = JSON.parse(w.run("--json", "agent", "status").out);
    expect(status.clients.find((c: any) => c.id === "codex").registered).toBe(false);
  });

  test("opencode.jsonc is the file written; no opencode.json is created next to it", () => {
    const w = world();
    w.put(".config/opencode/opencode.jsonc", '{"theme":"t"}');
    const r = w.run("agent", "setup", "--register-mcp", "opencode");
    expect(r.code).toBe(0);
    expect(JSON.parse(w.read(".config/opencode/opencode.jsonc")).mcp.rsale.command).toEqual(["/usr/bin/rsale-mcp", "--stdio"]);
    expect(existsSync(join(w.home, ".config/opencode/opencode.json"))).toBe(false);
  });

  test("a commented opencode.jsonc is left alone and the block is printed", () => {
    const w = world();
    const body = '{\n  // mine\n  "theme": "t",\n}\n';
    w.put(".config/opencode/opencode.jsonc", body);
    const r = w.run("agent", "setup", "--register-mcp", "opencode");
    expect(r.code).toBe(1);
    const entry = JSON.parse(r.out).mcp[0];
    expect(entry.action).toBe("refused-jsonc-comments");
    expect(JSON.parse(`{${entry.paste}}`).rsale.command).toEqual(["/usr/bin/rsale-mcp", "--stdio"]);
    expect(w.read(".config/opencode/opencode.jsonc")).toBe(body);
    expect(existsSync(join(w.home, ".config/opencode/opencode.json"))).toBe(false);
  });
});

describe("agent setup --install-skills", () => {
  test("writes into the skill dirs of detected apps only, updates the rsale-cli mirror", () => {
    const w = world({ RSALE_SKILL_FILE: "/nonexistent" });
    mkdirSync(join(w.home, ".claude/skills"), { recursive: true });
    mkdirSync(join(w.home, ".codex"), { recursive: true });
    w.put(".agents/skills/rsale-cli/SKILL.md", "old");
    const r = w.run("agent", "setup", "--install-skills");
    expect(r.code).toBe(0);
    expect(w.read(".claude/skills/rsale/SKILL.md")).toBe(SKILL);
    expect(w.read(".agents/skills/rsale/SKILL.md")).toBe(SKILL);
    expect(w.read(".agents/skills/rsale-cli/SKILL.md")).toBe(readFileSync(join(ROOT, "skills/rsale-cli/SKILL.md"), "utf8"));
    expect(w.read(".codex/skills/rsale/SKILL.md")).toBe(SKILL);
    expect(existsSync(join(w.home, ".config/opencode"))).toBe(false);
    const again = JSON.parse(w.run("agent", "setup", "--install-skills").out);
    expect(again.skills.map((s: any) => s.action)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
  });
});

describe("agent status and the default token location", () => {
  test("status before and after setup never prints the token", async () => {
    const w = world();
    const before = JSON.parse(w.run("agent", "status", "--json").out);
    expect(before.daemon).toEqual({ reachable: false });
    expect(before.token).toMatchObject({ present: false, source: null, client: null });
    mkdirSync(join(w.home, ".cursor"));
    w.run("agent", "setup", "--register-mcp", "auto");
    const r = w.run("agent", "status", "--json");
    const s = JSON.parse(r.out);
    expect(s.token).toEqual({ present: true, source: "cli.token", client: "rsale-agent", scopes: ["inbox", "timeline", "read", "crm_write"], disabled: false });
    expect(s.clients.find((c: any) => c.id === "cursor")).toMatchObject({ detected: true, registered: true });
    const human = w.run("agent", "status").out;
    expect(human).toContain("client rsale-agent");
    expect(r.out + human).not.toContain(w.token());
  });
  test("daemon reachable; other commands pick up the saved cli.token without flags", async () => {
    const w = world();
    w.run("agent", "setup");
    const auth: (string | null)[] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(r) {
        if (new URL(r.url).pathname === "/healthz") return Response.json({ ok: true, status: "healthy" });
        auth.push(r.headers.get("authorization"));
        return Response.json({ ok: true, result: {} });
      },
    });
    const run = async (args: string[]) => {
      const p = Bun.spawn([BIN, "--api-url", `http://127.0.0.1:${server.port}`, ...args], { env: { PATH: "/usr/bin:/bin", HOME: w.home }, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      return { code: await p.exited, out };
    };
    try {
      expect(JSON.parse((await run(["agent", "status", "--json"])).out).daemon).toEqual({ reachable: true });
      expect((await run(["inbox", "list"])).code).toBe(0);
      expect(auth).toEqual([`Bearer ${w.token()}`]);
    } finally { server.stop(true); }
  });
});

// Alice QA on PR #612: B2 read-only files, B3 missing skills dir, M1 the 64 token limit.
describe("agent setup: read-only files, missing skills dirs, token limit", () => {
  const entry = (name: string, disabled = false) => ({ name, sha256: sha(name), scopes: ["read"], disabled });
  const many = (n: number, disabled = false) => Array.from({ length: n }, (_, i) => entry(`${disabled ? "old" : "live"}-${i}`, disabled));
  const REG = ".local/share/rsale/local-api-clients.json";

  for (const [client, rel, body] of [["claude-code", ".claude.json", '{"keep":1}'], ["cursor", ".cursor/mcp.json", '{"keep":1}'], ["codex", ".codex/config.toml", 'model = "keep"\n']] as const) {
    test(`B2: a read-only ${rel} is refused; content, mode and directory untouched`, () => {
      const w = world();
      const f = w.put(rel, body);
      chmodSync(f, 0o400);
      const before = readdirSync(dirname(f)).sort();
      const r = w.run("agent", "setup", "--register-mcp", client);
      expect(JSON.parse(r.out).mcp[0]).toMatchObject({ client, action: "refused-read-only", backup: null });
      expect(JSON.parse(r.out).ok).toBe(false);
      expect(r.code).toBe(1);
      expect(readFileSync(f, "utf8")).toBe(body);
      expect(mode(f)).toBe(0o400);
      expect(readdirSync(dirname(f)).filter((n) => before.includes(n) || n.startsWith(basename(f))).sort()).toEqual(before);
    });
  }

  test("B2: a read-only SKILL.md is refused and left as it is", () => {
    const w = world();
    const f = w.put(".claude/skills/rsale/SKILL.md", "mine");
    chmodSync(f, 0o400);
    const r = w.run("agent", "setup", "--install-skills");
    expect(JSON.parse(r.out).skills.find((s: any) => s.id === "claude-code").action).toBe("refused-read-only");
    expect(r.code).toBe(1);
    expect(readFileSync(f, "utf8")).toBe("mine");
    expect(mode(f)).toBe(0o400);
  });

  test("B3: detected apps without a skills dir get one; undetected apps get nothing", () => {
    const w = world();
    w.put(".claude.json", "{}");
    mkdirSync(join(w.home, ".codex"));
    const r = w.run("agent", "setup", "--install-skills");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).skills.map((s: any) => [s.id, s.action])).toEqual([["claude-code", "installed"], ["codex", "installed"]]);
    expect(w.read(".claude/skills/rsale/SKILL.md")).toContain("rsale");
    expect(w.read(".codex/skills/rsale/SKILL.md")).toContain("rsale");
    expect(existsSync(join(w.home, ".config/opencode"))).toBe(false);
    expect(existsSync(join(w.home, ".agents"))).toBe(false);
  });

  test("B3: a skills dir that cannot be created is reported, not a success", () => {
    const w = world();
    mkdirSync(join(w.home, ".claude"), { mode: 0o500 });
    try {
      const r = w.run("agent", "setup", "--install-skills");
      expect(JSON.parse(r.out).skills.map((s: any) => [s.id, s.action])).toEqual([["claude-code", "refused-cannot-create"]]);
      expect(JSON.parse(r.out).ok).toBe(false);
      expect(r.code).toBe(1);
    } finally {
      chmodSync(join(w.home, ".claude"), 0o700);
    }
  });

  test("M1: revoked entries are dropped from the registry and do not count", () => {
    const w = world();
    w.put(REG, JSON.stringify([...many(70, true), entry("keeper")]));
    const r = w.run("agent", "setup");
    expect(r.code).toBe(0);
    expect(w.clients().map((c: any) => c.name)).toEqual(["keeper", "rsale-agent"]);
  });

  test("M1: with 64 live tokens setup refuses with TOKEN_LIMIT and changes nothing", () => {
    const w = world();
    const body = JSON.stringify(many(64));
    w.put(REG, body);
    const r = w.run("agent", "setup", "--install-skills", "--register-mcp", "cursor");
    expect(r.out + r.err).toContain("TOKEN_LIMIT");
    expect(r.code).toBe(1);
    expect(w.read(REG)).toBe(body);
    expect(existsSync(join(w.data, "cli.token"))).toBe(false);
    expect(existsSync(join(w.home, ".cursor"))).toBe(false);
  });

  test("M1: replacing its own entry is allowed at the limit", () => {
    const w = world();
    w.put(REG, JSON.stringify([...many(63), entry("rsale-agent")]));
    expect(w.run("agent", "setup").code).toBe(0);
    expect(w.clients().length).toBe(64);
    expect(w.clients()[63].sha256).toBe(sha(w.token()));
  });

  test("M1: a kept token the daemon would not load is not reported as success", () => {
    const w = world();
    w.put(".local/share/rsale/cli.token", "tok-late\n");
    w.put(REG, JSON.stringify([...many(64), { name: "rsale-agent", sha256: sha("tok-late"), scopes: ["inbox", "timeline", "read", "crm_write"], disabled: false }]));
    const r = w.run("agent", "setup");
    expect(r.out + r.err).toContain("TOKEN_LIMIT");
    expect(r.code).toBe(1);
  });

  test("backup is omitted when the config directory is read-only, and points to a real file when writable", () => {
    // Read-only config directory: backup cannot be written -> action=failed and backup=null
    const wRo = world();
    const roBody = '{"mcpServers":{"other":{"command":"x"}}}';
    const roCfg = wRo.put(".cursor/mcp.json", roBody);
    chmodSync(roCfg, 0o600);
    chmodSync(dirname(roCfg), 0o500);
    try {
      const r = wRo.run("agent", "setup", "--register-mcp", "cursor");
      expect(r.code).toBe(1);
      const out = JSON.parse(r.out);
      expect(out.ok).toBe(false);
      expect(out.mcp[0]).toMatchObject({ client: "cursor", action: "failed", backup: null });
    } finally {
      chmodSync(dirname(roCfg), 0o700);
    }
    expect(readFileSync(roCfg, "utf8")).toBe(roBody);
    expect(readdirSync(dirname(roCfg))).toEqual(["mcp.json"]);

    // Writable config directory: backup is written -> backup points to an existing 0600 file with original bytes
    const wOk = world();
    const okBody = '{"mcpServers":{"other":{"command":"x"}}}';
    wOk.put(".cursor/mcp.json", okBody);
    const rOk = wOk.run("agent", "setup", "--register-mcp", "cursor");
    expect(rOk.code).toBe(0);
    const outOk = JSON.parse(rOk.out);
    expect(outOk.ok).toBe(true);
    const entry = outOk.mcp[0];
    expect(entry.action).toBe("registered");
    expect(typeof entry.backup).toBe("string");
    expect(entry.backup.length).toBeGreaterThan(0);
    expect(existsSync(entry.backup)).toBe(true);
    expect(readFileSync(entry.backup, "utf8")).toBe(okBody);
    expect(mode(entry.backup)).toBe(0o600);
  });
});

describe("RS #703: unified XDG_DATA_HOME dataDir resolution", () => {
  test("empty HOME + XDG_DATA_HOME (no existing dirs): agent status & setup pick $HOME/.local/share/rsale", () => {
    const xdg = join(TMP, `xdg-empty-${n++}`);
    const w = world({ XDG_DATA_HOME: xdg });
    const st = JSON.parse(w.run("agent", "status", "--json").out);
    expect(st.dataDir).toBe(w.data);
    const su = w.run("agent", "setup");
    expect(su.code).toBe(0);
    expect(JSON.parse(su.out).dataDir).toBe(w.data);
    expect(existsSync(join(w.data, "cli.token"))).toBe(true);
    expect(existsSync(join(xdg, "rsale"))).toBe(false);
  });

  test("empty HOME + existing $XDG_DATA_HOME/rsale: agent status & setup reuse $XDG_DATA_HOME/rsale", () => {
    const xdg = join(TMP, `xdg-exist-${n++}`);
    const xdir = join(xdg, "rsale");
    mkdirSync(xdir, { recursive: true });
    const w = world({ XDG_DATA_HOME: xdg });
    const st = JSON.parse(w.run("agent", "status", "--json").out);
    expect(st.dataDir).toBe(xdir);
    const su = w.run("agent", "setup");
    expect(su.code).toBe(0);
    expect(JSON.parse(su.out).dataDir).toBe(xdir);
    expect(existsSync(join(xdir, "cli.token"))).toBe(true);
    expect(existsSync(w.data)).toBe(false);
  });

  test("both $HOME/.local/share/rsale and $XDG_DATA_HOME/rsale exist: prefers $HOME/.local/share/rsale", () => {
    const xdg = join(TMP, `xdg-both-${n++}`);
    mkdirSync(join(xdg, "rsale"), { recursive: true });
    const w = world({ XDG_DATA_HOME: xdg });
    mkdirSync(w.data, { recursive: true });
    const st = JSON.parse(w.run("agent", "status", "--json").out);
    expect(st.dataDir).toBe(w.data);
    const su = w.run("agent", "setup");
    expect(su.code).toBe(0);
    expect(JSON.parse(su.out).dataDir).toBe(w.data);
    expect(existsSync(join(w.data, "cli.token"))).toBe(true);
    expect(existsSync(join(xdg, "rsale/cli.token"))).toBe(false);
  });

  test("existing $HOME/.local/share/rustsale-v4 wins over existing $XDG_DATA_HOME/rsale", () => {
    const xdg = join(TMP, `xdg-v4-${n++}`);
    mkdirSync(join(xdg, "rsale"), { recursive: true });
    const w = world({ XDG_DATA_HOME: xdg });
    const v4 = join(w.home, ".local/share/rustsale-v4");
    mkdirSync(v4, { recursive: true });
    expect(JSON.parse(w.run("agent", "status", "--json").out).dataDir).toBe(v4);
    expect(w.run("agent", "setup").code).toBe(0);
    expect(existsSync(join(v4, "cli.token"))).toBe(true);
    expect(existsSync(join(xdg, "rsale/cli.token"))).toBe(false);
  });

  test("relative XDG_DATA_HOME is ignored and empty --data-dir exits 2", () => {
    const w = world({ XDG_DATA_HOME: "rel-xdg" });
    expect(JSON.parse(w.run("agent", "status", "--json").out).dataDir).toBe(w.data);
    expect(w.run("agent", "status", "--data-dir", "").code).toBe(2);
    expect(w.run("agent", "setup", "--data-dir", "").code).toBe(2);
    expect(existsSync(w.data)).toBe(false);
  });

  test("RS #703 B1: agent status & setup reject invalid --data-dir and RSALE_DATA_DIR with exit 2 and create nothing", () => {
    const cwd = join(TMP, `b1-cwd-${n++}`);
    const probe = join(TMP, `b1-probe-${n++}`);
    mkdirSync(cwd, { recursive: true });
    mkdirSync(probe, { recursive: true });
    const w = world();

    const runIn = (env: Record<string, string>, ...args: string[]) => {
      const p = Bun.spawnSync([BIN, "--api-url", "http://127.0.0.1:1", ...args], {
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: w.home, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };

    const badCases: Array<{ extraArgs: string[]; env: Record<string, string> }> = [
      { extraArgs: ["--data-dir", "rel/dir"], env: {} },
      { extraArgs: ["--data-dir", `${probe}/sub/../bad`], env: {} },
      { extraArgs: ["--data-dir", `${probe}/com.rustsale.crm`], env: {} },
      { extraArgs: ["--data-dir", "-1"], env: {} },
      { extraArgs: ["--data-dir", ""], env: {} },
      { extraArgs: [], env: { RSALE_DATA_DIR: "rel/dir" } },
      { extraArgs: [], env: { RUSTSALE_DATA_DIR: "rel/dir" } },
    ];
    for (const c of badCases) {
      expect(runIn(c.env, "agent", "status", "--json", ...c.extraArgs).code).toBe(2);
      expect(runIn(c.env, "agent", "setup", ...c.extraArgs).code).toBe(2);
      expect(readdirSync(cwd)).toEqual([]);
      expect(readdirSync(probe)).toEqual([]);
      expect(existsSync(w.data)).toBe(false);
    }
  });

  test("RS #703 N1: agent skips regular file at $HOME/.local/share/rsale and selects existing $XDG_DATA_HOME/rsale dir", () => {
    const xdg = join(TMP, `xdg-n1-${n++}`);
    const xdir = join(xdg, "rsale");
    mkdirSync(xdir, { recursive: true });
    const w = world({ XDG_DATA_HOME: xdg });
    mkdirSync(join(w.home, ".local/share"), { recursive: true });
    writeFileSync(w.data, "not a directory\n");

    const st = w.run("agent", "status", "--json");
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out).dataDir).toBe(xdir);

    const su = w.run("agent", "setup");
    expect(su.code).toBe(0);
    expect(JSON.parse(su.out).dataDir).toBe(xdir);
    expect(existsSync(join(xdir, "cli.token"))).toBe(true);
    expect(readFileSync(w.data, "utf8")).toBe("not a directory\n");
  });

  test("cli_http default cli.token lookup follows the same 4-step rule with XDG_DATA_HOME", async () => {
    const auth: (string | null)[] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(r) {
        auth.push(r.headers.get("authorization"));
        return Response.json({ ok: true, result: {} });
      },
    });
    const call = async (env: Record<string, string>) => {
      const p = Bun.spawn([BIN, "--api-url", `http://127.0.0.1:${server.port}`, "inbox", "list"], {
        env: { PATH: "/usr/bin:/bin", ...env }, stdout: "pipe", stderr: "pipe",
      });
      return { code: await p.exited, out: await new Response(p.stdout).text() };
    };
    try {
      // 1. Both exist -> picks $HOME/.local/share/rsale/cli.token
      const w1 = world();
      const x1 = join(TMP, `http-x1-${n++}`);
      mkdirSync(join(x1, "rsale"), { recursive: true });
      writeFileSync(join(x1, "rsale/cli.token"), "rs_xdg_token\n", { mode: 0o600 });
      mkdirSync(w1.data, { recursive: true });
      writeFileSync(join(w1.data, "cli.token"), "rs_home_token\n", { mode: 0o600 });
      expect((await call({ HOME: w1.home, XDG_DATA_HOME: x1 })).code).toBe(0);
      expect(auth.at(-1)).toBe("Bearer rs_home_token");

      // 2. Only $XDG_DATA_HOME/rsale exists -> picks $XDG_DATA_HOME/rsale/cli.token
      const w2 = world();
      expect((await call({ HOME: w2.home, XDG_DATA_HOME: x1 })).code).toBe(0);
      expect(auth.at(-1)).toBe("Bearer rs_xdg_token");

      // 3. $HOME/.local/share/rustsale-v4 exists (no rsale) -> picks rustsale-v4/cli.token
      const w3 = world();
      mkdirSync(join(w3.home, ".local/share/rustsale-v4"), { recursive: true });
      writeFileSync(join(w3.home, ".local/share/rustsale-v4/cli.token"), "rs_v4_token\n", { mode: 0o600 });
      expect((await call({ HOME: w3.home, XDG_DATA_HOME: x1 })).code).toBe(0);
      expect(auth.at(-1)).toBe("Bearer rs_v4_token");

      // 4. RS #703 B1: invalid --data-dir or RSALE_DATA_DIR must NOT read invalid paths or fall back to $HOME/.local/share/rsale/cli.token
      const prevHits = auth.length;
      const badCwd = join(TMP, `http-bad-cwd-${n++}`);
      mkdirSync(join(badCwd, "rel/dir"), { recursive: true });
      writeFileSync(join(badCwd, "rel/dir/cli.token"), "rs_rel_token\n", { mode: 0o600 });
      mkdirSync(join(badCwd, "com.rustsale.crm"), { recursive: true });
      writeFileSync(join(badCwd, "com.rustsale.crm/cli.token"), "rs_leg_token\n", { mode: 0o600 });
      const badFlag = Bun.spawn([BIN, "--api-url", `http://127.0.0.1:${server.port}`, "--data-dir", "rel/dir", "inbox", "list"], {
        cwd: badCwd, env: { PATH: "/usr/bin:/bin", HOME: w1.home, XDG_DATA_HOME: x1 }, stdout: "pipe", stderr: "pipe",
      });
      const badFlagOut = await new Response(badFlag.stdout).text();
      expect(await badFlag.exited).toBe(1);
      expect(JSON.parse(badFlagOut).error.code).toBe("NO_TOKEN");
      const badLeg = Bun.spawn([BIN, "--api-url", `http://127.0.0.1:${server.port}`, "--data-dir", join(badCwd, "com.rustsale.crm"), "inbox", "list"], {
        cwd: badCwd, env: { PATH: "/usr/bin:/bin", HOME: w1.home, XDG_DATA_HOME: x1 }, stdout: "pipe", stderr: "pipe",
      });
      const badLegOut = await new Response(badLeg.stdout).text();
      expect(await badLeg.exited).toBe(1);
      expect(JSON.parse(badLegOut).error.code).toBe("NO_TOKEN");
      const badEnv = await call({ HOME: w1.home, XDG_DATA_HOME: x1, RSALE_DATA_DIR: "rel/dir" });
      expect(badEnv.code).toBe(1);
      expect(JSON.parse(badEnv.out).error.code).toBe("NO_TOKEN");
      expect(auth.length).toBe(prevHits);
    } finally {
      server.stop(true);
    }
  });
});
