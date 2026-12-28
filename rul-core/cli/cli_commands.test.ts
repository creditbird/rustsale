import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_DIR = resolve(import.meta.dir);
const RUL_BIN = process.env.RUL_BIN || Bun.which("rul") || join(process.env.HOME ?? "/home/arch", ".cargo/bin/rul");
const ALL_CHANNELS = ["zalo", "whatsapp", "messenger", "email", "telegram"];
const MOCK_HTTP_RLS = join(CLI_DIR, "cli_mock_http.rul");
const HELP_RLS = join(CLI_DIR, "cli_help.rul");
const FILTER_RLS = join(CLI_DIR, "cli_filter.rul");
const LEADS_RLS = join(CLI_DIR, "cli_leads.rul");
const CMDS_RLS = join(CLI_DIR, "cli_commands.rul");
const HARNESS_RLS = join(CLI_DIR, "cli_test_harness.rul");

let tmpDir = "";
let binPath = "";

function execSyncChecked(cmd: string[], allowFail = false): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout.toString("utf8");
  const stderr = proc.stderr.toString("utf8");
  if (!allowFail && proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
  return { exitCode: proc.exitCode, stdout, stderr };
}

function runCli(...args: string[]): { exitCode: number; stdout: string; stderr: string } {
  return execSyncChecked([binPath, ...args], true);
}

function runRpc(...args: string[]): Record<string, unknown> {
  const res = runCli(...args);
  expect(res.exitCode).toBe(0);
  expect(res.stderr).toBe("");
  const env = JSON.parse(res.stdout.trim()) as { ok: boolean; sent: Record<string, unknown> };
  expect(env.ok).toBe(true);
  return env.sent;
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rsv4-p3-347-cli-"));
  const rlPath = join(tmpDir, "cli_harness.rl");
  binPath = join(tmpDir, "cli_harness");

  execSyncChecked([RUL_BIN, "check", "--module", MOCK_HTTP_RLS]);
  execSyncChecked([RUL_BIN, "check", "--module", HELP_RLS]);
  execSyncChecked([RUL_BIN, "check", "--module", FILTER_RLS]);
  execSyncChecked([RUL_BIN, "check", "--module", LEADS_RLS]);
  execSyncChecked([RUL_BIN, "check", "--module", CMDS_RLS]);
  execSyncChecked([RUL_BIN, "check", "--module", HARNESS_RLS]);
  execSyncChecked([
    RUL_BIN,
    "link",
    MOCK_HTTP_RLS,
    HELP_RLS,
    FILTER_RLS,
    LEADS_RLS,
    CMDS_RLS,
    HARNESS_RLS,
    "-o",
    rlPath,
    "--entry",
    "harness::main",
  ]);
  execSyncChecked([RUL_BIN, "build", rlPath, "-o", binPath]);
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("cli_help.rul: tiered zero-token-bloat --help", () => {
  const ALL_15_GROUPS = [
    "serve",
    "status",
    "token",
    "auth",
    "accounts",
    "inbox",
    "chat",
    "leads",
    "categories",
    "contacts",
    "deals",
    "campaigns",
    "templates",
    "outreach",
    "maps",
    "ai",
    "facebook",
    "smtp",
    "email",
    "dashboard",
    "settings",
    "license",
  ] as const;

  test("top-level --help and -h are <= 26 lines / 2200 bytes and list all 21+ groups + global flags", () => {
    for (const flag of ["--help", "-h"]) {
      const res = runCli(flag);
      expect(res.exitCode).toBe(0);
      const lines = res.stdout.trimEnd().split("\n");
      expect(lines.length).toBeLessThanOrEqual(26);
      expect(Buffer.byteLength(res.stdout)).toBeLessThanOrEqual(2200);
      for (const g of ALL_15_GROUPS) {
        expect(res.stdout).toContain(g);
      }
      for (const gf of ["--data-dir", "--api-url", "--token-file", "--json", "--compact", "--fields", "--limit"]) {
        expect(res.stdout).toContain(gf);
      }
    }
  });

  test("no-args defaults to top-level help", () => {
    const res = runCli();
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Usage: rsale-cli");
  });

  for (const group of ALL_15_GROUPS) {
    test(`<${group}> --help is <= 20 lines and shows usage`, () => {
      const res = runCli(group, "--help");
      expect(res.exitCode).toBe(0);
      const lines = res.stdout.trimEnd().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.length).toBeLessThanOrEqual(20);
      expect(lines[0]).toContain(`Usage: rsale-cli ${group}`);
    });
  }

  test("chat --help lists send-file with --as-document and keeps send-image (RS #727)", () => {
    const res = runCli("chat", "--help");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("send-file");
    expect(res.stdout).toContain("--as-document");
    expect(res.stdout).toContain("--channel-account-id");
    expect(res.stdout).toContain("send-image");
  });

  test("unknown group --help exits with code 2", () => {
    const res = runCli("nonexistent", "--help");
    expect(res.exitCode).toBe(2);
  });
});

