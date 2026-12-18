// RS #457 (Wave 2): real-binary tests of the pure-Rul `rsale-cli` (7 new command groups, --fields/--compact/--csv/--limit,
// leads import/export, RSALE_* env with RUSTSALE_* fallback). 0 Rust. Builds the CLI exactly like scripts/v4/build-rul-cli.sh
// and talks to an in-process echo daemon on an ephemeral loopback port; data dirs are mktemp dirs, never the live DB.
//   Run: bun test rul-core/cli/rsale_cli_wave2.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const RUL = process.env.RUL_BIN ?? join(homedir(), ".cargo/bin/rul");
const STDLIB = process.env.RUL_STDLIB_DIR ?? [join(homedir(), "Project/rul/stdlib"), join(ROOT, "../rul/stdlib")].find((d) => existsSync(join(d, "sqlite_stmt.rul"))) ?? "";
const TMP = mkdtempSync(join(tmpdir(), "rs457-cli-"));
const OUT = join(TMP, "out");
let srv: ReturnType<typeof Bun.serve>;
let canned: unknown = null; // when set, the daemon answers with it instead of echoing the request
let last: any = null;
let failNext = 0; // answer the next N requests with an error envelope
let hits = 0;

async function sh(cmd: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { PATH: process.env.PATH ?? "", HOME: TMP, ...env } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const cli = (args: string[], env: Record<string, string> = {}) =>
  sh([join(OUT, "rsale-cli"), ...args], { RSALE_API_URL: `http://127.0.0.1:${srv.port}`, RSALE_LOCAL_API_TOKEN: "tok", ...env });
const sent = async (args: string[]) => {
  canned = null;
  const r = await cli(args);
  expect(r.code).toBe(0);
  return JSON.parse(r.out).result.echo as { target: string; op: string; args: Record<string, unknown> };
};

beforeAll(async () => {
  srv = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(r) {
      if (new URL(r.url).pathname === "/healthz") return Response.json({ ok: true });
      if (r.headers.get("authorization") !== "Bearer tok") return Response.json({ ok: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
      last = JSON.parse(await r.text());
      hits++;
      if (failNext > 0) { failNext--; return Response.json({ ok: false, error: { code: "RPC_ERROR", message: "boom" } }); }
      return canned !== null ? Response.json(canned) : Response.json({ ok: true, result: { echo: last } });
    },
  });
  const m = (f: string) => join(ROOT, "rul-core/cli", f);
  const mods = ["util/backup_restore.rul"].map((f) => join(ROOT, "rul-core", f)).concat(
    ["cli_http", "sha256_hex", "qr_ascii", "cli_token", "cli_backup", "cli_filter", "cli_leads", "cli_commands", "cli_help", "cli_main"].map((f) => m(`${f}.rul`)));
  mkdirSync(OUT, { recursive: true });
  const l = await sh([RUL, "link", "-O", join(STDLIB, "sqlite_stmt.rul"), ...mods, "-o", join(OUT, "cli.rl")]);
  if (l.code !== 0) throw new Error(`link failed: ${l.err || l.out}`);
  const b = await sh([RUL, "build", "-O", join(OUT, "cli.rl"), "-o", join(OUT, "rsale-cli")]);
  if (b.code !== 0) throw new Error(`build failed: ${b.err || b.out}`);
}, 120000);
afterAll(() => { srv?.stop(true); rmSync(TMP, { recursive: true, force: true }); });

describe("rsale-cli: 7 new groups map to the right daemon ops", () => {
  const cases: [string[], string, string, Record<string, unknown>][] = [
    [["chat", "send-file", "--id", "5", "--path", "/tmp/a.png", "--caption", "hi"], "daemon", "daemon.sendImage", { id: 5, paths: ["/tmp/a.png"], caption: "hi" }],
    [["chat", "download-attachment", "--id", "9"], "engine", "conversationNetwork.downloadAttachment", { attachmentId: 9 }],
    [["chat", "react", "--message-id", "7", "--conversation-id", "3", "--reaction", "like", "--active", "false"], "engine", "conversationNetwork.setReaction", { messageId: 7, conversationId: 3, reaction: "like", active: false }],
    [["chat", "pin", "--conversation-id", "3", "--message-id", "7"], "worker", "conversationActions.pinMessage", { conversationId: 3, messageId: 7, pinnedBy: "cli" }],
    [["chat", "unpin", "--conversation-id", "3", "--message-id", "7"], "worker", "conversationActions.unpinMessage", { conversationId: 3, messageId: 7 }],
    [["chat", "recall", "--message-id", "7"], "engine", "conversationNetwork.recallMessage", { messageId: 7 }],
    [["chat", "delete", "--id", "4"], "worker", "conversationActions.deleteConversation", { conversationId: 4 }],
    [["chat", "forward", "--op-id", "k1", "--message-id", "7", "--to", "3,4"], "engine", "conversationNetwork.forwardMessage", { clientOperationId: "k1", sourceMessageId: 7, targetConversationIds: [3, 4] }],
    [["chat", "search", "--search", "abc"], "worker", "leads.page", { query: { search: "abc" }, limit: 20 }],
    [["chat", "start", "--name", "N", "--phone", "0900", "--text", "yo", "--channel-account-id", "2"], "engine", "conversationNetwork.startDirect", { displayName: "N", phoneOrExternalId: "0900", initialMessage: "yo", channelAccountId: 2 }],
    [["chat", "group-members", "--id", "6"], "worker", "conversationNetwork.groupMembers", { conversationId: 6 }],
    [["chat", "group-scan", "--id", "6"], "engine", "conversationNetwork.deepScanGroupMembers", { conversationId: 6 }],
    [["chat", "zalo-add-friend", "--uid", "U1", "--message", "hello"], "engine", "conversationNetwork.sendZaloFriendRequest", { targetUid: "U1", message: "hello" }],
    [["chat", "mute", "--id", "4", "--muted", "true"], "worker", "conversationActions.setConversationMuted", { conversationId: 4, muted: true }],
    [["chat", "unread", "--id", "4"], "worker", "conversations.markUnread", { conversationId: 4 }],
    [["facebook", "accounts"], "worker", "facebook.accounts", { limit: 20 }],
    [["facebook", "pages", "--token", "tk"], "engine", "facebook.discoverPages", { token: "tk" }],
    [["facebook", "posts", "--page-id", "P"], "worker", "facebook.scheduledPosts", { page_id: "P", limit: 20 }],
    [["facebook", "comments", "--page-id", "P", "--limit", "5"], "worker", "facebook.commentLogs", { page_id: "P", limit: 5 }],
    [["smtp", "list"], "worker", "templates.smtpAccounts", { limit: 20 }],
    [["smtp", "create", "--name", "n", "--host", "h", "--port", "587", "--username", "u", "--password", "p", "--from-email", "a@b.c"], "worker", "templates.saveSmtpServer", { name: "n", host: "h", port: 587, from_email: "a@b.c", username: "u", password: "p" }],
    [["smtp", "test", "--host", "h", "--port", "587"], "engine", "templates.testSmtpConnection", { host: "h", port: 587 }],
    [["smtp", "delete", "--id", "3"], "worker", "templates.deleteSmtpServer", { id: 3 }],
    [["outreach", "history"], "worker", "leadsMore.recentActivities", { limit: 20 }],
    [["dashboard", "summary"], "worker", "dashboard.summary", {}],
    [["dashboard", "summary", "--since", "30"], "worker", "dashboard.summary", { since: "30" }],
    [["templates", "folders"], "worker", "templates.folders", { limit: 20 }],
    [["templates", "quick-update", "--shortcut", "/s", "--id", "2", "--content", "c"], "worker", "conversationActions.updateQuickTemplate", { shortcut: "/s", id: 2, bodyText: "c", title: "/s" }],
    [["templates", "quick-delete", "--id", "2"], "worker", "conversationActions.deleteQuickTemplate", { id: 2 }],
    [["auth", "disconnect-zalo", "--imei", "I"], "engine", "zalo.deleteSession", { imei: "I" }],
    [["settings", "get-language"], "worker", "settings.language", {}],
    [["settings", "get-currency"], "worker", "settings.currency", {}],
    [["settings", "get-notifications"], "worker", "settings.notifications", {}],
    [["settings", "get-tray"], "worker", "settings.tray", {}],
    [["settings", "set-language", "--language", "vi"], "worker", "settings.setLanguage", { language: "vi" }],
    [["settings", "set-currency", "--currency", "VND", "--rate", "1"], "worker", "settings.updateCurrency", { base_currency: "VND", exchange_rate: 1 }],
    [["settings", "set-notifications", "--enabled", "true"], "worker", "settings.updateNotifications", { enabled: true }],
    [["settings", "set-tray", "--enabled", "true"], "worker", "settings.setCloseToTray", { enabled: true }],
    [["license", "status"], "engine", "license.status", {}],
  ];
  for (const [args, target, op, a] of cases) {
    test(args.join(" "), async () => {
      const s = await sent(args);
      expect(s.target).toBe(target);
      expect(s.op).toBe(op);
      expect(s.args).toEqual(a);
    });
  }
  test("missing required flag -> exit 2, nothing sent", async () => {
    last = null;
    const r = await cli(["chat", "react", "--message-id", "7"]);
    expect(r.code).toBe(2);
    expect(last).toBeNull();
  });
});

describe("rsale-cli: --limit default 20 (overridable), --fields, --compact", () => {
  test("default limit 20, explicit limit wins", async () => {
    expect((await sent(["inbox"])).args).toEqual({ limit: 20 });
    expect((await sent(["inbox", "--limit", "7"])).args).toEqual({ limit: 7 });
    expect((await sent(["leads", "list"])).args).toEqual({ limit: 20, query: {} });
  });
  test("--compact drops null/empty members and whitespace", async () => {
    canned = { ok: true, result: { items: [{ id: 1, name: "A", note: null, tags: [], x: "" }] } };
    const r = await cli(["leads", "list", "--compact"]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('{"ok":true,"result":{"items":[{"id":1,"name":"A"}]}}');
  });
  test("--fields keeps only the listed keys of each record", async () => {
    canned = { ok: true, result: { items: [{ id: 1, name: "A", phone: "1", extra: { a: 1 } }, { id: 2, name: "B", phone: "2" }] } };
    const r = await cli(["leads", "list", "--fields", "id,name"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).result.items).toEqual([{ id: 1, name: "A" }, { id: 2, name: "B" }]);
  });
  test("an error envelope passes through untouched (exit 1)", async () => {
    canned = { ok: false, error: { code: "X", message: "boom" } };
    const r = await cli(["leads", "list", "--compact", "--fields", "id"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error.code).toBe("X");
  });
});

describe("rsale-cli: leads export (CSV) and leads import", () => {
  test("export writes RFC 4180 CSV with quoting, null->empty and a CSV-injection guard", async () => {
    canned = { ok: true, result: { items: [{ id: 1, name: 'A "q", x', note: null, tags: ["a"] }, { id: 2, name: "=cmd()", note: "l1\nl2", tags: [] }] } };
    const r = await cli(["leads", "export"]);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toBe('"id","name","note","tags"');
    expect(lines[1]).toBe('1,"A ""q"", x",,"[""a""]"');
    expect(r.out).toContain("'=cmd()");
    expect(r.out.endsWith("\n") && !r.out.endsWith("\n\n")).toBe(true);
  });
  test("export forwards --search and a default limit of 200", async () => {
    canned = null;
    await cli(["leads", "export", "--search", "zz"]);
    expect(last.op).toBe("leads.page");
    expect(last.args).toEqual({ query: { search: "zz" }, limit: 200 });
  });
  test("import stages the file in <data>/import-spool, sends importLeads.execute and removes the spool copy", async () => {
    const data = mkdtempSync(join(TMP, "data-"));
    const f = join(TMP, "in.csv");
    writeFileSync(f, "name,phone\nAnn,0900\n");
    canned = null;
    const r = await cli(["leads", "import", "--file", f, "--phone-col", "1", "--status", "new"], { RSALE_DATA_DIR: data });
    expect(r.code).toBe(0);
    expect(last.target).toBe("engine");
    expect(last.op).toBe("importLeads.execute");
    expect(last.args.file_path).toBe(join(data, "import-spool", "cli-import.csv"));
    expect(last.args.has_header).toBe(true);
    expect(last.args.default_status).toBe("new");
    expect(last.args.mapping).toEqual({ name_col: 0, phone_col: 1 });
    expect(readdirSync(join(data, "import-spool"))).toEqual([]);
    expect(statSync(data).mode & 0o777).toBe(0o700);
  });
  test("import honours the global --data-dir flag (before RSALE_DATA_DIR)", async () => {
    const data = mkdtempSync(join(TMP, "data-"));
    const other = mkdtempSync(join(TMP, "data-"));
    const f = join(TMP, "in.csv");
    writeFileSync(f, "name\nAnn\n");
    canned = null;
    const r = await cli(["--data-dir", data, "leads", "import", "--file", f], { RSALE_DATA_DIR: other });
    expect(r.code).toBe(0);
    expect(last.args.file_path).toBe(join(data, "import-spool", "cli-import.csv"));
    expect(existsSync(join(other, "import-spool"))).toBe(false);
  });
  test("import restages and retries once when the first call fails (util worker boot sweep), exit 1 if it fails twice", async () => {
    const data = mkdtempSync(join(TMP, "data-"));
    const f = join(TMP, "in.csv");
    writeFileSync(f, "name\nAnn\n");
    canned = null; hits = 0; failNext = 1;
    let r = await cli(["leads", "import", "--file", f], { RSALE_DATA_DIR: data });
    expect(r.code).toBe(0);
    expect(hits).toBe(2);
    expect(readdirSync(join(data, "import-spool"))).toEqual([]);
    hits = 0; failNext = 2;
    r = await cli(["leads", "import", "--file", f], { RSALE_DATA_DIR: data });
    expect(r.code).toBe(1);
    expect(hits).toBe(2);
    expect(JSON.parse(r.out).ok).toBe(false);
    failNext = 0;
  });
  test("import rejects bad extension, missing file, unsafe values and missing --file (exit 2, nothing sent)", async () => {
    const data = mkdtempSync(join(TMP, "data-"));
    last = null;
    for (const args of [["leads", "import"], ["leads", "import", "--file", "/etc/passwd"], ["leads", "import", "--file", join(TMP, "nope.csv")],
      ["leads", "import", "--file", join(TMP, "in.csv"), "--status", 'a"b'], ["leads", "import", "--file", join(TMP, "in.csv"), "--phone-col", "x"]]) {
      const r = await cli(args, { RSALE_DATA_DIR: data });
      expect(r.code).toBe(2);
    }
    expect(last).toBeNull();
  });
});

describe("rsale-cli: env RSALE_* with RUSTSALE_* fallback, help size, naming", () => {
  test("legacy RUSTSALE_API_URL / RUSTSALE_LOCAL_API_TOKEN still work", async () => {
    canned = null;
    const r = await sh([join(OUT, "rsale-cli"), "license", "status"], { RUSTSALE_API_URL: `http://127.0.0.1:${srv.port}`, RUSTSALE_LOCAL_API_TOKEN: "tok" });
    expect(r.code).toBe(0);
    expect(last.op).toBe("license.status");
  });
  test("RSALE_* takes precedence over RUSTSALE_*", async () => {
    const r = await sh([join(OUT, "rsale-cli"), "license", "status"], { RSALE_API_URL: `http://127.0.0.1:${srv.port}`, RSALE_LOCAL_API_TOKEN: "tok", RUSTSALE_API_URL: "http://127.0.0.1:1", RUSTSALE_LOCAL_API_TOKEN: "bad" });
    expect(r.code).toBe(0);
  });
  test("--help is small, grouped and uses the rsale-cli name", async () => {
    const r = await cli(["--help"]);
    expect(r.code).toBe(0);
    expect(Buffer.byteLength(r.out)).toBeLessThanOrEqual(2200);
    expect(r.out).toContain("Usage: rsale-cli");
    expect(r.out).not.toContain("rustsale ");
    for (const g of ["facebook", "smtp", "dashboard", "settings", "license", "leads"]) expect(r.out).toContain(g);
  });
  test("compat names: rsale + rustsale-cli symlinks are produced by the build script", () => {
    const sh2 = Bun.spawnSync(["bash", join(ROOT, "scripts/v4/build-rul-cli.sh"), join(TMP, "b2")], { stdout: "pipe", stderr: "pipe" });
    expect(sh2.exitCode).toBe(0);
    expect(existsSync(join(TMP, "b2/rsale"))).toBe(true);
    expect(existsSync(join(TMP, "b2/rustsale-cli"))).toBe(true);
  }, 120000);
});
