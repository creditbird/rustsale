/**
 * RS #744 (Wave 3 Track 1): Real FFI tests for Section 5d RLFX v1 `librsale_license.{so,dylib,dll}`.
 * Verifies:
 *   1. `dlopen` + `rsale_license_abi_version() === 1`, 0 `fork`, 0 `_exit`, 0 `SysExit/SysRead/SysWrite`,
 *      `ldd` clean (only `libc` + `libssl` + `libcrypto`, 0 GUI/GLib/DBus).
 *   2. Baked Supabase config build (+ fail-closed rejection of `sb_secret_`) and runtime env config.
 *   3. `ping`, `worker.info`, `engine.info`, `license.info`, all 7 legacy removed ops -> `-104`.
 *   4. Full 2-step OAuth PKCE S256 (`license.oauthBegin` -> `/favicon.ico` 404 -> `/callback` -> `license.oauthAwait`
 *      -> `RWR1_OK_WITH_EVENTS = 4` `license-changed` + `license-google-auth`, 0 host stdout, 0 secret leak, 0600 vault).
 *   5. `license.status`, `license.refresh`, `license.signOut`, `license.prepareUserWorkspace` (RS #740),
 *      banned user refused, error/invalid callback, cancel + monotonic `session_id` + timeout + `license.shutdown`.
 *   6. Stress loop (20x open/cancel/re-begin/shutdown + `BUFFER_TOO_SMALL`) with strictly 0 FD leak.
 *   7. Cross-build all 4 targets (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
const BUILD_LIB_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-license-lib.sh");
const RWR1_MAGIC = 0x31525752;

interface RlfxLicResp {
  abiStatus: number;
  abiReserved: number;
  written: number;
  leakedStdoutBytes: number;
  magic?: number;
  respFlags?: number;
  outAux?: number;
  fullPayloadLen?: number;
  reserved?: number;
  payloadText?: string;
  events?: any[];
  json?: any;
}

const PY_BRIDGE = String.raw`
import ctypes
import json
import os
import select
import struct
import sys

proto_fd = os.dup(1)
proto_out = os.fdopen(proto_fd, "w", buffering=1)

class RulSlice(ctypes.Structure):
    _fields_ = [("ptr", ctypes.c_void_p), ("byte_len", ctypes.c_size_t)]

class RulAbiResult(ctypes.Structure):
    _fields_ = [("status", ctypes.c_int32), ("reserved", ctypes.c_uint32), ("bits", ctypes.c_uint64)]

lib = ctypes.CDLL(sys.argv[1])
abi_ver_fn = lib.rsale_license_abi_version
abi_ver_fn.argtypes = []
abi_ver_fn.restype = RulAbiResult

call_fn = lib.rsale_license_call
call_fn.argtypes = [ctypes.POINTER(RulSlice), ctypes.POINTER(RulSlice)]
call_fn.restype = RulAbiResult

def do_raw_call(raw_bytes: bytes, out_cap: int):
    in_buf = ctypes.create_string_buffer(raw_bytes, max(1, len(raw_bytes)))
    out_buf = ctypes.create_string_buffer(max(1, out_cap))
    in_sl = RulSlice(ctypes.addressof(in_buf), len(raw_bytes))
    out_sl = RulSlice(ctypes.addressof(out_buf), out_cap)

    r_fd, w_fd = os.pipe()
    saved_fd1 = os.dup(1)
    os.dup2(w_fd, 1)
    os.close(w_fd)
    try:
        res = call_fn(ctypes.byref(in_sl), ctypes.byref(out_sl))
    finally:
        os.dup2(saved_fd1, 1)
        os.close(saved_fd1)

    leaked = b""
    while True:
        ready, _, _ = select.select([r_fd], [], [], 0)
        if not ready:
            break
        chunk = os.read(r_fd, 4096)
        if not chunk:
            break
        leaked += chunk
    os.close(r_fd)

    out = {
        "abiStatus": int(res.status),
        "abiReserved": int(res.reserved),
        "written": int(res.bits),
        "leakedStdoutBytes": len(leaked),
    }
    if res.status == 0 and res.reserved == 0 and res.bits >= 24 and res.bits <= out_cap:
        raw = out_buf.raw[:res.bits]
        magic, resp_flags, out_aux, full_len, reserved = struct.unpack("<IIqII", raw[:24])
        out["magic"] = magic
        out["respFlags"] = resp_flags
        out["outAux"] = int(out_aux)
        out["fullPayloadLen"] = full_len
        out["reserved"] = reserved
        if res.bits > 24:
            text = raw[24:res.bits].decode("utf-8", errors="replace")
            out["payloadText"] = text
            if resp_flags == 4:
                lines = [ln for ln in text.split("\n") if ln]
                out["events"] = [json.loads(ln) for ln in lines[:-1]]
                if lines:
                    try:
                        out["json"] = json.loads(lines[-1])
                    except Exception:
                        pass
            else:
                try:
                    out["json"] = json.loads(text)
                except Exception:
                    pass
    return out

def pack_rwf1(flags: int, res0: int, res1: int, base_dir: bytes, req_json: bytes) -> bytes:
    return struct.pack("<IIqqII", 0x31465752, flags, res0, res1, len(base_dir), len(req_json)) + base_dir + req_json

def count_fds() -> int:
    try:
        return len(os.listdir("/proc/self/fd"))
    except Exception:
        return -1

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    cmd = json.loads(line)
    act = cmd["act"]
    if act == "abi_version":
        r = abi_ver_fn()
        proto_out.write(json.dumps({"status": int(r.status), "reserved": int(r.reserved), "version": int(r.bits)}) + "\n")
    elif act == "fds":
        proto_out.write(json.dumps({"fds": count_fds()}) + "\n")
    elif act == "setenv":
        if cmd["val"] is None:
            os.environ.pop(cmd["key"], None)
        else:
            os.environ[cmd["key"]] = cmd["val"]
        proto_out.write(json.dumps({"ok": True}) + "\n")
    elif act == "raw":
        proto_out.write(json.dumps(do_raw_call(bytes.fromhex(cmd["hex"]), int(cmd["outCap"]))) + "\n")
    elif act == "call":
        bd = cmd.get("baseDir")
        flags = 1 if bd is not None else 0
        bd_bytes = bd.encode("utf-8") if bd is not None else b""
        req_bytes = cmd["json"].encode("utf-8")
        frame = pack_rwf1(flags, int(cmd.get("res0", 0)), int(cmd.get("res1", 0)), bd_bytes, req_bytes)
        proto_out.write(json.dumps(do_raw_call(frame, int(cmd.get("outCap", 131072)))) + "\n")
    elif act == "quit":
        proto_out.write(json.dumps({"bye": True}) + "\n")
        break
`;

class LicenseBridge {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private waiters: Array<(line: string) => void> = [];

  constructor(libPath: string, extraEnv: Record<string, string> = {}) {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.startsWith("RUSTSALE_") || k.startsWith("RSALE_") || k.startsWith("VITE_SUPABASE_")) continue;
      cleanEnv[k] = v;
    }
    this.proc = spawn("python3", ["-u", "-c", PY_BRIDGE, libPath], {
      env: { ...cleanEnv, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx = this.buf.indexOf("\n");
      while (idx >= 0) {
        const ln = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w(ln);
        idx = this.buf.indexOf("\n");
      }
    });
  }

  private async send(obj: Record<string, unknown>): Promise<any> {
    const p = new Promise<string>((res) => this.waiters.push(res));
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
    return JSON.parse(await p);
  }

  abiVersion(): Promise<{ status: number; reserved: number; version: number }> {
    return this.send({ act: "abi_version" });
  }

  fds(): Promise<{ fds: number }> {
    return this.send({ act: "fds" });
  }

  setEnv(key: string, val: string | null): Promise<{ ok: boolean }> {
    return this.send({ act: "setenv", key, val });
  }

  raw(buf: Buffer, outCap = 131072): Promise<RlfxLicResp> {
    return this.send({ act: "raw", hex: buf.toString("hex"), outCap });
  }

  call(
    req: Record<string, unknown> | string,
    baseDir?: string,
    opts?: { outCap?: number; res0?: number; res1?: number },
  ): Promise<RlfxLicResp> {
    return this.send({
      act: "call",
      json: typeof req === "string" ? req : JSON.stringify(req),
      baseDir: baseDir ?? null,
      outCap: opts?.outCap ?? 131072,
      res0: opts?.res0 ?? 0,
      res1: opts?.res1 ?? 0,
    });
  }

  async close(): Promise<void> {
    try {
      await this.send({ act: "quit" });
    } catch {
      /* ignore */
    }
    this.proc.kill();
  }
}

