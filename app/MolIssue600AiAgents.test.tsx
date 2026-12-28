// RS #600: Settings -> "AI Agents" against a fake daemon that follows the `agent.*` RPC contract.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import { CoreError } from "./stores/coreError";

const dir = `/tmp/rustsale-v4-mol600-${Date.now()}`;
const RAW = "rsale_test_RAW_TOKEN_600";

interface Call { op: string; args: Record<string, unknown> }

function fakeDaemon(over: TestOverrides = {}) {
  const calls: Call[] = [];
  let tokens = [{ name: "cli", scopes: ["inbox", "read"], disabled: false, createdAt: "2026-12-23T08:00:00Z" }];
  const status = {
    daemon: { reachable: true, port: 8787 },
    endpoints: { mcp: "http://127.0.0.1:8787/mcp", skill: "http://127.0.0.1:8787/skill.md", llms: "http://127.0.0.1:8787/llms.txt" },
    token: { present: true, client: "cli", scopes: ["inbox", "timeline", "read", "crm_write"], disabled: false },
    skill: { path: "/home/u/.local/share/rsale/skills/rsale" },
    clients: [
      { id: "claude-code", label: "Claude Code", detected: true, registered: true, skillInstalled: false },
      { id: "cursor", label: "Cursor", detected: true, registered: false, skillInstalled: false },
      { id: "codex", label: "Codex", detected: false, registered: false, skillInstalled: false },
    ],
  };
  const base: TestOverrides = {
    "agent.status": () => status,
    "agent.setup": (a: { preset: string; clients: string[] }) => ({
      ok: true,
      preset: a.preset,
      scopes: ["inbox", "timeline", "read", "crm_write"],
      skills: [{ id: "agents", path: "/home/u/.agents/skills", action: "installed" }],
      mcp: a.clients.map((client) => ({ client, action: "registered", backup: `/tmp/${client}.json.bak` })),
    }),
    "agent.tokens.list": () => tokens,
    "agent.tokens.create": (a: { name: string }) => {
      tokens = [...tokens, { name: a.name, scopes: ["read"], disabled: false, createdAt: "2026-12-23T09:00:00Z" }];
      return { name: a.name, scopes: ["read"], token: RAW };
    },
    "agent.tokens.revoke": (a: { name: string }) => {
      tokens = tokens.filter((x) => x.name !== a.name);
      return { ok: true };
    },
    "agent.printConfig": (a: { client: string }) => ({ text: `config for ${a.client}` }),
    "webhooks.list": () => [],
    ...over,
  };
  const overrides: TestOverrides = {};
  for (const [op, fn] of Object.entries(base)) {
    overrides[op] = (args: Record<string, unknown>) => {
      calls.push({ op, args });
      return fn(args);
    };
  }
  return { calls, overrides, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.args) };
}

async function openAgents(overrides: TestOverrides, colorScheme?: "dark") {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp({ entry: "./harness/AiAgentsTestApp.tsx", overrides, ...(colorScheme ? { colorScheme } : {}) });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.press("id:settings-tab-agents");
  return app;
}

test("AI Agents tab: status, activation with the chosen preset and apps, full-access warning", async () => {
  const d = fakeDaemon();
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-status-card");
  let texts = (await app.texts()).join("\n");
  expect(texts).toContain("Dịch vụ nền 127.0.0.1:8787");
  expect(texts).toContain("http://127.0.0.1:8787/mcp");
  expect(texts).toContain("http://127.0.0.1:8787/skill.md");
  expect(texts).toContain("http://127.0.0.1:8787/llms.txt");
  expect(texts).toContain("Sẵn sàng");
  expect(texts).toContain("đã đăng ký");
  // Only detected apps are offered.
  await app.waitFor("id:agents-client-cursor");
  expect(await app.count("id:agents-client-codex")).toBe(0);
  expect(await app.count("id:agents-preset-warning")).toBe(0);

  await app.press("id:agents-preset-full");
  await app.waitFor("id:agents-preset-warning");
  await app.press("id:agents-preset-readonly");
  await eventually(async () => { return (await app.count("id:agents-preset-warning")) === 0; });

  // Nothing ticked: the button does nothing.
  await app.press("id:agents-client-claude-code");
  await app.press("id:agents-client-cursor");
  await app.press("id:agents-activate").catch(() => undefined);
  expect(d.of("agent.setup").length).toBe(0);
  await app.press("id:agents-client-cursor");
  await app.press("id:agents-install-skills");
  await app.press("id:agents-activate");
  await app.waitFor("id:agents-setup-result");
  expect(d.of("agent.setup")).toEqual([{ preset: "readonly", clients: ["cursor"], installSkills: false, registerMcp: true }]);
  texts = (await app.texts()).join("\n");
  expect(texts).toContain("Đã kích hoạt");
  expect(texts).toContain("Cursor: đã đăng ký");
  expect(texts).toContain("/tmp/cursor.json.bak");
  // The status is read again after a setup.
  expect(d.of("agent.status").length).toBeGreaterThan(1);
});

