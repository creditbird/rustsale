// RS-V4 #347: tests of the pure-Rul rustsale-cli (cli_main + cli_http + sha256_hex + qr_ascii + cli_token) — 0 Rust.
// Needs the `rul` CLI (RUL_BIN, default ~/.cargo/bin/rul). Everything runs in /tmp/rsv4-p3-ishar-*-<pid>, on ephemeral
// loopback ports; nothing touches a real data dir or port 8787.   Run: bun test rul-core/cli/rsale_cli.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const RUL = process.env.RUL_BIN ?? join(homedir(), ".cargo/bin/rul");
const TMP = `/tmp/rsv4-p3-ishar-test-${process.pid}`;
const BIN = join(TMP, "rsale-cli");

function sh(cmd: string[], opts: { stdin?: string | Uint8Array; env?: Record<string, string>; cwd?: string } = {}) {
  const p = Bun.spawnSync(cmd, { cwd: opts.cwd, stdin: typeof opts.stdin === "string" ? Buffer.from(opts.stdin) : opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: TMP, ...opts.env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), raw: p.stdout };
}
const STDLIB = process.env.RUL_STDLIB_DIR ?? [join(homedir(), "Project/rul/stdlib"), join(ROOT, "../rul/stdlib"), join(ROOT, "../../rul/stdlib")].find((d) => existsSync(join(d, "sqlite_stmt.rul"))) ?? "";
function build(out: string, mods: string[], opt = false) {
  const rl = `${out}.rl`;
  const l = sh([RUL, "link", ...(opt ? ["-O"] : []), ...mods.map((m) => (m.startsWith("/") ? m : join(HERE, m))), "-o", rl]);
  if (l.code !== 0) throw new Error(`link failed: ${l.err || l.out}`);
  const b = sh([RUL, "build", rl, "-o", out]);
  if (b.code !== 0) throw new Error(`build failed: ${b.err || b.out}`);
}
function run(args: string[], env: Record<string, string> = {}, stdin?: string, cwd?: string) { return sh([BIN, ...args], { env, stdin, cwd }); }
async function runAsync(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const p = Bun.spawn([BIN, ...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: TMP, ...env },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const j = (s: string) => JSON.parse(s.trim());

// ---- mock rsale-daemon (contract: GET /healthz; POST /v1/rpc with Bearer)
type Mock = { port: number; stop: () => void; calls: any[]; started: Record<string, number> };
function mockDaemon(token: string, qrAfterStartMs = 600): Mock {
  const calls: any[] = []; const started: Record<string, number> = {}; let aid = "x";
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 30,
    async fetch(r) {
      const u = new URL(r.url);
      if (u.pathname === "/healthz") return Response.json({ ok: true, status: "healthy", worker: true, engine: true, version: "0.1.0" });
      if (r.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ ok: false, error: { code: "UNAUTHORIZED", message: "invalid or missing bearer token" } }, { status: 401 });
      const b = JSON.parse(await r.text()); calls.push(b);
      if (b.op === "daemon.status") return Response.json({ ok: true, result: { worker_alive: true, engine_alive: true, uptime_sec: 12, accounts: { zalo: [], whatsapp: [], facebook: [] } } });
      if (b.op === "daemon.events") {
        const ev: any[] = []; const now = Date.now();
        const z = started["zalo.startQrLogin"], w = started["conversationNetwork.startWhatsappQr"], tg = started["conversationNetwork.startTelegramQr"];
        if (z && now - z >= qrAfterStartMs && String(b.args.prefix).startsWith("zalo")) ev.push({ seq: 6, event: "zalo-qr-code", data: { qr_raw: "ABC123xyz", qr_path: "/tmp/zalo-qr.png", image_base64: "AAAA" } });
        if (w && now - w >= qrAfterStartMs && String(b.args.prefix).startsWith("whatsapp")) ev.push({ seq: 7, event: "whatsapp-qr-code", data: { qrRaw: "2@abcDEF,ghi/JKL+mno==,pqr=", attemptId: aid } });
        if (tg && now - tg >= qrAfterStartMs && String(b.args.prefix).startsWith("telegram")) ev.push({ seq: 8, event: "telegram-qr-code", data: { url: "tg://login?token=TG_TOKEN_123" } });
        const fresh = ev.filter((e) => e.seq > (b.args.since_seq ?? 0));
        return Response.json({ ok: true, result: { events: fresh, latest_seq: 5 + fresh.length } });
      }
      if (b.op === "zalo.startQrLogin" || b.op === "conversationNetwork.startWhatsappQr" || b.op === "conversationNetwork.startTelegramQr") {
        started[b.op] = Date.now(); if (b.args?.attempt_id) aid = b.args.attempt_id; if (b.args?.attemptId) aid = b.args.attemptId;
        await Bun.sleep(4000); // long-running login op: the CLI must not wait for it
        return Response.json({ ok: true, result: { login: "pending" } });
      }
      if (b.op === "conversationNetwork.startTelegramPhone") {
        return Response.json({ ok: true, result: { codeType: "app", phone: b.args?.phone } });
      }
      if (b.op === "conversationNetwork.submitTelegramCode") {
        return Response.json({ ok: true, result: { verified: true, attemptId: b.args?.attemptId } });
      }
      if (b.op === "conversationNetwork.submitTelegramPassword") {
        // Real daemon never echoes the password back in the response
        return Response.json({ ok: true, result: { authenticated: true, attemptId: b.args?.attemptId } });
      }
      return Response.json({ ok: true, result: { echo: b } });
    },
  });
  return { port: server.port, stop: () => server.stop(true), calls, started };
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true, mode: 0o700 });
  build(BIN, ["../vendor/stdlib/sqlite_stmt.rul", "../util/backup_restore.rul", "cli_http.rul", "sha256_hex.rul", "qr_ascii.rul", "cli_token.rul", "cli_backup.rul", "cli_filter.rul", "cli_leads.rul", "cli_commands.rul", "cli_agent.rul", "cli_help.rul", "cli_main.rul"], true);
  build(join(TMP, "sha_main"), ["sha256_hex.rul", "test/sha_main.rul"]);
  build(join(TMP, "qr_main"), ["qr_ascii.rul", "test/qr_main.rul"]);
});
afterAll(() => { rmSync(TMP, { recursive: true, force: true }); });

describe("sha256_hex (NIST vectors)", () => {
  const sha = (m: string | Uint8Array) => sh([join(TMP, "sha_main")], { stdin: m }).out.slice(0, 64);
  test("empty / abc / 448-bit / million-ish / random sizes", () => {
    expect(sha("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    for (const n of [55, 56, 63, 64, 65, 119, 120, 1000, 30000]) {
      const buf = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 255);
      expect(sha(buf)).toBe(createHash("sha256").update(buf).digest("hex"));
    }
  });
  test("32 random bytes differ between runs", () => {
    const a = sh([join(TMP, "sha_main"), "r"]).out.slice(0, 64), b = sh([join(TMP, "sha_main"), "r"]).out.slice(0, 64);
    expect(a).toMatch(/^[0-9a-f]{64}$/); expect(a).not.toBe(b);
  });
});