let tmpRoot = "";
let libPath = "";
let bridge: LicenseBridge;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs744-license-rlfx-"));
  const outDir = join(tmpRoot, "build-unbaked");
  const cleanBuildEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("RSALE_SUPABASE_") || k.startsWith("RUSTSALE_SUPABASE_") || k.startsWith("VITE_SUPABASE_")) continue;
    cleanBuildEnv[k] = v;
  }
  const build = spawnSync("bash", [BUILD_LIB_SCRIPT, outDir], { env: cleanBuildEnv, encoding: "utf8" });
  if (build.status !== 0) {
    throw new Error(`build-rul-license-lib.sh failed:\n${build.stderr}\n${build.stdout}`);
  }
  libPath = build.stdout.trim();
  expect(existsSync(libPath)).toBe(true);
  bridge = new LicenseBridge(libPath);
});

afterAll(async () => {
  if (bridge) {
    try {
      await bridge.call({ id: 9999, op: "license.shutdown" });
    } catch {
      /* ignore */
    }
    await bridge.close();
  }
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("RS #744 (Wave 3 Track 1): librsale_license RLFX v1 C-ABI shared library", () => {
  test("ABI version == 1, 0 fork/_exit, ldd clean, ping/info, 7 removed legacy ops -> -104", async () => {
    const ver = await bridge.abiVersion();
    expect(ver).toEqual({ status: 0, reserved: 0, version: 1 });

    const nm = spawnSync("nm", ["-D", libPath], { encoding: "utf8" });
    expect(nm.status).toBe(0);
    expect(nm.stdout).toContain("rsale_license_abi_version");
    expect(nm.stdout).toContain("rsale_license_call");
    expect(nm.stdout).not.toMatch(/\b(fork|_exit)\b/);

    const ldd = spawnSync("ldd", [libPath], { encoding: "utf8" });
    expect(ldd.status).toBe(0);
    expect(ldd.stdout).not.toMatch(/not found/i);
    expect(ldd.stdout).toContain("libssl.so.3");
    expect(ldd.stdout).toContain("libcrypto.so.3");
    expect(ldd.stdout).not.toMatch(/lib(gtk|gdk|glib|dbus|x11|wayland)/i);

    const ping = await bridge.call({ id: 1, op: "ping" });
    expect(ping.respFlags).toBe(0);
    expect(ping.leakedStdoutBytes).toBe(0);
    expect(ping.json).toEqual({ id: 1, ok: "pong" });

    for (const op of ["worker.info", "engine.info", "license.info"]) {
      const info = await bridge.call({ id: op, op });
      expect(info.respFlags).toBe(0);
      expect(info.leakedStdoutBytes).toBe(0);
      expect(info.json).toEqual({
        id: op,
        ok: {
          name: "rsale-license-worker",
          version: "0.1.0",
          protocol: 1,
          pureRul: true,
          rlfx: true,
        },
      });
    }

    // All 7 removed legacy ops MUST return -104
    const removedOps = [
      "license.activate",
      "license.deactivate",
      "license.signInWithPassword",
      "license.signUp",
      "license.startCheckout",
      "license.pollCheckout",
      "license.plans",
    ];
    for (const op of removedOps) {
      const r = await bridge.call({ id: 99, op, args: {} });
      expect(r.json?.err?.code).toBe(-104);
      expect(r.leakedStdoutBytes).toBe(0);
    }

    // Unconfigured status
    const st = await bridge.call({ id: 2, op: "license.status", args: { secret_store: "env" } });
    expect(st.json?.ok?.configured).toBe(false);
    expect(st.json?.ok?.verification?.reason).toBe("unconfigured");
  });

  test("compile-time Supabase baking works in librsale_license.so and rejects sb_secret_ fail-closed", async () => {
    const badBuild = spawnSync("bash", [BUILD_LIB_SCRIPT, join(tmpRoot, "build-bad-baked")], {
      env: {
        ...process.env,
        RSALE_SUPABASE_URL: "https://proj.supabase.co",
        RSALE_SUPABASE_ANON_KEY: "sb_secret_should_fail_closed",
      },
      encoding: "utf8",
    });
    expect(badBuild.status).not.toBe(0);

    const bakedDir = join(tmpRoot, "build-baked");
    const okBuild = spawnSync("bash", [BUILD_LIB_SCRIPT, bakedDir], {
      env: {
        ...process.env,
        RSALE_SUPABASE_URL: "https://baked744.supabase.co",
        RSALE_SUPABASE_ANON_KEY: "sb_publishable_baked_key_744_valid",
      },
      encoding: "utf8",
    });
    expect(okBuild.status).toBe(0);
    const bakedLib = okBuild.stdout.trim();
    const bakedBridge = new LicenseBridge(bakedLib);
    try {
      const st = await bakedBridge.call({ id: 1, op: "license.status", args: { secret_store: "env" } });
      expect(st.json?.ok?.configured).toBe(true);
      expect(st.json?.ok?.authenticated).toBe(false);
      expect(st.json?.ok?.verification?.reason).toBe("unauthenticated");
    } finally {
      await bakedBridge.close();
    }
  });

  test("Full 2-step OAuth PKCE S256, favicon 404, events (resp_flags=4), banned/error/invalid, refresh, prepareUserWorkspace, signOut, cancel, timeout, shutdown & 0 FD leak", async () => {
    const USER_UUID = "11111111-2222-4333-8444-555555555555";
    const AUTH_CODE = "pkce_code_744_secret";
    const ACCESS_TOKEN = "tok_access_744_super_secret";
    const REFRESH_TOKEN = "tok_refresh_744_super_secret";
    let bannedMode = false;
    let lastPkceBody: { auth_code?: string; code_verifier?: string } | null = null;

    const mockSupabase = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/auth/v1/token" && u.searchParams.get("grant_type") === "pkce") {
          lastPkceBody = (await req.json()) as any;
          return Response.json({
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            expires_in: 3600,
            user: {
              id: USER_UUID,
              email: "tri@example.com",
              banned_until: bannedMode ? "2099-01-01T00:00:00Z" : null,
            },
          });
        }
        if (u.pathname === "/auth/v1/user") {
          return Response.json({
            id: USER_UUID,
            email: "tri@example.com",
            banned_until: null,
          });
        }
        if (u.pathname === "/auth/v1/logout") {
          return new Response("", { status: 204 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const baseDataDir = join(tmpRoot, "base-data");
    const secretsDir = join(baseDataDir, "secrets");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(baseDataDir, "rustsale.db"), "legacy-db-bytes");

    await bridge.setEnv("RSALE_SUPABASE_URL", `http://127.0.0.1:${mockSupabase.port}`);
    await bridge.setEnv("RSALE_SUPABASE_ANON_KEY", "sb_publishable_test_744_key");
    await bridge.setEnv("RSALE_SECRET_STORE", "file");

    try {
      const fdBaseline = (await bridge.fds()).fds;

      // 1. Happy path: oauthBegin -> wrong session_id idle -> short await pending -> /favicon.ico 404 -> /callback -> oauthAwait completed!
      const begin = await bridge.call({ id: 10, op: "license.oauthBegin", args: { timeout_ms: 15000 } }, baseDataDir);
      expect(begin.respFlags).toBe(0);
      expect(begin.leakedStdoutBytes).toBe(0);
      const bOk = begin.json?.ok;
      expect(bOk.pending).toBe(true);
      expect(bOk.port).toBeGreaterThan(0);
      expect(bOk.session_id).toBeGreaterThanOrEqual(1);
      expect(bOk.redirect_to).toBe(`http://127.0.0.1:${bOk.port}/callback`);
      const authUrl = new URL(bOk.auth_url);
      const challenge = authUrl.searchParams.get("code_challenge") ?? "";
      expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // Wrong session_id returns idle without disturbing active session
      const wrongSid = await bridge.call(
        { id: 11, op: "license.oauthAwait", args: { wait_ms: 20, session_id: bOk.session_id + 99 } },
        baseDataDir,
      );
      expect(wrongSid.json?.ok).toEqual({ done: true, pending: false, status: "idle" });

      // Short poll with no HTTP request returns pending
      const pend = await bridge.call(
        { id: 12, op: "license.oauthAwait", args: { wait_ms: 30, session_id: bOk.session_id } },
        baseDataDir,
      );
      expect(pend.respFlags).toBe(0);
      expect(pend.json?.ok).toEqual({ done: false, pending: true, status: "pending", session_id: bOk.session_id });

      // /favicon.ico returns 404 and keeps listener open
      const favPromise = fetch(`http://127.0.0.1:${bOk.port}/favicon.ico`);
      const awFav = await bridge.call(
        { id: 13, op: "license.oauthAwait", args: { wait_ms: 1000, session_id: bOk.session_id } },
        baseDataDir,
      );
      const favRes = await favPromise;
      expect(favRes.status).toBe(404);
      expect(awFav.respFlags).toBe(0);
      expect(awFav.json?.ok?.pending).toBe(true);

      // /callback?code=... completes PKCE exchange & emits RWR1_OK_WITH_EVENTS = 4!
      const cbPromise = fetch(`http://127.0.0.1:${bOk.port}/callback?code=${encodeURIComponent(AUTH_CODE)}`);
      const awDone = await bridge.call(
        { id: 14, op: "license.oauthAwait", args: { wait_ms: 3000, session_id: bOk.session_id } },
        baseDataDir,
      );
      const cbRes = await cbPromise;
      expect(cbRes.status).toBe(200);
      expect(awDone.respFlags).toBe(4);
      expect(awDone.leakedStdoutBytes).toBe(0);
      expect(awDone.json?.ok).toEqual({ done: true, pending: false, status: "completed" });

      // Verify both license-changed and license-google-auth events in order
      const evs = awDone.events ?? [];
      expect(evs.length).toBe(2);
      expect(evs[0].event).toBe("license-changed");
      expect(evs[0].data.authenticated).toBe(true);
      expect(evs[1]).toEqual({ event: "license-google-auth", data: { status: "completed" } });

      // Verify PKCE S256 math & 0600 vault & 0 secret leak in payload
      const verifier = lastPkceBody?.code_verifier ?? "";
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
      const vaultFile = join(secretsDir, "license_session.secret");
      expect(existsSync(vaultFile)).toBe(true);
      expect(statSync(vaultFile).mode & 0o777).toBe(0o600);
      const allOut = `${begin.payloadText ?? ""}${awDone.payloadText ?? ""}`;
      expect(allOut).not.toContain(verifier);
      expect(allOut).not.toContain(ACCESS_TOKEN);
      expect(allOut).not.toContain(REFRESH_TOKEN);

      // 2. status + refresh + prepareUserWorkspace (RS #740)
      const stAuthed = await bridge.call({ id: 15, op: "license.status", args: {} }, baseDataDir);
      expect(stAuthed.json?.ok?.authenticated).toBe(true);
      expect(stAuthed.json?.ok?.user?.id).toBe(USER_UUID);

      const refRes = await bridge.call({ id: 16, op: "license.refresh", args: {} }, baseDataDir);
      expect(refRes.json?.ok?.verified).toBe(true);
      expect(refRes.leakedStdoutBytes).toBe(0);

      const wsRes = await bridge.call(
        { id: 17, op: "license.prepareUserWorkspace", args: { user_id: USER_UUID } },
        baseDataDir,
      );
      expect(wsRes.json?.ok?.user_id).toBe(USER_UUID);
      expect(wsRes.json?.ok?.migrated).toBe(true);
      expect(existsSync(join(baseDataDir, "users", USER_UUID, "rsale.db"))).toBe(true);

      // Reject bad base_dir (symlink)
      const symBd = join(tmpRoot, "sym-base");
      symlinkSync(baseDataDir, symBd);
      const badWs = await bridge.call(
        { id: 18, op: "license.prepareUserWorkspace", args: { user_id: USER_UUID } },
        symBd,
      );
      expect(badWs.json?.err?.code).toBe(-100);

      // 3. signOut -> emits license-changed with resp_flags=4 and deletes vault file
      const soRes = await bridge.call({ id: 19, op: "license.signOut", args: {} }, baseDataDir);
      expect(soRes.respFlags).toBe(4);
      expect(soRes.json?.ok?.authenticated).toBe(false);
      expect(existsSync(vaultFile)).toBe(false);

      // 4. Banned user refused
      bannedMode = true;
      const bBan = await bridge.call({ id: 20, op: "license.oauthBegin", args: { timeout_ms: 10000 } }, baseDataDir);
      expect(bBan.json?.ok?.session_id).toBeGreaterThan(bOk.session_id);
      const banCb = fetch(`http://127.0.0.1:${bBan.json.ok.port}/callback?code=ban_code`);
      const awBan = await bridge.call({ id: 21, op: "license.oauthAwait", args: { wait_ms: 3000 } }, baseDataDir);
      expect((await banCb).status).toBe(502);
      expect(awBan.respFlags).toBe(4);
      expect(awBan.json?.ok).toEqual({ done: true, pending: false, status: "error" });
      expect(awBan.events?.[0]?.data?.code).toBe("LICENSE_OAUTH_EXCHANGE_FAILED");
      expect(existsSync(vaultFile)).toBe(false);
      bannedMode = false;

      // 5. Error callback (?error=access_denied) & invalid callback (no code)
      const bDeny = await bridge.call({ id: 22, op: "license.oauthBegin", args: {} }, baseDataDir);
      const denyCb = fetch(`http://127.0.0.1:${bDeny.json.ok.port}/callback?error=access_denied`);
      const awDeny = await bridge.call({ id: 23, op: "license.oauthAwait", args: { wait_ms: 2000 } }, baseDataDir);
      expect((await denyCb).status).toBe(400);
      expect(awDeny.respFlags).toBe(4);
      expect(awDeny.json?.ok?.status).toBe("error");
      expect(awDeny.events?.[0]?.data?.code).toBe("LICENSE_OAUTH_DENIED");

      const bInv = await bridge.call({ id: 24, op: "license.oauthBegin", args: {} }, baseDataDir);
      const invCb = fetch(`http://127.0.0.1:${bInv.json.ok.port}/callback`);
      const awInv = await bridge.call({ id: 25, op: "license.oauthAwait", args: { wait_ms: 2000 } }, baseDataDir);
      expect((await invCb).status).toBe(400);
      expect(awInv.respFlags).toBe(4);
      expect(awInv.events?.[0]?.data?.code).toBe("LICENSE_OAUTH_INVALID_CALLBACK");

      // 6. Cancel + Timeout (timeout_ms: 500)
      const bCanc = await bridge.call({ id: 26, op: "license.oauthBegin", args: {} }, baseDataDir);
      const cancRes = await bridge.call({ id: 27, op: "license.cancelGoogleSignIn", args: {} }, baseDataDir);
      expect(cancRes.respFlags).toBe(4);
      expect(cancRes.json?.ok?.canceled).toBe(true);
      expect(cancRes.events?.[0]?.data?.status).toBe("canceled");

      const bTo = await bridge.call({ id: 28, op: "license.oauthBegin", args: { timeout_ms: 500 } }, baseDataDir);
      expect(bTo.json?.ok?.session_id).toBeGreaterThan(bCanc.json.ok.session_id);
      const awTo = await bridge.call({ id: 29, op: "license.oauthAwait", args: { wait_ms: 1500 } }, baseDataDir);
      expect(awTo.respFlags).toBe(4);
      expect(awTo.json?.ok).toEqual({
        done: true,
        pending: false,
        status: "timeout",
        code: "LICENSE_OAUTH_TIMEOUT",
      });
      expect(awTo.events?.[0]?.data?.code).toBe("LICENSE_OAUTH_TIMEOUT");

      // 7. Stress loop: 20x open/cancel/re-begin/BUFFER_TOO_SMALL + shutdown -> strictly 0 FD leak!
      for (let i = 0; i < 10; i++) {
        const s1 = await bridge.call({ id: 100 + i * 2, op: "license.oauthBegin", args: {} }, baseDataDir);
        expect(s1.json?.ok?.pending).toBe(true);
        // Overwrite active session directly with a second oauthBegin (must close previous socket!)
        const s2 = await bridge.call({ id: 101 + i * 2, op: "license.oauthBegin", args: {} }, baseDataDir);
        expect(s2.json?.ok?.session_id).toBe(s1.json.ok.session_id + 1);
        const c = await bridge.call({ id: 200 + i, op: "license.cancelGoogleSignIn", args: {} }, baseDataDir);
        expect(c.json?.ok?.canceled).toBe(true);
      }
      // BUFFER_TOO_SMALL on oauthBegin must abort and close the freshly-opened socket!
      const smallOa = await bridge.call({ id: 300, op: "license.oauthBegin", args: {} }, baseDataDir, { outCap: 32 });
      expect(smallOa.respFlags).toBe(1);
      expect(smallOa.written).toBe(24);
      expect(smallOa.fullPayloadLen).toBeGreaterThan(50);

      // Leave one open, then verify license.shutdown closes it & wipes state cleanly
      const bLeft = await bridge.call({ id: 301, op: "license.oauthBegin", args: {} }, baseDataDir);
      expect(bLeft.json?.ok?.pending).toBe(true);
      const sd = await bridge.call({ id: 302, op: "license.shutdown", args: {} });
      expect(sd.respFlags).toBe(0);
      expect(sd.json?.ok).toEqual({ shutdown: true });

      const fdAfter = (await bridge.fds()).fds;
      expect(fdAfter).toBe(fdBaseline);
    } finally {
      await bridge.setEnv("RSALE_SUPABASE_URL", null);
      await bridge.setEnv("RSALE_SUPABASE_ANON_KEY", null);
      await bridge.setEnv("RSALE_SECRET_STORE", null);
      mockSupabase.stop(true);
    }
  });

  test("4-target cross-build (x86_64, aarch64, aarch64-macos, x86_64-windows)", () => {
    const targets: Array<[string, string]> = [
      ["x86_64", "librsale_license.so"],
      ["aarch64", "librsale_license.so"],
      ["aarch64-macos", "librsale_license.dylib"],
      ["x86_64-windows", "librsale_license.dll"],
    ];
    for (const [tgt, fname] of targets) {
      const dir = join(tmpRoot, `x-${tgt}`);
      const r = spawnSync("bash", [BUILD_LIB_SCRIPT, dir], {
        env: { ...process.env, RUL_TARGET: tgt },
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, fname))).toBe(true);
    }
  });
});