describe("cli_commands.rul: cli_commands::run(gid) end-to-end POST /v1/rpc payloads (gid 4..14 + status)", () => {
  test("gid 4 (inbox): list (explicit & default), unread, plus --channel and --account-id (RS #570)", () => {
    expect(runRpc("inbox")).toEqual({
      target: "worker",
      op: "conversations.inboxTop",
      args: { limit: 20 },
    });
    expect(runRpc("inbox", "--limit", "15")).toEqual({
      target: "worker",
      op: "conversations.inboxTop",
      args: { limit: 15 },
    });
    expect(runRpc("inbox", "list", "--limit=50")).toEqual({
      target: "worker",
      op: "conversations.inboxTop",
      args: { limit: 50 },
    });
    expect(runRpc("inbox", "list", "--channel", "zalo", "--account-id", "3")).toEqual({
      target: "worker",
      op: "conversations.inboxTop",
      args: { limit: 20, channel: "zalo", account_id: 3 },
    });
    expect(runRpc("inbox", "unread", "--limit", "25")).toEqual({
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { limit: 25 },
    });
    expect(runRpc("inbox", "unread", "--limit", "15", "--channel", "whatsapp", "--account-id", "7")).toEqual({
      target: "daemon",
      op: "daemon.inboxUnread",
      args: { limit: 15, channel: "whatsapp", account_id: 7 },
    });
  });

  test("gid 22 (accounts): all 7 multi-account management commands (RS #570)", () => {
    expect(runRpc("accounts", "list")).toEqual({
      target: "daemon",
      op: "accounts.list",
      args: {},
    });
    expect(runRpc("accounts", "list", "--channel", "zalo", "--status", "active")).toEqual({
      target: "daemon",
      op: "accounts.list",
      args: { channel: "zalo", status: "active" },
    });
    expect(runRpc("accounts", "list", "--status", "paused")).toEqual({
      target: "daemon",
      op: "accounts.list",
      args: { status: "paused" },
    });
    expect(runRpc("accounts", "list", "--status", "disconnected")).toEqual({
      target: "daemon",
      op: "accounts.list",
      args: { status: "disconnected" },
    });
    expect(runRpc("accounts", "pause", "--id", "5")).toEqual({
      target: "daemon",
      op: "accounts.pause",
      args: { id: 5 },
    });
    expect(runRpc("accounts", "resume", "--id", "5")).toEqual({
      target: "daemon",
      op: "accounts.resume",
      args: { id: 5 },
    });
    expect(runRpc("accounts", "set-default", "--id", "5")).toEqual({
      target: "daemon",
      op: "accounts.setDefault",
      args: { id: 5 },
    });
    expect(runRpc("accounts", "set-label", "--id", "5", "--label", "Sales 01")).toEqual({
      target: "daemon",
      op: "accounts.updateMeta",
      args: { id: 5, label: "Sales 01" },
    });
    expect(runRpc("accounts", "set-label", "--id", "5", "--label", "Sales 01", "--color", "emerald")).toEqual({
      target: "daemon",
      op: "accounts.updateMeta",
      args: { id: 5, label: "Sales 01", colorTag: "emerald" },
    });
    expect(runRpc("accounts", "set-proxy", "--id", "5", "--proxy", "socks5://127.0.0.1:1080")).toEqual({
      target: "daemon",
      op: "accounts.updateMeta",
      args: { id: 5, proxyUrl: "socks5://127.0.0.1:1080" },
    });
    expect(runRpc("accounts", "set-proxy", "--id", "5", "--proxy", "none")).toEqual({
      target: "daemon",
      op: "accounts.updateMeta",
      args: { id: 5, proxyUrl: null },
    });
    expect(runRpc("accounts", "health")).toEqual({
      target: "daemon",
      op: "accounts.health",
      args: {},
    });
    expect(runRpc("accounts", "health", "--id", "5")).toEqual({
      target: "daemon",
      op: "accounts.health",
      args: { id: 5 },
    });
  });

  test("gid 3 (auth): telegram-code submits attemptId & code (RS #570)", () => {
    expect(runRpc("auth", "telegram-code", "--attempt-id", "tg-att-1", "--code", "12345")).toEqual({
      target: "engine",
      op: "conversationNetwork.submitTelegramCode",
      args: { attemptId: "tg-att-1", code: "12345" },
    });
  });

  test("gid 5 (chat): timeline, read, send, send-image", () => {
    expect(runRpc("chat", "timeline", "--id", "42", "--limit", "30", "--before", "cur-9")).toEqual({
      target: "daemon",
      op: "daemon.readTimeline",
      args: { id: 42, limit: 30, before: "cur-9" },
    });
    // RS #600: a nextCursor object from the previous page goes out as an object; braces inside, or a lone brace, stay a string
    const cur = '{"occurredAt":"2026-12-26T10:00:00Z","messageId":77}';
    expect(runRpc("chat", "timeline", "--id", "42", "--before", cur)).toEqual({
      target: "daemon",
      op: "daemon.readTimeline",
      args: { id: 42, limit: 20, before: { occurredAt: "2026-12-26T10:00:00Z", messageId: 77 } },
    });
    expect(runRpc("contacts", "timeline", "--lead-id", "8", "--before", cur)).toEqual({
      target: "worker",
      op: "conversationActions.contactTimeline",
      args: { leadId: 8, limit: 20, before: { occurredAt: "2026-12-26T10:00:00Z", messageId: 77 }, channels: ALL_CHANNELS },
    });
    for (const bad of ['{"a":{"b":1}}', '{"a":1}},"op":"x', '{x', '{"a":"\\n"}'])
      expect(runRpc("chat", "timeline", "--id", "42", "--before", bad)).toEqual({
        target: "daemon",
        op: "daemon.readTimeline",
        args: { id: 42, limit: 20, before: bad },
      });
    expect(runRpc("chat", "read", "--id", "42")).toEqual({
      target: "daemon",
      op: "daemon.markRead",
      args: { id: 42 },
    });
    expect(runRpc("chat", "send", "--id", "42", "--text", "Xin chào", "--reply-to", "101", "--channel-account-id", "7")).toEqual({
      target: "daemon",
      op: "daemon.sendMessage",
      args: { id: 42, text: "Xin chào", replyTo: 101, channelAccountId: 7 },
    });
    expect(
      runRpc(
        "chat",
        "send-image",
        "--id",
        "42",
        "--path",
        "/tmp/rustsale-allowed-images/a.png",
        "--path=/tmp/rustsale-allowed-images/b.jpg",
        "--caption",
        'Báo giá "VIP"',
      ),
    ).toEqual({
      target: "daemon",
      op: "daemon.sendImage",
      args: {
        id: 42,
        paths: ["/tmp/rustsale-allowed-images/a.png", "/tmp/rustsale-allowed-images/b.jpg"],
        caption: 'Báo giá "VIP"',
      },
    });
    // RS #727: chat send-file routes to daemon.sendFile with --as-document & --channel-account-id
    expect(
      runRpc(
        "chat",
        "send-file",
        "--id",
        "42",
        "--path",
        "/tmp/a.mp4",
        "--path",
        "/tmp/b.pdf",
        "--caption",
        "Demo",
        "--as-document",
        "--channel-account-id",
        "7",
      ),
    ).toEqual({
      target: "daemon",
      op: "daemon.sendFile",
      args: {
        id: 42,
        paths: ["/tmp/a.mp4", "/tmp/b.pdf"],
        caption: "Demo",
        as_document: true,
        channelAccountId: 7,
      },
    });
    expect(
      runRpc(
        "chat",
        "send-file",
        "--id",
        "42",
        "--path=/tmp/a.mp3",
        "--as-document=false",
      ),
    ).toEqual({
      target: "daemon",
      op: "daemon.sendFile",
      args: {
        id: 42,
        paths: ["/tmp/a.mp3"],
        as_document: false,
      },
    });
    // RS #727: boundary 10 paths succeeds for chat send-file
    const tenArgs = ["chat", "send-file", "--id", "42"];
    const expectedTen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const p = `/tmp/file-${i}.pdf`;
      tenArgs.push("--path", p);
      expectedTen.push(p);
    }
    expect(runRpc(...tenArgs)).toEqual({
      target: "daemon",
      op: "daemon.sendFile",
      args: { id: 42, paths: expectedTen },
    });
  });

  test("gid 6 (leads): list, get, create, update, delete", () => {
    expect(runRpc("leads", "list")).toEqual({
      target: "worker",
      op: "leads.page",
      args: { limit: 20, query: {} },
    });
    expect(runRpc("leads", "list", "--search", "an", "--status", "New", "--owner", "bob", "--limit", "25", "--cursor", "c9")).toEqual({
      target: "worker",
      op: "leads.page",
      args: { query: { search: "an", status: "New", owner: "bob" }, limit: 25, cursor: "c9" },
    });
    expect(runRpc("leads", "get", "--id", "99")).toEqual({
      target: "worker",
      op: "leads.get",
      args: { id: 99 },
    });
    expect(
      runRpc(
        "leads",
        "create",
        "--name",
        "Nguyễn An",
        "--phone",
        "0901234567",
        "--email",
        "an@example.com",
        "--company",
        "ACME",
        "--address",
        "Q1, HCM",
        "--status",
        "Qualified",
        "--value",
        "12500.50",
        "--currency",
        "VND",
        "--about",
        "VIP lead",
        "--category-id",
        "3",
      ),
    ).toEqual({
      target: "daemon",
      op: "daemon.leadUpsert",
      args: {
        name: "Nguyễn An",
        phone: "0901234567",
        email: "an@example.com",
        company: "ACME",
        address: "Q1, HCM",
        status: "Qualified",
        value: 12500.5,
        currency: "VND",
        about: "VIP lead",
        category_id: 3,
      },
    });
    expect(runRpc("leads", "update", "--id", "12", "--status", "Won", "--value", "0")).toEqual({
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { id: 12, status: "Won", value: 0 },
    });
    // RS #555: leads update accepts --about and --owner without requiring --name
    expect(runRpc("leads", "update", "--id", "12", "--about", "Follow up Q1", "--owner", "Elsu")).toEqual({
      target: "daemon",
      op: "daemon.leadUpsert",
      args: { id: 12, about: "Follow up Q1", owner: "Elsu" },
    });
    // RS #555: chat start works with --channel + --phone (+ optional --text) without forcing --name or --channel-account-id
    expect(runRpc("chat", "start", "--channel", "whatsapp", "--phone", "+971500000900", "--text", "Hi")).toEqual({
      target: "engine",
      op: "conversationNetwork.startDirect",
      args: { phoneOrExternalId: "+971500000900", initialMessage: "Hi", channel: "whatsapp" },
    });
    expect(runRpc("leads", "delete", "--id", "12")).toEqual({
      target: "worker",
      op: "leadsMore.delete",
      args: { id: 12 },
    });
  });

  test("gid 7 (categories): list, leads, create, delete, assign, unassign", () => {
    expect(runRpc("categories", "list", "--limit", "50", "--after-id", "10")).toEqual({
      target: "worker",
      op: "categories.list",
      args: { limit: 50, afterId: 10 },
    });
    expect(runRpc("categories", "leads", "--id", "5", "--limit", "20")).toEqual({
      target: "worker",
      op: "categories.leads",
      args: { categoryId: 5, limit: 20 },
    });
    expect(runRpc("categories", "create", "--name", "VIP", "--color", "#ff0000")).toEqual({
      target: "worker",
      op: "categories.create",
      args: { name: "VIP", color: "#ff0000" },
    });
    expect(runRpc("categories", "delete", "--id", "5")).toEqual({
      target: "worker",
      op: "categories.delete",
      args: { id: 5 },
    });
    expect(runRpc("categories", "assign", "--category-id", "5", "--lead-id", "1", "--lead-id", "2")).toEqual({
      target: "worker",
      op: "categories.addLeads",
      args: { categoryId: 5, leadIds: [1, 2] },
    });
    expect(runRpc("categories", "unassign", "--category-id", "5", "--lead-id", "10,20")).toEqual({
      target: "worker",
      op: "categories.removeLeads",
      args: { categoryId: 5, leadIds: [10, 20] },
    });
  });

  test("gid 8 (contacts): list, timeline, link, unlink", () => {
    expect(runRpc("contacts", "list", "--search", "minh", "--limit", "10")).toEqual({
      target: "worker",
      op: "leads.page",
      args: { query: { search: "minh" }, limit: 10 },
    });
    expect(runRpc("contacts", "timeline", "--lead-id", "8", "--limit", "20", "--before", "cur-2")).toEqual({
      target: "worker",
      op: "conversationActions.contactTimeline",
      args: { leadId: 8, limit: 20, before: "cur-2", channels: ALL_CHANNELS },
    });
    expect(runRpc("contacts", "link", "--identity-id", "7", "--lead-id", "9")).toEqual({
      target: "worker",
      op: "conversationActions.linkIdentity",
      args: { identityId: 7, leadId: 9 },
    });
    expect(runRpc("contacts", "unlink", "--identity-id", "7")).toEqual({
      target: "worker",
      op: "conversationActions.unlinkIdentity",
      args: { identityId: 7 },
    });
  });

  test("gid 9 (deals): list, create, update-stage, delete", () => {
    expect(runRpc("deals", "list", "--limit", "100")).toEqual({
      target: "worker",
      op: "deals.list",
      args: { limit: 100 },
    });
    expect(runRpc("deals", "create", "--lead-id", "4", "--title", "Gói Enterprise", "--value", "5000000", "--stage", "Proposal", "--currency", "VND")).toEqual({
      target: "daemon",
      op: "daemon.dealUpsert",
      args: { lead_id: 4, title: "Gói Enterprise", value: 5000000, stage: "Proposal", currency: "VND" },
    });
    expect(runRpc("deals", "update-stage", "--id", "3", "--stage", "Negotiation")).toEqual({
      target: "worker",
      op: "deals.updateStage",
      args: { id: 3, stage: "Negotiation" },
    });
    expect(runRpc("deals", "delete", "--id", "3")).toEqual({
      target: "worker",
      op: "deals.delete",
      args: { id: 3 },
    });
  });

  test("gid 10 (campaigns): list, whatsapp-list, get, analytics, start, pause, delete", () => {
    expect(runRpc("campaigns", "list", "--limit", "20", "--offset", "0")).toEqual({
      target: "worker",
      op: "campaigns.unifiedCampaigns",
      args: { limit: 20, offset: 0 },
    });
    expect(runRpc("campaigns", "whatsapp-list")).toEqual({
      target: "worker",
      op: "campaigns.whatsappCampaigns",
      args: { limit: 20 },
    });
    expect(runRpc("campaigns", "get", "--id", "11")).toEqual({
      target: "worker",
      op: "campaigns.unifiedCampaignSteps",
      args: { campaign_id: 11 },
    });
    expect(runRpc("campaigns", "analytics", "--id", "11")).toEqual({
      target: "worker",
      op: "campaigns.unifiedCampaignAnalytics",
      args: { campaign_id: 11 },
    });
    expect(runRpc("campaigns", "start", "--id", "11")).toEqual({
      target: "worker",
      op: "campaigns.startUnifiedCampaign",
      args: { id: 11 },
    });
    expect(runRpc("campaigns", "pause", "--id", "11")).toEqual({
      target: "worker",
      op: "campaigns.pauseUnifiedCampaign",
      args: { id: 11 },
    });
    expect(runRpc("campaigns", "delete", "--id", "11")).toEqual({
      target: "worker",
      op: "campaigns.deleteUnifiedCampaign",
      args: { id: 11 },
    });
  });

  test("gid 11 (templates): list, create, update, delete, quick-list, quick-create", () => {
    expect(runRpc("templates", "list", "--channel", "zalo", "--search", "chào")).toEqual({
      target: "worker",
      op: "templates.list",
      args: { channel: "zalo", search_query: "chào" },
    });
    expect(runRpc("templates", "create", "--name", "Chào", "--content", "Xin chào anh/chị", "--channel", "zalo")).toEqual({
      target: "worker",
      op: "templates.createTemplate",
      args: { name: "Chào", content: "Xin chào anh/chị", channel: "zalo" },
    });
    expect(runRpc("templates", "update", "--id", "6", "--name", "Chào v2", "--content", "Nội dung mới")).toEqual({
      target: "worker",
      op: "templates.updateTemplate",
      args: { id: 6, name: "Chào v2", content: "Nội dung mới" },
    });
    expect(runRpc("templates", "delete", "--id", "6")).toEqual({
      target: "worker",
      op: "templates.deleteTemplate",
      args: { id: 6 },
    });
    expect(runRpc("templates", "quick-list", "--limit", "50", "--offset", "0")).toEqual({
      target: "worker",
      op: "conversationActions.quickTemplates",
      args: { limit: 50, offset: 0 },
    });
    expect(runRpc("templates", "quick-create", "--shortcut", "hi", "--content", "Xin chào")).toEqual({
      target: "worker",
      op: "conversationActions.createQuickTemplate",
      args: { shortcut: "hi", bodyText: "Xin chào", title: "hi" },
    });
    expect(runRpc("templates", "quick-create", "--shortcut", "hi", "--content", "Xin chào", "--title", "Hello", "--category", "sales")).toEqual({
      target: "worker",
      op: "conversationActions.createQuickTemplate",
      args: { shortcut: "hi", bodyText: "Xin chào", title: "Hello", category: "sales" },
    });
  });

  test("gid 12 (outreach): leads, templates, zalo-start, whatsapp-start, email-send", () => {
    expect(runRpc("outreach", "leads", "--channel", "email", "--search", "x", "--limit", "50", "--cursor", "40")).toEqual({
      target: "worker",
      op: "leadsMore.outreachPage",
      args: { channel: "email", search: "x", limit: 50, cursor: 40 },
    });
    expect(runRpc("outreach", "templates")).toEqual({
      target: "worker",
      op: "campaigns.outreachTemplates",
      args: { limit: 20 },
    });
    expect(runRpc("outreach", "zalo-start", "--imei", "imei-1", "--template-id", "4", "--lead-ids", "1,2,3", "--delay", "5")).toEqual({
      target: "engine",
      op: "campaigns.startZaloOutreach",
      args: { imeis: ["imei-1"], templateId: 4, leadIds: [1, 2, 3], interMessageDelaySeconds: 5 },
    });
    expect(runRpc("outreach", "whatsapp-start", "--campaign-id", "42")).toEqual({
      target: "engine",
      op: "campaigns.startWhatsappCampaign",
      args: { campaign_id: 42 },
    });
    expect(runRpc("outreach", "email-send", "--smtp-id", "3", "--template-id", "9", "--lead-ids", "10,11")).toEqual({
      target: "engine",
      op: "campaigns.sendEmailOutreach",
      args: { smtp_id: 3, template_id: 9, lead_ids: [10, 11] },
    });
  });

  test("gid 13 (maps): jobs, job, results, create, pause, resume, cancel, delete, provinces, countries", () => {
    expect(runRpc("maps", "jobs")).toEqual({
      target: "worker",
      op: "googleMaps.listJobs",
      args: { limit: 20 },
    });
    expect(runRpc("maps", "job", "--id", "job-1")).toEqual({
      target: "worker",
      op: "googleMaps.getJob",
      args: { job_id: "job-1" },
    });
    expect(runRpc("maps", "results", "--job-id", "job-2")).toEqual({
      target: "engine",
      op: "googleMaps.resultsPage",
      args: { job_id: "job-2", limit: 20 },
    });
    expect(runRpc("maps", "results", "--job-id", "job-1", "--search", "coffee", "--limit", "20", "--cursor", "cur-1")).toEqual({
      target: "engine",
      op: "googleMaps.resultsPage",
      args: { query: { search: "coffee" }, job_id: "job-1", limit: 20, cursor: "cur-1" },
    });
    expect(runRpc("maps", "create", "--keyword", "cafe", "--location", "Hanoi")).toEqual({
      target: "engine",
      op: "googleMaps.createJob",
      args: { mode: "keyword", keyword: "cafe", location: "Hanoi", headless: true, start: true },
    });
    expect(runRpc("maps", "create", "--keyword", "spa", "--location", "HCM", "--mode", "grid", "--headless", "false")).toEqual({
      target: "engine",
      op: "googleMaps.createJob",
      args: { mode: "grid", keyword: "spa", location: "HCM", headless: false, start: true },
    });
    // RS #642: grid box and step are forwarded as numbers; the server owns range and cell-cap checks.
    const grid = ["maps", "create", "--keyword", "spa", "--location", "HCM", "--mode", "grid"];
    expect(runRpc(...grid, "--bbox", "10.7,10.8,106.6,106.7", "--step-km", "0.5", "--start", "false").args).toEqual({
      mode: "grid", keyword: "spa", location: "HCM", bbox: [10.7, 10.8, 106.6, 106.7], step_km: 0.5, headless: true, start: false,
    });
    expect(runRpc(...grid, "--bbox=-34,-33,-71,-70", "--step-km", "-1").args).toMatchObject({ bbox: [-34, -33, -71, -70], step_km: -1 });
    expect(runRpc(...grid, "--bbox", "-34,-33,-71,-70", "--step-km=0").args).toMatchObject({ bbox: [-34, -33, -71, -70], step_km: 0 });
    // Text that is not a number list stays a string, so the server's error still names the flag.
    for (const bad of ["10,11,106", "1,,2,3", "10.7, 10.8,106.6,106.7", "a,b,c,d", '1,2],"x":[3']) {
      const sent = runRpc(...grid, "--bbox", bad, "--step-km", "1km").args as Record<string, unknown>;
      expect(sent.step_km).toBe("1km");
      expect(sent.bbox).toEqual(bad === "10,11,106" ? [10, 11, 106] : bad);
    }
    expect(runRpc(...grid, "--step-km", "1,2").args).toMatchObject({ step_km: "1,2" });
    expect(runRpc("maps", "pause", "--id", "job-1")).toEqual({
      target: "engine",
      op: "googleMaps.pauseJob",
      args: { job_id: "job-1" },
    });
    expect(runRpc("maps", "resume", "--id", "job-1")).toEqual({
      target: "engine",
      op: "googleMaps.resumeJob",
      args: { job_id: "job-1" },
    });
    expect(runRpc("maps", "cancel", "--id", "job-1")).toEqual({
      target: "engine",
      op: "googleMaps.cancelJob",
      args: { job_id: "job-1" },
    });
    expect(runRpc("maps", "delete", "--id", "job-1")).toEqual({
      target: "worker",
      op: "googleMaps.deleteJob",
      args: { job_id: "job-1" },
    });
    expect(runRpc("maps", "provinces")).toEqual({
      target: "worker",
      op: "googleMapsMore.presetProvinces",
      args: {},
    });
    expect(runRpc("maps", "countries")).toEqual({
      target: "worker",
      op: "googleMapsMore.countries",
      args: {},
    });
  });

  test("gid 14 (ai): proposals, approve, reject, edit, evidence", () => {
    expect(runRpc("ai", "proposals", "--status", "PENDING", "--limit", "40", "--offset", "0")).toEqual({
      target: "worker",
      op: "ai.proposals",
      args: { status: "PENDING", limit: 40, offset: 0 },
    });
    expect(runRpc("ai", "approve", "--id", "77")).toEqual({
      target: "worker",
      op: "ai.reviewProposal",
      args: { proposal_id: 77, status: "APPROVED", decision: "approved", reviewer: "cli" },
    });
    expect(runRpc("ai", "reject", "--id", "77", "--reason", "sai giá", "--reviewer", "alice")).toEqual({
      target: "worker",
      op: "ai.reviewProposal",
      args: { proposal_id: 77, status: "REJECTED", decision: "rejected", reviewer: "alice", reason: "sai giá" },
    });
    expect(runRpc("ai", "edit", "--id", "77", "--text", "Nội dung đã chỉnh")).toEqual({
      target: "worker",
      op: "ai.editProposal",
      args: { proposal_id: 77, content: "Nội dung đã chỉnh" },
    });
    expect(runRpc("ai", "evidence", "--lead-id", "42")).toEqual({
      target: "worker",
      op: "ai.leadEvidenceContext",
      args: { lead_id: 42 },
    });
  });

  test("gid 1 (status): daemon.status", () => {
    expect(runRpc("status")).toEqual({
      target: "daemon",
      op: "daemon.status",
      args: {},
    });
  });
});

