// RS #732 Track 2: rsale-cli webhooks subcommands, argv secret rejection, token scopes, and agent full preset.
// Runs against a mock HTTP daemon on an ephemeral loopback port; never touches real HOME or port 8787.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const TMP = mkdtempSync(join(tmpdir(), "rsale-cli-webhooks-"));
const OUT = join(TMP, "bin");
let BIN = "";
const TOK = "rs_test_cli_webhooks_token_0001";

let server: ReturnType<typeof Bun.serve>;
let apiUrl = "";
let calls: Array<{ target: string; op: string; args: any }> = [];

beforeAll(() => {
  const pre = process.env.RSALE_CLI_BIN || process.env.RUSTSALE_CLI_BIN;
  if (pre && existsSync(pre)) {
    BIN = pre;
  } else {
    const p = Bun.spawnSync(["bash", join(ROOT, "scripts/v4/build-rul-cli.sh"), OUT], {
      env: { ...process.env, PATH: `${join(homedir(), ".cargo/bin")}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(`build failed: ${p.stderr}${p.stdout}`);
    BIN = join(OUT, "rsale-cli");
  }

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/healthz") {
        return Response.json({ ok: true, status: "healthy" });
      }
      if (req.headers.get("authorization") !== `Bearer ${TOK}`) {
        return Response.json(
          { ok: false, error: { code: "UNAUTHORIZED", message: "missing token" } },
          { status: 401 },
        );
      }
      const body = (await req.json()) as { target: string; op: string; args?: any };
      calls.push({ target: body.target, op: body.op, args: body.args ?? {} });
      switch (body.op) {
        case "webhooks.list":
          return Response.json({
            ok: true,
            result: {
              items: [
                { id: 7, name: "Sales Hook", enabled: true, channels: ["zalo"] },
                { id: 8, name: "Support Hook", enabled: false, channels: ["whatsapp"] },
              ],
              filter: body.args ?? {},
            },
          });
        case "webhooks.create":
          return Response.json({ ok: true, result: { id: 7, action: "created", ...body.args } });
        case "webhooks.update":
          return Response.json({ ok: true, result: { id: body.args?.id, action: "updated", ...body.args } });
        case "webhooks.delete":
          return Response.json({ ok: true, result: { id: body.args?.id, deleted: true } });
        case "webhooks.test":
          return Response.json({ ok: true, result: { id: body.args?.id, delivered: true, status: 200 } });
        default:
          return Response.json({ ok: false, error: { code: "UNSUPPORTED_OP", message: body.op } }, { status: 400 });
      }
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
}, 180_000);

afterAll(() => {
  server?.stop(true);
  rmSync(TMP, { recursive: true, force: true });
});

async function runCli(
  args: string[],
  opts: { env?: Record<string, string>; stdin?: string; home?: string } = {},
) {
  const home = opts.home ?? join(TMP, "home-default");
  mkdirSync(home, { recursive: true });
  const p = Bun.spawn([BIN, ...args], {
    stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      RSALE_API_URL: apiUrl,
      RSALE_TOKEN: TOK,
      ...opts.env,
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, out, err };
}

describe("RS #732 rsale-cli webhooks", () => {
  test("help lists webhooks group and all 7 subcommands", async () => {
    const top = await runCli(["--help"]);
    expect(top.code).toBe(0);
    expect(top.out).toContain("webhooks");

    const wh = await runCli(["webhooks", "--help"]);
    expect(wh.code).toBe(0);
    for (const kw of ["list", "create", "update", "enable", "disable", "delete", "test", "--secret-env", "--secret-stdin", "RSALE_WEBHOOK_SECRET"]) {
      expect(wh.out).toContain(kw);
    }
  });

  test("argv validation: rejects --secret / --signing-secret (exit 2) and invalid flags without calling daemon", async () => {
    const before = calls.length;

    for (const bad of [
      ["webhooks", "create", "--name", "A", "--url", "https://hooks.example.test/a", "--secret", "leaked"],
      ["webhooks", "create", "--name", "A", "--url", "https://hooks.example.test/a", "--signing-secret", "leaked"],
      ["webhooks", "update", "--id", "7", "--secret", "leaked"],
      ["webhooks", "update", "--id", "7", "--signing-secret", "leaked"],
    ]) {
      const r = await runCli(bad);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--secret-env");
      expect(r.err).toContain("--secret-stdin");
      expect(r.err).toContain("RSALE_WEBHOOK_SECRET");
    }

    // Missing required flags / bad values -> exit 2
    for (const bad of [
      ["webhooks"],
      ["webhooks", "bogus"],
      ["webhooks", "create", "--url", "https://hooks.example.test/a"],
      ["webhooks", "create", "--name", "A"],
      ["webhooks", "create", "--name", "A", "--url", "https://hooks.example.test/a", "--channels", "sms"],
      ["webhooks", "create", "--name", "A", "--url", "https://hooks.example.test/a", "--debounce-ms", "120001"],
      ["webhooks", "create", "--name", "A", "--url", "https://hooks.example.test/a", "--max-wait-ms", "180001"],
      ["webhooks", "list", "--channel", "sms"],
      ["webhooks", "update", "--name", "NoId"],
      ["webhooks", "enable"],
      ["webhooks", "disable"],
      ["webhooks", "delete"],
      ["webhooks", "test"],
    ]) {
      const r = await runCli(bad);
      expect(r.code).toBe(2);
    }

    expect(calls.length).toBe(before);
  });

  test("all 7 subcommands call expected /v1/rpc payloads and support --url-env, --secret-env, --secret-stdin, RSALE_WEBHOOK_SECRET, and --json --compact --fields", async () => {
    // 1. list
    const rList = await runCli(["webhooks", "list", "--enabled", "true", "--channel", "zalo", "--json", "--compact"]);
    expect(rList.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.list",
      args: { enabled: true, channel: "zalo" },
    });
    expect(JSON.parse(rList.out).result.items.length).toBe(2);

    // 2. create with --url + --secret-env + full filter options
    const rCreate1 = await runCli(
      [
        "webhooks",
        "create",
        "--name", "Inbound Sales",
        "--url", "https://hooks.example.test/sales",
        "--channels", "zalo,whatsapp",
        "--account-ids", "1,2",
        "--include-groups", "false",
        "--conversation-ids", "42,43",
        "--sender-ids", "ext-1,ext-2",
        "--project-code", "DEMO",
        "--debounce-ms", "1500",
        "--max-wait-ms", "10000",
        "--enabled", "true",
        "--secret-env", "MY_WH_SEC",
        "--json",
        "--compact",
        "--fields", "id,name",
      ],
      { env: { MY_WH_SEC: "whsec_from_env_123" } },
    );
    expect(rCreate1.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.create",
      args: {
        name: "Inbound Sales",
        url: "https://hooks.example.test/sales",
        channels: ["zalo", "whatsapp"],
        account_ids: [1, 2],
        include_groups: false,
        conversation_ids: [42, 43],
        sender_external_ids: ["ext-1", "ext-2"],
        project_code: "DEMO",
        debounce_ms: 1500,
        max_wait_ms: 10000,
        enabled: true,
        signing_secret: "whsec_from_env_123",
      },
    });
    expect(JSON.parse(rCreate1.out).result).toEqual({ id: 7, name: "Inbound Sales" });

    // 3. create with --url-env + --secret-stdin
    const rCreate2 = await runCli(
      [
        "webhooks",
        "create",
        "--name", "Stdin Secret Hook",
        "--url-env", "MY_WH_URL",
        "--secret-stdin",
      ],
      {
        env: { MY_WH_URL: "https://hooks.example.test/from-env" },
        stdin: "whsec_from_stdin_456\n",
      },
    );
    expect(rCreate2.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.create",
      args: {
        name: "Stdin Secret Hook",
        url: "https://hooks.example.test/from-env",
        signing_secret: "whsec_from_stdin_456",
      },
    });

    // 4. create with RSALE_WEBHOOK_SECRET fallback env
    const rCreate3 = await runCli(
      ["webhooks", "create", "--name", "Env Fallback Hook", "--url", "https://hooks.example.test/fb"],
      { env: { RSALE_WEBHOOK_SECRET: "whsec_fallback_789" } },
    );
    expect(rCreate3.code).toBe(0);
    expect(calls[calls.length - 1].args.signing_secret).toBe("whsec_fallback_789");

    // 5. update with --clear-secret
    const rUpdate = await runCli([
      "webhooks",
      "update",
      "--id", "7",
      "--name", "Renamed Hook",
      "--clear-secret",
      "--enabled", "false",
    ]);
    expect(rUpdate.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.update",
      args: { id: 7, name: "Renamed Hook", clear_signing_secret: true, enabled: false },
    });

    // 6. enable / disable
    const rEn = await runCli(["webhooks", "enable", "--id", "7"]);
    expect(rEn.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.update",
      args: { id: 7, enabled: true },
    });

    const rDis = await runCli(["webhooks", "disable", "--id", "7"]);
    expect(rDis.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.update",
      args: { id: 7, enabled: false },
    });

    // 7. test & delete
    const rTest = await runCli(["webhooks", "test", "--id", "7"]);
    expect(rTest.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.test",
      args: { id: 7 },
    });

    const rDel = await runCli(["webhooks", "delete", "--id", "7"]);
    expect(rDel.code).toBe(0);
    expect(calls[calls.length - 1]).toEqual({
      target: "daemon",
      op: "webhooks.delete",
      args: { id: 7 },
    });
  });

  test("token create accepts webhooks & admin scopes, and agent setup --preset full includes webhooks", async () => {
    const h = join(TMP, "home-token-agent");
    const dataDir = join(h, ".local/share/rsale");

    const tk1 = await runCli(["token", "create", "--name", "wh-bot", "--scopes", "inbox,webhooks"], { home: h });
    expect(tk1.code).toBe(0);
    expect(JSON.parse(tk1.out).scopes).toEqual(["inbox", "webhooks"]);

    const tk2 = await runCli(["token", "create", "--name", "admin-bot", "--scopes", "admin"], { home: h });
    expect(tk2.code).toBe(0);
    expect(JSON.parse(tk2.out).scopes).toEqual(["admin"]);

    const regPath = join(dataDir, "local-api-clients.json");
    expect(statSync(regPath).mode & 0o777).toBe(0o600);
    const reg = JSON.parse(readFileSync(regPath, "utf8"));
    expect(reg.find((c: any) => c.name === "wh-bot").scopes).toEqual(["inbox", "webhooks"]);
    expect(reg.find((c: any) => c.name === "admin-bot").scopes).toEqual(["admin"]);

    const h2 = join(TMP, "home-agent-full");
    const ag = await runCli(["--api-url", "http://127.0.0.1:1", "agent", "setup", "--preset", "full"], { home: h2 });
    expect(ag.code).toBe(0);
    expect(JSON.parse(ag.out).scopes).toEqual(["inbox", "timeline", "read", "crm_write", "send", "webhooks"]);
  });
});
