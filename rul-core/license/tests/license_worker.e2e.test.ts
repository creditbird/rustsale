import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-license-worker.sh");
const BIN_OUT_DIR = "/tmp/rsale-lic-e2e-bin";
const WORKER_BIN = join(BIN_OUT_DIR, "rsale-license-worker");

interface NdjsonMessage {
  id?: number | string | null;
  ok?: unknown;
  err?: { code: number; message: string } | string;
  event?: string;
  data?: Record<string, unknown>;
}

class LicenseWorkerHarness {
  private proc: ReturnType<typeof Bun.spawn>;
  private buffer = "";
  private waiters: Array<(msg: NdjsonMessage) => boolean> = [];
  public readonly events: Array<{ event: string; data: Record<string, unknown> }> = [];
  public readonly allLines: string[] = [];
  public stderrText = "";
  private exited = false;
  private exitPromise: Promise<number>;

  constructor(args: string[], env: Record<string, string>, binPath = WORKER_BIN) {
    this.proc = Bun.spawn([binPath, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        ...env,
      },
    });
    this.exitPromise = this.proc.exited.then((code) => {
      this.exited = true;
      return code;
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let nl = this.buffer.indexOf("\n");
        while (nl >= 0) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (line.length > 0) {
            this.allLines.push(line);
            const msg = JSON.parse(line) as NdjsonMessage;
            if (typeof msg.event === "string") {
              this.events.push({ event: msg.event, data: (msg.data ?? {}) as Record<string, unknown> });
            }
            for (let i = 0; i < this.waiters.length; i++) {
              if (this.waiters[i](msg)) {
                this.waiters.splice(i, 1);
                break;
              }
            }
          }
          nl = this.buffer.indexOf("\n");
        }
      }
    } catch {
      // stream closed
    }
  }

  private async pumpStderr() {
    const reader = this.proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrText += decoder.decode(value, { stream: true });
      }
    } catch {
      // stream closed
    }
  }

  sendRaw(line: string) {
    this.proc.stdin.write(line + "\n");
    this.proc.stdin.flush();
  }

  waitFor(predicate: (msg: NdjsonMessage) => boolean, timeoutMs = 8000): Promise<NdjsonMessage> {
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(fn);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectP(new Error(`Timed out after ${timeoutMs}ms waiting for worker message (stderr=${this.stderrText})`));
      }, timeoutMs);
      const fn = (msg: NdjsonMessage) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          resolveP(msg);
          return true;
        }
        return false;
      };
      this.waiters.push(fn);
    });
  }

  async call(id: number | string | null, op: string, args?: Record<string, unknown>): Promise<NdjsonMessage> {
    const p = this.waitFor((m) => m.event === undefined && m.id === id);
    const req: Record<string, unknown> = { id, op };
    if (args !== undefined) req.args = args;
    this.sendRaw(JSON.stringify(req));
    return p;
  }

  async waitForEvent(
    eventName: string,
    predicate?: (data: Record<string, unknown>) => boolean,
    timeoutMs = 8000,
  ): Promise<Record<string, unknown>> {
    const existing = this.events.find(
      (e) => e.event === eventName && (!predicate || predicate(e.data)),
    );
    if (existing) return existing.data;
    const msg = await this.waitFor(
      (m) => m.event === eventName && (!predicate || predicate((m.data ?? {}) as Record<string, unknown>)),
      timeoutMs,
    );
    return (msg.data ?? {}) as Record<string, unknown>;
  }

  async close(): Promise<number> {
    if (!this.exited) {
      this.proc.stdin.end();
    }
    return this.exitPromise;
  }
}

function makeJwt(payload: Record<string, unknown>): string {
  const b64u = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj))
      .toString("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/g, "");
  return `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}.signature_bytes`;
}

async function isPortClosed(urlStr: string): Promise<boolean> {
  try {
    await fetch(urlStr, { signal: AbortSignal.timeout(500) });
    return false;
  } catch {
    return true;
  }
}

let tempRoot = "";
let buildStderr = "";

