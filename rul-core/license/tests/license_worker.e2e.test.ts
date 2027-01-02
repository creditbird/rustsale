import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-license-worker.sh");
const BIN_OUT_DIR = "/tmp/toro-m1-bin";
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

let tempRoot = "";

beforeAll(() => {
  rmSync(BIN_OUT_DIR, { recursive: true, force: true });
  const build = Bun.spawnSync(["bash", BUILD_SCRIPT, BIN_OUT_DIR], {
    env: {
      ...process.env,
      RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || `${process.env.HOME}/.cargo/bin/rul`,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR ?? "/home/arch/Project/rul/stdlib",
    },
  });
  if (build.exitCode !== 0) {
    throw new Error(
      `build-rul-license-worker.sh failed (${build.exitCode}):\n${build.stderr.toString()}`,
    );
  }
  tempRoot = mkdtempSync(join(tmpdir(), "toro-m1-e2e-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  rmSync(BIN_OUT_DIR, { recursive: true, force: true });
});

describe("rsale-license-worker (RS-V4 #380 M1 pure Rul)", () => {
  test("binary hygiene: --version, 0 missing libs, 0 GUI libs via ldd", () => {
    expect(existsSync(WORKER_BIN)).toBe(true);
    const ver = Bun.spawnSync([WORKER_BIN, "--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rsale-license-worker 0.1.0");

    const ldd = Bun.spawnSync(["ldd", WORKER_BIN]);
    expect(ldd.exitCode).toBe(0);
    const lddOut = ldd.stdout.toString();
    expect(lddOut).not.toContain("not found");
    const forbiddenGui = /libgtk|libgdk|libwebkit|libX11|libxcb|libwayland|libcairo|libpango|libgio|libglib/i;
    expect(forbiddenGui.test(lddOut)).toBe(false);
    expect(lddOut).toContain("libc.so.6");
    expect(lddOut).toContain("libssl.so.3");
    expect(lddOut).toContain("libcrypto.so.3");
  });

  test("protocol framing, ping, worker.info, hardware_id parity, and fail-closed config validation", async () => {
    const hostname = "toro-test-host";
    const user = "toro-test-user";
    const expectedHash = createHash("sha256")
      .update(`linux:x86_64:${hostname}:${user}`)
      .digest("hex")
      .toUpperCase();
    const expectedHwid = `HWID-${expectedHash.slice(0, 4)}-${expectedHash.slice(4, 8)}-${expectedHash.slice(8, 12)}-${expectedHash.slice(12, 16)}`;

    const w = new LicenseWorkerHarness(["--secret-store", "env"], {
      HOSTNAME: hostname,
      USER: user,
    });

    const pingRes = await w.call(1, "ping");
    expect(pingRes).toEqual({ id: 1, ok: "pong" });

    const infoRes = await w.call("req-info", "worker.info");
    expect(infoRes.ok).toEqual({
      name: "rsale-license-worker",
      version: "0.1.0",
      protocol: 1,
      pureRul: true,
    });

    const statusRes = await w.call(2, "license.status", {});
    const snap = statusRes.ok as Record<string, unknown>;
    expect(snap.configured).toBe(false);
    expect(snap.verified).toBe(false);
    expect(snap.hardware).toEqual({
      hardware_id: expectedHwid,
      hostname,
      os_info: "linux (x86_64)",
    });
    expect(snap.user).toBeNull();
    expect(snap.verification).toEqual({ allowed: false, reason: "unconfigured" });
    expect(snap.devices).toEqual([]);
    expect(snap.active_payment).toBeNull();
    expect(snap.polling).toBe(false);

    // license.status rejects refresh:true
    const badStatus = await w.call(3, "license.status", { refresh: true });
    expect((badStatus.err as { code: number }).code).toBe(-100);

    // Offline fallback plans when unconfigured
    const plansRes = await w.call(4, "license.plans", {});
    const plansOk = plansRes.ok as { plans: Array<{ id: string; price: number }>; fallback: boolean };
    expect(plansOk.fallback).toBe(true);
    expect(plansOk.plans.map((p) => p.id)).toEqual(["pro", "enterprise"]);
    expect(plansOk.plans[0].price).toBe(199000);

    // Unconfigured signIn -> -230
    const signInUn = await w.call(5, "license.signIn", { email: "a@b.com", password: "secret" });
    expect(signInUn.err).toEqual({ code: -230, message: "LICENSE_UNCONFIGURED" });

    // Unknown op -> -104
    const unsup = await w.call(6, "license.nonexistent", {});
    expect(unsup.err).toEqual({ code: -104, message: "unsupported op" });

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
      { RUSTSALE_SUPABASE_URL: "http://proj.supabase.co", RUSTSALE_SUPABASE_ANON_KEY: "sb_publishable_ok" },
      { RUSTSALE_SUPABASE_URL: "https://proj.supabase.co", RUSTSALE_SUPABASE_ANON_KEY: "sb_secret_live_123" },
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

    // Valid production HTTPS + anon JWT -> configured: true
    const wg = new LicenseWorkerHarness(["--secret-store", "env"], {
      RUSTSALE_SUPABASE_URL: "https://proj.supabase.co",
      RUSTSALE_SUPABASE_ANON_KEY: makeJwt({ role: "anon", iss: "supabase" }),
    });
    const stg = await wg.call(1, "license.status", {});
    expect((stg.ok as Record<string, unknown>).configured).toBe(true);
    expect((stg.ok as { verification: { reason: string } }).verification.reason).toBe("unauthenticated");
    expect(await wg.close()).toBe(0);
  });

  test("all 10 license.* ops + token refresh + 3s non-blocking payment polling + stopPaymentPolling + zero secret leakage", async () => {
    const SECRET_PASSWORD = "SuperSecretPassword!98765";
    const ACCESS_TOKEN_1 = "tok_access_initial_xyz_999";
    const ACCESS_TOKEN_2 = "tok_access_rotated_abc_888";
    const REFRESH_TOKEN_1 = "tok_refresh_secret_777";
    const ANON_KEY = "test_loopback_anon_key_555";
    const USER_ID = "user-uuid-1234";
    const USER_EMAIL = "owner@rustsale.test";
    const DEV_UUID_1 = "550e8400-e29b-41d4-a716-446655440000";
    const DEV_UUID_2 = "660e8400-e29b-41d4-a716-446655440001";

    let activeToken = ACCESS_TOKEN_1;
    let force401Once = false;
    let rpcDisabled = false;
    let plansDown = false;
    let currentPlanId = "pro";
    let paymentPollHits = 0;
    let activeOrderCode = 0;
    let paymentStatus = "pending";
    let logoutCalled = false;

    const devices = [
      {
        id: DEV_UUID_1,
        user_id: USER_ID,
        hardware_id: "HWID-AAAA-BBBB-CCCC-DDDD",
        device_name: "workstation-1",
        os_info: "linux (x86_64)",
        status: "active",
        last_active: "2026-12-16T00:00:00Z",
        created_at: "2026-12-01T00:00:00Z",
      },
      {
        id: DEV_UUID_2,
        user_id: USER_ID,
        hardware_id: "HWID-1111-2222-3333-4444",
        device_name: "laptop-2",
        os_info: "linux (x86_64)",
        status: "active",
        last_active: "2026-12-15T00:00:00Z",
        created_at: "2026-12-02T00:00:00Z",
      },
    ];

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";

        // Auth: signup
        if (req.method === "POST" && url.pathname === "/auth/v1/signup") {
          const body = (await req.json()) as { email: string; password: string };
          if (!body.email || body.password.length < 6) {
            return Response.json({ error: "weak_password" }, { status: 422 });
          }
          return Response.json({ id: "new-user-id", email: body.email });
        }

        // Auth: token (password or refresh_token)
        if (req.method === "POST" && url.pathname === "/auth/v1/token") {
          const grant = url.searchParams.get("grant_type");
          const body = (await req.json()) as { email?: string; password?: string; refresh_token?: string };
          if (grant === "password") {
            if (body.email === USER_EMAIL && body.password === SECRET_PASSWORD) {
              return Response.json({
                access_token: activeToken,
                refresh_token: REFRESH_TOKEN_1,
                expires_in: 3600,
                user: { id: USER_ID, email: USER_EMAIL },
              });
            }
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          if (grant === "refresh_token") {
            if (body.refresh_token === REFRESH_TOKEN_1) {
              activeToken = ACCESS_TOKEN_2;
              return Response.json({
                access_token: ACCESS_TOKEN_2,
                refresh_token: REFRESH_TOKEN_1,
                expires_in: 3600,
                user: { id: USER_ID, email: USER_EMAIL },
              });
            }
            return Response.json({ error: "invalid_grant" }, { status: 401 });
          }
        }

        // Auth: logout
        if (req.method === "POST" && url.pathname === "/auth/v1/logout") {
          logoutCalled = true;
          return new Response("", { status: 204 });
        }

        // Auth: user
        if (req.method === "GET" && url.pathname === "/auth/v1/user") {
          if (force401Once) {
            force401Once = false;
            return Response.json({ error: "expired" }, { status: 401 });
          }
          if (auth !== `Bearer ${activeToken}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          return Response.json({ id: USER_ID, email: USER_EMAIL });
        }

        // Plans
        if (req.method === "GET" && url.pathname === "/rest/v1/subscription_plans") {
          if (plansDown) return Response.json({ error: "db_down" }, { status: 500 });
          return Response.json([
            {
              id: "pro",
              name: "PRO Live",
              price: 250000,
              duration_days: 30,
              max_devices: 3,
              description: "Live PRO plan",
              badge_text: "HOT",
              is_active: true,
              sort_order: 1,
            },
            {
              id: "enterprise",
              name: "ENT Live",
              price: 550000,
              duration_days: 90,
              max_devices: 10,
              description: "Live ENT plan",
              is_active: true,
              sort_order: 2,
            },
          ]);
        }

        // Require valid bearer for all remaining REST calls
        if (auth !== `Bearer ${activeToken}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }

        // RPC: check_or_register_device
        if (req.method === "POST" && url.pathname === "/rest/v1/rpc/check_or_register_device") {
          if (rpcDisabled) return Response.json({ message: "not found" }, { status: 404 });
          const body = (await req.json()) as { p_hardware_id: string };
          devices[0].hardware_id = body.p_hardware_id;
          return Response.json({
            allowed: true,
            reason: "existing_device",
            device_id: DEV_UUID_1,
            plan_id: currentPlanId,
            expires_at: "2027-12-31T23:59:59Z",
            max_devices: currentPlanId === "enterprise" ? 10 : 3,
          });
        }

        // Fallback: subscriptions
        if (req.method === "GET" && url.pathname === "/rest/v1/subscriptions") {
          return Response.json([
            {
              plan_id: currentPlanId,
              max_devices: 3,
              expires_at: "2027-12-31T23:59:59Z",
            },
          ]);
        }

        // User devices GET / DELETE
        if (url.pathname === "/rest/v1/user_devices") {
          if (req.method === "GET") {
            return Response.json(devices);
          }
          if (req.method === "DELETE") {
            const idFilter = url.searchParams.get("id") ?? "";
            const targetId = idFilter.replace(/^eq\./, "");
            const idx = devices.findIndex((d) => d.id === targetId);
            if (idx < 0) return Response.json([]);
            const [removed] = devices.splice(idx, 1);
            return Response.json([removed]);
          }
        }

        // Payment transactions POST / GET
        if (url.pathname === "/rest/v1/payment_transactions") {
          if (req.method === "POST") {
            const body = (await req.json()) as Record<string, unknown>;
            activeOrderCode = Number(body.order_code);
            paymentStatus = "pending";
            return Response.json([
              {
                id: "pay-tx-1",
                order_code: activeOrderCode,
                user_id: USER_ID,
                amount: body.amount,
                provider: body.provider,
                plan_id: body.plan_id,
                duration_days: body.duration_days,
                status: paymentStatus,
                qr_code_url: body.qr_code_url,
                created_at: "2026-12-16T02:00:00Z",
              },
            ]);
          }
          if (req.method === "GET") {
            paymentPollHits += 1;
            const oc = Number((url.searchParams.get("order_code") ?? "").replace(/^eq\./, ""));
            if (oc !== activeOrderCode) return Response.json([]);
            return Response.json([
              {
                id: "pay-tx-1",
                order_code: activeOrderCode,
                user_id: USER_ID,
                amount: 250000,
                provider: "sepay",
                plan_id: "pro",
                duration_days: 30,
                status: paymentStatus,
                qr_code_url: `https://img.vietqr.io/image/ICB-101874355801-compact2.png?amount=250000&addInfo=RS%20SEVQR%20TKPRS%20${activeOrderCode}`,
                created_at: "2026-12-16T02:00:00Z",
              },
            ]);
          }
        }

        return new Response("not found", { status: 404 });
      },
    });

    const dataDir = join(tempRoot, "data-main");
    mkdirSync(dataDir, { recursive: true });
    const secretsDir = join(dataDir, "secrets");

    try {
      const w = new LicenseWorkerHarness(
        ["--data-dir", dataDir, "--secret-store", "file"],
        {
          RUSTSALE_LICENSE_BASE_URL: `http://127.0.0.1:${server.port}`,
          RUSTSALE_SUPABASE_ANON_KEY: ANON_KEY,
        },
      );

      // 1. license.register (leaves session untouched)
      const regRes = await w.call(10, "license.register", {
        email: "newuser@rustsale.test",
        password: SECRET_PASSWORD,
      });
      expect(regRes.ok).toEqual({ ok: true });
      const stAfterReg = await w.call(11, "license.status", {});
      expect((stAfterReg.ok as Record<string, unknown>).user).toBeNull();

      // 2. license.signIn with bad password -> -232
      const badSignIn = await w.call(12, "license.signIn", {
        email: USER_EMAIL,
        password: "wrong-password-123",
      });
      expect(badSignIn.err).toEqual({ code: -232, message: "LICENSE_INVALID_CREDENTIALS" });

      // 3. license.signIn valid -> verified: true + secret file 0700/0600 + license-changed event
      const signInRes = await w.call(13, "license.signIn", {
        email: USER_EMAIL,
        password: SECRET_PASSWORD,
      });
      const signInSnap = signInRes.ok as Record<string, unknown>;
      expect(signInSnap.configured).toBe(true);
      expect(signInSnap.verified).toBe(true);
      expect(signInSnap.user).toEqual({ id: USER_ID, email: USER_EMAIL });
      expect((signInSnap.devices as unknown[]).length).toBe(2);

      // Verify file permissions on secretsDir (0700) and license_session.secret (0600)
      const secFile = join(secretsDir, "license_session.secret");
      expect(existsSync(secFile)).toBe(true);
      expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
      expect(statSync(secFile).mode & 0o777).toBe(0o600);

      // Verify persisted session reloads across worker restart in `file` mode
      const wRestart = new LicenseWorkerHarness(
        ["--data-dir", dataDir, "--secret-store", "file"],
        {
          RUSTSALE_LICENSE_BASE_URL: `http://127.0.0.1:${server.port}`,
          RUSTSALE_SUPABASE_ANON_KEY: ANON_KEY,
        },
      );
      const rRestart = await wRestart.call(1, "license.refresh", {});
      expect((rRestart.ok as { verified: boolean; user: { email: string } }).verified).toBe(true);
      expect((rRestart.ok as { user: { email: string } }).user.email).toBe(USER_EMAIL);
      expect(await wRestart.close()).toBe(0);

      // Verify license-changed event was emitted
      const chgEv = await w.waitForEvent("license-changed", (d) => d.verified === true);
      expect(chgEv.reason).toBe("existing_device");
      expect(chgEv.plan_id).toBe("pro");

      // 4. license.refresh with 401 -> automatic token rotation + retry succeeds!
      force401Once = true;
      const refRes = await w.call(14, "license.refresh", {});
      expect((refRes.ok as Record<string, unknown>).verified).toBe(true);
      expect(activeToken).toBe(ACCESS_TOKEN_2);

      // 4b. license.refresh fallback path when RPC returns 404
      rpcDisabled = true;
      const refFb = await w.call(15, "license.refresh", {});
      expect((refFb.ok as { verified: boolean; verification: { reason: string } }).verified).toBe(true);
      expect((refFb.ok as { verification: { reason: string } }).verification.reason).toBe("existing_device");
      rpcDisabled = false;

      // 5. license.plans live & fallback
      const plansLive = await w.call(16, "license.plans", {});
      const plOk = plansLive.ok as { plans: Array<{ id: string; price: number }>; fallback: boolean };
      expect(plOk.fallback).toBe(false);
      expect(plOk.plans[0].price).toBe(250000);

      plansDown = true;
      const plansFb = await w.call(17, "license.plans", {});
      expect((plansFb.ok as { fallback: boolean }).fallback).toBe(true);
      plansDown = false;
      // Refresh live plans back into cache so createPayment uses 250000
      await w.call(18, "license.plans", {});

      // 6. license.revokeDevice validation & execution
      for (const badId of ["", "abc&user_id=neq.0", "dev-2", "a".repeat(65)]) {
        const rBad = await w.call(`bad-${badId}`, "license.revokeDevice", { device_id: badId });
        expect((rBad.err as { code: number }).code).toBe(-100);
      }
      const rMissing = await w.call(19, "license.revokeDevice", {
        device_id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
      });
      expect(rMissing.err).toEqual({ code: -234, message: "LICENSE_DEVICE_NOT_FOUND" });

      const rOk = await w.call(20, "license.revokeDevice", { device_id: DEV_UUID_2 });
      expect(((rOk.ok as Record<string, unknown>).devices as unknown[]).length).toBe(1);

      // 7. license.createPayment + non-blocking status + paymentStatus + real 3s polling -> "paid"
      const cpRes = await w.call(21, "license.createPayment", { plan_id: "pro" });
      const cpOk = cpRes.ok as { transaction: { order_code: number; amount: number; status: string }; polling: boolean };
      expect(cpOk.polling).toBe(true);
      expect(cpOk.transaction.order_code).toBeGreaterThan(0);
      expect(cpOk.transaction.amount).toBe(250000);
      expect(cpOk.transaction.status).toBe("pending");

      const payStartEv = await w.waitForEvent(
        "license-payment-updated",
        (d) => d.polling === true && d.order_code === cpOk.transaction.order_code,
      );
      expect(payStartEv.transfer_memo).toBe(`RS SEVQR TKPRS ${cpOk.transaction.order_code}`);

      // Non-blocking check while 3s polling is active: license.status must reply in < 200ms!
      const t0 = performance.now();
      const fastStatus = await w.call(22, "license.status", {});
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(200);
      expect((fastStatus.ok as Record<string, unknown>).polling).toBe(true);

      // license.paymentStatus (cached, one-shot, invalid order_code)
      const psCached = await w.call(23, "license.paymentStatus", {});
      expect((psCached.ok as { polling: boolean; transaction: { order_code: number } }).polling).toBe(true);
      expect((psCached.ok as { transaction: { order_code: number } }).transaction.order_code).toBe(
        cpOk.transaction.order_code,
      );

      const psBad = await w.call(24, "license.paymentStatus", { order_code: 0 });
      expect((psBad.err as { code: number }).code).toBe(-100);

      const psOneShot = await w.call(25, "license.paymentStatus", {
        order_code: cpOk.transaction.order_code,
      });
      expect((psOneShot.ok as { transaction: { status: string } }).transaction.status).toBe("pending");

      // Flip server status to "paid" + upgrade plan to "enterprise" -> wait for real 3000ms poll tick!
      paymentStatus = "paid";
      currentPlanId = "enterprise";
      const paidEv = await w.waitForEvent(
        "license-payment-updated",
        (d) => d.status === "paid" && d.polling === false,
        6000,
      );
      expect(paidEv.order_code).toBe(cpOk.transaction.order_code);
      expect(paidEv.transfer_memo).toBe(`RS SEVQR TKPRS ${cpOk.transaction.order_code}`);

      const upgradedEv = await w.waitForEvent(
        "license-changed",
        (d) => d.verified === true && d.plan_id === "enterprise",
        4000,
      );
      expect(upgradedEv.max_devices).toBe(10);

      const stAfterPay = await w.call(26, "license.status", {});
      expect((stAfterPay.ok as Record<string, unknown>).polling).toBe(false);
      expect((stAfterPay.ok as Record<string, unknown>).active_payment).toBeNull();

      // 8. license.stopPaymentPolling stops cleanly (no further polls)
      const cp2 = await w.call(27, "license.createPayment", { plan_id: "pro" });
      expect((cp2.ok as { polling: boolean }).polling).toBe(true);
      const stopRes = await w.call(28, "license.stopPaymentPolling", { cancel_order: true });
      expect(stopRes.ok).toEqual({ stopped: true });

      const cancEv = await w.waitForEvent(
        "license-payment-updated",
        (d) => d.status === "canceled" && d.polling === false,
        2000,
      );
      expect(cancEv.order_code).toBe((cp2.ok as { transaction: { order_code: number } }).transaction.order_code);

      const hitsAfterStop = paymentPollHits;
      await Bun.sleep(3300);
      expect(paymentPollHits).toBe(hitsAfterStop);

      // 9. license.signOut deletes secret file, calls /auth/v1/logout, clears state
      const soRes = await w.call(29, "license.signOut", {});
      const soSnap = soRes.ok as Record<string, unknown>;
      expect(soSnap.verified).toBe(false);
      expect(soSnap.user).toBeNull();
      expect(soSnap.devices).toEqual([]);
      expect(logoutCalled).toBe(true);
      expect(existsSync(secFile)).toBe(false);

      // 10. Zero secret leakage across ALL stdout lines & stderr!
      const allOutput = w.allLines.join("\n") + "\n" + w.stderrText;
      for (const secret of [
        SECRET_PASSWORD,
        "wrong-password-123",
        ACCESS_TOKEN_1,
        ACCESS_TOKEN_2,
        REFRESH_TOKEN_1,
        ANON_KEY,
      ]) {
        expect(allOutput).not.toContain(secret);
      }

      expect(await w.close()).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 20000);

  test("secret_vault security: file O_NOFOLLOW symlink refusal, 0644 refusal, 64 KiB read/write cap, and env mode", async () => {
    const VALID_TOKEN = "tok_env_and_file_check";
    const USER_ID = "u-sec-1";
    const USER_EMAIL = "sec@rustsale.test";
    let returnOversizedToken = false;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/auth/v1/token") {
          return Response.json({
            access_token: returnOversizedToken ? "x".repeat(66000) : VALID_TOKEN,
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
        if (req.method === "POST" && url.pathname === "/rest/v1/rpc/check_or_register_device") {
          return Response.json({ allowed: true, reason: "existing_device", plan_id: "pro" });
        }
        if (req.method === "GET" && url.pathname === "/rest/v1/user_devices") {
          return Response.json([]);
        }
        return new Response("not found", { status: 404 });
      },
    });

    const baseEnv = {
      RUSTSALE_LICENSE_BASE_URL: `http://127.0.0.1:${server.port}`,
      RUSTSALE_SUPABASE_ANON_KEY: "test_key_sec",
    };

    const validSessionJson = JSON.stringify({
      access_token: VALID_TOKEN,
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
      expect((rSym.ok as { verified: boolean; verification: { reason: string } }).verified).toBe(false);
      expect((rSym.ok as { verification: { reason: string } }).verification.reason).toBe("unauthenticated");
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

      // D. Hard 64 KiB cap on WRITE (> 65536 bytes refused with -236 LICENSE_SECRET_STORE_ERROR)
      returnOversizedToken = true;
      const bigWriteDir = join(tempRoot, "sec-bigwrite");
      const wBigW = new LicenseWorkerHarness(
        ["--secret-store", "file", "--secrets-dir", bigWriteDir],
        baseEnv,
      );
      const rBigW = await wBigW.call(1, "license.signIn", {
        email: USER_EMAIL,
        password: "any-password",
      });
      expect(rBigW.err).toEqual({ code: -236, message: "LICENSE_SECRET_STORE_ERROR" });
      expect(existsSync(join(bigWriteDir, "license_session.secret"))).toBe(false);
      expect(await wBigW.close()).toBe(0);
      returnOversizedToken = false;

      // E. `env` backend: loads RUSTSALE_SECRET_LICENSE_SESSION cleanly & stays read-only on signIn
      const wEnv = new LicenseWorkerHarness(["--secret-store", "env"], {
        ...baseEnv,
        RUSTSALE_SECRET_LICENSE_SESSION: validSessionJson,
      });
      const rEnv = await wEnv.call(1, "license.refresh", {});
      expect((rEnv.ok as { verified: boolean; user: { email: string } }).verified).toBe(true);
      expect((rEnv.ok as { user: { email: string } }).user.email).toBe(USER_EMAIL);
      // signIn on read-only env backend succeeds in RAM
      const rEnvSignIn = await wEnv.call(2, "license.signIn", {
        email: USER_EMAIL,
        password: "pw-in-env-mode",
      });
      expect((rEnvSignIn.ok as { verified: boolean }).verified).toBe(true);
      expect(wEnv.stderrText).not.toContain(VALID_TOKEN);
      expect(wEnv.stderrText).not.toContain("pw-in-env-mode");
      expect(await wEnv.close()).toBe(0);

      // F. `keyring` backend: mock `secret-tool` in temp PATH verifies store via stdin pipe (never argv),
      //    lookup round-trip across restart, and clear on signOut!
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
      const rKrSignIn = await wKr1.call(1, "license.signIn", {
        email: USER_EMAIL,
        password: "kr-password-secret",
      });
      expect((rKrSignIn.ok as { verified: boolean }).verified).toBe(true);
      expect(existsSync(fakeStoreFile)).toBe(true);
      // Assert secret NEVER appeared in secret-tool argv!
      const argvLogText = await Bun.file(fakeArgvLog).text();
      expect(argvLogText).toContain("store --label=rustsale service rustsale-v3-dev username license_session");
      expect(argvLogText).not.toContain(VALID_TOKEN);
      expect(argvLogText).not.toContain("kr-password-secret");
      expect(await wKr1.close()).toBe(0);

      // Restart in keyring mode -> lookup restores session, signOut clears it
      const wKr2 = new LicenseWorkerHarness(["--secret-store", "keyring"], krEnv);
      const rKrRef = await wKr2.call(1, "license.refresh", {});
      expect((rKrRef.ok as { verified: boolean; user: { email: string } }).verified).toBe(true);
      expect((rKrRef.ok as { user: { email: string } }).user.email).toBe(USER_EMAIL);
      const rKrOut = await wKr2.call(2, "license.signOut", {});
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

    const httpsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: Bun.file(keyPath),
        cert: Bun.file(certPath),
      },
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/rest/v1/subscription_plans") {
          return Response.json([
            {
              id: "tls_pro",
              name: "TLS PRO",
              price: 333000,
              duration_days: 30,
              max_devices: 5,
              description: "Served over OpenSSL 3 TLS",
              is_active: true,
              sort_order: 1,
            },
          ]);
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const w = new LicenseWorkerHarness(["--secret-store", "env"], {
        RUSTSALE_LICENSE_BASE_URL: `https://127.0.0.1:${httpsServer.port}`,
        RUSTSALE_SUPABASE_ANON_KEY: "tls_loopback_key",
      });
      const res = await w.call(1, "license.plans", {});
      const ok = res.ok as { plans: Array<{ id: string; price: number }>; fallback: boolean };
      expect(ok.fallback).toBe(false);
      expect(ok.plans[0].id).toBe("tls_pro");
      expect(ok.plans[0].price).toBe(333000);
      expect(await w.close()).toBe(0);
    } finally {
      httpsServer.stop(true);
    }
  });

  test("RS-V4 #386: real TLS 1.3 multi-record (>4 KiB) burst + immediate close, OpenSSL err-queue recovery, and Postgres numeric(12,2) decimal parsing", async () => {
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

    const EXPIRED_TOKEN = "tok_expired_rs386_initial_000";
    const REFRESH_TOKEN = "tok_refresh_rs386_secret_111";
    const ROTATED_TOKEN = "tok_rotated_rs386_" + "a".repeat(900);
    const USER_ID = "user-rs386-uuid-0001";
    const USER_EMAIL = "rs386@rustsale.test";
    const ANON_KEY = "tls13_rs386_anon_key";

    const pyServer = `import json, os, socket, ssl, sys, threading

cert_path = sys.argv[1]
key_path = sys.argv[2]
stats_path = sys.argv[3]

EXPIRED_TOKEN = ${JSON.stringify(EXPIRED_TOKEN)}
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
    "devices_hits": 0,
    "poison_injected": 0,
    "create_payment_hits": 0,
    "payment_status_hits": 0,
}
lock = threading.Lock()
state = {"poison_once": True, "order_code": 0, "payment_status_calls": 0}

def save_stats():
    with open(stats_path, "w", encoding="utf-8") as f:
        json.dump(stats, f)

def build_plans_raw_json():
    pad = "P" * 520
    # Construct raw JSON text literally preserving .00 decimals (no float normalization).
    items = [
        f'{{"id":"starter","name":"Starter 2K","price":2000.00,"duration_days":7,"max_devices":1,"description":"Starter {pad}","badge_text":"TEST","is_active":true,"sort_order":1}}',
        f'{{"id":"enterprise","name":"Enterprise 499K","price":499000.00,"duration_days":30,"max_devices":10,"description":"Enterprise {pad}","badge_text":"PRO","is_active":true,"sort_order":2}}',
        f'{{"id":"pro_str","name":"Pro String Decimal","price":"199000.00","duration_days":30,"max_devices":3,"description":"String price {pad}","badge_text":"STR","is_active":true,"sort_order":3}}',
        f'{{"id":"free_zero","name":"Zero Decimal","price":0.00,"duration_days":30,"max_devices":1,"description":"Zero price {pad}","is_active":true,"sort_order":4}}',
        f'{{"id":"bad_neg","name":"Negative Price","price":-500.00,"duration_days":30,"max_devices":1,"description":"Bad negative {pad}","is_active":true,"sort_order":5}}',
        f'{{"id":"bad_fmt","name":"Malformed Price","price":"199000.00abc","duration_days":30,"max_devices":1,"description":"Bad fmt {pad}","is_active":true,"sort_order":6}}',
        f'{{"id":"bad_dot","name":"Trailing Dot","price":"123.","duration_days":30,"max_devices":1,"description":"Trailing dot {pad}","is_active":true,"sort_order":7}}',
        f'{{"id":"bad_lead","name":"Leading Dot","price":".50","duration_days":30,"max_devices":1,"description":"Leading dot {pad}","is_active":true,"sort_order":8}}',
    ]
    raw = "[" + ",".join(items) + "]"
    assert len(raw.encode("utf-8")) > 4096
    return raw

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
            "app_metadata": {"provider": "email", "providers": ["email"], "padding": meta_pad},
        },
    }
    raw = json.dumps(obj)
    assert len(raw.encode("utf-8")) > 2048
    return raw

def build_devices_raw_json():
    pad = "D" * 620
    devs = []
    for i in range(1, 5):
        devs.append({
            "id": f"550e8400-e29b-41d4-a716-44665544000{i}",
            "user_id": USER_ID,
            "hardware_id": f"HWID-000{i}-AAAA-BBBB-CCCC",
            "device_name": f"tls13-host-{i}",
            "os_info": f"linux (x86_64) {pad}",
            "status": "active",
            "last_active": "2026-12-16T04:00:00Z",
            "created_at": f"2026-12-0{i}T00:00:00Z",
        })
    raw = json.dumps(devs)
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

def send_multirecord_burst(tls_sock, status_line, body_str, chunk_size=750):
    body = body_str.encode("utf-8")
    hdr = (
        f"HTTP/1.1 {status_line}\\r\\n"
        "Content-Type: application/json\\r\\n"
        f"Content-Length: {len(body)}\\r\\n"
        "Connection: close\\r\\n"
        "\\r\\n"
    ).encode("ascii")
    payload = hdr + body
    # Coalesce multiple distinct TLS 1.3 records into one TCP burst, then immediately close.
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
            # Deliberately send invalid non-TLS bytes so OpenSSL client SSL_do_handshake fails
            # and pushes SSL_R_WRONG_VERSION_NUMBER onto its thread error queue.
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
        chunk_size = 750

        if method == "GET" and path == "/rest/v1/subscription_plans":
            status_line = "200 OK"
            resp_body = build_plans_raw_json()
            chunk_size = 900
        elif method == "POST" and path == "/auth/v1/token" and "grant_type=refresh_token" in query:
            req_obj = json.loads(body.decode("utf-8"))
            if req_obj.get("refresh_token") == REFRESH_TOKEN:
                status_line = "200 OK"
                resp_body = build_refresh_raw_json()
                chunk_size = 650
                with lock:
                    stats["refresh_hits"] += 1
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"invalid_grant"}'
        elif method == "GET" and path == "/auth/v1/user":
            if auth == f"Bearer {ROTATED_TOKEN}":
                status_line = "200 OK"
                resp_body = json.dumps({"id": USER_ID, "email": USER_EMAIL})
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"expired"}'
        elif method == "POST" and path == "/rest/v1/rpc/check_or_register_device":
            if auth == f"Bearer {ROTATED_TOKEN}":
                status_line = "200 OK"
                resp_body = json.dumps({
                    "allowed": True,
                    "reason": "existing_device",
                    "device_id": "550e8400-e29b-41d4-a716-446655440001",
                    "plan_id": "enterprise",
                    "expires_at": "2027-12-31T23:59:59Z",
                    "max_devices": 10,
                })
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"unauthorized"}'
        elif method == "GET" and path == "/rest/v1/user_devices":
            if auth == f"Bearer {ROTATED_TOKEN}":
                status_line = "200 OK"
                resp_body = build_devices_raw_json()
                chunk_size = 650
                with lock:
                    stats["devices_hits"] += 1
            else:
                status_line = "401 Unauthorized"
                resp_body = '{"error":"unauthorized"}'
        elif path == "/rest/v1/payment_transactions":
            if auth != f"Bearer {ROTATED_TOKEN}":
                status_line = "401 Unauthorized"
                resp_body = '{"error":"unauthorized"}'
            elif method == "POST":
                req_obj = json.loads(body.decode("utf-8"))
                oc = int(req_obj["order_code"])
                with lock:
                    state["order_code"] = oc
                    stats["create_payment_hits"] += 1
                pad = "X" * 1800
                status_line = "201 Created"
                # Literal Postgres numeric(12,2) amount: 499000.00 + >2 KiB multi-record payload
                resp_body = (
                    f'[{{"id":"pay-rs386-1","order_code":{oc},"user_id":"{USER_ID}",'
                    f'"amount":499000.00,"provider":"sepay","plan_id":"enterprise",'
                    f'"duration_days":30,"status":"pending",'
                    f'"qr_code_url":"https://img.vietqr.io/image/ICB-101874355801-compact2.png?amount=499000&addInfo=RS%20SEVQR%20TKPRS%20{oc}",'
                    f'"created_at":"2026-12-16T04:00:00Z","meta_pad":"{pad}"}}]'
                )
                chunk_size = 650
            elif method == "GET":
                with lock:
                    oc = state["order_code"]
                    state["payment_status_calls"] += 1
                    call_no = state["payment_status_calls"]
                    stats["payment_status_hits"] += 1
                pad = "Y" * 1800
                amt_lit = '499000.00' if call_no == 1 else '"499000.00"'
                status_line = "200 OK"
                resp_body = (
                    f'[{{"id":"pay-rs386-1","order_code":{oc},"user_id":"{USER_ID}",'
                    f'"amount":{amt_lit},"provider":"sepay","plan_id":"enterprise",'
                    f'"duration_days":30,"status":"pending",'
                    f'"qr_code_url":"https://img.vietqr.io/image/ICB-101874355801-compact2.png?amount=499000&addInfo=RS%20SEVQR%20TKPRS%20{oc}",'
                    f'"created_at":"2026-12-16T04:00:00Z","meta_pad":"{pad}"}}]'
                )
                chunk_size = 650

        rec_count = send_multirecord_burst(tls_sock, status_line, resp_body, chunk_size=chunk_size)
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

    // Wait for "READY <port>"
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
      expires_at: 1000, // expired in 1970 -> forces POST /auth/v1/token?grant_type=refresh_token
      user: { id: USER_ID, email: USER_EMAIL },
    });

    const w = new LicenseWorkerHarness(["--secret-store", "env"], {
      RUSTSALE_LICENSE_BASE_URL: `https://127.0.0.1:${port}`,
      RUSTSALE_SUPABASE_ANON_KEY: ANON_KEY,
      RUSTSALE_SECRET_LICENSE_SESSION: expiredSessionJson,
    });

    try {
      // 1. license.plans with an expired session:
      //    - Connection #1 (proactive refresh_token) hits intentional non-TLS garbage -> OpenSSL
      //      SSL_do_handshake fails and pushes SSL_R_WRONG_VERSION_NUMBER onto thread error queue;
      //      stdlib/tls.rul drain_err_queue() clears it immediately.
      //    - Connection #2 (GET /rest/v1/subscription_plans on the SAME worker process) succeeds
      //      over real TLS 1.3 multi-record (>4 KiB, >=4 records in 1 TCP burst + immediate close)
      //      and parses literal Postgres numeric(12,2) decimals & rejects malformed prices.
      const plansRes = await w.call(1, "license.plans", {});
      const plansOk = plansRes.ok as {
        plans: Array<{ id: string; price: number }>;
        fallback: boolean;
      };
      expect(plansOk.fallback).toBe(false);
      const priceById = Object.fromEntries(plansOk.plans.map((p) => [p.id, p.price]));
      expect(priceById.starter).toBe(2000);
      expect(priceById.enterprise).toBe(499000);
      expect(priceById.pro_str).toBe(199000);
      expect(priceById.free_zero).toBe(0);
      expect(priceById.bad_neg).toBe(0);
      expect(priceById.bad_fmt).toBe(0);
      expect(priceById.bad_dot).toBe(0);
      expect(priceById.bad_lead).toBe(0);

      // 2. license.refresh with still-expired access_token -> forces multi-record TLS 1.3
      //    POST /auth/v1/token?grant_type=refresh_token (>2 KiB) + GET /rest/v1/user_devices (>2 KiB, 4 devices)
      //    in 1 TCP burst + immediate close.
      const refRes = await w.call(2, "license.refresh", {});
      const refOk = refRes.ok as {
        verified: boolean;
        devices: Array<{ id: string }>;
        verification: { allowed: boolean; plan_id: string };
      };
      expect(refOk.verified).toBe(true);
      expect(refOk.verification.allowed).toBe(true);
      expect(refOk.verification.plan_id).toBe("enterprise");
      expect(refOk.devices.length).toBeGreaterThanOrEqual(3);

      // 3. license.createPayment & license.paymentStatus with literal "amount": 499000.00 (and "499000.00")
      const cpRes = await w.call(3, "license.createPayment", { plan_id: "enterprise" });
      const cpOk = cpRes.ok as {
        transaction: { order_code: number; amount: number; status: string };
        polling: boolean;
      };
      expect(cpOk.polling).toBe(true);
      expect(cpOk.transaction.order_code).toBeGreaterThan(0);
      expect(cpOk.transaction.amount).toBe(499000);

      const ps1 = await w.call(4, "license.paymentStatus", {
        order_code: cpOk.transaction.order_code,
      });
      expect((ps1.ok as { transaction: { amount: number } }).transaction.amount).toBe(499000);

      // Second paymentStatus returns string "amount": "499000.00"
      const ps2 = await w.call(5, "license.paymentStatus", {
        order_code: cpOk.transaction.order_code,
      });
      expect((ps2.ok as { transaction: { amount: number } }).transaction.amount).toBe(499000);

      await w.call(6, "license.stopPaymentPolling", { cancel_order: false });
      expect(await w.close()).toBe(0);

      // Verify server-side telemetry: true TLSv1.3, >=3 records on multi-record endpoints, refresh + devices hit!
      const stats = JSON.parse(await Bun.file(statsPath).text()) as {
        tls_versions: string[];
        records_by_path: Record<string, number[]>;
        refresh_hits: number;
        devices_hits: number;
        poison_injected: number;
        create_payment_hits: number;
        payment_status_hits: number;
      };
      expect(stats.poison_injected).toBe(1);
      expect(stats.tls_versions.length).toBeGreaterThanOrEqual(6);
      for (const v of stats.tls_versions) {
        expect(v).toBe("TLSv1.3");
      }
      expect(stats.records_by_path["GET /rest/v1/subscription_plans"]?.[0]).toBeGreaterThanOrEqual(4);
      expect(stats.records_by_path["POST /auth/v1/token"]?.[0]).toBeGreaterThanOrEqual(3);
      expect(stats.records_by_path["GET /rest/v1/user_devices"]?.[0]).toBeGreaterThanOrEqual(3);
      expect(stats.records_by_path["POST /rest/v1/payment_transactions"]?.[0]).toBeGreaterThanOrEqual(3);
      expect(stats.records_by_path["GET /rest/v1/payment_transactions"]?.[0]).toBeGreaterThanOrEqual(3);
      expect(stats.refresh_hits).toBeGreaterThanOrEqual(1);
      expect(stats.devices_hits).toBeGreaterThanOrEqual(1);
      expect(stats.create_payment_hits).toBe(1);
      expect(stats.payment_status_hits).toBeGreaterThanOrEqual(2);
    } finally {
      pyProc.kill();
      await pyProc.exited;
    }
  }, 20000);

  test("compile-time Supabase baking: grep -aqF parity, clean-env configured:true, fail-closed rejections, and runtime env override", async () => {
    const bakedOutDir = join(tempRoot, "baked-prod-bin");
    const bakedBin = join(bakedOutDir, "rsale-license-worker");
    const bakedUrl = "https://baked-m1-check.supabase.co";
    const bakedAnonJwt = makeJwt({ role: "anon", iss: "supabase", ref: "bakedm1" });

    const baseBuildEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || `${process.env.HOME}/.cargo/bin/rul`,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR ?? "/home/arch/Project/rul/stdlib",
    };

    // 1. Build with RUSTSALE_SUPABASE_URL + valid anon JWT
    const buildOk = Bun.spawnSync(["bash", BUILD_SCRIPT, bakedOutDir], {
      env: {
        ...baseBuildEnv,
        RUSTSALE_SUPABASE_URL: bakedUrl,
        RUSTSALE_SUPABASE_ANON_KEY: bakedAnonJwt,
      },
    });
    expect(buildOk.exitCode).toBe(0);
    expect(existsSync(bakedBin)).toBe(true);
    // Temporary generated module & intermediate .rl must be cleaned up
    expect(existsSync(join(bakedOutDir, "license_baked.rul"))).toBe(false);
    expect(existsSync(join(bakedOutDir, "rsale-license-worker.rl"))).toBe(false);

    // Exact assert_supabase_baked check (grep -aqF) for both URL and anon key
    for (const needle of [bakedUrl, bakedAnonJwt]) {
      const grepRes = Bun.spawnSync(
        ["bash", "-c", 'grep -aqF -f <(printf "%s\\n" "$1") "$2"', "_", needle, bakedBin],
      );
      expect(grepRes.exitCode).toBe(0);
    }

    // Running baked binary with completely clean env still returns configured: true
    const wClean = new LicenseWorkerHarness(["--secret-store", "env"], {}, bakedBin);
    const stClean = await wClean.call(1, "license.status", {});
    const snapClean = stClean.ok as { configured: boolean; verification: { allowed: boolean; reason: string } };
    expect(snapClean.configured).toBe(true);
    expect(snapClean.verification).toEqual({ allowed: false, reason: "unauthenticated" });
    expect(await wClean.close()).toBe(0);

    // 2. Build using VITE_SUPABASE_* fallback (as passed by build-deb.yml)
    const viteOutDir = join(tempRoot, "baked-vite-bin");
    const viteBin = join(viteOutDir, "rsale-license-worker");
    const viteUrl = "https://vite-fallback-m1.supabase.co";
    const viteKey = "sb_publishable_m1_valid_key_001";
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
    const stVite = await wVite.call(1, "license.status", {});
    expect((stVite.ok as { configured: boolean }).configured).toBe(true);
    expect(await wVite.close()).toBe(0);

    // 3. Runtime env overrides baked config cleanly
    let seenApiKey = "";
    const overrideServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/rest/v1/subscription_plans") {
          seenApiKey = req.headers.get("apikey") ?? "";
          return Response.json([
            {
              id: "override_plan",
              name: "Override Plan",
              price: 123000,
              duration_days: 30,
              max_devices: 2,
              description: "Runtime env override",
              is_active: true,
              sort_order: 1,
            },
          ]);
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const wOverride = new LicenseWorkerHarness(
        ["--secret-store", "env"],
        {
          RUSTSALE_SUPABASE_URL: `http://127.0.0.1:${overrideServer.port}`,
          RUSTSALE_SUPABASE_ANON_KEY: "runtime_override_key",
        },
        bakedBin,
      );
      const plansRes = await wOverride.call(1, "license.plans", {});
      const plansOk = plansRes.ok as { plans: Array<{ id: string }>; fallback: boolean };
      expect(plansOk.fallback).toBe(false);
      expect(plansOk.plans[0].id).toBe("override_plan");
      expect(seenApiKey).toBe("runtime_override_key");
      expect(await wOverride.close()).toBe(0);
    } finally {
      overrideServer.stop(true);
    }

    // 4. Fail-closed build rejections (non-zero exit + zero secret leakage)
    const serviceRoleJwt = makeJwt({ role: "service_role", iss: "supabase" });
    const secretKey = "sb_secret_super_sensitive_value_999";
    const badBuilds: Array<{ label: string; env: Record<string, string>; forbiddenLeak?: string }> = [
      {
        label: "sb_secret_ key",
        env: { RUSTSALE_SUPABASE_URL: bakedUrl, RUSTSALE_SUPABASE_ANON_KEY: secretKey },
        forbiddenLeak: secretKey,
      },
      {
        label: "service_role JWT",
        env: { RUSTSALE_SUPABASE_URL: bakedUrl, RUSTSALE_SUPABASE_ANON_KEY: serviceRoleJwt },
        forbiddenLeak: serviceRoleJwt,
      },
      {
        label: "non-HTTPS remote URL",
        env: { RUSTSALE_SUPABASE_URL: "http://remote.supabase.co", RUSTSALE_SUPABASE_ANON_KEY: bakedAnonJwt },
        forbiddenLeak: bakedAnonJwt,
      },
      {
        label: "half-configured (URL without key)",
        env: { RUSTSALE_SUPABASE_URL: bakedUrl },
      },
      {
        label: "newline injection in key",
        env: { RUSTSALE_SUPABASE_URL: bakedUrl, RUSTSALE_SUPABASE_ANON_KEY: `${bakedAnonJwt}\nX-Evil: 1` },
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
  }, 20000);

  test("Google OAuth PKCE S256 (RS #735): happy path, non-blocking poll, favicon 404, error/invalid/exchange-fail, cancel, timeout, unconfigured, zero secret leaks", async () => {
    const AUTH_CODE = "pkce_auth_code_secret_987654321+a/b=c\"d";
    const ACCESS_TOKEN = "tok_google_access_secret_alpha_9911";
    const REFRESH_TOKEN = "tok_google_refresh_secret_beta_8822";
    const ANON_KEY = "test_loopback_google_anon_key";
    const USER_ID = "user-google-uuid-7350";
    const USER_EMAIL = "google.user@example.com";
    const RAW_ERR_DESC = "Sensitive_Internal_Reason_<script>alert(1)</script>";

    async function isPortClosed(urlStr: string): Promise<boolean> {
      try {
        await fetch(urlStr, { signal: AbortSignal.timeout(500) });
        return false;
      } catch {
        return true;
      }
    }

    // 7. Unconfigured -> -230 LICENSE_UNCONFIGURED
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

    let exchangeMode: "ok" | "http500" | "missing_fields" = "ok";
    let lastPkceBody: { auth_code?: string; code_verifier?: string } | null = null;
    let lastApiKey = "";
    let lastContentType = "";
    let checkDeviceHits = 0;
    let userDevicesHits = 0;
    const seenVerifiers: string[] = [];

    const mockSupabase = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";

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
          return Response.json({
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            expires_in: 3600,
            user: { id: USER_ID, email: USER_EMAIL },
          });
        }

        if (req.method === "GET" && url.pathname === "/auth/v1/user") {
          if (auth !== `Bearer ${ACCESS_TOKEN}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          return Response.json({ id: USER_ID, email: USER_EMAIL });
        }

        if (req.method === "POST" && url.pathname === "/rest/v1/rpc/check_or_register_device") {
          if (auth !== `Bearer ${ACCESS_TOKEN}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          checkDeviceHits += 1;
          return Response.json({
            allowed: true,
            reason: "device_registered",
            device_id: "770e8400-e29b-41d4-a716-446655440735",
            plan_id: "pro",
            expires_at: "2027-12-31T00:00:00Z",
            max_devices: 3,
            current_devices: 1,
          });
        }

        if (req.method === "GET" && url.pathname === "/rest/v1/user_devices") {
          if (auth !== `Bearer ${ACCESS_TOKEN}`) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          userDevicesHits += 1;
          return Response.json([
            {
              id: "770e8400-e29b-41d4-a716-446655440735",
              user_id: USER_ID,
              hardware_id: "HWID-7350-0000-0000-0001",
              device_name: "example-workstation",
              os_info: "linux (x86_64)",
              status: "active",
              last_active: "2027-01-02T00:00:00Z",
              created_at: "2027-01-02T00:00:00Z",
            },
          ]);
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
      RUSTSALE_SUPABASE_URL: `http://127.0.0.1:${mockSupabase.port}`,
      RUSTSALE_SUPABASE_ANON_KEY: ANON_KEY,
      RSALE_OAUTH_NO_BROWSER: "1",
      HOSTNAME: "example-host",
      USER: "example-user",
    };

    try {
      // 1. Happy path + non-blocking poll + /favicon.ico 404 + PKCE S256 math + vault 0600 + events + status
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

        // Non-blocking: ping & license.status must respond immediately while OAuth is pending
        const t0 = Date.now();
        expect(await w.call(2, "ping")).toEqual({ id: 2, ok: "pong" });
        const pendingSt = await w.call(3, "license.status", {});
        expect((pendingSt.ok as { verified: boolean }).verified).toBe(false);
        expect(Date.now() - t0).toBeLessThan(1500);

        // /favicon.ico must return 404 + Cache-Control: no-store AND keep listener alive
        const origin = new URL(ok.redirect_to).origin;
        const favRes = await fetch(`${origin}/favicon.ico`);
        expect(favRes.status).toBe(404);
        expect(favRes.headers.get("cache-control")).toBe("no-store");

        // Real /callback with URL-encoded auth_code -> 200 UTF-8 HTML + PKCE exchange + events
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
        expect(licEv.verified).toBe(true);
        expect((licEv.user as { email: string }).email).toBe(USER_EMAIL);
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

        // Verify check_or_register_device & user_devices were called
        expect(checkDeviceHits).toBe(1);
        expect(userDevicesHits).toBe(1);

        // Verify session persisted to secret_vault with 0600 permissions
        const vaultFile = join(secretsDir, "license_session.secret");
        expect(existsSync(vaultFile)).toBe(true);
        expect(statSync(vaultFile).mode & 0o777).toBe(0o600);

        // Single-use: loopback listener must be closed immediately
        expect(await isPortClosed(ok.redirect_to)).toBe(true);

        // license.status now reflects verified: true + user.email
        const stAfter = await w.call(4, "license.status", {});
        const snapAfter = stAfter.ok as { verified: boolean; user: { id: string; email: string } };
        expect(snapAfter.verified).toBe(true);
        expect(snapAfter.user).toEqual({ id: USER_ID, email: USER_EMAIL });

        // 8. Zero secret leakage across all stdout lines and stderr
        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain(ACCESS_TOKEN);
        expect(allOut).not.toContain(REFRESH_TOKEN);
        expect(allOut).not.toContain(verifier);
        expect(allOut).not.toContain(AUTH_CODE);

        expect(await w.close()).toBe(0);
      }

      // 2. Browser error callback (?error=access_denied&error_description=...)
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

        const ev = await errEvP;
        expect(ev).toEqual({ status: "error", code: "LICENSE_OAUTH_DENIED" });
        expect(await isPortClosed(redirectTo)).toBe(true);

        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain("Sensitive_Internal_Reason");
        expect(await w.close()).toBe(0);
      }

      // 3. Missing code (/callback and /callback?foo=bar)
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
        const ev = await errEvP;
        expect(ev).toEqual({ status: "error", code: "LICENSE_OAUTH_INVALID_CALLBACK" });
        expect(await isPortClosed(redirectTo)).toBe(true);
        expect(await w.close()).toBe(0);
      }

      // 4. Exchange failures (HTTP 500 & HTTP 200 missing access_token/user)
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
        const ev = await errEvP;
        expect(ev).toEqual({ status: "error", code: "LICENSE_OAUTH_EXCHANGE_FAILED" });
        expect(await isPortClosed(redirectTo)).toBe(true);

        const allOut = w.allLines.join("\n") + "\n" + w.stderrText;
        expect(allOut).not.toContain(`fail_code_${mode}`);
        for (const v of seenVerifiers) {
          expect(allOut).not.toContain(v);
        }
        expect(await w.close()).toBe(0);
      }
      exchangeMode = "ok";

      // 5. Cancel via license.cancelGoogleSignIn + re-start closes old port + signOut aborts listener
      {
        const w = new LicenseWorkerHarness(["--secret-store", "env"], baseEnv);
        const s1 = await w.call(1, "license.signInWithGoogle", {});
        const redir1 = (s1.ok as { redirect_to: string }).redirect_to;

        // Re-starting signInWithGoogle closes old listener and opens a new one
        const s2 = await w.call(2, "license.signInWithGoogle", {});
        const redir2 = (s2.ok as { redirect_to: string }).redirect_to;
        expect(redir2).not.toBe(redir1);
        expect(await isPortClosed(redir1)).toBe(true);

        const cancEvP = w.waitForEvent("license-google-auth", undefined, 4000);
        const canc1 = await w.call(3, "license.cancelGoogleSignIn", {});
        expect(canc1.ok).toEqual({ canceled: true });
        expect(await cancEvP).toEqual({ status: "canceled" });
        expect(await isPortClosed(redir2)).toBe(true);

        // Second cancel is idempotent -> { canceled: false }
        const canc2 = await w.call(4, "license.cancelGoogleSignIn", {});
        expect(canc2.ok).toEqual({ canceled: false });

        // signOut closes any open OAuth listener cleanly
        const s3 = await w.call(5, "license.signInWithGoogle", {});
        const redir3 = (s3.ok as { redirect_to: string }).redirect_to;
        await w.call(6, "license.signOut", {});
        expect(await isPortClosed(redir3)).toBe(true);

        expect(await w.close()).toBe(0);
      }

      // 6. Timeout (short timeout_ms = 800)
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
});