describe("qr_ascii", () => {
  const matrix = (t: string) => { const o = sh([join(TMP, "qr_main")], { stdin: t }).out.trim(); return { side: Math.round(Math.sqrt(o.length)), bits: o }; };
  test("version/size and finder patterns", () => {
    const { side, bits } = matrix("hello");
    expect(side).toBe(21);
    const at = (x: number, y: number) => bits[y * side + x];
    for (const [ox, oy] of [[0, 0], [side - 7, 0], [0, side - 7]]) {
      for (let i = 0; i < 7; i++) { expect(at(ox + i, oy)).toBe("1"); expect(at(ox + i, oy + 6)).toBe("1"); expect(at(ox, oy + i)).toBe("1"); expect(at(ox + 6, oy + i)).toBe("1"); }
      expect(at(ox + 3, oy + 3)).toBe("1"); expect(at(ox + 1, oy + 1)).toBe("0");
    }
    expect(matrix("x".repeat(271)).side).toBe(57);
    expect(sh([join(TMP, "qr_main")], { stdin: "x".repeat(272) }).code).toBe(4);
  });
  test("decodes with zbar for versions 1..10", () => {
    if (!Bun.which("zbarimg")) return;
    for (const n of [1, 17, 18, 53, 54, 106, 134, 192, 231, 271]) {
      const text = Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join("");
      const { side, bits } = matrix(text);
      const q = 4, s = 8, W = (side + 2 * q) * s; const rows: string[] = [];
      for (let y = 0; y < W; y++) { let r = ""; for (let x = 0; x < W; x++) { const mx = Math.floor(x / s) - q, my = Math.floor(y / s) - q; r += mx >= 0 && my >= 0 && mx < side && my < side && bits[my * side + mx] === "1" ? "1 " : "0 "; } rows.push(r); }
      const f = join(TMP, `qr-${n}.pbm`); writeFileSync(f, `P1\n${W} ${W}\n${rows.join("\n")}\n`);
      const z = sh(["zbarimg", "--quiet", "--raw", f]);
      expect(z.out.replace(/\n$/, "")).toBe(text);
    }
  });
});

