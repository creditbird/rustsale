// RS #572 (Wave 4): real-binary tests for pure-Rul `rsale-cli` Wave 4 commands:
//   - outreach zalo-start / whatsapp-start / email-send: --account-ids <csv> + --strategy round_robin|sticky
//     (and 100% backward compat with --imei / --campaign-id / --smtp-id)
//   - campaigns start: optional --account-ids & --strategy
//   - accounts test-proxy [--id <N>] [--proxy <url>] -> accounts.testProxy
//   - email oauth-start --provider google|microsoft [--label ...] [--color ...] [--proxy ...] -> email.startOAuth
//   - email oauth-cancel --attempt-id <id> -> email.cancelOAuth
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const RUL = process.env.RUL_BIN ?? Bun.which("rul") ?? join(homedir(), ".cargo/bin/rul");
const TMP = mkdtempSync(join(tmpdir(), "rs572-cli-w4-"));
const OUT = join(TMP, "out");
let CLI_BIN = join(OUT, "rsale-cli");

let srv: ReturnType<typeof Bun.serve>;
let last: any = null;

async function runCli(args: string[]) {
  last = null;
  const p = Bun.spawn([CLI_BIN, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: TMP,
      RSALE_API_URL: `http://127.0.0.1:${srv.port}`,
      RSALE_LOCAL_API_TOKEN: "tok-w4",
    },
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

beforeAll(() => {
  srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      if (new URL(r.url).pathname === "/healthz") return Response.json({ ok: true });
      if (r.headers.get("authorization") !== "Bearer tok-w4") {
        return Response.json({ ok: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
      }
      last = JSON.parse(await r.text());
      return Response.json({ ok: true, result: { op: last.op, target: last.target, args: last.args } });
    },
  });

  const prebuiltCli = process.env.RSALE_CLI_BIN || process.env.RUSTSALE_CLI_BIN || process.env.CLI_BIN;
  if (prebuiltCli && existsSync(prebuiltCli)) {
    CLI_BIN = prebuiltCli;
    return;
  }
  const m = (f: string) => join(ROOT, "rul-core/cli", f);
  const mods = [join(ROOT, "rul-core/util/backup_restore.rul")].concat(
    [
      "cli_http",
      "sha256_hex",
      "qr_ascii",
      "cli_token",
      "cli_backup",
      "cli_filter",
      "cli_leads",
      "cli_commands",
      "cli_agent",
      "cli_help",
      "cli_main",
    ].map((f) => m(`${f}.rul`)),
  );
  mkdirSync(OUT, { recursive: true });
  const l = Bun.spawnSync(
    [RUL, "link", "-O", join(ROOT, "rul-core/vendor/stdlib/sqlite_stmt.rul"), ...mods, "-o", join(OUT, "cli.rl")],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (l.exitCode !== 0) throw new Error(`link failed: ${l.stderr.toString()}`);
  const b = Bun.spawnSync([RUL, "build", "-O", join(OUT, "cli.rl"), "-o", join(OUT, "rsale-cli")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (b.exitCode !== 0) throw new Error(`build failed: ${b.stderr.toString()}`);
}, 120000);

afterAll(() => {
  srv?.stop(true);
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
});

describe("RS #572 Wave 4: rsale-cli help limits & new commands", () => {
  test("top-level and per-group help include Wave 4 commands within line/byte budgets", async () => {
    const top = await runCli(["--help"]);
    expect(top.code).toBe(0);
    expect(top.out.trimEnd().split("\n").length).toBeLessThanOrEqual(26);
    expect(Buffer.byteLength(top.out)).toBeLessThanOrEqual(2200);
    expect(top.out).toContain("test-proxy");
    expect(top.out).toContain("oauth-start");
    expect(top.out).toContain("oauth-cancel");

    for (const [grp, needle] of [
      ["outreach", "--account-ids"],
      ["accounts", "test-proxy"],
      ["email", "oauth-start"],
      ["campaigns", "--strategy"],
    ] as const) {
      const h = await runCli([grp, "--help"]);
      expect(h.code).toBe(0);
      expect(h.out.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
      expect(h.out).toContain(needle);
    }
  });
});

describe("RS #572 Wave 4: outreach multi-account rotation & backward compat", () => {
  test("outreach zalo-start supports --account-ids + --strategy and backward-compat --imei", async () => {
    let r = await runCli([
      "outreach", "zalo-start",
      "--account-ids", "2,3,5",
      "--strategy", "round_robin",
      "--template-id", "7",
      "--lead-ids", "10,11,12",
      "--delay", "8",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.startZaloOutreach",
      args: {
        accountIds: [2, 3, 5],
        strategy: "round_robin",
        templateId: 7,
        leadIds: [10, 11, 12],
        interMessageDelaySeconds: 8,
      },
    });

    // Backward compat with --imei + optional sticky strategy
    r = await runCli([
      "outreach", "zalo-start",
      "--imei", "imei-legacy-1",
      "--template-id", "4",
      "--lead-ids", "1,2",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.startZaloOutreach",
      args: {
        imeis: ["imei-legacy-1"],
        templateId: 4,
        leadIds: [1, 2],
      },
    });
  });

  test("outreach whatsapp-start supports --account-ids + --strategy and backward-compat --campaign-id", async () => {
    let r = await runCli([
      "outreach", "whatsapp-start",
      "--campaign-id", "42",
      "--account-ids", "10,11",
      "--strategy", "sticky",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.startWhatsappCampaign",
      args: { campaign_id: 42, accountIds: [10, 11], strategy: "sticky" },
    });

    r = await runCli(["outreach", "whatsapp-start", "--campaign-id", "42"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.startWhatsappCampaign",
      args: { campaign_id: 42 },
    });
  });

  test("outreach email-send supports --account-ids + --strategy and backward-compat --smtp-id", async () => {
    let r = await runCli([
      "outreach", "email-send",
      "--account-ids", "101,102",
      "--strategy", "sticky",
      "--template-id", "9",
      "--lead-ids", "21,22,23",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.sendEmailOutreach",
      args: { accountIds: [101, 102], strategy: "sticky", template_id: 9, lead_ids: [21, 22, 23] },
    });

    r = await runCli([
      "outreach", "email-send",
      "--smtp-id", "3",
      "--template-id", "9",
      "--lead-ids", "10,11",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "campaigns.sendEmailOutreach",
      args: { smtp_id: 3, template_id: 9, lead_ids: [10, 11] },
    });
  });

  test("campaigns start accepts optional --account-ids and --strategy", async () => {
    const r = await runCli([
      "campaigns", "start",
      "--id", "15",
      "--account-ids", "1,2",
      "--strategy", "round_robin",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "worker",
      op: "campaigns.startUnifiedCampaign",
      args: { id: 15, accountIds: [1, 2], strategy: "round_robin" },
    });
  });

  test("rejects invalid --strategy and malformed --account-ids CSV with exit 2", async () => {
    for (const bad of [
      ["outreach", "email-send", "--account-ids", "1,2", "--strategy", "random", "--template-id", "1", "--lead-ids", "1"],
      ["outreach", "zalo-start", "--account-ids", "1,,2", "--template-id", "1", "--lead-ids", "1"],
      ["outreach", "whatsapp-start", "--campaign-id", "1", "--strategy", "bogus"],
    ]) {
      const r = await runCli(bad);
      expect(r.code).toBe(2);
      expect(last).toBeNull();
      const errObj = JSON.parse(r.err.trim());
      expect(errObj.ok).toBe(false);
      expect(errObj.error.code).toBe("USAGE_ERROR");
    }
  });
});

describe("RS #572 Wave 4: accounts test-proxy & email oauth-start/cancel", () => {
  test("accounts test-proxy sends accounts.testProxy with --id, --proxy, or both", async () => {
    let r = await runCli(["accounts", "test-proxy", "--id", "5"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({ target: "daemon", op: "accounts.testProxy", args: { id: 5 } });

    r = await runCli(["accounts", "test-proxy", "--proxy", "socks5://127.0.0.1:1080"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "daemon",
      op: "accounts.testProxy",
      args: { proxyUrl: "socks5://127.0.0.1:1080" },
    });

    r = await runCli(["accounts", "test-proxy", "--id", "5", "--proxy", "http://127.0.0.1:8080"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "daemon",
      op: "accounts.testProxy",
      args: { id: 5, proxyUrl: "http://127.0.0.1:8080" },
    });

    // Rejects invalid --id <= 0
    r = await runCli(["accounts", "test-proxy", "--id", "0"]);
    expect(r.code).toBe(2);
    expect(last).toBeNull();
  });

  test("email oauth-start and oauth-cancel send email.startOAuth / email.cancelOAuth", async () => {
    let r = await runCli([
      "email", "oauth-start",
      "--provider", "google",
      "--label", "Sales Gmail",
      "--color", "emerald",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "email.startOAuth",
      args: { provider: "google", label: "Sales Gmail", colorTag: "emerald" },
    });

    r = await runCli([
      "email", "oauth-start",
      "--provider", "microsoft",
      "--proxy", "socks5://127.0.0.1:1080",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "email.startOAuth",
      args: { provider: "microsoft", proxyUrl: "socks5://127.0.0.1:1080" },
    });

    r = await runCli(["email", "oauth-cancel", "--attempt-id", "oa-0123456789abcdef"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "email.cancelOAuth",
      args: { attemptId: "oa-0123456789abcdef" },
    });

    // Rejects missing/invalid provider or missing attempt-id
    for (const bad of [
      ["email", "oauth-start"],
      ["email", "oauth-start", "--provider", "yahoo"],
      ["email", "oauth-cancel"],
    ]) {
      const br = await runCli(bad);
      expect(br.code).toBe(2);
      expect(last).toBeNull();
    }
  });
});
