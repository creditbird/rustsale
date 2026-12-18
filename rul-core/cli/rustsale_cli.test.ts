// RS-V4 #347: tests of the pure-Rul rustsale-cli (cli_main + cli_http + sha256_hex + qr_ascii + cli_token) — 0 Rust.
// Needs the `rul` CLI (RUL_BIN, default ~/.cargo/bin/rul). Everything runs in /tmp/rsv4-p3-ishar-*-<pid>, on ephemeral
// loopback ports; nothing touches a real data dir or port 8787.   Run: bun test rul-core/cli/rustsale_cli.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const RUL = process.env.RUL_BIN ?? join(homedir(), ".cargo/bin/rul");
const TMP = `/tmp/rsv4-p3-ishar-test-${process.pid}`;
const BIN = join(TMP, "rustsale-cli");

function sh(cmd: string[], opts: { stdin?: string | Uint8Array; env?: Record<string, string> } = {}) {
  const p = Bun.spawnSync(cmd, { stdin: typeof opts.stdin === "string" ? Buffer.from(opts.stdin) : opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: TMP, ...opts.env } });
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
function run(args: string[], env: Record<string, string> = {}, stdin?: string) { return sh([BIN, ...args], { env, stdin }); }
const j = (s: string) => JSON.parse(s.trim());

// ---- mock rustsale-daemon (contract: GET /healthz; POST /v1/rpc with Bearer)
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
        const z = started["zalo.startQrLogin"], w = started["conversationNetwork.startWhatsappQr"];
        if (z && now - z >= qrAfterStartMs && String(b.args.prefix).startsWith("zalo")) ev.push({ seq: 6, event: "zalo-qr-code", data: { qr_raw: "ABC123xyz", qr_path: "/tmp/zalo-qr.png", image_base64: "AAAA" } });
        if (w && now - w >= qrAfterStartMs && String(b.args.prefix).startsWith("whatsapp")) ev.push({ seq: 7, event: "whatsapp-qr-code", data: { qrRaw: "2@abcDEF,ghi/JKL+mno==,pqr=", attemptId: aid } });
        const fresh = ev.filter((e) => e.seq > (b.args.since_seq ?? 0));
        return Response.json({ ok: true, result: { events: fresh, latest_seq: 5 + fresh.length } });
      }
      if (b.op === "zalo.startQrLogin" || b.op === "conversationNetwork.startWhatsappQr") {
        started[b.op] = Date.now(); if (b.args?.attempt_id) aid = b.args.attempt_id;
        await Bun.sleep(4000); // long-running login op: the CLI must not wait for it
        return Response.json({ ok: true, result: { login: "pending" } });
      }
      return Response.json({ ok: true, result: { echo: b } });
    },
  });
  return { port: server.port, stop: () => server.stop(true), calls, started };
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true, mode: 0o700 });
  build(BIN, [join(STDLIB, "sqlite_stmt.rul"), "../util/backup_restore.rul", "cli_http.rul", "sha256_hex.rul", "qr_ascii.rul", "cli_token.rul", "cli_backup.rul", "cli_filter.rul", "cli_leads.rul", "cli_commands.rul", "cli_help.rul", "cli_main.rul"], true);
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
    for (const g of ["serve", "status", "token", "auth", "inbox", "chat", "leads", "categories", "contacts", "deals", "campaigns", "templates", "outreach", "maps", "ai", "backup", "restore", "facebook", "smtp", "dashboard", "settings", "license"]) {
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
    expect(run(["token", "create", "--name", "ok", "--scopes", "read"]).code).toBe(2); // no location at all
    expect(run(["token", "wat", "--data-dir", d]).code).toBe(2);
    writeFileSync(join(d, "local-api-clients.json"), "{not an array}");
    expect(j(run(["token", "list", "--data-dir", d]).out).error.code).toBe("BAD_REGISTRY");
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
});

describe("rustsale-cli serve", () => {
  test("execs rustsale-daemon with forwarded flags (fake daemon, nothing listens)", () => {
    const fake = join(TMP, "fake-daemon.sh");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\necho "ENV:$RUSTSALE_SECRET_STORE"\nexit 7\n'); chmodSync(fake, 0o755);
    const r = run(["serve", "--data-dir", "/tmp/x y", "--secret-store", "env", "--port", "0", "--api-url", "http://ignored"], { RUSTSALE_DAEMON_BIN: fake, RUSTSALE_SECRET_STORE: "file" });
    expect(r.code).toBe(7);
    expect(r.out.trim().split("\n")).toEqual(["ARG:--data-dir", "ARG:/tmp/x y", "ARG:--secret-store", "ARG:env", "ARG:--port", "ARG:0", "ENV:file"]);
    expect(run(["serve", "--data-dir", "it's"], { RUSTSALE_DAEMON_BIN: fake }).code).toBe(2);
    expect(run(["serve"], { RUSTSALE_DAEMON_BIN: join(TMP, "missing") }).code).not.toBe(0);
  });
});

describe("pure-.rul repo + no empty-shell flags", () => {
  test("no .rsl sources or rulgen generator are committed", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    expect(walk(HERE).filter((f) => f.endsWith(".rsl"))).toEqual([]);
    expect(existsSync(join(ROOT, "scripts/v4/rulgen"))).toBe(false);
  });
  test("--help (top + every group) lists no --pretty/--raw", () => {
    const groups = ["serve", "status", "token", "auth", "inbox", "chat", "leads", "categories", "contacts", "deals", "campaigns", "templates", "outreach", "maps", "ai", "backup", "restore"];
    for (const g of [[], ...groups.map((x) => [x, "--help"])]) {
      const r = sh([BIN, ...(g.length ? g : ["--help"])]);
      expect(r.code).toBe(0);
      expect(r.out).not.toMatch(/--pretty|--raw/);
    }
  });
});