describe("rustsale-cli: help / usage", () => {
  test("tiered help sizes and exit codes", () => {
    const top = run(["--help"]); expect(top.code).toBe(0);
    expect(top.out.trimEnd().split("\n").length).toBeLessThanOrEqual(26);
    expect(Buffer.byteLength(top.out)).toBeLessThanOrEqual(2200);
    for (const g of ["serve", "status", "token", "auth", "accounts", "inbox", "chat", "leads", "categories", "contacts", "deals", "campaigns", "templates", "outreach", "maps", "ai", "backup", "restore", "facebook", "smtp", "email", "dashboard", "settings", "license"]) {
      const h = run([g, "--help"]); expect(h.code).toBe(0);
      expect(h.out.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
    }
    expect(run([]).code).toBe(0);
    const bad = run(["nope"]); expect(bad.code).toBe(2); expect(j(bad.out).error.code).toBe("USAGE_ERROR");
  });
});

describe("rustsale-cli: token create|list|revoke", () => {
  const dir = () => join(TMP, `data-${Math.random().toString(36).slice(2)}`);
  test("lifecycle, 0600 file, sha256 of the raw token, atomic (no .tmp left)", () => {
    const d = dir();
    const c = run(["token", "create", "--name", "openmausbot", "--scopes", "inbox,timeline,read", "--data-dir", d]);
    expect(c.code).toBe(0);
    const created = j(c.out);
    expect(created.ok).toBe(true); expect(created.token).toMatch(/^rs_[0-9a-f]{64}$/); expect(created.scopes).toEqual(["inbox", "timeline", "read"]);
    expect(created.sha256).toBe(createHash("sha256").update(created.token).digest("hex"));
    const f = join(d, "local-api-clients.json");
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readdirSync(d)).toEqual(["local-api-clients.json"]);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual([{ name: "openmausbot", sha256: created.sha256, scopes: ["inbox", "timeline", "read"], disabled: false }]);
    // second client + duplicate name
    const c2 = j(run(["token", "create", "--name", "ci.bot", "--scopes", "send", "--data-dir", d]).out);
    expect(c2.token).not.toBe(created.token);
    const dup = run(["token", "create", "--name", "ci.bot", "--scopes", "send", "--data-dir", d]);
    expect(dup.code).toBe(1); expect(j(dup.out).error.code).toBe("EXISTS");
    // list never prints secrets
    const l = run(["token", "list", "--data-dir", d]); expect(l.code).toBe(0);
    expect(l.out).not.toContain("rs_"); expect(l.out).not.toContain(created.sha256);
    expect(j(l.out).clients).toEqual([{ name: "openmausbot", scopes: ["inbox", "timeline", "read"], disabled: false }, { name: "ci.bot", scopes: ["send"], disabled: false }]);
    // revoke -> disabled:true ; purge removes
    expect(j(run(["token", "revoke", "--name", "ci.bot", "--data-dir", d]).out)).toEqual({ ok: true, name: "ci.bot", action: "disabled" });
    expect(JSON.parse(readFileSync(f, "utf8"))[1].disabled).toBe(true);
    expect(j(run(["token", "revoke", "--name", "openmausbot", "--purge", "--data-dir", d]).out).action).toBe("purged");
    expect(JSON.parse(readFileSync(f, "utf8")).map((e: any) => e.name)).toEqual(["ci.bot"]);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    const nf = run(["token", "revoke", "--name", "ghost", "--data-dir", d]); expect(nf.code).toBe(1); expect(j(nf.out).error.code).toBe("NOT_FOUND");
  });
  test("keeps pretty-printed foreign entries, honours env overrides, validates input", () => {
    const d = dir(); mkdirSync(d, { recursive: true });
    const f = join(d, "custom.json");
    writeFileSync(f, JSON.stringify([{ name: "legacy", sha256: "a".repeat(64), scopes: ["read"], disabled: false }], null, 2));
    const c = run(["token", "create", "--name", "n1", "--scopes", "read"], { RUSTSALE_LOCAL_API_CLIENTS_FILE: f });
    expect(c.code).toBe(0);
    const arr = JSON.parse(readFileSync(f, "utf8")); expect(arr.map((e: any) => e.name)).toEqual(["legacy", "n1"]);
    expect(run(["token", "list"], { RUSTSALE_DATA_DIR: d, RUSTSALE_LOCAL_API_CLIENTS_FILE: f }).code).toBe(0);
    expect(run(["token", "create", "--name", "bad name", "--scopes", "read", "--data-dir", d]).code).toBe(2);
    expect(run(["token", "create", "--name", "ok", "--scopes", "root", "--data-dir", d]).code).toBe(2);
    expect(run(["token", "create", "--name", "ok", "--data-dir", d]).code).toBe(2);
    expect(run(["token", "create", "--name", "ok", "--scopes", "read"], { HOME: "" }).code).toBe(2); // no location at all
    expect(run(["token", "create", "--name", "ok", "--scopes", "read", "--data-dir", ""]).code).toBe(2);
    expect(run(["token", "wat", "--data-dir", d]).code).toBe(2);
    writeFileSync(join(d, "local-api-clients.json"), "{not an array}");
    expect(j(run(["token", "list", "--data-dir", d]).out).error.code).toBe("BAD_REGISTRY");
  });
  test("RS #703: token follows unified 4-step dataDir rule with XDG_DATA_HOME", () => {
    // Clean HOME + XDG_DATA_HOME (neither exists) -> list creates nothing; create uses $HOME/.local/share/rsale
    const h1 = dir(); const x1 = dir();
    mkdirSync(h1, { recursive: true });
    const l1 = run(["token", "list"], { HOME: h1, XDG_DATA_HOME: x1 });
    expect(l1.code).toBe(0);
    expect(j(l1.out).clients).toEqual([]);
    expect(existsSync(join(h1, ".local/share/rsale"))).toBe(false);
    expect(existsSync(x1)).toBe(false);
    const c1 = run(["token", "create", "--name", "t1", "--scopes", "read"], { HOME: h1, XDG_DATA_HOME: x1 });
    expect(c1.code).toBe(0);
    expect(existsSync(join(h1, ".local/share/rsale/local-api-clients.json"))).toBe(true);
    expect(existsSync(join(x1, "rsale"))).toBe(false);

    // Clean HOME + existing $XDG_DATA_HOME/rsale -> uses $XDG_DATA_HOME/rsale
    const h2 = dir(); const x2 = dir();
    mkdirSync(h2, { recursive: true });
    mkdirSync(join(x2, "rsale"), { recursive: true });
    const c2 = run(["token", "create", "--name", "t2", "--scopes", "read"], { HOME: h2, XDG_DATA_HOME: x2 });
    expect(c2.code).toBe(0);
    expect(existsSync(join(x2, "rsale/local-api-clients.json"))).toBe(true);
    expect(existsSync(join(h2, ".local/share/rsale"))).toBe(false);

    // Both $HOME/.local/share/rsale and $XDG_DATA_HOME/rsale exist -> prefers $HOME/.local/share/rsale
    const h3 = dir(); const x3 = dir();
    mkdirSync(join(h3, ".local/share/rsale"), { recursive: true });
    mkdirSync(join(x3, "rsale"), { recursive: true });
    const c3 = run(["token", "create", "--name", "t3", "--scopes", "read"], { HOME: h3, XDG_DATA_HOME: x3 });
    expect(c3.code).toBe(0);
    expect(existsSync(join(h3, ".local/share/rsale/local-api-clients.json"))).toBe(true);
    expect(existsSync(join(x3, "rsale/local-api-clients.json"))).toBe(false);

    // Existing $HOME/.local/share/rustsale-v4 (no rsale) -> reuses rustsale-v4 even if $XDG_DATA_HOME/rsale exists
    const h4 = dir(); const x4 = dir();
    mkdirSync(join(h4, ".local/share/rustsale-v4"), { recursive: true });
    mkdirSync(join(x4, "rsale"), { recursive: true });
    const c4 = run(["token", "create", "--name", "t4", "--scopes", "read"], { HOME: h4, XDG_DATA_HOME: x4 });
    expect(c4.code).toBe(0);
    expect(existsSync(join(h4, ".local/share/rustsale-v4/local-api-clients.json"))).toBe(true);
    expect(existsSync(join(x4, "rsale/local-api-clients.json"))).toBe(false);
  });

  test("RS #703 B1/N2: token rejects invalid --data-dir and RSALE_DATA_DIR with exit 2 before mkdir; ignores relative HOME", () => {
    const cwd = dir();
    const probe = dir();
    const home = dir();
    mkdirSync(cwd, { recursive: true });
    mkdirSync(probe, { recursive: true });
    mkdirSync(home, { recursive: true });

    const badCases: Array<{ extraArgs: string[]; env: Record<string, string> }> = [
      { extraArgs: ["--data-dir", "rel/dir"], env: {} },
      { extraArgs: ["--data-dir", `${probe}/sub/../bad`], env: {} },
      { extraArgs: ["--data-dir", `${probe}/com.rustsale.crm`], env: {} },
      { extraArgs: ["--data-dir", "-1"], env: {} },
      { extraArgs: ["--data-dir", ""], env: {} },
      { extraArgs: [], env: { RSALE_DATA_DIR: "rel/dir" } },
      { extraArgs: [], env: { RUSTSALE_DATA_DIR: "rel/dir" } },
      { extraArgs: [], env: { RSALE_DATA_DIR: `${probe}/com.rustsale.crm` } },
    ];
    for (const c of badCases) {
      const rCreate = run(["token", "create", "--name", "t", "--scopes", "read", ...c.extraArgs], { HOME: home, ...c.env }, undefined, cwd);
      expect(rCreate.code).toBe(2);
      const rList = run(["token", "list", ...c.extraArgs], { HOME: home, ...c.env }, undefined, cwd);
      expect(rList.code).toBe(2);
      expect(readdirSync(cwd)).toEqual([]);
      expect(readdirSync(probe)).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    }

    // com.rustsale.crm.v4 is allowed
    const v4 = join(probe, "com.rustsale.crm.v4");
    const rv4 = run(["token", "create", "--name", "t-v4", "--scopes", "read", "--data-dir", v4], { HOME: home }, undefined, cwd);
    expect(rv4.code).toBe(0);
    expect(existsSync(join(v4, "local-api-clients.json"))).toBe(true);

    // N2: relative HOME is ignored (uses absolute XDG_DATA_HOME/rsale, or exits 2 if XDG_DATA_HOME is unset)
    const xAbs = dir();
    mkdirSync(xAbs, { recursive: true });
    const rRelHomeXdg = run(["token", "create", "--name", "t-relh", "--scopes", "read"], { HOME: "rel/home", XDG_DATA_HOME: xAbs }, undefined, cwd);
    expect(rRelHomeXdg.code).toBe(0);
    expect(existsSync(join(xAbs, "rsale/local-api-clients.json"))).toBe(true);
    expect(readdirSync(cwd)).toEqual([]);
    const rRelHomeOnly = run(["token", "list"], { HOME: "rel/home" }, undefined, cwd);
    expect(rRelHomeOnly.code).toBe(2);
  });
});