beforeAll(() => {
  rmSync(BIN_OUT_DIR, { recursive: true, force: true });
  const build = Bun.spawnSync(["bash", BUILD_SCRIPT, BIN_OUT_DIR], {
    env: {
      ...process.env,
      RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || `${process.env.HOME}/.cargo/bin/rul`,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR ?? "/home/arch/Project/rul/stdlib",
    },
  });
  buildStderr = build.stderr.toString();
  if (build.exitCode !== 0) {
    throw new Error(
      `build-rul-license-worker.sh failed (${build.exitCode}):\n${buildStderr}`,
    );
  }
  tempRoot = mkdtempSync(join(tmpdir(), "rsale-lic-e2e-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  rmSync(BIN_OUT_DIR, { recursive: true, force: true });
});

describe("rsale-license-worker (Google-only pure Rul auth worker)", () => {
  test("binary hygiene: --version, <= 64 regions, 0 missing/GUI libs via ldd, 0 legacy payment/membership/HWID strings", async () => {
    expect(existsSync(WORKER_BIN)).toBe(true);
    const ver = Bun.spawnSync([WORKER_BIN, "--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rsale-license-worker 0.1.0");

    // Region count <= 30 (and strictly <= 64)
    const regMatch = /Regions=(\d+)/.exec(buildStderr);
    expect(regMatch).not.toBeNull();
    const regionCount = Number(regMatch![1]);
    expect(regionCount).toBeGreaterThan(0);
    expect(regionCount).toBeLessThanOrEqual(30);
    expect(regionCount).toBeLessThanOrEqual(64);

    // 0 missing libs, 0 GUI libs
    const ldd = Bun.spawnSync(["ldd", WORKER_BIN]);
    expect(ldd.exitCode).toBe(0);
    const lddOut = ldd.stdout.toString();
    expect(lddOut).not.toContain("not found");
    const forbiddenGui = /libgtk|libgdk|libwebkit|libX11|libxcb|libwayland|libcairo|libpango|libgio|libglib/i;
    expect(forbiddenGui.test(lddOut)).toBe(false);
    expect(lddOut).toContain("libc.so.6");
    expect(lddOut).toContain("libssl.so.3");
    expect(lddOut).toContain("libcrypto.so.3");

    // 0 VietQR / SePay / PayOS / bank / subscription / HWID / legacy op strings in compiled ELF binary
    const binBytes = Buffer.from(await Bun.file(WORKER_BIN).arrayBuffer());
    const binLatin1 = binBytes.toString("latin1");
    const forbiddenStrings = [
      "vietqr",
      "sepay",
      "payos",
      "101874355801",
      "SEVQR",
      "subscription_plans",
      "user_devices",
      "payment_transactions",
      "check_or_register_device",
      "grant_type=password",
      "/auth/v1/signup",
      "HWID-",
      "hardware_id",
      "license-payment-updated",
      "license.plans",
      "license.createPayment",
      "license.paymentStatus",
      "license.stopPaymentPolling",
      "license.register",
      "license.revokeDevice",
    ];
    for (const needle of forbiddenStrings) {
      expect(binLatin1.toLowerCase()).not.toContain(needle.toLowerCase());
    }
  });

  test("protocol framing, ping, worker.info, engine.info, removed 7 ops return -104, and fail-closed config validation", async () => {
    const w = new LicenseWorkerHarness(["--secret-store", "env"], {});

    expect(await w.call(1, "ping")).toEqual({ id: 1, ok: "pong" });

    const infoRes = await w.call("req-info", "worker.info");
    expect(infoRes.ok).toEqual({
      name: "rsale-license-worker",
      version: "0.1.0",
      protocol: 1,
      pureRul: true,
    });

    const engInfoRes = await w.call("req-eng", "engine.info");
    expect(engInfoRes.ok).toEqual({
      name: "rsale-license-worker",
      version: "0.1.0",
      protocol: 1,
      pureRul: true,
    });

    // Unconfigured status snapshot matches locked schema (no hardware/devices/active_payment/polling)
    const statusRes = await w.call(2, "license.status", {});
    expect(statusRes.ok).toEqual({
      configured: false,
      authenticated: false,
      verified: false,
      user: null,
      verification: { allowed: false, reason: "unconfigured" },
    });

    // Unconfigured refresh returns the same clean unconfigured snapshot
    const refUn = await w.call(3, "license.refresh", {});
    expect(refUn.ok).toEqual({
      configured: false,
      authenticated: false,
      verified: false,
      user: null,
      verification: { allowed: false, reason: "unconfigured" },
    });

    // license.status rejects { refresh: true } with -100
    const badStatus = await w.call(4, "license.status", { refresh: true });
    expect((badStatus.err as { code: number }).code).toBe(-100);

    // All 7 removed legacy ops + unknown op MUST return -104 unsupported op
    const removedOps = [
      "license.plans",
      "license.createPayment",
      "license.paymentStatus",
      "license.stopPaymentPolling",
      "license.signIn",
      "license.register",
      "license.revokeDevice",
      "license.nonexistent",
    ];
    for (let i = 0; i < removedOps.length; i++) {
      const res = await w.call(100 + i, removedOps[i], {});
      expect(res.err).toEqual({ code: -104, message: "unsupported op" });
    }

    // Invalid args (null) -> -100
    const badArgsP = w.waitFor((m) => m.id === 7);
    w.sendRaw('{"id":7,"op":"license.status","args":null}');
    const badArgs = await badArgsP;
    expect((badArgs.err as { code: number }).code).toBe(-100);

    // Invalid id (boolean) -> -107 with id:null
    const badIdP = w.waitFor((m) => m.id === null && typeof m.err === "object");
    w.sendRaw('{"id":true,"op":"ping"}');
    const badId = await badIdP;
    expect((badId.err as { code: number }).code).toBe(-107);

    expect(await w.close()).toBe(0);

    // Fail-closed config checks: reject non-HTTPS remote URL, sb_secret_, service_role JWT
    const badConfigs = [
      { RSALE_SUPABASE_URL: "http://proj.supabase.co", RSALE_SUPABASE_ANON_KEY: "sb_publishable_ok_123456" },
      { RSALE_SUPABASE_URL: "https://proj.supabase.co", RSALE_SUPABASE_ANON_KEY: "sb_secret_live_123" },
      {
        RUSTSALE_SUPABASE_URL: "https://proj.supabase.co",
        RUSTSALE_SUPABASE_ANON_KEY: makeJwt({ role: "service_role" }),
      },
    ];
    for (const env of badConfigs) {
      const wb = new LicenseWorkerHarness(["--secret-store", "env"], env);
      const st = await wb.call(1, "license.status", {});
      expect((st.ok as Record<string, unknown>).configured).toBe(false);
      expect(await wb.close()).toBe(0);
    }

    // Valid production HTTPS + anon JWT via RSALE_SUPABASE_* and legacy RUSTSALE_SUPABASE_* -> configured: true
    for (const env of [
      {
        RSALE_SUPABASE_URL: "https://proj.supabase.co",
        RSALE_SUPABASE_ANON_KEY: makeJwt({ role: "anon", iss: "supabase" }),
      },
      {
        RUSTSALE_SUPABASE_URL: "https://proj.supabase.co",
        RUSTSALE_SUPABASE_ANON_KEY: makeJwt({ role: "anon", iss: "supabase" }),
      },
    ]) {
      const wg = new LicenseWorkerHarness(["--secret-store", "env"], env);
      const stg = await wg.call(1, "license.status", {});
      expect(stg.ok).toEqual({
        configured: true,
        authenticated: false,
        verified: false,
        user: null,
        verification: { allowed: false, reason: "unauthenticated" },
      });
      expect(await wg.close()).toBe(0);
    }
  });

  test("Google OAuth PKCE S256: happy path, auto-load vault status, favicon 404, error/invalid/exchange-fail, banned user refused, cancel, timeout, zero secret leaks", async () => {
    const AUTH_CODE = "pkce_auth_code_secret_987654321+a/b=c\"d";
    const ACCESS_TOKEN = "tok_google_access_secret_alpha_9911";
    const REFRESH_TOKEN = "tok_google_refresh_secret_beta_8822";
    const ANON_KEY = "test_loopback_google_anon_key";
    const USER_ID = "user-google-uuid-7380";
    const USER_EMAIL = "google.user@example.com";
    const RAW_ERR_DESC = "Sensitive_Internal_Reason_<script>alert(1)</script>";

    // 1. Unconfigured -> -230 LICENSE_UNCONFIGURED
    {
      const wu = new LicenseWorkerHarness(["--secret-store", "env"], {
        RSALE_OAUTH_NO_BROWSER: "1",
      });
      const res = await wu.call(1, "license.signInWithGoogle", {});
      expect(res.err).toEqual({ code: -230, message: "LICENSE_UNCONFIGURED" });
      const canc = await wu.call(2, "license.cancelGoogleSignIn", {});
      expect(canc.ok).toEqual({ canceled: false });
      expect(await wu.close()).toBe(0);
    }

    let exchangeMode: "ok" | "http500" | "missing_fields" | "banned_future" | "banned_past" = "ok";
    let lastPkceBody: { auth_code?: string; code_verifier?: string } | null = null;
    let lastApiKey = "";
    let lastContentType = "";
    let restHits = 0;
    let userGetHits = 0;
    const seenVerifiers: string[] = [];

    const mockSupabase = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";

        if (url.pathname.startsWith("/rest/v1/")) {
          restHits += 1;
          return Response.json({ error: "unexpected_rest_call" }, { status: 500 });
        }

        if (req.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
          lastApiKey = req.headers.get("apikey") ?? "";
          lastContentType = req.headers.get("content-type") ?? "";
          lastPkceBody = (await req.json()) as { auth_code?: string; code_verifier?: string };
          if (lastPkceBody.code_verifier) {
            seenVerifiers.push(lastPkceBody.code_verifier);
          }
          if (exchangeMode === "http500") {
            return Response.json({ error: "server_error" }, { status: 500 });
          }
          if (exchangeMode === "missing_fields") {
            return Response.json({ token_type: "bearer" }, { status: 200 });
          }
          if (exchangeMode === "banned_future") {
            return Response.json({
              access_token: ACCESS_TOKEN,
              refresh_token: REFRESH_TOKEN,
              expires_in: 3600,
              user: { id: USER_ID, email: USER_EMAIL, banned_until: "2099-12-31T23:59:59Z" },
            });
          }
          if (exchangeMode === "banned_past") {
            return Response.json({
              access_token: ACCESS_TOKEN,
              refresh_token: REFRESH_TOKEN,
              expires_in: 3600,
              user: { id: USER_ID, email: USER_EMAIL, banned_until: "0001-01-01T00:00:00Z" },
            });
          }
          return Response.json({
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            expires_in: 3600,
            user: { id: USER_ID, email: USER_EMAIL, banned_until: null },
          });
        }

        if (req.method === "GET" && url.pathname === "/auth/v1/user") {
          userGetHits += 1;
          if (auth !== `Bearer ${ACCESS_TOKEN}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          return Response.json({ id: USER_ID, email: USER_EMAIL });
        }

        if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
          return new Response("", { status: 204 });
        }

        return new Response("not found", { status: 404 });
      },
    });

    const secretsDir = join(tempRoot, "google-oauth-secrets");
    mkdirSync(secretsDir, { recursive: true });
    const baseEnv = {
      RSALE_SUPABASE_URL: `http://127.0.0.1:${mockSupabase.port}`,
      RSALE_SUPABASE_ANON_KEY: ANON_KEY,
      RSALE_OAUTH_NO_BROWSER: "1",
    };

    try {
      // 2. Happy path + non-blocking poll + /favicon.ico 404 + PKCE S256 math + vault 0600 + events + 0 REST calls
      {
        const w = new LicenseWorkerHarness(
          ["--secret-store", "file", "--secrets-dir", secretsDir],
          baseEnv,
        );

        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const ok = startRes.ok as {
          pending: boolean;
          auth_url: string;
          redirect_to: string;
          expires_in_ms: number;
        };
        expect(ok.pending).toBe(true);
        expect(ok.expires_in_ms).toBe(180000);
        expect(ok.redirect_to).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

        const authUrl = new URL(ok.auth_url);
        expect(`${authUrl.protocol}//${authUrl.host}${authUrl.pathname}`).toBe(
          `http://127.0.0.1:${mockSupabase.port}/auth/v1/authorize`,
        );
        expect(authUrl.searchParams.get("provider")).toBe("google");
        expect(authUrl.searchParams.get("code_challenge_method")).toBe("s256");
        expect(authUrl.searchParams.get("redirect_to")).toBe(ok.redirect_to);
        const challenge = authUrl.searchParams.get("code_challenge") ?? "";
        expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

        // Non-blocking: ping & license.status respond immediately while OAuth is pending
        const t0 = Date.now();
        expect(await w.call(2, "ping")).toEqual({ id: 2, ok: "pong" });
        const pendingSt = await w.call(3, "license.status", {});
        expect(pendingSt.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(Date.now() - t0).toBeLessThan(1500);

        // /favicon.ico returns 404 + Cache-Control: no-store AND keeps listener alive
        const origin = new URL(ok.redirect_to).origin;
        const favRes = await fetch(`${origin}/favicon.ico`);
        expect(favRes.status).toBe(404);
        expect(favRes.headers.get("cache-control")).toBe("no-store");

        // Real /callback with URL-encoded auth_code -> 200 UTF-8 HTML + PKCE exchange + both events
        const licChangedP = w.waitForEvent(
          "license-changed",
          (d) => d.verified === true,
          6000,
        );
        const authDoneP = w.waitForEvent(
          "license-google-auth",
          (d) => d.status === "completed",
          6000,
        );
        const cbRes = await fetch(
          `${ok.redirect_to}?code=${encodeURIComponent(AUTH_CODE)}`,
        );
        expect(cbRes.status).toBe(200);
        expect(cbRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(cbRes.headers.get("cache-control")).toBe("no-store");
        expect(cbRes.headers.get("x-content-type-options")).toBe("nosniff");
        const cbHtml = await cbRes.text();
        expect(cbHtml).toContain("RSale");

        const [licEv, authEv] = await Promise.all([licChangedP, authDoneP]);
        expect(licEv).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          reason: "authenticated",
          user: { id: USER_ID, email: USER_EMAIL },
        });
        expect(authEv).toEqual({ status: "completed" });

        // Verify Supabase PKCE exchange payload & SHA256(code_verifier) === code_challenge
        expect(lastApiKey).toBe(ANON_KEY);
        expect(lastContentType).toContain("application/json");
        expect(lastPkceBody?.auth_code).toBe(AUTH_CODE);
        const verifier = lastPkceBody?.code_verifier ?? "";
        expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const expectedChallenge = createHash("sha256")
          .update(verifier)
          .digest("base64")
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/=+$/g, "");
        expect(expectedChallenge).toBe(challenge);

        // Strictly ZERO calls to /rest/v1/* (no check_or_register_device / user_devices!)
        expect(restHits).toBe(0);

        // Session persisted to secret_vault with 0600 permissions
        const vaultFile = join(secretsDir, "license_session.secret");
        expect(existsSync(vaultFile)).toBe(true);
        expect(statSync(vaultFile).mode & 0o777).toBe(0o600);

        // Single-use: loopback listener closed immediately
        expect(await isPortClosed(ok.redirect_to)).toBe(true);

        // license.status reflects authenticated + verified + user
        const stAfter = await w.call(4, "license.status", {});
        expect(stAfter.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL },
          verification: { allowed: true, reason: "authenticated" },
        });

        // Zero secret leakage across stdout & stderr
        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain(ACCESS_TOKEN);
        expect(allOut).not.toContain(REFRESH_TOKEN);
        expect(allOut).not.toContain(verifier);
        expect(allOut).not.toContain(AUTH_CODE);
        expect(allOut).not.toContain(ANON_KEY);

        expect(await w.close()).toBe(0);
      }

      // 2b. Fresh worker restart: license.status auto-loads license_session from vault ONCE (0 HTTP calls)
      {
        const prevUserHits = userGetHits;
        const wReload = new LicenseWorkerHarness(
          ["--secret-store", "file", "--secrets-dir", secretsDir],
          baseEnv,
        );
        const stReload = await wReload.call(1, "license.status", {});
        expect(stReload.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL },
          verification: { allowed: true, reason: "authenticated" },
        });
        expect(userGetHits).toBe(prevUserHits);
        expect(restHits).toBe(0);
        expect(await wReload.close()).toBe(0);
      }

      // 3. Banned user on PKCE exchange -> refused (502, LICENSE_OAUTH_EXCHANGE_FAILED, NOT saved to vault!)
      {
        exchangeMode = "banned_future";
        const banSecretsDir = join(tempRoot, "google-oauth-banned");
        mkdirSync(banSecretsDir, { recursive: true });
        const w = new LicenseWorkerHarness(
          ["--secret-store", "file", "--secrets-dir", banSecretsDir],
          baseEnv,
        );
        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const redirectTo = (startRes.ok as { redirect_to: string }).redirect_to;

        const errEvP = w.waitForEvent("license-google-auth", undefined, 5000);
        const res = await fetch(`${redirectTo}?code=banned_user_code_1`);
        expect(res.status).toBe(502);
        const ev = await errEvP;
        expect(ev).toEqual({ status: "error", code: "LICENSE_OAUTH_EXCHANGE_FAILED" });
        expect(existsSync(join(banSecretsDir, "license_session.secret"))).toBe(false);

        const st = await w.call(2, "license.status", {});
        expect(st.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(await w.close()).toBe(0);
      }

      // 3b. Go zero-time banned_until ("0001-01-01T00:00:00Z") is NOT banned -> succeeds
      {
        exchangeMode = "banned_past";
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const redirectTo = (startRes.ok as { redirect_to: string }).redirect_to;
        const doneP = w.waitForEvent("license-google-auth", (d) => d.status === "completed", 5000);
        const res = await fetch(`${redirectTo}?code=zero_time_code_1`);
        expect(res.status).toBe(200);
        expect(await doneP).toEqual({ status: "completed" });
        expect(await w.close()).toBe(0);
      }
      exchangeMode = "ok";

      // 4. Browser error callback (?error=access_denied&error_description=...)
      {
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const redirectTo = (startRes.ok as { redirect_to: string }).redirect_to;

        const errEvP = w.waitForEvent("license-google-auth", undefined, 5000);
        const res = await fetch(
          `${redirectTo}?error=access_denied&error_description=${encodeURIComponent(RAW_ERR_DESC)}`,
        );
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const html = await res.text();
        expect(html).not.toContain("Sensitive_Internal_Reason");
        expect(html).not.toContain("<script>");

        expect(await errEvP).toEqual({ status: "error", code: "LICENSE_OAUTH_DENIED" });
        expect(await isPortClosed(redirectTo)).toBe(true);

        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain("Sensitive_Internal_Reason");
        expect(await w.close()).toBe(0);
      }

      // 5. Missing/empty code (/callback, /callback?foo=bar, /callback?code=)
      for (const suffix of ["", "?foo=bar", "?code="]) {
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const redirectTo = (startRes.ok as { redirect_to: string }).redirect_to;

        const errEvP = w.waitForEvent("license-google-auth", undefined, 5000);
        const res = await fetch(`${redirectTo}${suffix}`);
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await errEvP).toEqual({ status: "error", code: "LICENSE_OAUTH_INVALID_CALLBACK" });
        expect(await isPortClosed(redirectTo)).toBe(true);
        expect(await w.close()).toBe(0);
      }

      // 6. Exchange failures (HTTP 500 & HTTP 200 missing access_token/user)
      for (const mode of ["http500", "missing_fields"] as const) {
        exchangeMode = mode;
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const startRes = await w.call(1, "license.signInWithGoogle", {});
        const redirectTo = (startRes.ok as { redirect_to: string }).redirect_to;

        const errEvP = w.waitForEvent("license-google-auth", undefined, 5000);
        const res = await fetch(`${redirectTo}?code=fail_code_${mode}`);
        expect(res.status).toBe(502);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await errEvP).toEqual({ status: "error", code: "LICENSE_OAUTH_EXCHANGE_FAILED" });
        expect(await isPortClosed(redirectTo)).toBe(true);

        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain(`fail_code_${mode}`);
        for (const v of seenVerifiers) {
          expect(allOut).not.toContain(v);
        }
        expect(await w.close()).toBe(0);
      }
      exchangeMode = "ok";

      // 7. Cancel via license.cancelGoogleSignIn + re-start closes old port + signOut aborts listener
      {
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const s1 = await w.call(1, "license.signInWithGoogle", {});
        const redir1 = (s1.ok as { redirect_to: string }).redirect_to;

        const s2 = await w.call(2, "license.signInWithGoogle", {});
        const redir2 = (s2.ok as { redirect_to: string }).redirect_to;
        expect(redir2).not.toBe(redir1);
        expect(await isPortClosed(redir1)).toBe(true);

        const cancEvP = w.waitForEvent("license-google-auth", undefined, 4000);
        const canc1 = await w.call(3, "license.cancelGoogleSignIn", {});
        expect(canc1.ok).toEqual({ canceled: true });
        expect(await cancEvP).toEqual({ status: "canceled" });
        expect(await isPortClosed(redir2)).toBe(true);

        const canc2 = await w.call(4, "license.cancelGoogleSignIn", {});
        expect(canc2.ok).toEqual({ canceled: false });

        const s3 = await w.call(5, "license.signInWithGoogle", {});
        const redir3 = (s3.ok as { redirect_to: string }).redirect_to;
        await w.call(6, "license.signOut", {});
        expect(await isPortClosed(redir3)).toBe(true);

        expect(await w.close()).toBe(0);
      }

      // 8. Timeout (short timeout_ms = 800)
      {
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const tStart = Date.now();
        const startRes = await w.call(1, "license.signInWithGoogle", { timeout_ms: 800 });
        const ok = startRes.ok as { redirect_to: string; expires_in_ms: number };
        expect(ok.expires_in_ms).toBe(800);

        const toEv = await w.waitForEvent("license-google-auth", undefined, 4000);
        const elapsed = Date.now() - tStart;
        expect(toEv).toEqual({ status: "timeout", code: "LICENSE_OAUTH_TIMEOUT" });
        expect(elapsed).toBeGreaterThanOrEqual(700);
        expect(elapsed).toBeLessThan(3500);
        expect(await isPortClosed(ok.redirect_to)).toBe(true);

        expect(await w.close()).toBe(0);
      }
    } finally {
      mockSupabase.stop(true);
    }
  }, 30000);

  test("license.refresh & license.signOut: live GET /auth/v1/user, token rotation, offline grace (5xx & network down), 401/403 & banned_until revocation, logout", async () => {
    const ACCESS_1 = "tok_refresh_access_initial_111";
    const ACCESS_2 = "tok_refresh_access_rotated_222";
    const REFRESH_1 = "tok_refresh_secret_rt_333";
    const REFRESH_2 = "tok_refresh_secret_rt_444";
    const ANON_KEY = "test_refresh_anon_key_555";
    const USER_ID = "user-refresh-uuid-0001";
    const USER_EMAIL_1 = "member@rsale.test";
    const USER_EMAIL_2 = "updated@rsale.test";

    let activeAccess = ACCESS_1;
    let activeRefresh = REFRESH_1;
    let currentEmail = USER_EMAIL_1;
    let userMode: "ok" | "401_once" | "401_always" | "403" | "500" | "banned_utc" | "banned_tz" = "ok";
    let refreshMode: "ok" | "401" | "503" = "ok";
    let logoutCalled = false;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";

        if (req.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
          const body = (await req.json()) as { refresh_token?: string };
          if (refreshMode === "503") {
            return Response.json({ error: "unavailable" }, { status: 503 });
          }
          if (refreshMode === "401" || body.refresh_token !== activeRefresh) {
            return Response.json({ error: "invalid_grant" }, { status: 401 });
          }
          activeAccess = ACCESS_2;
          activeRefresh = REFRESH_2;
          return Response.json({
            access_token: activeAccess,
            refresh_token: activeRefresh,
            expires_in: 3600,
            user: { id: USER_ID, email: currentEmail },
          });
        }

        if (req.method === "GET" && url.pathname === "/auth/v1/user") {
          if (userMode === "500") {
            return Response.json({ error: "internal" }, { status: 500 });
          }
          if (userMode === "403") {
            return Response.json({ error: "user_banned" }, { status: 403 });
          }
          if (userMode === "401_once") {
            userMode = "ok";
            return Response.json({ error: "expired" }, { status: 401 });
          }
          if (userMode === "401_always") {
            return Response.json({ error: "revoked" }, { status: 401 });
          }
          if (auth !== `Bearer ${activeAccess}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          if (userMode === "banned_utc") {
            return Response.json({
              id: USER_ID,
              email: currentEmail,
              banned_until: "2099-06-15T12:00:00.500000Z",
            });
          }
          if (userMode === "banned_tz") {
            return Response.json({
              id: USER_ID,
              email: currentEmail,
              banned_until: "2099-06-15T19:00:00+07:00",
            });
          }
          return Response.json({ id: USER_ID, email: currentEmail, banned_until: null });
        }

        if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
          logoutCalled = true;
          return new Response("", { status: 204 });
        }

        return new Response("not found", { status: 404 });
      },
    });

    const writeVaultSession = (dir: string, sess: Record<string, unknown>) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const file = join(dir, "license_session.secret");
      writeFileSync(file, JSON.stringify(sess), { mode: 0o600 });
      chmodSync(file, 0o600);
      return file;
    };

    const baseEnv = {
      RSALE_LICENSE_BASE_URL: `http://127.0.0.1:${server.port}`,
      RSALE_SUPABASE_ANON_KEY: ANON_KEY,
    };

    try {
      // 1. Live 200 OK + email sync + reactive 401 rotation + 5xx offline grace + signOut
      {
        const sdir = join(tempRoot, "refresh-live");
        const secFile = writeVaultSession(sdir, {
          access_token: ACCESS_1,
          refresh_token: REFRESH_1,
          expires_at: 4102444800,
          user: { id: USER_ID, email: USER_EMAIL_1 },
        });

        const w = new LicenseWorkerHarness(["--secret-store", "file", "--secrets-dir", sdir], baseEnv);

        // Live 200 OK updates email and sets authenticated
        currentEmail = USER_EMAIL_2;
        const r1 = await w.call(1, "license.refresh", {});
        expect(r1.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL_2 },
          verification: { allowed: true, reason: "authenticated" },
        });
        const ev1 = await w.waitForEvent("license-changed", (d) => d.reason === "authenticated");
        expect(ev1).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          reason: "authenticated",
          user: { id: USER_ID, email: USER_EMAIL_2 },
        });

        // 401 on GET /auth/v1/user -> automatic refresh_token rotation -> retry succeeds!
        userMode = "401_once";
        const r2 = await w.call(2, "license.refresh", {});
        expect(r2.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL_2 },
          verification: { allowed: true, reason: "authenticated" },
        });
        expect(activeAccess).toBe(ACCESS_2);
        const persisted = JSON.parse(await Bun.file(secFile).text()) as { access_token: string; refresh_token: string; user: { email: string } };
        expect(persisted.access_token).toBe(ACCESS_2);
        expect(persisted.refresh_token).toBe(REFRESH_2);
        expect(persisted.user.email).toBe(USER_EMAIL_2);

        // 500 server error -> OFFLINE GRACE (does NOT delete vault file!)
        userMode = "500";
        const r3 = await w.call(3, "license.refresh", {});
        expect(r3.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL_2 },
          verification: { allowed: true, reason: "offline_grace" },
        });
        expect(existsSync(secFile)).toBe(true);
        const evOff = await w.waitForEvent("license-changed", (d) => d.reason === "offline_grace");
        expect(evOff).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          reason: "offline_grace",
          user: { id: USER_ID, email: USER_EMAIL_2 },
        });

        // Cached license.status preserves offline_grace
        const stOff = await w.call(4, "license.status", {});
        expect(stOff.ok).toEqual({
          configured: true,
          authenticated: true,
          verified: true,
          user: { id: USER_ID, email: USER_EMAIL_2 },
          verification: { allowed: true, reason: "offline_grace" },
        });
        userMode = "ok";

        // signOut -> POST /auth/v1/logout + deletes vault + emits license-changed with user:null
        const rOut = await w.call(5, "license.signOut", {});
        expect(rOut.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(logoutCalled).toBe(true);
        expect(existsSync(secFile)).toBe(false);
        const evOut = await w.waitForEvent("license-changed", (d) => d.authenticated === false);
        expect(evOut).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          reason: "unauthenticated",
          user: null,
        });

        // Zero secret leakage
        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        for (const s of [ACCESS_1, ACCESS_2, REFRESH_1, REFRESH_2, ANON_KEY]) {
          expect(allOut).not.toContain(s);
        }
        expect(await w.close()).toBe(0);
      }

      // 2. 401 with rejected refresh_token -> revokes session & deletes vault
      {
        activeAccess = ACCESS_1;
        activeRefresh = REFRESH_1;
        userMode = "401_always";
        refreshMode = "401";
        const sdir = join(tempRoot, "refresh-401");
        const secFile = writeVaultSession(sdir, {
          access_token: ACCESS_1,
          refresh_token: REFRESH_1,
          expires_at: 4102444800,
          user: { id: USER_ID, email: USER_EMAIL_1 },
        });

        const w = new LicenseWorkerHarness(["--secret-store", "file", "--secrets-dir", sdir], baseEnv);
        const r = await w.call(1, "license.refresh", {});
        expect(r.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(existsSync(secFile)).toBe(false);
        const ev = await w.waitForEvent("license-changed", (d) => d.authenticated === false);
        expect(ev.user).toBeNull();
        expect(await w.close()).toBe(0);
        userMode = "ok";
        refreshMode = "ok";
      }

      // 3. 403 on GET /auth/v1/user -> revokes session & deletes vault
      {
        userMode = "403";
        const sdir = join(tempRoot, "refresh-403");
        const secFile = writeVaultSession(sdir, {
          access_token: ACCESS_1,
          refresh_token: REFRESH_1,
          expires_at: 4102444800,
          user: { id: USER_ID, email: USER_EMAIL_1 },
        });

        const w = new LicenseWorkerHarness(["--secret-store", "file", "--secrets-dir", sdir], baseEnv);
        const r = await w.call(1, "license.refresh", {});
        expect(r.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(existsSync(secFile)).toBe(false);
        expect(await w.close()).toBe(0);
        userMode = "ok";
      }

      // 4. banned_until in future (UTC fractional & +07:00 offset) -> revokes session & deletes vault
      for (const mode of ["banned_utc", "banned_tz"] as const) {
        userMode = mode;
        const sdir = join(tempRoot, `refresh-${mode}`);
        const secFile = writeVaultSession(sdir, {
          access_token: ACCESS_1,
          refresh_token: REFRESH_1,
          expires_at: 4102444800,
          user: { id: USER_ID, email: USER_EMAIL_1 },
        });

        const w = new LicenseWorkerHarness(["--secret-store", "file", "--secrets-dir", sdir], baseEnv);
        const r = await w.call(1, "license.refresh", {});
        expect(r.ok).toEqual({
          configured: true,
          authenticated: false,
          verified: false,
          user: null,
          verification: { allowed: false, reason: "unauthenticated" },
        });
        expect(existsSync(secFile)).toBe(false);
        const ev = await w.waitForEvent("license-changed", (d) => d.authenticated === false);
        expect(ev.user).toBeNull();
        expect(await w.close()).toBe(0);
      }
      userMode = "ok";
    } finally {
      server.stop(true);
    }

    // 5. Connection refused (server stopped -> true transient network error) -> OFFLINE GRACE, vault kept!
    {
      const sdir = join(tempRoot, "refresh-netdown");
      const secFile = writeVaultSession(sdir, {
        access_token: ACCESS_1,
        refresh_token: REFRESH_1,
        expires_at: 1000, // expired token + unreachable network still keeps offline grace!
        user: { id: USER_ID, email: USER_EMAIL_1 },
      });

      const w = new LicenseWorkerHarness(["--secret-store", "file", "--secrets-dir", sdir], baseEnv);
      const r = await w.call(1, "license.refresh", {});
      expect(r.ok).toEqual({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: USER_ID, email: USER_EMAIL_1 },
        verification: { allowed: true, reason: "offline_grace" },
      });
      expect(existsSync(secFile)).toBe(true);
      expect(await w.close()).toBe(0);
    }
  }, 20000);

  test("secret_vault security: file O_NOFOLLOW symlink refusal, 0644 refusal, 64 KiB read/write cap, env mode, and keyring mode", async () => {
    const VALID_TOKEN = "tok_env_and_file_check";
    const VALID_REFRESH = "tok_env_and_file_refresh";
    const USER_ID = "u-sec-1";
    const USER_EMAIL = "sec@rsale.test";
    let returnOversizedToken = false;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") {
          return Response.json({
            access_token: returnOversizedToken ? "x".repeat(66000) : VALID_TOKEN,
            refresh_token: VALID_REFRESH,
            expires_in: 3600,
            user: { id: USER_ID, email: USER_EMAIL },
          });
        }
        if (req.method === "GET" && url.pathname === "/auth/v1/user") {
          if (req.headers.get("authorization") === `Bearer ${VALID_TOKEN}`) {
            return Response.json({ id: USER_ID, email: USER_EMAIL });
          }
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
          return new Response("", { status: 204 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const baseEnv = {
      RSALE_LICENSE_BASE_URL: `http://127.0.0.1:${server.port}`,
      RSALE_SUPABASE_ANON_KEY: "test_key_sec",
      RSALE_OAUTH_NO_BROWSER: "1",
    };

    const validSessionJson = JSON.stringify({
      access_token: VALID_TOKEN,
      refresh_token: VALID_REFRESH,
      user: { id: USER_ID, email: USER_EMAIL },
    });

    try {
      // A. Symlink refusal (O_NOFOLLOW)
      const symDir = join(tempRoot, "sec-symlink");
      mkdirSync(symDir, { recursive: true, mode: 0o700 });
      const realTarget = join(tempRoot, "real_target.txt");
      writeFileSync(realTarget, validSessionJson, { mode: 0o600 });
      chmodSync(realTarget, 0o600);
      symlinkSync(realTarget, join(symDir, "license_session.secret"));

      const wSym = new LicenseWorkerHarness(
        ["--secret-store", "file", "--secrets-dir", symDir],
        baseEnv,
      );
      const rSym = await wSym.call(1, "license.refresh", {});
      expect(rSym.ok).toEqual({
        configured: true,
        authenticated: false,
        verified: false,
        user: null,
        verification: { allowed: false, reason: "unauthenticated" },
      });
      expect(await wSym.close()).toBe(0);

      // B. Insecure permissions (0644) refusal
      const permDir = join(tempRoot, "sec-perm");
      mkdirSync(permDir, { recursive: true, mode: 0o700 });
      const permFile = join(permDir, "license_session.secret");
      writeFileSync(permFile, validSessionJson);
      chmodSync(permFile, 0o644);

      const wPerm = new LicenseWorkerHarness(
        ["--secret-store", "file", "--secrets-dir", permDir],
        baseEnv,
      );
      const rPerm = await wPerm.call(1, "license.refresh", {});
      expect((rPerm.ok as { verified: boolean }).verified).toBe(false);
      expect(await wPerm.close()).toBe(0);

      // C. Hard 64 KiB cap on READ (> 65536 bytes refused)
      const bigReadDir = join(tempRoot, "sec-bigread");
      mkdirSync(bigReadDir, { recursive: true, mode: 0o700 });
      const bigFile = join(bigReadDir, "license_session.secret");
      writeFileSync(bigFile, " ".repeat(65537));
      chmodSync(bigFile, 0o600);

      const wBigR = new LicenseWorkerHarness(
        ["--secret-store", "file", "--secrets-dir", bigReadDir],
        baseEnv,
      );
      const rBigR = await wBigR.call(1, "license.refresh", {});
      expect((rBigR.ok as { verified: boolean }).verified).toBe(false);
      expect(await wBigR.close()).toBe(0);

      // D. Hard 64 KiB cap on WRITE (> 65536 bytes refused during Google PKCE persist)
      returnOversizedToken = true;
      const bigWriteDir = join(tempRoot, "sec-bigwrite");
      const wBigW = new LicenseWorkerHarness(
        ["--secret-store", "file", "--secrets-dir", bigWriteDir],
        baseEnv,
      );
      const sBigW = await wBigW.call(1, "license.signInWithGoogle", {});
      const redirBigW = (sBigW.ok as { redirect_to: string }).redirect_to;
      const evBigWP = wBigW.waitForEvent("license-google-auth", undefined, 5000);
      const cbBigW = await fetch(`${redirBigW}?code=oversized_token_code`);
      expect(cbBigW.status).toBe(502);
      expect(await evBigWP).toEqual({ status: "error", code: "LICENSE_OAUTH_EXCHANGE_FAILED" });
      expect(existsSync(join(bigWriteDir, "license_session.secret"))).toBe(false);
      expect(await wBigW.close()).toBe(0);
      returnOversizedToken = false;

      // E. `env` backend: loads RUSTSALE_SECRET_LICENSE_SESSION cleanly & stays read-only on Google sign-in
      const wEnv = new LicenseWorkerHarness(["--secret-store", "env"], {
        ...baseEnv,
        RUSTSALE_SECRET_LICENSE_SESSION: validSessionJson,
      });
      const rEnv = await wEnv.call(1, "license.refresh", {});
      expect(rEnv.ok).toEqual({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: USER_ID, email: USER_EMAIL },
        verification: { allowed: true, reason: "authenticated" },
      });
      const sEnv = await wEnv.call(2, "license.signInWithGoogle", {});
      const redirEnv = (sEnv.ok as { redirect_to: string }).redirect_to;
      const doneEnvP = wEnv.waitForEvent("license-google-auth", (d) => d.status === "completed", 5000);
      const cbEnv = await fetch(`${redirEnv}?code=env_mode_code`);
      expect(cbEnv.status).toBe(200);
      expect(await doneEnvP).toEqual({ status: "completed" });
      expect(wEnv.stderrText).not.toContain(VALID_TOKEN);
      expect(await wEnv.close()).toBe(0);

      // F. `keyring` backend: mock `secret-tool` verifies stdin pipe (never argv), restart restore, and signOut clear
      const fakeBinDir = join(tempRoot, "fake-bin");
      const fakeStoreFile = join(tempRoot, "fake-keyring.dat");
      const fakeArgvLog = join(tempRoot, "fake-keyring-argv.log");
      mkdirSync(fakeBinDir, { recursive: true });
      const fakeSecretTool = join(fakeBinDir, "secret-tool");
      writeFileSync(
        fakeSecretTool,
        `#!/bin/sh
echo "$*" >> "${fakeArgvLog}"
case "$1" in
  store)
    cat > "${fakeStoreFile}"
    exit 0
    ;;
  lookup)
    if [ -f "${fakeStoreFile}" ]; then
      cat "${fakeStoreFile}"
      printf "\\n"
      exit 0
    fi
    exit 1
    ;;
  clear)
    rm -f "${fakeStoreFile}"
    exit 0
    ;;
esac
exit 2
`,
        { mode: 0o755 },
      );
      chmodSync(fakeSecretTool, 0o755);

      const krEnv = {
        ...baseEnv,
        PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };
      const wKr1 = new LicenseWorkerHarness(["--secret-store", "keyring"], krEnv);
      const sKr1 = await wKr1.call(1, "license.signInWithGoogle", {});
      const redirKr1 = (sKr1.ok as { redirect_to: string }).redirect_to;
      const doneKrP = wKr1.waitForEvent("license-google-auth", (d) => d.status === "completed", 5000);
      const cbKr1 = await fetch(`${redirKr1}?code=kr_secret_code`);
      expect(cbKr1.status).toBe(200);
      expect(await doneKrP).toEqual({ status: "completed" });
      expect(existsSync(fakeStoreFile)).toBe(true);
      const argvLogText = await Bun.file(fakeArgvLog).text();
      expect(argvLogText).toContain("store --label=rustsale service rustsale-v3-dev username license_session");
      expect(argvLogText).not.toContain(VALID_TOKEN);
      expect(argvLogText).not.toContain(VALID_REFRESH);
      expect(await wKr1.close()).toBe(0);

      // Restart in keyring mode -> lookup restores session, signOut clears it
      const wKr2 = new LicenseWorkerHarness(["--secret-store", "keyring"], krEnv);
      const rKrRef = await wKr2.call(1, "license.refresh", {});
      expect(rKrRef.ok).toEqual({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: USER_ID, email: USER_EMAIL },
        verification: { allowed: true, reason: "authenticated" },
      });
      const rKrOut = await wKr2.call(2, "license.signOut", {});
      expect((rKrOut.ok as { authenticated: boolean; verified: boolean }).authenticated).toBe(false);
      expect((rKrOut.ok as { verified: boolean }).verified).toBe(false);
      expect(existsSync(fakeStoreFile)).toBe(false);
      expect(await wKr2.close()).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("HTTPS/TLS transport via stdlib/tls.rul over loopback self-signed server", async () => {
    const certPath = join(tempRoot, "tls-cert.pem");
    const keyPath = join(tempRoot, "tls-key.pem");
    const gen = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
    ]);
    expect(gen.exitCode).toBe(0);

    const TLS_TOKEN = "tok_tls_loopback_valid";
    const httpsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: Bun.file(keyPath),
        cert: Bun.file(certPath),
      },
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/v1/user" && req.headers.get("authorization") === `Bearer ${TLS_TOKEN}`) {
          return Response.json({ id: "tls-user-1", email: "tls@example.com" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const w = new LicenseWorkerHarness(["--secret-store", "env"], {
        RSALE_LICENSE_BASE_URL: `https://127.0.0.1:${httpsServer.port}`,
        RSALE_SUPABASE_ANON_KEY: "tls_loopback_key",
        RUSTSALE_SECRET_LICENSE_SESSION: JSON.stringify({
          access_token: TLS_TOKEN,
          user: { id: "tls-user-1", email: "tls@example.com" },
        }),
      });
      const res = await w.call(1, "license.refresh", {});
      expect(res.ok).toEqual({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: "tls-user-1", email: "tls@example.com" },
        verification: { allowed: true, reason: "authenticated" },
      });
      expect(await w.close()).toBe(0);
    } finally {
      httpsServer.stop(true);
    }
  });

  test("TLS 1.3 multi-record (>2 KiB) burst + immediate close & OpenSSL err-queue recovery", async () => {
    const certPath = join(tempRoot, "tls13-multi-cert.pem");
    const keyPath = join(tempRoot, "tls13-multi-key.pem");
    const statsPath = join(tempRoot, "tls13-multi-stats.json");
    const serverScriptPath = join(tempRoot, "tls13_multirecord_server.py");

    const gen = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
    ]);
    expect(gen.exitCode).toBe(0);

    const EXPIRED_TOKEN = "tok_expired_tls13_initial_000";
    const REFRESH_TOKEN = "tok_refresh_tls13_secret_111";
    const ROTATED_TOKEN = "tok_rotated_tls13_" + "a".repeat(900);
    const USER_ID = "user-tls13-uuid-0001";
    const USER_EMAIL = "tls13@rsale.test";
    const ANON_KEY = "tls13_loopback_anon_key";

    const pyServer = `import json, socket, ssl, sys, threading

cert_path = sys.argv[1]
key_path = sys.argv[2]
stats_path = sys.argv[3]

REFRESH_TOKEN = ${JSON.stringify(REFRESH_TOKEN)}
ROTATED_TOKEN = ${JSON.stringify(ROTATED_TOKEN)}
USER_ID = ${JSON.stringify(USER_ID)}
USER_EMAIL = ${JSON.stringify(USER_EMAIL)}

ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.minimum_version = ssl.TLSVersion.TLSv1_3
ctx.maximum_version = ssl.TLSVersion.TLSv1_3
ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)

stats = {
    "tls_versions": [],
    "records_by_path": {},
    "refresh_hits": 0,
    "user_hits": 0,
    "poison_injected": 0,
}
lock = threading.Lock()
state = {"poison_once": True}

def save_stats():
    with open(stats_path, "w", encoding="utf-8") as f:
        json.dump(stats, f)

def build_refresh_raw_json():
    meta_pad = "M" * 1600
    obj = {
        "access_token": ROTATED_TOKEN,
        "token_type": "bearer",
        "expires_in": 3600,
        "expires_at": 4102444800,
        "refresh_token": REFRESH_TOKEN,
        "user": {
            "id": USER_ID,
            "email": USER_EMAIL,
            "app_metadata": {"provider": "google", "providers": ["google"], "padding": meta_pad},
        },
    }
    raw = json.dumps(obj)
    assert len(raw.encode("utf-8")) > 2048
    return raw

def build_user_raw_json():
    meta_pad = "U" * 2400
    obj = {
        "id": USER_ID,
        "email": USER_EMAIL,
        "banned_until": None,
        "user_metadata": {"provider": "google", "padding": meta_pad},
    }
    raw = json.dumps(obj)
    assert len(raw.encode("utf-8")) > 2048
    return raw

def read_http_request(tls_sock):
    buf = b""
    while b"\\r\\n\\r\\n" not in buf:
        chunk = tls_sock.recv(4096)
        if not chunk:
            break
        buf += chunk
    if b"\\r\\n\\r\\n" not in buf:
        return None, None, {}, b""
    head, rest = buf.split(b"\\r\\n\\r\\n", 1)
    lines = head.decode("iso-8859-1").split("\\r\\n")
    parts = lines[0].split(" ")
    method = parts[0]
    target = parts[1] if len(parts) > 1 else "/"
    headers = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    clen = int(headers.get("content-length", "0"))
    while len(rest) < clen:
        chunk = tls_sock.recv(4096)
        if not chunk:
            break
        rest += chunk
    return method, target, headers, rest[:clen]

def send_multirecord_burst(tls_sock, status_line, body_str, chunk_size=650):
    body = body_str.encode("utf-8")
    hdr = (
        f"HTTP/1.1 {status_line}\\r\\n"
        "Content-Type: application/json\\r\\n"
        f"Content-Length: {len(body)}\\r\\n"
        "Connection: close\\r\\n"
        "\\r\\n"
    ).encode("ascii")
    payload = hdr + body
    tls_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_CORK, 1)
    records = 0
    for i in range(0, len(payload), chunk_size):
        tls_sock.sendall(payload[i:i + chunk_size])
        records += 1
    tls_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_CORK, 0)
    return records

def handle(conn):
    try:
        with lock:
            do_poison = state["poison_once"]
            if do_poison:
                state["poison_once"] = False
                stats["poison_injected"] += 1
                save_stats()
        if do_poison:
            # Deliberately send invalid non-TLS bytes to poison OpenSSL thread error queue
            conn.recv(4096)
            conn.sendall(b"HTTP/1.1 400 Bad TLS Record For Queue Test\\r\\n\\r\\n")
            conn.close()
            return

        tls_sock = ctx.wrap_socket(conn, server_side=True)
        ver = tls_sock.version()
        method, target, headers, body = read_http_request(tls_sock)
        if not method:
            tls_sock.close()
            return
        path = target.split("?", 1)[0]
        query = target.split("?", 1)[1] if "?" in target else ""
        auth = headers.get("authorization", "")

        status_line = "404 Not Found"
        resp_body = '{"error":"not_found"}'

        if method == "POST" and path == "/auth/v1/token" and "grant_type=refresh_token" in query:
            req_obj = json.loads(body.decode("utf-8"))
            if req_obj.get("refresh_token") == REFRESH_TOKEN:
                status_line = "200 OK"
                resp_body = build_refresh_raw_json()
                with lock:
                    stats["refresh_hits"] += 1
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"invalid_grant"}'
        elif method == "GET" and path == "/auth/v1/user":
            if auth == f"Bearer {ROTATED_TOKEN}":
                status_line = "200 OK"
                resp_body = build_user_raw_json()
                with lock:
                    stats["user_hits"] += 1
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"expired"}'

        rec_count = send_multirecord_burst(tls_sock, status_line, resp_body, chunk_size=650)
        with lock:
            stats["tls_versions"].append(ver)
            stats["records_by_path"].setdefault(f"{method} {path}", []).append(rec_count)
            save_stats()
        tls_sock.close()
    except Exception as e:
        sys.stderr.write(f"server error: {e}\\n")
        sys.stderr.flush()
    finally:
        try:
            conn.close()
        except Exception:
            pass

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0))
port = srv.getsockname()[1]
srv.listen(32)
print(f"READY {port}", flush=True)

while True:
    c, _ = srv.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
`;
    writeFileSync(serverScriptPath, pyServer, "utf8");

    const pyProc = Bun.spawn(["python3", "-u", serverScriptPath, certPath, keyPath, statsPath], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const reader = pyProc.stdout.getReader();
    const decoder = new TextDecoder();
    let readyLine = "";
    while (!readyLine.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      readyLine += decoder.decode(value, { stream: true });
    }
    reader.releaseLock();
    const m = /^READY (\d+)/.exec(readyLine.trim());
    expect(m).not.toBeNull();
    const port = Number(m![1]);

    const expiredSessionJson = JSON.stringify({
      access_token: EXPIRED_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_at: 1000, // expired -> triggers proactive refresh_token (conn #1 poisoned -> conn #2 GET /user 401 -> conn #3 refresh_token -> conn #4 GET /user 200!)
      user: { id: USER_ID, email: USER_EMAIL },
    });

    const w = new LicenseWorkerHarness(["--secret-store", "env"], {
      RSALE_LICENSE_BASE_URL: `https://127.0.0.1:${port}`,
      RSALE_SUPABASE_ANON_KEY: ANON_KEY,
      RUSTSALE_SECRET_LICENSE_SESSION: expiredSessionJson,
    });

    try {
      const refRes = await w.call(1, "license.refresh", {});
      expect(refRes.ok).toEqual({
        configured: true,
        authenticated: true,
        verified: true,
        user: { id: USER_ID, email: USER_EMAIL },
        verification: { allowed: true, reason: "authenticated" },
      });
      expect(await w.close()).toBe(0);

      const stats = JSON.parse(await Bun.file(statsPath).text()) as {
        tls_versions: string[];
        records_by_path: Record<string, number[]>;
        refresh_hits: number;
        user_hits: number;
        poison_injected: number;
      };
      expect(stats.poison_injected).toBe(1);
      expect(stats.tls_versions.length).toBeGreaterThanOrEqual(3);
      for (const v of stats.tls_versions) {
        expect(v).toBe("TLSv1.3");
      }
      expect(stats.records_by_path["POST /auth/v1/token"]?.[0]).toBeGreaterThanOrEqual(3);
      expect(stats.records_by_path["GET /auth/v1/user"]?.at(-1)).toBeGreaterThanOrEqual(3);
      expect(stats.refresh_hits).toBeGreaterThanOrEqual(1);
      expect(stats.user_hits).toBeGreaterThanOrEqual(1);
    } finally {
      pyProc.kill();
      await pyProc.exited;
    }
  }, 20000);

  test("compile-time Supabase baking: grep -aqF parity, RSALE_SUPABASE_* + RUSTSALE_SUPABASE_* + VITE_SUPABASE_* compat, fail-closed rejections, and runtime override", async () => {
    const baseBuildEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || `${process.env.HOME}/.cargo/bin/rul`,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR ?? "/home/arch/Project/rul/stdlib",
    };

    const bakedUrl = "https://baked-rsale-check.supabase.co";
    const bakedAnonJwt = makeJwt({ role: "anon", iss: "supabase", ref: "bakedrsale" });

    // 1. Primary RSALE_SUPABASE_* env vars
    const rsaleOutDir = join(tempRoot, "baked-rsale-bin");
    const rsaleBin = join(rsaleOutDir, "rsale-license-worker");
    const buildRsale = Bun.spawnSync(["bash", BUILD_SCRIPT, rsaleOutDir], {
      env: {
        ...baseBuildEnv,
        RSALE_SUPABASE_URL: bakedUrl,
        RSALE_SUPABASE_ANON_KEY: bakedAnonJwt,
      },
    });
    expect(buildRsale.exitCode).toBe(0);
    expect(existsSync(rsaleBin)).toBe(true);
    expect(existsSync(join(rsaleOutDir, "license_baked.rul"))).toBe(false);
    expect(existsSync(join(rsaleOutDir, "rsale-license-worker.rl"))).toBe(false);

    // Exact assert_supabase_baked check (grep -aqF) for both URL and anon key
    for (const needle of [bakedUrl, bakedAnonJwt]) {
      const grepRes = Bun.spawnSync(
        ["bash", "-c", 'grep -aqF -f <(printf "%s\\n" "$1") "$2"', "_", needle, rsaleBin],
      );
      expect(grepRes.exitCode).toBe(0);
    }

    // Running baked binary with completely clean env still returns configured: true
    const wClean = new LicenseWorkerHarness(["--secret-store", "env"], {}, rsaleBin);
    const stClean = await wClean.call(1, "license.status", {});
    expect(stClean.ok).toEqual({
      configured: true,
      authenticated: false,
      verified: false,
      user: null,
      verification: { allowed: false, reason: "unauthenticated" },
    });
    expect(await wClean.close()).toBe(0);

    // 2. Legacy RUSTSALE_SUPABASE_* fallback
    const legacyOutDir = join(tempRoot, "baked-legacy-bin");
    const legacyBin = join(legacyOutDir, "rsale-license-worker");
    const legacyUrl = "https://legacy-fallback.supabase.co";
    const legacyJwt = makeJwt({ role: "anon", iss: "supabase", ref: "legacy" });
    const buildLegacy = Bun.spawnSync(["bash", BUILD_SCRIPT, legacyOutDir], {
      env: {
        ...baseBuildEnv,
        RUSTSALE_SUPABASE_URL: legacyUrl,
        RUSTSALE_SUPABASE_ANON_KEY: legacyJwt,
      },
    });
    expect(buildLegacy.exitCode).toBe(0);
    for (const needle of [legacyUrl, legacyJwt]) {
      const grepRes = Bun.spawnSync(
        ["bash", "-c", 'grep -aqF -f <(printf "%s\\n" "$1") "$2"', "_", needle, legacyBin],
      );
      expect(grepRes.exitCode).toBe(0);
    }
    const wLeg = new LicenseWorkerHarness(["--secret-store", "env"], {}, legacyBin);
    expect(((await wLeg.call(1, "license.status", {})).ok as { configured: boolean }).configured).toBe(true);
    expect(await wLeg.close()).toBe(0);

    // 3. VITE_SUPABASE_* fallback (used by build-deb.yml)
    const viteOutDir = join(tempRoot, "baked-vite-bin");
    const viteBin = join(viteOutDir, "rsale-license-worker");
    const viteUrl = "https://vite-fallback.supabase.co";
    const viteKey = "sb_publishable_valid_key_001";
    const buildVite = Bun.spawnSync(["bash", BUILD_SCRIPT, viteOutDir], {
      env: {
        ...baseBuildEnv,
        VITE_SUPABASE_URL: viteUrl,
        VITE_SUPABASE_ANON_KEY: viteKey,
      },
    });
    expect(buildVite.exitCode).toBe(0);
    for (const needle of [viteUrl, viteKey]) {
      const grepRes = Bun.spawnSync(
        ["bash", "-c", 'grep -aqF -f <(printf "%s\\n" "$1") "$2"', "_", needle, viteBin],
      );
      expect(grepRes.exitCode).toBe(0);
    }
    const wVite = new LicenseWorkerHarness(["--secret-store", "env"], {}, viteBin);
    expect(((await wVite.call(1, "license.status", {})).ok as { configured: boolean }).configured).toBe(true);
    expect(await wVite.close()).toBe(0);

    // 4. Runtime env overrides baked config cleanly
    let seenApiKey = "";
    const OVERRIDE_TOK = "tok_runtime_override_ok";
    const overrideServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/auth/v1/user") {
          seenApiKey = req.headers.get("apikey") ?? "";
          return Response.json({ id: "override-u1", email: "override@example.com" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const wOverride = new LicenseWorkerHarness(
        ["--secret-store", "env"],
        {
          RSALE_SUPABASE_URL: `http://127.0.0.1:${overrideServer.port}`,
          RSALE_SUPABASE_ANON_KEY: "runtime_override_key",
          RUSTSALE_SECRET_LICENSE_SESSION: JSON.stringify({
            access_token: OVERRIDE_TOK,
            user: { id: "override-u1", email: "override@example.com" },
          }),
        },
        rsaleBin,
      );
      const refRes = await wOverride.call(1, "license.refresh", {});
      expect((refRes.ok as { verified: boolean }).verified).toBe(true);
      expect(seenApiKey).toBe("runtime_override_key");
      expect(await wOverride.close()).toBe(0);
    } finally {
      overrideServer.stop(true);
    }

    // 5. Fail-closed build rejections (non-zero exit + zero secret leakage)
    const serviceRoleJwt = makeJwt({ role: "service_role", iss: "supabase" });
    const secretKey = "sb_secret_super_sensitive_value_999";
    const badBuilds: Array<{ label: string; env: Record<string, string>; forbiddenLeak?: string }> = [
      {
        label: "sb_secret_ key",
        env: { RSALE_SUPABASE_URL: bakedUrl, RSALE_SUPABASE_ANON_KEY: secretKey },
        forbiddenLeak: secretKey,
      },
      {
        label: "service_role JWT",
        env: { RSALE_SUPABASE_URL: bakedUrl, RSALE_SUPABASE_ANON_KEY: serviceRoleJwt },
        forbiddenLeak: serviceRoleJwt,
      },
      {
        label: "non-HTTPS remote URL",
        env: { RUSTSALE_SUPABASE_URL: "http://remote.supabase.co", RUSTSALE_SUPABASE_ANON_KEY: bakedAnonJwt },
        forbiddenLeak: bakedAnonJwt,
      },
      {
        label: "half-configured (URL without key)",
        env: { RSALE_SUPABASE_URL: bakedUrl },
      },
      {
        label: "newline injection in key",
        env: { RSALE_SUPABASE_URL: bakedUrl, RSALE_SUPABASE_ANON_KEY: `${bakedAnonJwt}\nX-Evil: 1` },
        forbiddenLeak: bakedAnonJwt,
      },
    ];
    for (const bad of badBuilds) {
      const failDir = join(tempRoot, `bad-bake-${bad.label.replace(/[^a-z0-9]/gi, "_")}`);
      const res = Bun.spawnSync(["bash", BUILD_SCRIPT, failDir], {
        env: { ...baseBuildEnv, ...bad.env },
      });
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(failDir, "rsale-license-worker"))).toBe(false);
      const combined = res.stdout.toString() + res.stderr.toString();
      if (bad.forbiddenLeak) {
        expect(combined).not.toContain(bad.forbiddenLeak);
      }
    }
  }, 25000);

  test("RS #740: license.prepareUserWorkspace fail-closed validation, one-time legacy migration, User B empty workspace, and cross-platform OAuth browser fallbacks", async () => {
    const USER_A = "11111111-2222-4333-8444-555555555555";
    const USER_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const loopbackEnv = {
      RSALE_SUPABASE_URL: "http://127.0.0.1:19999",
      RSALE_SUPABASE_ANON_KEY: "test_loopback_anon_key",
      RSALE_OAUTH_NO_BROWSER: "1",
    };
    const writeSess = (dir: string, uid: string, email: string) => {
      const sdir = join(dir, "secrets");
      mkdirSync(sdir, { recursive: true, mode: 0o700 });
      chmodSync(sdir, 0o700);
      const sp = join(sdir, "license_session.secret");
      writeFileSync(
        sp,
        JSON.stringify({
          access_token: `tok_${uid}`,
          refresh_token: `rt_${uid}`,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: { id: uid, email },
        }),
        { mode: 0o600 },
      );
      chmodSync(sp, 0o600);
    };

    // 1. Cross-platform OAuth browser fallback commands in binary (xdg-open -> open -> explorer.exe)
    const binBytes = readFileSync(WORKER_BIN);
    expect(binBytes.includes(Buffer.from("xdg-open"))).toBe(true);
    expect(binBytes.includes(Buffer.from("open"))).toBe(true);
    expect(binBytes.includes(Buffer.from("explorer.exe"))).toBe(true);

    // 2. Validation: invalid UUIDs -> -100 INVALID_USER_ID; unauthenticated / mismatch -> -231; symlink -> -100 INVALID_USER_WORKSPACE
    const valDir = join(tempRoot, "rs740-val");
    mkdirSync(valDir, { recursive: true, mode: 0o700 });
    const wUnauth = new LicenseWorkerHarness(["--data-dir", valDir, "--secret-store", "file"], loopbackEnv);
    let seq = 1;
    for (const bad of [
      "",
      "not-a-uuid",
      USER_B.toUpperCase(),
      "11111111-2222-4333-8444-55555555555g",
      "11111111_2222-4333-8444-555555555555",
      "../11111-2222-4333-8444-555555555555",
      "11111111/2222-4333-8444-555555555555",
      "11111111\\2222-4333-8444-555555555555",
      "11111111:2222-4333-8444-555555555555",
      "11111111-2222-4333-8444-55555555555 ",
      `${USER_A}0`,
    ]) {
      expect((await wUnauth.call(seq++, "license.prepareUserWorkspace", { user_id: bad })).err).toEqual({
        code: -100,
        message: "INVALID_USER_ID",
      });
    }
    expect((await wUnauth.call(seq++, "license.prepareUserWorkspace", {})).err).toEqual({
      code: -100,
      message: "INVALID_USER_ID",
    });
    expect((await wUnauth.call(seq++, "license.prepareUserWorkspace", { user_id: USER_A })).err).toEqual({
      code: -231,
      message: "LICENSE_UNAUTHENTICATED",
    });
    expect(await wUnauth.close()).toBe(0);

    writeSess(valDir, USER_A, "a@example.com");
    const wAuth = new LicenseWorkerHarness(["--data-dir", valDir, "--secret-store", "file"], loopbackEnv);
    expect((await wAuth.call(1, "license.prepareUserWorkspace", { user_id: USER_B })).err).toEqual({
      code: -231,
      message: "LICENSE_UNAUTHENTICATED",
    });
    const outside = join(tempRoot, "rs740-outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(valDir, "users"));
    expect((await wAuth.call(2, "license.prepareUserWorkspace", { user_id: USER_A })).err).toEqual({
      code: -100,
      message: "INVALID_USER_WORKSPACE",
    });
    rmSync(join(valDir, "users"));
    mkdirSync(join(valDir, "users"), { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(valDir, "users", USER_A));
    expect((await wAuth.call(3, "license.prepareUserWorkspace", { user_id: USER_A })).err).toEqual({
      code: -100,
      message: "INVALID_USER_WORKSPACE",
    });
    rmSync(join(valDir, "users", USER_A));
    symlinkSync(join(outside, "fake-marker"), join(valDir, "users", ".legacy-migrated"));
    expect((await wAuth.call(4, "license.prepareUserWorkspace", { user_id: USER_A })).err).toEqual({
      code: -100,
      message: "INVALID_USER_WORKSPACE",
    });
    expect(await wAuth.close()).toBe(0);

    // 3. One-time legacy migration: User A inherits DB + sessions + channel secrets; root license_session & logs stay; User B gets empty workspace
    const migDir = join(tempRoot, "rs740-mig");
    mkdirSync(migDir, { recursive: true, mode: 0o700 });
    const ldb = new Database(join(migDir, "rustsale.db"));
    ldb.exec("CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO leads (name) VALUES ('Customer 1'), ('Customer 2');");
    ldb.close();
    writeFileSync(join(migDir, "rustsale.db-wal"), Buffer.from(""));
    writeFileSync(join(migDir, "rustsale.db-shm"), Buffer.from(""));
    writeSess(migDir, USER_A, "user-a@example.com");
    writeFileSync(join(migDir, "secrets", "license_session.bak"), "keep-at-root", { mode: 0o600 });
    writeFileSync(join(migDir, "secrets", "zalo_1.secret"), "zalo-secret-data", { mode: 0o600 });
    mkdirSync(join(migDir, "whatsapp-sessions"), { recursive: true });
    writeFileSync(join(migDir, "whatsapp-sessions", "wa1.db"), "wa-sess");
    mkdirSync(join(migDir, "logs"), { recursive: true });
    writeFileSync(join(migDir, "logs", "app.log"), "daemon log\n");
    writeFileSync(join(migDir, "storage.json"), '{"theme":"dark"}');

    const wA = new LicenseWorkerHarness(["--data-dir", migDir, "--secret-store", "file"], loopbackEnv);
    const userADir = join(migDir, "users", USER_A);
    expect((await wA.call(1, "license.prepareUserWorkspace", { user_id: USER_A })).ok).toEqual({
      user_id: USER_A,
      data_dir: userADir,
      migrated: true,
    });
    expect(statSync(join(migDir, "users")).mode & 0o777).toBe(0o700);
    expect(statSync(userADir).mode & 0o777).toBe(0o700);
    expect(statSync(join(migDir, "users", ".legacy-migrated")).mode & 0o777).toBe(0o600);
    expect(statSync(join(userADir, "secrets")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(migDir, "rustsale.db"))).toBe(false);
    expect(existsSync(join(userADir, "rsale.db"))).toBe(true);
    expect(existsSync(join(userADir, "rsale.db-wal"))).toBe(true);
    expect(existsSync(join(userADir, "rsale.db-shm"))).toBe(true);
    rmSync(join(userADir, "rsale.db-wal"));
    rmSync(join(userADir, "rsale.db-shm"));
    const mdb = new Database(join(userADir, "rsale.db"), { readonly: true });
    expect((mdb.query("SELECT name FROM leads ORDER BY id").all() as Array<{ name: string }>).map((r) => r.name)).toEqual([
      "Customer 1",
      "Customer 2",
    ]);
    mdb.close();
    expect(readFileSync(join(userADir, "secrets", "zalo_1.secret"), "utf8")).toBe("zalo-secret-data");
    expect(readFileSync(join(userADir, "whatsapp-sessions", "wa1.db"), "utf8")).toBe("wa-sess");
    expect(existsSync(join(migDir, "secrets", "license_session.secret"))).toBe(true);
    expect(existsSync(join(migDir, "secrets", "license_session.bak"))).toBe(true);
    expect(existsSync(join(userADir, "secrets", "license_session.secret"))).toBe(false);
    expect(readFileSync(join(migDir, "logs", "app.log"), "utf8")).toBe("daemon log\n");
    expect(readFileSync(join(migDir, "storage.json"), "utf8")).toBe('{"theme":"dark"}');

    // Idempotent second call -> migrated: false
    expect((await wA.call(2, "license.prepareUserWorkspace", { user_id: USER_A })).ok).toEqual({
      user_id: USER_A,
      data_dir: userADir,
      migrated: false,
    });
    expect(await wA.close()).toBe(0);

    // User B signs in -> empty workspace, migrated: false
    writeSess(migDir, USER_B, "user-b@example.com");
    const wB = new LicenseWorkerHarness(["--data-dir", migDir, "--secret-store", "file"], loopbackEnv);
    const userBDir = join(migDir, "users", USER_B);
    expect((await wB.call(1, "license.prepareUserWorkspace", { user_id: USER_B })).ok).toEqual({
      user_id: USER_B,
      data_dir: userBDir,
      migrated: false,
    });
    expect(readdirSync(userBDir)).toEqual([]);
    expect(await wB.close()).toBe(0);

    // 4. Fresh install writes marker and ignores symlink rustsale.db
    const freshDir = join(tempRoot, "rs740-fresh");
    mkdirSync(freshDir, { recursive: true, mode: 0o700 });
    const extTarget = join(tempRoot, "rs740-ext.db");
    writeFileSync(extTarget, "do-not-move");
    symlinkSync(extTarget, join(freshDir, "rustsale.db"));
    writeSess(freshDir, USER_A, "fresh@example.com");
    const wF = new LicenseWorkerHarness(["--data-dir", freshDir, "--secret-store", "file"], loopbackEnv);
    expect((await wF.call(1, "license.prepareUserWorkspace", { user_id: USER_A })).ok).toEqual({
      user_id: USER_A,
      data_dir: join(freshDir, "users", USER_A),
      migrated: false,
    });
    expect(existsSync(join(freshDir, "users", ".legacy-migrated"))).toBe(true);
    expect(lstatSync(join(freshDir, "rustsale.db")).isSymbolicLink()).toBe(true);
    expect(readFileSync(extTarget, "utf8")).toBe("do-not-move");
    expect(await wF.close()).toBe(0);

    // 5. B2 WAL integrity regression: existing users/<uid>/rsale.db MUST NOT steal root rustsale.db-wal / -shm / items
    const walGuardDir = join(tempRoot, "rs740-wal-guard");
    const wgUserDir = join(walGuardDir, "users", USER_A);
    mkdirSync(wgUserDir, { recursive: true, mode: 0o700 });
    const existingDstDb = new Database(join(wgUserDir, "rsale.db"));
    existingDstDb.exec("CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO leads (name) VALUES ('Existing Dest Lead');");
    existingDstDb.close();
    const rootOldDb = new Database(join(walGuardDir, "rustsale.db"));
    rootOldDb.exec("CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO leads (name) VALUES ('Root Legacy Lead');");
    rootOldDb.close();
    writeFileSync(join(walGuardDir, "rustsale.db-wal"), Buffer.from("ROOT_WAL_BYTES_DO_NOT_STEAL"));
    writeFileSync(join(walGuardDir, "rustsale.db-shm"), Buffer.from("ROOT_SHM_BYTES_DO_NOT_STEAL"));
    mkdirSync(join(walGuardDir, "whatsapp-sessions"), { recursive: true });
    writeFileSync(join(walGuardDir, "whatsapp-sessions", "root-wa.db"), "root-wa-keep");
    writeSess(walGuardDir, USER_A, "walguard@example.com");
    writeFileSync(join(walGuardDir, "secrets", "zalo_root.secret"), "root-zalo-keep", { mode: 0o600 });

    const wWal = new LicenseWorkerHarness(["--data-dir", walGuardDir, "--secret-store", "file"], loopbackEnv);
    expect((await wWal.call(1, "license.prepareUserWorkspace", { user_id: USER_A })).ok).toEqual({
      user_id: USER_A,
      data_dir: wgUserDir,
      migrated: false,
    });
    expect(await wWal.close()).toBe(0);

    // Root DB + WAL + SHM + items + channel secrets remain completely intact
    expect(existsSync(join(walGuardDir, "rustsale.db"))).toBe(true);
    expect(readFileSync(join(walGuardDir, "rustsale.db-wal"), "utf8")).toBe("ROOT_WAL_BYTES_DO_NOT_STEAL");
    expect(readFileSync(join(walGuardDir, "rustsale.db-shm"), "utf8")).toBe("ROOT_SHM_BYTES_DO_NOT_STEAL");
    expect(readFileSync(join(walGuardDir, "whatsapp-sessions", "root-wa.db"), "utf8")).toBe("root-wa-keep");
    expect(readFileSync(join(walGuardDir, "secrets", "zalo_root.secret"), "utf8")).toBe("root-zalo-keep");
    // Destination MUST NOT have stolen -wal/-shm/items/secrets, and its DB stays intact
    expect(existsSync(join(wgUserDir, "rsale.db-wal"))).toBe(false);
    expect(existsSync(join(wgUserDir, "rsale.db-shm"))).toBe(false);
    expect(existsSync(join(wgUserDir, "whatsapp-sessions"))).toBe(false);
    expect(existsSync(join(wgUserDir, "secrets", "zalo_root.secret"))).toBe(false);
    const wgCheck = new Database(join(wgUserDir, "rsale.db"), { readonly: true });
    expect((wgCheck.query("SELECT name FROM leads").all() as Array<{ name: string }>).map((r) => r.name)).toEqual([
      "Existing Dest Lead",
    ]);
    wgCheck.close();

    // 6. N1 CLI/env --data-dir validation: reject UNC paths (\\server\share, //server/share), `..` traversal, and relative paths
    const badDataDirs = [
      "\\\\server\\share\\rsale",
      "//server/share/rsale",
      "../escape",
      "..\\escape",
      "/tmp/rsale/../escape",
      "C:\\Users\\demo\\..\\escape",
      "relative/data-dir",
      "",
    ];
    for (const badDd of badDataDirs) {
      const rFlag = Bun.spawnSync([WORKER_BIN, "--data-dir", badDd, "--secret-store", "env"], {
        stdin: new Uint8Array(0),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(rFlag.exitCode).toBe(64);
      expect(rFlag.stderr.toString()).toContain("invalid --data-dir");
      const rEq = Bun.spawnSync([WORKER_BIN, `--data-dir=${badDd}`, "--secret-store", "env"], {
        stdin: new Uint8Array(0),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(rEq.exitCode).toBe(64);
      expect(rEq.stderr.toString()).toContain("invalid --data-dir");
      if (badDd.length > 0) {
        const rEnv = Bun.spawnSync([WORKER_BIN, "--secret-store", "env"], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", RSALE_DATA_DIR: badDd },
          stdin: new Uint8Array(0),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(rEnv.exitCode).toBe(64);
        expect(rEnv.stderr.toString()).toContain("invalid --data-dir");
      }
    }
  }, 20000);
});
