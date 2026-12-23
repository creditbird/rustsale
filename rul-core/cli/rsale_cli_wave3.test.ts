// RS #571 (Wave 3): real-binary tests for pure-Rul `rsale-cli` Email 2-way commands (`email`, `smtp` alias,
// `chat start`/`chat send` email fields, strict env/stdin password security with 0 argv/log leak). 0 Rust.
//   Run: bun test rul-core/cli/rsale_cli_wave3.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const RUL = process.env.RUL_BIN ?? Bun.which("rul") ?? join(homedir(), ".cargo/bin/rul");
const TMP = mkdtempSync(join(tmpdir(), "rs571-cli-w3-"));
const OUT = join(TMP, "out");
let CLI_BIN = join(OUT, "rsale-cli");

let srv: ReturnType<typeof Bun.serve>;
let last: any = null;
let canned: unknown = null;

async function runCli(
  args: string[],
  opts: { env?: Record<string, string>; stdinText?: string } = {},
) {
  const p = Bun.spawn([CLI_BIN, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdinText !== undefined ? new Response(opts.stdinText) : "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: TMP,
      RSALE_API_URL: `http://127.0.0.1:${srv.port}`,
      RSALE_LOCAL_API_TOKEN: "tok",
      ...(opts.env ?? {}),
    },
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

beforeAll(async () => {
  srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      if (new URL(r.url).pathname === "/healthz") return Response.json({ ok: true });
      if (r.headers.get("authorization") !== "Bearer tok") {
        return Response.json({ ok: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
      }
      last = JSON.parse(await r.text());
      // Echo back sanitized summary (never echo secret password back to client stdout in real daemon)
      const safeArgs = { ...last.args };
      if ("password" in safeArgs) safeArgs.password = "<redacted>";
      return canned !== null
        ? Response.json(canned)
        : Response.json({ ok: true, result: { op: last.op, target: last.target, safeArgs } });
    },
  });

  const prebuiltCli = process.env.RSALE_CLI_BIN || process.env.RUSTSALE_CLI_BIN;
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

describe("RS #571 Wave 3: rsale-cli email group & SMTP/IMAP flags", () => {
  test("email --help and top-level --help include email & smtp within size limits", async () => {
    const top = await runCli(["--help"]);
    expect(top.code).toBe(0);
    expect(top.out.trimEnd().split("\n").length).toBeLessThanOrEqual(26);
    expect(Buffer.byteLength(top.out)).toBeLessThanOrEqual(2200);
    expect(top.out).toContain("email");
    expect(top.out).toContain("smtp");

    const eh = await runCli(["email", "--help"]);
    expect(eh.code).toBe(0);
    expect(eh.out.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
    expect(eh.out).toContain("RSALE_EMAIL_PASSWORD");
    expect(eh.out).toContain("--password-stdin");
  });

  test("email list / delete / sync send expected email.* ops", async () => {
    let r = await runCli(["email", "list", "--limit", "15", "--offset", "5"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({ target: "engine", op: "email.list", args: { limit: 15, offset: 5 } });

    r = await runCli(["email", "delete", "--id", "11"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({ target: "engine", op: "email.delete", args: { id: 11 } });

    r = await runCli(["email", "sync", "--id", "11"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({ target: "engine", op: "email.syncNow", args: { channelAccountId: 11 } });
  });

  test("email create supports full SMTP + IMAP flags & aliases", async () => {
    const r = await runCli(
      [
        "email",
        "create",
        "--name", "Sales Mail",
        "--label", "Sales VN",
        "--color", "blue",
        "--auth-type", "app_password",
        "--from-email", "sales@acme.test",
        "--from-name", "Acme Sales",
        "--smtp-host", "smtp.gmail.com",
        "--smtp-port", "587",
        "--smtp-username", "sales@acme.test",
        "--smtp-security", "starttls",
        "--imap-enabled", "true",
        "--imap-host", "imap.gmail.com",
        "--imap-port", "993",
        "--imap-security", "tls",
        "--imap-username", "sales@acme.test",
        "--sync-folders", "INBOX, Sent, Important",
        "--signature", "Best regards,\nAcme",
      ],
      { env: { RSALE_EMAIL_PASSWORD: "super-secret-app-pw" } },
    );
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("super-secret-app-pw");
    expect(r.err).not.toContain("super-secret-app-pw");
    expect(last).toEqual({
      target: "engine",
      op: "email.save",
      args: {
        name: "Sales Mail",
        label: "Sales VN",
        colorTag: "blue",
        authType: "app_password",
        fromEmail: "sales@acme.test",
        fromName: "Acme Sales",
        smtpHost: "smtp.gmail.com",
        smtpPort: 587,
        smtpUsername: "sales@acme.test",
        smtpSecurity: "starttls",
        imapEnabled: true,
        imapHost: "imap.gmail.com",
        imapPort: 993,
        imapSecurity: "tls",
        imapUsername: "sales@acme.test",
        syncFolders: ["INBOX", "Sent", "Important"],
        signatureText: "Best regards,\nAcme",
        password: "super-secret-app-pw",
      },
    });
  });

  test("email update requires --id and supports partial update + standard --host/--port/--username/--security flags", async () => {
    last = null;
    const missId = await runCli(["email", "update", "--label", "New Label"]);
    expect(missId.code).toBe(2);
    expect(last).toBeNull();

    const r = await runCli([
      "email",
      "update",
      "--id", "11",
      "--label", "Updated Sales",
      "--host", "mail.acme.test",
      "--port", "465",
      "--username", "sales",
      "--security", "tls",
      "--imap-enabled", "false",
      "--auth-type", "oauth2_google",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "email.save",
      args: {
        id: 11,
        label: "Updated Sales",
        authType: "oauth2_google",
        smtpHost: "mail.acme.test",
        smtpPort: 465,
        smtpUsername: "sales",
        smtpSecurity: "tls",
        imapEnabled: false,
      },
    });
  });

  test("email test supports --id or full SMTP/IMAP flags with --password-stdin", async () => {
    const r = await runCli(
      [
        "email",
        "test",
        "--from-email", "sales@acme.test",
        "--host", "smtp.acme.test",
        "--port", "587",
        "--imap-enabled", "true",
        "--imap-host", "imap.acme.test",
        "--imap-port", "993",
        "--password-stdin",
      ],
      { stdinText: "stdin-secret-pw\r\n" },
    );
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("stdin-secret-pw");
    expect(r.err).not.toContain("stdin-secret-pw");
    expect(last.op).toBe("email.testConnection");
    expect(last.args.password).toBe("stdin-secret-pw");
    expect(last.args.imapHost).toBe("imap.acme.test");
  });

  test("password security: email STRICTLY rejects --password on argv (0 RPC sent, 0 secret leak)", async () => {
    const secret = "LEAK_CANARY_999";
    for (const argv of [
      ["email", "create", "--from-email", "a@b.c", "--host", "h", "--password", secret],
      ["email", "create", "--from-email", "a@b.c", "--host", "h", `--password=${secret}`],
      ["email", "update", "--id", "1", "--password", secret],
      ["email", "test", "--id", "1", "--password", secret],
      ["email", "list", "--password", secret],
    ]) {
      last = null;
      const r = await runCli(argv);
      expect(r.code).toBe(2);
      expect(last).toBeNull();
      expect(r.out).not.toContain(secret);
      expect(r.err).not.toContain(secret);
      const parsed = JSON.parse(r.err);
      expect(parsed.error.code).toBe("USAGE_ERROR");
      expect(parsed.error.message).toContain("RSALE_EMAIL_PASSWORD");
      expect(parsed.error.message).toContain("--password-stdin");
    }
  });

  test("password precedence: RSALE_EMAIL_PASSWORD > RSALE_SMTP_PASSWORD > RUSTSALE_EMAIL_PASSWORD; piped stdin & empty --password-stdin guard", async () => {
    const base = ["email", "create", "--from-email", "a@b.c", "--host", "h"];

    // 1. RSALE_EMAIL_PASSWORD wins over fallbacks
    let r = await runCli(base, {
      env: {
        RSALE_EMAIL_PASSWORD: "p-primary",
        RSALE_SMTP_PASSWORD: "p-smtp",
        RUSTSALE_EMAIL_PASSWORD: "p-legacy",
      },
    });
    expect(r.code).toBe(0);
    expect(last.args.password).toBe("p-primary");

    // 2. Fallback to RSALE_SMTP_PASSWORD
    r = await runCli(base, {
      env: {
        RSALE_SMTP_PASSWORD: "p-smtp",
        RUSTSALE_EMAIL_PASSWORD: "p-legacy",
      },
    });
    expect(r.code).toBe(0);
    expect(last.args.password).toBe("p-smtp");

    // 3. Fallback to RUSTSALE_EMAIL_PASSWORD
    r = await runCli(base, { env: { RUSTSALE_EMAIL_PASSWORD: "p-legacy" } });
    expect(r.code).toBe(0);
    expect(last.args.password).toBe("p-legacy");

    // 4. Non-TTY piped stdin without --password-stdin works
    r = await runCli(base, { stdinText: "piped-secret-42\n" });
    expect(r.code).toBe(0);
    expect(last.args.password).toBe("piped-secret-42");
    expect(r.out + r.err).not.toContain("piped-secret-42");

    // 5. Explicit --password-stdin with empty stdin fails with exit 2
    last = null;
    r = await runCli([...base, "--password-stdin"], { stdinText: "\n" });
    expect(r.code).toBe(2);
    expect(last).toBeNull();
  });

  test("validation rejects invalid --auth-type and malformed --sync-folders CSV", async () => {
    last = null;
    let r = await runCli(["email", "create", "--from-email", "a@b.c", "--host", "h", "--auth-type", "plain"]);
    expect(r.code).toBe(2);
    expect(last).toBeNull();

    r = await runCli(["email", "create", "--from-email", "a@b.c", "--host", "h", "--sync-folders", "INBOX,,Sent"]);
    expect(r.code).toBe(2);
    expect(last).toBeNull();
  });

  test("smtp backward-compatible alias supports RSALE_EMAIL_PASSWORD, --password-stdin, and smtp update", async () => {
    let r = await runCli(
      ["smtp", "create", "--name", "Legacy", "--host", "h", "--port", "587", "--from-email", "a@b.c"],
      { env: { RSALE_EMAIL_PASSWORD: "smtp-env-pw" } },
    );
    expect(r.code).toBe(0);
    expect(last.op).toBe("templates.saveSmtpServer");
    expect(last.args.password).toBe("smtp-env-pw");

    r = await runCli(
      ["smtp", "create", "--name", "Legacy2", "--host", "h", "--port", "587", "--from-email", "a@b.c", "--password-stdin"],
      { stdinText: "smtp-stdin-pw\n" },
    );
    expect(r.code).toBe(0);
    expect(last.args.password).toBe("smtp-stdin-pw");

    r = await runCli(["smtp", "update", "--id", "11", "--imap-enabled", "true", "--imap-host", "imap.h"]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "email.save",
      args: { id: 11, imapEnabled: true, imapHost: "imap.h" },
    });
  });
});

describe("RS #571 Wave 3: rsale-cli chat start / chat send for Email", () => {
  test("chat start supports --channel email --target <email> --subject <str> --cc <csv> --text <msg> --name <str> --channel-account-id <N>", async () => {
    const r = await runCli([
      "chat",
      "start",
      "--channel", "email",
      "--target", "client@corp.test",
      "--subject", "Báo giá Q4",
      "--cc", "boss@acme.test, ops@acme.test",
      "--text", "Chào anh, gửi anh báo giá.",
      "--name", "Anh Minh",
      "--channel-account-id", "11",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "engine",
      op: "conversationNetwork.startDirect",
      args: {
        displayName: "Anh Minh",
        phoneOrExternalId: "client@corp.test",
        initialMessage: "Chào anh, gửi anh báo giá.",
        channelAccountId: 11,
        channel: "email",
        subject: "Báo giá Q4",
        cc: ["boss@acme.test", "ops@acme.test"],
      },
    });
  });

  test("chat send supports --conversation-id alias, --subject, --cc, and --reply-to", async () => {
    const r = await runCli([
      "chat",
      "send",
      "--conversation-id", "501",
      "--text", "Cảm ơn anh đã phản hồi.",
      "--subject", "Re: Báo giá Q4",
      "--cc", "finance@acme.test",
      "--reply-to", "901",
    ]);
    expect(r.code).toBe(0);
    expect(last).toEqual({
      target: "daemon",
      op: "daemon.sendMessage",
      args: {
        id: 501,
        text: "Cảm ơn anh đã phản hồi.",
        replyTo: 901,
        subject: "Re: Báo giá Q4",
        cc: ["finance@acme.test"],
      },
    });
  });

  test("chat send / chat start reject malformed --cc CSV with exit 2", async () => {
    last = null;
    const r = await runCli(["chat", "send", "--conversation-id", "501", "--text", "hi", "--cc", "a@b.c,,d@e.f"]);
    expect(r.code).toBe(2);
    expect(last).toBeNull();
  });
});