test("AI Agents tab: the raw token shows once, is copied, and is gone after closing; revoke asks first", async () => {
  const d = fakeDaemon();
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-token-row-cli");
  await app.press("id:agents-token-new");
  await app.waitFor("id:agents-token-name");
  await app.type("id:agents-token-name", "cli");
  await app.press("id:agents-token-create");
  await app.waitFor("id:agents-token-error");
  expect(d.of("agent.tokens.create").length).toBe(0);

  await app.clear("id:agents-token-name");
  await app.type("id:agents-token-name", "n8n");
  await app.press("id:agents-token-preset-readonly");
  await app.press("id:agents-token-create");
  await app.waitFor("id:agents-token-value");
  expect(d.of("agent.tokens.create")).toEqual([{ name: "n8n", preset: "readonly" }]);
  expect((await app.texts()).join("\n")).toContain(RAW);
  await app.press("id:agents-token-copy");
  await eventually(async () => { return app.clipboard() === RAW; });
  await app.press("id:agents-token-done");
  await eventually(async () => { return !(await app.texts()).join("\n").includes(RAW); });
  await app.waitFor("id:agents-token-row-n8n");

  // Opening the dialog again starts an empty form: the old token cannot come back.
  await app.press("id:agents-token-new");
  await app.waitFor("id:agents-token-name");
  expect((await app.texts()).join("\n")).not.toContain(RAW);
  await app.press("id:agents-token-cancel");

  await app.press("id:agents-revoke-n8n");
  await app.waitFor("id:agents-revoke-confirm");
  await app.press("id:agents-revoke-cancel");
  expect(d.of("agent.tokens.revoke").length).toBe(0);
  await app.press("id:agents-revoke-n8n");
  await app.press("id:agents-revoke-confirm");
  await eventually(async () => { return (await app.count("id:agents-token-row-n8n")) === 0; });
  expect(d.of("agent.tokens.revoke")).toEqual([{ name: "n8n" }]);
});

test("AI Agents tab: every platform guide copies its own configuration", async () => {
  const d = fakeDaemon();
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-guides-card");
  for (const client of ["claude-desktop", "claude-code", "cursor", "codex", "opencode", "openmausbot", "http"]) {
    await app.press(`id:agents-guide-${client}`);
    await eventually(async () => { return app.clipboard() === `config for ${client}`; });
  }
  expect(d.of("agent.printConfig").length).toBe(7);
});