describe("rustsale-cli vs mock daemon", () => {
  const tokenFile = join(TMP, "api.token");
  beforeAll(() => { writeFileSync(tokenFile, "rs_testtoken\n"); chmodSync(tokenFile, 0o600); });
  test("status = /healthz + daemon.status; exit codes for auth failures and unreachable daemon", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const url = `http://127.0.0.1:${m.port}`;
      const ok = await Bun.spawn([BIN, "status", "--api-url", url, "--token-file", tokenFile], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      const out = await new Response(ok.stdout).text(); expect(await ok.exited).toBe(0);
      const r = j(out); expect(r.ok).toBe(true); expect(r.health.status).toBe("healthy"); expect(r.daemon.result.uptime_sec).toBe(12);
      expect(m.calls.at(-1)).toEqual({ target: "daemon", op: "daemon.status", args: {} });
      const bad = await Bun.spawn([BIN, "auth", "status", "--api-url", url], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin", RUSTSALE_LOCAL_API_TOKEN: "rs_wrong" } });
      const bo = await new Response(bad.stdout).text(); expect(await bad.exited).toBe(1); expect(j(bo).error.code).toBe("UNAUTHORIZED");
      const none = await Bun.spawn([BIN, "auth", "status", "--api-url", url], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      expect(j(await new Response(none.stdout).text()).error.code).toBe("NO_TOKEN"); expect(await none.exited).toBe(1);
    } finally { m.stop(); }
    const dead = run(["status", "--api-url", "http://127.0.0.1:1", "--token-file", tokenFile]);
    expect(dead.code).toBe(1); expect(j(dead.out).daemon.error.code).toBe("CONNECT_FAILED");
  });
  test("auth zalo-qr: starts login, polls events, renders a QR that decodes", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const p = Bun.spawn([BIN, "auth", "zalo-qr", "--wait-sec", "10", "--api-url", `http://127.0.0.1:${m.port}`, "--token-file", tokenFile], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      const out = await new Response(p.stdout).text(); const t0 = Date.now(); expect(await p.exited).toBe(0);
      const r = j(out);
      expect(r).toMatchObject({ ok: true, channel: "zalo", qr_raw: "ABC123xyz", qr_url: "https://zaloapp.com/qr/l/ABC123xyz", qr_path: "/tmp/zalo-qr.png" });
      expect(r.ascii_qr.split("\n").length).toBeGreaterThan(10); expect(r.ascii_qr).toContain("█");
      expect(m.calls.some((c) => c.op === "zalo.startQrLogin" && c.target === "engine")).toBe(true);
      expect(m.calls.filter((c) => c.op === "daemon.events").every((c) => c.args.prefix === "zalo-qr-")).toBe(true);
      expect(Date.now() - t0).toBeLessThan(3500); // did not wait for the 4 s login op
    } finally { m.stop(); }
  }, 20000);
  test("auth whatsapp-qr with --attempt-id; timeout when no QR event arrives", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const p = Bun.spawn([BIN, "auth", "whatsapp-qr", "--attempt-id", "att-1", "--wait-sec", "10", "--api-url", `http://127.0.0.1:${m.port}`, "--token-file", tokenFile], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      const r = j(await new Response(p.stdout).text()); expect(await p.exited).toBe(0);
      expect(r).toMatchObject({ ok: true, channel: "whatsapp", attempt_id: "att-1", qr_raw: "2@abcDEF,ghi/JKL+mno==,pqr=" });
      expect(r.ascii_qr).toContain("█");
      expect(m.calls.find((c) => c.op === "conversationNetwork.startWhatsappQr").args).toEqual({ attempt_id: "att-1" });
    } finally { m.stop(); }
    const m2 = mockDaemon("rs_testtoken", 60000);
    try {
      const p = Bun.spawn([BIN, "auth", "zalo-qr", "--wait-sec", "2", "--api-url", `http://127.0.0.1:${m2.port}`, "--token-file", tokenFile], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      const r = j(await new Response(p.stdout).text()); expect(await p.exited).toBe(1); expect(r.error.code).toBe("QR_TIMEOUT");
    } finally { m2.stop(); }
    expect(run(["auth", "zalo-qr", "--wait-sec", "0", "--token-file", tokenFile]).code).toBe(2);
  }, 30000);

  test("RS #570: auth telegram-qr auto-generates attemptId, polls telegram- events, renders QR & --ascii", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const p = Bun.spawn([BIN, "auth", "telegram-qr", "--wait-sec", "10", "--ascii", "--api-url", `http://127.0.0.1:${m.port}`, "--token-file", tokenFile], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin" } });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect(await p.exited).toBe(0);
      const r = j(out);
      expect(r.ok).toBe(true);
      expect(r.channel).toBe("telegram");
      expect(r.attempt_id).toMatch(/^cli-[0-9a-f]{16}$/);
      expect(r.qr_raw).toBe("tg://login?token=TG_TOKEN_123");
      expect(r.ascii_qr).toContain("█");
      expect(err).toContain("█");
      const startCall = m.calls.find((c) => c.op === "conversationNetwork.startTelegramQr");
      expect(startCall).toEqual({ target: "engine", op: "conversationNetwork.startTelegramQr", args: { attemptId: r.attempt_id } });
      expect(m.calls.filter((c) => c.op === "daemon.events").every((c) => c.args.prefix === "telegram-")).toBe(true);
    } finally { m.stop(); }
    // Invalid explicit --attempt-id -> exit 2
    expect(run(["auth", "telegram-qr", "--attempt-id", "../bad", "--token-file", tokenFile]).code).toBe(2);
  }, 20000);

  test("RS #570: auth telegram-phone & telegram-code validate flags and return attemptId", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const url = `http://127.0.0.1:${m.port}`;
      // Auto-generated attemptId
      const r1 = await runAsync(["auth", "telegram-phone", "--phone", "+84912345678", "--api-url", url, "--token-file", tokenFile]);
      expect(r1.code).toBe(0);
      const j1 = j(r1.out);
      expect(j1.ok).toBe(true);
      expect(j1.attemptId).toMatch(/^cli-[0-9a-f]{16}$/);
      expect(j1.result).toEqual({ codeType: "app", phone: "+84912345678" });
      expect(m.calls.at(-1)).toEqual({
        target: "engine",
        op: "conversationNetwork.startTelegramPhone",
        args: { attemptId: j1.attemptId, phone: "+84912345678" },
      });

      // Explicit attemptId
      const r2 = await runAsync(["auth", "telegram-phone", "--phone", "+84900000001", "--attempt-id", "tg-phone.1", "--api-url", url, "--token-file", tokenFile]);
      expect(r2.code).toBe(0);
      expect(j(r2.out).attemptId).toBe("tg-phone.1");

      // Missing --phone or invalid --attempt-id -> exit 2, nothing sent
      const before = m.calls.length;
      expect((await runAsync(["auth", "telegram-phone", "--api-url", url, "--token-file", tokenFile])).code).toBe(2);
      expect((await runAsync(["auth", "telegram-phone", "--phone", "+84900", "--attempt-id", "../evil", "--api-url", url, "--token-file", tokenFile])).code).toBe(2);
      expect(m.calls.length).toBe(before);

      // telegram-code
      const rc = await runAsync(["auth", "telegram-code", "--attempt-id", "tg-phone.1", "--code", "65432", "--api-url", url, "--token-file", tokenFile]);
      expect(rc.code).toBe(0);
      expect(j(rc.out)).toEqual({ ok: true, result: { verified: true, attemptId: "tg-phone.1" } });
      expect(m.calls.at(-1)).toEqual({
        target: "engine",
        op: "conversationNetwork.submitTelegramCode",
        args: { attemptId: "tg-phone.1", code: "65432" },
      });
      expect((await runAsync(["auth", "telegram-code", "--attempt-id", "tg-phone.1", "--api-url", url, "--token-file", tokenFile])).code).toBe(2);
    } finally { m.stop(); }
  });

  test("RS #570: auth telegram-password reads RSALE_TG_PASSWORD or stdin, NEVER accepts --password argv, never logs secret", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const url = `http://127.0.0.1:${m.port}`;
      const envSecret = 'Top$ecret"Env\\2026!';
      const stdinSecret = "Stdin2FA#Secret99";
      const argvSecret = "FORBIDDEN_ARGV_PASS_999";

      // 1. Reject --password <val> on argv (exit 2, nothing sent, secret never echoed)
      const bad1 = await runAsync(["auth", "telegram-password", "--attempt-id", "tg-pw-1", "--password", argvSecret, "--api-url", url, "--token-file", tokenFile]);
      expect(bad1.code).toBe(2);
      expect(bad1.out).not.toContain(argvSecret);
      expect(bad1.err).not.toContain(argvSecret);
      expect(bad1.err).toContain("RSALE_TG_PASSWORD");
      expect(bad1.err).toContain("stdin");
      expect(m.calls.length).toBe(0);

      // 2. Reject --password=<val> on argv (exit 2, nothing sent, secret never echoed)
      const bad2 = await runAsync(["auth", "telegram-password", "--attempt-id", "tg-pw-1", `--password=${argvSecret}`, "--api-url", url, "--token-file", tokenFile]);
      expect(bad2.code).toBe(2);
      expect(bad2.out).not.toContain(argvSecret);
      expect(bad2.err).not.toContain(argvSecret);
      expect(m.calls.length).toBe(0);

      // 3. Reject missing --attempt-id & empty password (exit 2)
      expect((await runAsync(["auth", "telegram-password", "--api-url", url, "--token-file", tokenFile], { RSALE_TG_PASSWORD: envSecret })).code).toBe(2);
      expect((await runAsync(["auth", "telegram-password", "--attempt-id", "tg-pw-1", "--api-url", url, "--token-file", tokenFile], {}, "\r\n")).code).toBe(2);
      expect(m.calls.length).toBe(0);

      // 4. Read from RSALE_TG_PASSWORD env (takes precedence over stdin)
      const okEnv = await runAsync(
        ["auth", "telegram-password", "--attempt-id", "tg-pw-1", "--api-url", url, "--token-file", tokenFile],
        { RSALE_TG_PASSWORD: envSecret },
        `${stdinSecret}\n`,
      );
      expect(okEnv.code).toBe(0);
      expect(j(okEnv.out)).toEqual({ ok: true, result: { authenticated: true, attemptId: "tg-pw-1" } });
      expect(okEnv.out).not.toContain(envSecret);
      expect(okEnv.err).not.toContain(envSecret);
      expect(m.calls.at(-1)).toEqual({
        target: "engine",
        op: "conversationNetwork.submitTelegramPassword",
        args: { attemptId: "tg-pw-1", password: envSecret },
      });

      // 5. Read 1 line from stdin (strips trailing CR/LF, ignores subsequent lines, never echoes)
      const okStdin = await runAsync(
        ["auth", "telegram-password", "--attempt-id", "tg-pw-2", "--api-url", url, "--token-file", tokenFile],
        {},
        `${stdinSecret}\r\nextra-line-ignored\n`,
      );
      expect(okStdin.code).toBe(0);
      expect(j(okStdin.out)).toEqual({ ok: true, result: { authenticated: true, attemptId: "tg-pw-2" } });
      expect(okStdin.out).not.toContain(stdinSecret);
      expect(okStdin.err).not.toContain(stdinSecret);
      expect(m.calls.at(-1)).toEqual({
        target: "engine",
        op: "conversationNetwork.submitTelegramPassword",
        args: { attemptId: "tg-pw-2", password: stdinSecret },
      });
    } finally { m.stop(); }
  });

  test("RS #570: accounts 7 commands & inbox --channel/--account-id via real rsale-cli binary", async () => {
    const m = mockDaemon("rs_testtoken");
    try {
      const url = `http://127.0.0.1:${m.port}`;
      const send = async (args: string[]) => {
        const r = await runAsync([...args, "--api-url", url, "--token-file", tokenFile]);
        expect(r.code).toBe(0);
        return j(r.out).result.echo;
      };
      expect(await send(["accounts", "list", "--channel", "telegram", "--status", "active"])).toEqual({
        target: "daemon", op: "accounts.list", args: { channel: "telegram", status: "active" },
      });
      expect(await send(["accounts", "pause", "--id", "9"])).toEqual({
        target: "daemon", op: "accounts.pause", args: { id: 9 },
      });
      expect(await send(["accounts", "resume", "--id", "9"])).toEqual({
        target: "daemon", op: "accounts.resume", args: { id: 9 },
      });
      expect(await send(["accounts", "set-default", "--id", "9"])).toEqual({
        target: "daemon", op: "accounts.setDefault", args: { id: 9 },
      });
      expect(await send(["accounts", "set-label", "--id", "9", "--label", "TG Sales", "--color", "sky"])).toEqual({
        target: "daemon", op: "accounts.updateMeta", args: { id: 9, label: "TG Sales", colorTag: "sky" },
      });
      expect(await send(["accounts", "set-proxy", "--id", "9", "--proxy", "http://127.0.0.1:8080"])).toEqual({
        target: "daemon", op: "accounts.updateMeta", args: { id: 9, proxyUrl: "http://127.0.0.1:8080" },
      });
      expect(await send(["accounts", "set-proxy", "--id", "9", "--proxy", "none"])).toEqual({
        target: "daemon", op: "accounts.updateMeta", args: { id: 9, proxyUrl: null },
      });
      expect(await send(["accounts", "health", "--id", "9"])).toEqual({
        target: "daemon", op: "accounts.health", args: { id: 9 },
      });
      expect(await send(["inbox", "list", "--channel", "zalo", "--account-id", "4"])).toEqual({
        target: "worker", op: "conversations.inboxTop", args: { limit: 20, channel: "zalo", account_id: 4 },
      });
      expect(await send(["inbox", "unread", "--limit", "10", "--channel", "telegram", "--account-id", "9"])).toEqual({
        target: "daemon", op: "daemon.inboxUnread", args: { limit: 10, channel: "telegram", account_id: 9 },
      });
      expect((await runAsync(["inbox", "list", "--account-id", "0", "--api-url", url, "--token-file", tokenFile])).code).toBe(2);
      expect((await runAsync(["inbox", "unread", "--account-id", "-1", "--api-url", url, "--token-file", tokenFile])).code).toBe(2);
    } finally { m.stop(); }
  });
});