describe("cli_commands.rul: JSON escaping, global flags & strict error handling", () => {
  test("escapes quotes, backslashes, newlines, tabs, CR, BS, FF, control chars and preserves UTF-8", () => {
    const tricky = 'Chào "khách" \\ path\nline2\r\tcol\b\f\x01\x1f end';
    const parsed = runRpc("chat", "send", "--id", "1", "--text", tricky);
    expect(parsed).toEqual({
      target: "daemon",
      op: "daemon.sendMessage",
      args: { id: 1, text: tricky },
    });
  });

  test("handles global flags before/between/after command tokens", () => {
    const parsed = runRpc(
      "--data-dir",
      "/tmp/d",
      "--api-url",
      "http://127.0.0.1:9999",
      "--json",
      "leads",
      "get",
      "--token-file",
      "/tmp/tok",
      "--id",
      "42",
    );
    expect(parsed).toEqual({
      target: "worker",
      op: "leads.get",
      args: { id: 42 },
    });
  });

  test("rejects invalid inputs with exit 2 and stderr JSON USAGE_ERROR", () => {
    const badCases: string[][] = [
      ["unknown-group", "list"],
      ["leads", "unknown-subcmd"],
      ["leads"],
      ["chat", "send", "--id", "1"], // missing --text
      ["leads", "get", "--id", "abc"], // non-int
      ["leads", "get", "--id", "01"], // leading zero
      ["leads", "get", "--id", "1.5"], // float for int
      ["leads", "create", "--name", "A", "--value", "12.3.4"], // bad number
      ["leads", "create", "--name", "A", "--value", "5."], // trailing dot
      ["leads", "create", "--name", "A", "--value", "01"], // leading zero number
      ["maps", "create", "--keyword", "k", "--location", "l", "--headless", "yes"], // bad bool
      ["outreach", "email-send", "--smtp-id", "1", "--template-id", "2", "--lead-ids", "1,,2"], // bad csv
      ["outreach", "email-send", "--smtp-id", "1", "--template-id", "2", "--lead-ids", "1,abc"], // non-int csv
      ["leads", "get", "--id"], // missing flag value
      // RS #570 validation cases
      ["inbox", "list", "--account-id", "0"],
      ["inbox", "list", "--account-id", "-2"],
      ["inbox", "list", "--account-id", "abc"],
      ["inbox", "unread", "--account-id", "0"],
      ["inbox", "unread", "--account-id", "-1"],
      ["accounts"],
      ["accounts", "unknown-sub"],
      ["accounts", "list", "--status", "bogus"],
      ["accounts", "pause"],
      ["accounts", "pause", "--id", "0"],
      ["accounts", "resume", "--id", "-5"],
      ["accounts", "set-default", "--id", "0"],
      ["accounts", "set-label", "--id", "5"],
      ["accounts", "set-label", "--label", "Sales"],
      ["accounts", "set-proxy", "--id", "5"],
      ["accounts", "health", "--id", "0"],
      ["accounts", "health", "--id", "-3"],
      ["auth", "telegram-code", "--attempt-id", "a1"],
      ["auth", "telegram-code", "--code", "12345"],
      // RS #727 chat send-file validation cases
      ["chat", "send-file", "--path", "/tmp/a.pdf"], // missing --id
      ["chat", "send-file", "--id", "0", "--path", "/tmp/a.pdf"], // id must be > 0
      ["chat", "send-file", "--id", "-3", "--path", "/tmp/a.pdf"], // negative id
      ["chat", "send-file", "--id", "abc", "--path", "/tmp/a.pdf"], // non-int id
      ["chat", "send-file", "--id", "42"], // missing --path
      ["chat", "send-file", "--id", "42", "--path", ""], // empty --path
      ["chat", "send-file", "--id", "42", "--path", "/tmp/a.pdf", "--as-document", "yes"], // bad bool
      ["chat", "send-file", "--id", "42", "--path", "/tmp/a.pdf", "--channel-account-id", "0"], // non-positive account id
      ["chat", "send-file", "--id", "42", "--path", "/tmp/a.pdf", "--channel-account-id", "-1"],
      ["chat", "send-file", "--id", "42", "--path", "/tmp/a.pdf", "--channel-account-id", "abc"],
    ];

    for (const args of badCases) {
      const res = runCli(...args);
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toBe("");
      const errObj = JSON.parse(res.stderr.trim()) as { ok: boolean; error: { code: string; message: string } };
      expect(errObj.ok).toBe(false);
      expect(errObj.error.code).toBe("USAGE_ERROR");
      expect(errObj.error.message.length).toBeGreaterThan(0);
    }
  });

  test("rejects chat send-image with > 20 --path flags", () => {
    const args = ["chat", "send-image", "--id", "1"];
    for (let i = 0; i < 21; i++) {
      args.push("--path", `/tmp/img-${i}.png`);
    }
    const res = runCli(...args);
    expect(res.exitCode).toBe(2);
    const errObj = JSON.parse(res.stderr.trim()) as { ok: boolean; error: { code: string } };
    expect(errObj.ok).toBe(false);
    expect(errObj.error.code).toBe("USAGE_ERROR");
  });

  test("rejects chat send-file with > 10 --path flags (RS #727)", () => {
    const args = ["chat", "send-file", "--id", "1"];
    for (let i = 0; i < 11; i++) {
      args.push("--path", `/tmp/file-${i}.pdf`);
    }
    const res = runCli(...args);
    expect(res.exitCode).toBe(2);
    const errObj = JSON.parse(res.stderr.trim()) as { ok: boolean; error: { code: string } };
    expect(errObj.ok).toBe(false);
    expect(errObj.error.code).toBe("USAGE_ERROR");
  });
});