test("AI Agents tab: loading error with retry, token list error and empty list", async () => {
  let fail = true;
  let listFail = true;
  const d = fakeDaemon({
    "agent.status": () => {
      if (fail) throw new CoreError("unavailable", "daemon down");
      return { daemon: { reachable: false, port: 8787 }, endpoints: {}, token: {}, skill: {}, clients: [] };
    },
    "agent.tokens.list": () => {
      if (listFail) throw new CoreError("internal", "boom");
      return [];
    },
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-error");
  fail = false;
  await app.press("text:Thử lại");
  await app.waitFor("id:agents-status-card");
  await app.waitFor("id:agents-no-clients");
  expect((await app.texts()).join("\n")).toContain("Không kết nối được");
  expect((await app.texts()).join("\n")).toContain("Chưa có");
  await app.waitFor("id:agents-tokens-error");
  listFail = false;
  await app.press("id:agents-refresh");
  await app.waitFor("id:agents-tokens-empty");
});

test("AI Agents tab: a daemon without agent.* says so and can be checked again", async () => {
  const d = fakeDaemon({
    "agent.status": () => {
      throw new CoreError("unsupported_op", "unknown op agent.status");
    },
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-unsupported");
  expect((await app.texts()).join("\n")).toContain("chưa hỗ trợ AI Agents");
  const before = d.of("agent.status").length;
  await app.press("id:agents-unsupported-retry");
  await eventually(async () => { return d.of("agent.status").length > before; });
});

// The daemon's report for a broken Claude Code file beside a good Cursor one (PR #612 finding B1).
const report = (skills: unknown[], mcp: unknown[], ok: boolean) => (a: { preset: string }) =>
  ({ ok, preset: a.preset, scopes: ["inbox", "read"], skills, mcp });

test("AI Agents tab: a partial activation names each app and why, unknown codes included", async () => {
  const d = fakeDaemon({
    "agent.setup": report(
      [{ id: "claude-code", path: "/home/u/.claude/skills", action: "brand-new-code" }],
      [
        { client: "claude-code", config: "/home/u/.claude.json", action: "refused-invalid-json", backup: "" },
        { client: "cursor", config: "/home/u/.cursor/mcp.json", action: "registered", backup: "" },
        { client: "codex", config: "/home/u/.codex/config.toml", action: "refused-unsupported-toml", backup: "", paste: "[mcp_servers.rsale]" },
      ],
      false,
    ),
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-activate");
  await app.press("id:agents-activate");
  await app.waitFor("id:agents-setup-result");
  const texts = (await app.texts()).join("\n");
  expect(texts).toContain("Mới kích hoạt được một phần.");
  expect(texts).not.toContain("Đã kích hoạt");
  expect(texts).toContain("Claude Code: file cấu hình không phải JSON hợp lệ");
  expect(texts).toContain("/home/u/.claude.json");
  expect(texts).toContain("Cursor: đã đăng ký");
  expect(texts).toContain("Skill · Claude Code: brand-new-code");
  await app.press("id:agents-result-paste-codex");
  await eventually(async () => { return app.clipboard() === "[mcp_servers.rsale]"; });
});

test("AI Agents tab: a skill asked for but installed nowhere is not a success; nothing done is a failure", async () => {
  let registered = true;
  const d = fakeDaemon({
    "agent.setup": (a: { preset: string }) =>
      report([], [{ client: "cursor", config: "/c", action: registered ? "registered" : "failed", backup: "" }], registered)(a),
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-activate");
  await app.press("id:agents-activate");
  await app.waitFor("id:agents-result-noskill");
  expect((await app.texts()).join("\n")).toContain("Mới kích hoạt được một phần.");
  registered = false;
  await app.press("id:agents-activate");
  await eventually(async () => { return (await app.texts()).join("\n").includes("Kích hoạt chưa hoàn tất."); });
});

test("AI Agents tab: a refused token shows why and never a token; a revoked one has no revoke button", async () => {
  let message = "a client with that name already exists";
  const d = fakeDaemon({
    "agent.tokens.list": () => [{ name: "old", scopes: ["read"], disabled: true, createdAt: "2026-12-23T08:00:00Z" }],
    "agent.tokens.create": () => {
      throw new CoreError("internal", message);
    },
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-token-row-old");
  expect(await app.count("id:agents-revoke-old")).toBe(0);
  await app.press("id:agents-token-new");
  await app.waitFor("id:agents-token-name");
  await app.type("id:agents-token-name", "n8n");
  await app.press("id:agents-token-create");
  await eventually(async () => { return (await app.texts()).join("\n").includes("Tên token đã tồn tại."); });
  message = "something nobody translated";
  await app.press("id:agents-token-create");
  await eventually(async () => { return (await app.texts()).join("\n").includes("(something nobody translated)"); });
  expect(await app.count("id:agents-token-value")).toBe(0);
});

test("AI Agents tab: read-only, cannot-create and the 64-token limit are explained", async () => {
  const limit = "64 active tokens already; revoke one first. Nothing was changed";
  const d = fakeDaemon({
    "agent.setup": report(
      [{ id: "claude-code", path: "/home/u/.claude/skills", action: "refused-cannot-create" }],
      [{ client: "cursor", config: "/home/u/.cursor/mcp.json", action: "refused-read-only", backup: "" }],
      false,
    ),
    "agent.tokens.create": () => {
      throw new CoreError("internal", limit);
    },
  });
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-activate");
  await app.press("id:agents-activate");
  await app.waitFor("id:agents-setup-result");
  const texts = (await app.texts()).join("\n");
  expect(texts).toContain("Cursor: file chỉ đọc nên RSale giữ nguyên, không ghi");
  expect(texts).toContain("Skill · Claude Code: không tạo được thư mục hoặc file skill ở đó");
  await app.press("id:agents-token-new");
  await app.waitFor("id:agents-token-name");
  await app.type("id:agents-token-name", "n8n");
  await app.press("id:agents-token-create");
  await eventually(async () => { return (await app.texts()).join("\n").includes("Đã đủ 64 token còn hiệu lực."); });
});

// RS #616: at the default line height the GTK host cuts descenders off rows that land on a fractional pixel.
// Headless runs do not draw, so this holds the inherited line height the Settings scroll area gives every row.
test("Settings text has an explicit line height", async () => {
  const d = fakeDaemon();
  const app = await openAgents(d.overrides);
  await app.waitFor("id:agents-token-row-cli");
  for (const label of ["Token dòng lệnh (cli.token)", "Cấp quyền cho AI Agent đang cài trên máy này đọc và thao tác dữ liệu RSale."]) {
    const style = app.spanStyle(label);
    expect(style.lineHeight ?? 0).toBeGreaterThan(style.fontSize * 1.4);
  }
});