describe("rustsale-cli serve", () => {
  test("execs rsale-daemon with forwarded flags (fake daemon, nothing listens)", () => {
    const fake = join(TMP, "fake-daemon.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\necho "ENV:$RUSTSALE_SECRET_STORE"\nexit 7\n'); chmodSync(fake, 0o755);
    const r = run(["serve", "--data-dir", "/tmp/x y", "--secret-store", "env", "--port", "0", "--api-url", "http://ignored"], { RUSTSALE_DAEMON_BIN: fake, RUSTSALE_SECRET_STORE: "file" });
    expect(r.code).toBe(7);
    expect(r.out.trim().split("\n")).toEqual(["ARG:--data-dir", "ARG:/tmp/x y", "ARG:--secret-store", "ARG:env", "ARG:--port", "ARG:0", "ENV:file"]);
    expect(run(["serve", "--data-dir", "it's"], { RUSTSALE_DAEMON_BIN: fake }).code).toBe(2);
    expect(run(["serve"], { RUSTSALE_DAEMON_BIN: join(TMP, "missing") }).code).not.toBe(0);
  });

  test("RS #689 / #694: empty HOME defaults to ~/.local/share/rsale and creates missing parents 0700", () => {
    const fake = join(TMP, "fake-daemon-689.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "serve-empty-home");
    mkdirSync(home, { recursive: true, mode: 0o755 });
    chmodSync(home, 0o755);
    const r = run(["serve", "--port", "0"], { HOME: home, RSALE_DAEMON_BIN: fake });
    expect(r.code).toBe(0);
    const expected = join(home, ".local/share/rsale");
    expect(r.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${expected}`, "ARG:--port", "ARG:0"]);
    expect(statSync(join(home, ".local")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, ".local/share")).mode & 0o777).toBe(0o700);
    // Existing parent directory permissions must not be modified
    expect(statSync(home).mode & 0o777).toBe(0o755);
  });

  test("RS #689 / #694: RSALE_DATA_DIR and legacy RUSTSALE_DATA_DIR override default and create parents", () => {
    const fake = join(TMP, "fake-daemon-env.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "serve-env-home");
    mkdirSync(join(home, ".local/share/rsale"), { recursive: true });
    const envDir = join(TMP, "serve-from-env/nested/rsale");
    const r = run(["serve"], { HOME: home, RSALE_DAEMON_BIN: fake, RSALE_DATA_DIR: envDir, RUSTSALE_DATA_DIR: join(TMP, "ignored-legacy") });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${envDir}`]);
    expect(statSync(join(TMP, "serve-from-env/nested")).mode & 0o777).toBe(0o700);

    const legacyEnvDir = join(TMP, "serve-from-legacy-env/sub/data");
    const r2 = run(["serve"], { HOME: home, RSALE_DAEMON_BIN: fake, RUSTSALE_DATA_DIR: legacyEnvDir });
    expect(r2.code).toBe(0);
    expect(r2.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${legacyEnvDir}`]);
    expect(statSync(join(TMP, "serve-from-legacy-env/sub")).mode & 0o777).toBe(0o700);
  });

  test("RS #689 / #694: reuses existing legacy rustsale-v4 dir when rsale does not exist", () => {
    const fake = join(TMP, "fake-daemon-legacy.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "serve-legacy-home");
    const share = join(home, ".local/share");
    const legacy = join(share, "rustsale-v4");
    mkdirSync(legacy, { recursive: true, mode: 0o755 });
    chmodSync(share, 0o755);
    const r = run(["serve"], { HOME: home, RSALE_DAEMON_BIN: fake });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${legacy}`]);
    expect(statSync(share).mode & 0o777).toBe(0o755);
    expect(existsSync(join(share, "rsale"))).toBe(false);

    // RS #703: empty HOME + XDG_DATA_HOME with no existing dirs -> picks $HOME/.local/share/rsale (matches desktop app)
    const xdgEmpty = join(TMP, "serve-xdg-empty/base");
    const homeEmpty = join(TMP, "serve-xdg-home-empty");
    mkdirSync(homeEmpty, { recursive: true });
    const rx = run(["serve"], { HOME: homeEmpty, XDG_DATA_HOME: xdgEmpty, RSALE_DAEMON_BIN: fake });
    expect(rx.code).toBe(0);
    expect(rx.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(homeEmpty, ".local/share/rsale")}`]);
    expect(existsSync(xdgEmpty)).toBe(false);
    expect(statSync(join(homeEmpty, ".local/share")).mode & 0o777).toBe(0o700);
  });

  test("RS #703: serve XDG_DATA_HOME precedence with and without existing dirs", () => {
    const fake = join(TMP, "fake-daemon-703.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n'); chmodSync(fake, 0o755);

    // 1. Clean HOME + existing $XDG_DATA_HOME/rsale -> finds and reuses $XDG_DATA_HOME/rsale
    const h1 = join(TMP, "serve-703-h1");
    const x1 = join(TMP, "serve-703-x1");
    mkdirSync(h1, { recursive: true });
    mkdirSync(join(x1, "rsale"), { recursive: true });
    const r1 = run(["serve"], { HOME: h1, XDG_DATA_HOME: x1, RSALE_DAEMON_BIN: fake });
    expect(r1.code).toBe(0);
    expect(r1.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(x1, "rsale")}`]);
    expect(existsSync(join(h1, ".local"))).toBe(false);

    // 2. Both $HOME/.local/share/rsale and $XDG_DATA_HOME/rsale exist -> prefers $HOME/.local/share/rsale
    const h2 = join(TMP, "serve-703-h2");
    const x2 = join(TMP, "serve-703-x2");
    mkdirSync(join(h2, ".local/share/rsale"), { recursive: true });
    mkdirSync(join(x2, "rsale"), { recursive: true });
    const r2 = run(["serve"], { HOME: h2, XDG_DATA_HOME: x2, RSALE_DAEMON_BIN: fake });
    expect(r2.code).toBe(0);
    expect(r2.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(h2, ".local/share/rsale")}`]);

    // 3. $HOME/.local/share/rustsale-v4 and $XDG_DATA_HOME/rsale both exist (no $HOME/.local/share/rsale) -> prefers $HOME/.local/share/rustsale-v4
    const h3 = join(TMP, "serve-703-h3");
    const x3 = join(TMP, "serve-703-x3");
    mkdirSync(join(h3, ".local/share/rustsale-v4"), { recursive: true });
    mkdirSync(join(x3, "rsale"), { recursive: true });
    const r3 = run(["serve"], { HOME: h3, XDG_DATA_HOME: x3, RSALE_DAEMON_BIN: fake });
    expect(r3.code).toBe(0);
    expect(r3.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(h3, ".local/share/rustsale-v4")}`]);

    // 4. Clean HOME + existing $XDG_DATA_HOME/rustsale-v4 -> finds $XDG_DATA_HOME/rustsale-v4
    const h4 = join(TMP, "serve-703-h4");
    const x4 = join(TMP, "serve-703-x4");
    mkdirSync(h4, { recursive: true });
    mkdirSync(join(x4, "rustsale-v4"), { recursive: true });
    const r4 = run(["serve"], { HOME: h4, XDG_DATA_HOME: x4, RSALE_DAEMON_BIN: fake });
    expect(r4.code).toBe(0);
    expect(r4.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(x4, "rustsale-v4")}`]);

    // 5. Unset/empty HOME + absolute XDG_DATA_HOME -> falls back to $XDG_DATA_HOME/rsale
    const x5 = join(TMP, "serve-703-x5/base");
    const r5 = run(["serve"], { HOME: "", XDG_DATA_HOME: x5, RSALE_DAEMON_BIN: fake });
    expect(r5.code).toBe(0);
    expect(r5.out.trim().split("\n")).toEqual(["ARG:--data-dir", `ARG:${join(x5, "rsale")}`]);

    // 6. Both HOME and XDG_DATA_HOME empty -> NO_DATA_DIR (exit 1)
    const r6 = run(["serve"], { HOME: "", XDG_DATA_HOME: "", RSALE_DAEMON_BIN: fake });
    expect(r6.code).toBe(1);
    expect(j(r6.out).error.code).toBe("NO_DATA_DIR");
  });

  test("RS #689 / #694: explicit --data-dir creates missing parents and is forwarded once", () => {
    const fake = join(TMP, "fake-daemon-flag.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "serve-flag-home");
    mkdirSync(home, { recursive: true });
    const custom = join(home, "a/b/my-data");
    const r = run(["serve", "--data-dir", custom, "--port", "9999"], { HOME: home, RSALE_DAEMON_BIN: fake, RSALE_DATA_DIR: join(home, "ignored") });
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines.filter((l) => l === "ARG:--data-dir").length).toBe(1);
    expect(lines).toEqual(["ARG:--data-dir", `ARG:${custom}`, "ARG:--port", "ARG:9999"]);
    expect(statSync(join(home, "a")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, "a/b")).mode & 0o777).toBe(0o700);
  });

  test("RS #689 / #694: uncreatable parent dir exits non-zero and names the directory", () => {
    const fake = join(TMP, "fake-daemon-fail.sh");
    writeFileSync(fake, '#!/bin/sh\necho "SHOULD_NOT_RUN"\nexit 0\n'); chmodSync(fake, 0o755);
    // Parent path blocked by a regular file
    const blocker = join(TMP, "serve-not-a-dir");
    writeFileSync(blocker, "file");
    const r1 = run(["serve", "--data-dir", join(blocker, "sub/rsale")], { RSALE_DAEMON_BIN: fake });
    expect(r1.code).not.toBe(0);
    expect(r1.out).not.toContain("SHOULD_NOT_RUN");
    expect(r1.out + r1.err).toContain(blocker);
    expect(j(r1.out).error.code).toBe("DATA_DIR_ERROR");

    // Parent directory inside read-only directory (skip when running as root)
    if (process.getuid && process.getuid() !== 0) {
      const ro = join(TMP, "serve-ro-home");
      mkdirSync(ro, { recursive: true, mode: 0o500 });
      chmodSync(ro, 0o500);
      try {
        const r2 = run(["serve"], { HOME: ro, RSALE_DAEMON_BIN: fake });
        expect(r2.code).not.toBe(0);
        expect(r2.out).not.toContain("SHOULD_NOT_RUN");
        expect(r2.out + r2.err).toContain(join(ro, ".local"));
        expect(j(r2.out).error.code).toBe("DATA_DIR_ERROR");
      } finally {
        chmodSync(ro, 0o700);
      }
    }
  });

  test("RS #694: serve --help states --data-dir is optional and documents its default", () => {
    const h = run(["serve", "--help"]);
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/optional/i);
    expect(h.out).toContain("RSALE_DATA_DIR");
    expect(h.out).toContain("$HOME/.local/share/rsale");
    expect(h.out).not.toContain("XDG_DATA_HOME");
  });

  test("RS #689 / #694 (F1): explicit --data-dir without a usable value exits 2 and never falls back", () => {
    const fake = join(TMP, "fake-daemon-f1.sh");
    writeFileSync(fake, '#!/bin/sh\necho "STUB $@"\nexit 0\n'); chmodSync(fake, 0o755);
    const cases: string[][] = [
      ["serve", "--data-dir", ""],
      ["serve", "--data-dir="],
      ["serve", "--data-dir"],
      ["serve", "--data-dir", "-tmp/x"],
      ["serve", "--data-dir", "--port", "9999"],
    ];
    cases.forEach((argv, idx) => {
      const home = join(TMP, `f1-home-${idx}`);
      const cwd = join(TMP, `f1-cwd-${idx}`);
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const r = run(argv, { HOME: home, RSALE_DAEMON_BIN: fake }, undefined, cwd);
      expect(r.code).toBe(2);
      expect(r.out).not.toContain("STUB");
      expect(j(r.out).error.code).toBe("USAGE_ERROR");
      expect(j(r.out).error.message).toContain("invalid --data-dir");
      expect(readdirSync(home)).toEqual([]);
      expect(readdirSync(cwd)).toEqual([]);
    });
  });

  test("RS #689 / #694 (F2): invalid --data-dir or env exits 2 before mkdir; relative XDG_DATA_HOME is ignored", () => {
    const fake = join(TMP, "fake-daemon-f2.sh");
    writeFileSync(fake, '#!/bin/sh\necho "STUB $@"\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "f2-home");
    const cwd = join(TMP, "f2-cwd");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const invalidCases: Array<{ argv: string[]; env: Record<string, string> }> = [
      { argv: ["serve", "--data-dir", "a/b/c"], env: {} },
      { argv: ["serve", "--data-dir", `${home}/a/../b/c`], env: {} },
      { argv: ["serve", "--data-dir", `${home}/com.rustsale.crm`], env: {} },
      { argv: ["serve", "--data-dir", "/"], env: {} },
      { argv: ["serve"], env: { RSALE_DATA_DIR: "rel/env/dir" } },
      { argv: ["serve"], env: { RSALE_DATA_DIR: `${home}/x/../y` } },
      { argv: ["serve"], env: { RUSTSALE_DATA_DIR: `${home}/com.rustsale.crm/sub` } },
    ];
    for (const c of invalidCases) {
      const r = run(c.argv, { HOME: home, RSALE_DAEMON_BIN: fake, ...c.env }, undefined, cwd);
      expect(r.code).toBe(2);
      expect(r.out).not.toContain("STUB");
      expect(j(r.out).error.code).toBe("USAGE_ERROR");
      expect(j(r.out).error.message).toBe("invalid --data-dir (must be absolute, no '..', and not legacy com.rustsale.crm)");
      expect(readdirSync(home)).toEqual([]);
      expect(readdirSync(cwd)).toEqual([]);
    }

    // com.rustsale.crm.v4 is allowed (matches daemon_main::validate_data_dir)
    const v4Dir = join(TMP, "f2-v4/com.rustsale.crm.v4");
    const rv4 = run(["serve", "--data-dir", v4Dir], { HOME: home, RSALE_DAEMON_BIN: fake }, undefined, cwd);
    expect(rv4.code).toBe(0);
    expect(rv4.out.trim()).toBe(`STUB --data-dir ${v4Dir}`);

    // Relative XDG_DATA_HOME is ignored -> uses $HOME/.local/share/rsale and does not create ./rel
    const xdgHome = join(TMP, "f2-rel-xdg-home");
    const xdgCwd = join(TMP, "f2-rel-xdg-cwd");
    mkdirSync(xdgHome, { recursive: true });
    mkdirSync(xdgCwd, { recursive: true });
    const rx = run(["serve"], { HOME: xdgHome, XDG_DATA_HOME: "rel", RSALE_DAEMON_BIN: fake }, undefined, xdgCwd);
    expect(rx.code).toBe(0);
    expect(rx.out.trim()).toBe(`STUB --data-dir ${join(xdgHome, ".local/share/rsale")}`);
    expect(readdirSync(xdgCwd)).toEqual([]);

    // N2: Relative HOME is ignored -> falls back to absolute XDG_DATA_HOME/rsale (or NO_DATA_DIR exit 1 if unset)
    const relHomeXdg = join(TMP, "f2-rel-home-xdg");
    mkdirSync(relHomeXdg, { recursive: true });
    const rhx = run(["serve"], { HOME: "rel/home", XDG_DATA_HOME: relHomeXdg, RSALE_DAEMON_BIN: fake }, undefined, xdgCwd);
    expect(rhx.code).toBe(0);
    expect(rhx.out.trim()).toBe(`STUB --data-dir ${join(relHomeXdg, "rsale")}`);
    expect(readdirSync(xdgCwd)).toEqual([]);
    const rhNone = run(["serve"], { HOME: "rel/home", RSALE_DAEMON_BIN: fake }, undefined, xdgCwd);
    expect(rhNone.code).toBe(1);
    expect(j(rhNone.out).error.code).toBe("NO_DATA_DIR");
    expect(readdirSync(xdgCwd)).toEqual([]);
  });

  test("RS #689 / #694 (F3): serve command exceeding 2000-byte buffer exits 2 with clear message", () => {
    const fake = join(TMP, "fake-daemon-f3.sh");
    writeFileSync(fake, '#!/bin/sh\necho "STUB $@"\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "f3-cmd-home");
    mkdirSync(home, { recursive: true });

    // Valid --data-dir (~1050 bytes) + --secrets-dir (~1100 bytes) exceeds 2000-byte /bin/sh command buffer
    const qSeg = "q".repeat(200);
    const qPath = `${home}/q/${Array.from({ length: 5 }, () => qSeg).join("/")}`;
    const longSecrets = `/${"y".repeat(1100)}`;
    const rCmd = run(["serve", "--data-dir", qPath, "--secrets-dir", longSecrets], { HOME: home, RSALE_DAEMON_BIN: fake });
    expect(rCmd.code).toBe(2);
    expect(rCmd.out).not.toContain("STUB");
    expect(j(rCmd.out).error.code).toBe("USAGE_ERROR");
    expect(j(rCmd.out).error.message).toMatch(/too long/i);
    expect(readdirSync(home)).toEqual([]);
  });

  test("RS #689 / #694 (F3): --data-dir path >1500 bytes reports too long instead of quote error", () => {
    const fake = join(TMP, "fake-daemon-f3-long.sh");
    writeFileSync(fake, '#!/bin/sh\necho "STUB $@"\nexit 0\n'); chmodSync(fake, 0o755);
    const home = join(TMP, "f3-long-home");
    mkdirSync(home, { recursive: true });

    const seg200 = "x".repeat(200);
    const longPath = `${home}/${Array.from({ length: 9 }, () => seg200).join("/")}`;
    const rLong = run(["serve", "--data-dir", longPath], { HOME: home, RSALE_DAEMON_BIN: fake });
    expect(rLong.code).toBe(2);
    expect(rLong.out).not.toContain("STUB");
    expect(j(rLong.out).error.code).toBe("USAGE_ERROR");
    expect(j(rLong.out).error.message).toMatch(/too long/i);
    expect(j(rLong.out).error.message).not.toMatch(/quote/i);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("pure-.rul repo + no empty-shell flags", () => {
  test("no .rsl sources or rulgen generator are committed", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    expect(walk(HERE).filter((f) => f.endsWith(".rsl"))).toEqual([]);
    expect(existsSync(join(ROOT, "scripts/v4/rulgen"))).toBe(false);
  });
  test("--help (top + every group) lists no --pretty/--raw", () => {
    const groups = ["serve", "status", "token", "auth", "accounts", "inbox", "chat", "leads", "categories", "contacts", "deals", "campaigns", "templates", "outreach", "maps", "ai", "backup", "restore", "facebook", "smtp", "email", "dashboard", "settings", "license"];
    for (const g of [[], ...groups.map((x) => [x, "--help"])]) {
      const r = sh([BIN, ...(g.length ? g : ["--help"])]);
      expect(r.code).toBe(0);
      expect(r.out).not.toMatch(/--pretty|--raw/);
    }
  });
});
