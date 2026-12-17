import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh");
const RUL_WORKER_BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const LEGACY_SCHEMA_PATH = path.join(REPO_ROOT, "rul-core/db/legacy_schema.sql");

// Valid minimal 1x1 transparent PNG (67 bytes)
const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let workTmpDir = "";
let workerBin = "";
let rulWorkerBin = "";

// Canonical zca-js getSignKey("getlogininfo", params) for strict GA-B4 audit
function computeZcaJsSignKey(type: string, params: Record<string, string | number>): string {
  const keys = Object.keys(params).sort();
  let raw = `zsecure${type}`;
  for (const k of keys) {
    raw += String(params[k]);
  }
  return crypto.createHash("md5").update(raw, "utf8").digest("hex");
}

function deriveZcidEncryptKey(zcid: string, zcidExt: string): Buffer {
  const md5Hex = crypto.createHash("md5").update(zcidExt).digest("hex").toUpperCase();
  const evenMd5 = [...md5Hex].filter((_, idx) => idx % 2 === 0);
  const evenZcid = [...zcid].filter((_, idx) => idx % 2 === 0);
  const oddZcidRev = [...zcid].filter((_, idx) => idx % 2 === 1).reverse();
  const keyStr =
    evenMd5.slice(0, 8).join("") + evenZcid.slice(0, 12).join("") + oddZcidRev.slice(0, 12).join("");
  return Buffer.from(keyStr, "utf8");
}

function encryptAesZeroIvB64(key: Buffer, plainUtf8: string): string {
  const iv = Buffer.alloc(16, 0);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plainUtf8, "utf8")), cipher.final()]);
  return ct.toString("base64");
}

function encodeZaloWsFrame(version: number, cmd: number, subCmd: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(4);
  hdr[0] = version & 0xff;
  hdr[1] = cmd & 0xff;
  hdr[2] = (cmd >> 8) & 0xff;
  hdr[3] = subCmd & 0xff;
  return Buffer.concat([hdr, body]);
}

function decodeZaloWsFrame(buf: Buffer): { version: number; cmd: number; subCmd: number; json: any } {
  const version = buf[0]!;
  const cmd = buf[1]! | (buf[2]! << 8);
  const subCmd = buf[3]!;
  const json = JSON.parse(buf.subarray(4).toString("utf8"));
  return { version, cmd, subCmd, json };
}

function makeWsEncryptedPayload(encryptType: number, keyBytes: Buffer, obj: unknown): { encrypt: number; data: string } {
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  if (encryptType === 0) {
    return { encrypt: 0, data: plain.toString("utf8") };
  }
  const deflated = zlib.deflateSync(plain);
  if (encryptType === 1) {
    return { encrypt: 1, data: deflated.toString("base64") };
  }
  const iv = crypto.randomBytes(16);
  const aad = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBytes, iv);
  cipher.setAAD(aad);
  const clear = encryptType === 2 ? deflated : plain;
  const ct = Buffer.concat([cipher.update(clear), cipher.final()]);
  const tag = cipher.getAuthTag();
  const raw = Buffer.concat([iv, aad, ct, tag]).toString("base64");
  return { encrypt: encryptType, data: encodeURIComponent(raw) };
}

interface WorkerProc {
  proc: ReturnType<typeof Bun.spawn>;
  send: (obj: unknown) => void;
  sendRaw: (line: string) => void;
  nextLine: (timeoutMs?: number) => Promise<any>;
  waitFor: (pred: (obj: any) => boolean, timeoutMs?: number) => Promise<any>;
  allLines: () => any[];
  rawStdout: () => string;
  rawStderr: () => string;
  close: () => Promise<number>;
}

function spawnBinary(
  binPath: string,
  args: string[],
  envExtra: Record<string, string> = {},
  cwd?: string,
): WorkerProc {
  const proc = Bun.spawn([binPath, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    cwd,
    env: { ...process.env, ...envExtra },
  });

  const queue: any[] = [];
  const all: any[] = [];
  const waiters: Array<(obj: any) => void> = [];
  let stdoutRaw = "";
  let stderrRaw = "";

  const pushObj = (obj: any) => {
    all.push(obj);
    if (waiters.length > 0) {
      const w = waiters.shift()!;
      w(obj);
    } else {
      queue.push(obj);
    }
  };

  (async () => {
    const dec = new TextDecoder();
    let carry = "";
    const reader = proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value, { stream: true });
        stdoutRaw += chunk;
        carry += chunk;
        let idx = carry.indexOf("\n");
        while (idx !== -1) {
          const line = carry.slice(0, idx).trim();
          carry = carry.slice(idx + 1);
          if (line.length > 0) {
            try {
              pushObj(JSON.parse(line));
            } catch {
              pushObj({ _raw: line });
            }
          }
          idx = carry.indexOf("\n");
        }
      }
    } catch {
      // closed
    }
  })();

  (async () => {
    const dec = new TextDecoder();
    const reader = proc.stderr.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrRaw += dec.decode(value, { stream: true });
      }
    } catch {
      // closed
    }
  })();

  const nextLine = (timeoutMs = 8000): Promise<any> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for worker line. Received so far: ${JSON.stringify(all)} stderr=${stderrRaw}`));
      }, timeoutMs);
      const onMsg = (obj: any) => {
        clearTimeout(timer);
        resolve(obj);
      };
      waiters.push(onMsg);
    });
  };

  const waitFor = async (pred: (obj: any) => boolean, timeoutMs = 8000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`Timeout waiting for matching message. All lines: ${JSON.stringify(all)} stderr=${stderrRaw}`);
      }
      const msg = await nextLine(rem);
      if (pred(msg)) return msg;
    }
  };

  return {
    proc,
    send: (obj: unknown) => {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      proc.stdin.flush();
    },
    sendRaw: (line: string) => {
      proc.stdin.write(line);
      proc.stdin.flush();
    },
    nextLine,
    waitFor,
    allLines: () => all,
    rawStdout: () => stdoutRaw,
    rawStderr: () => stderrRaw,
    close: async () => {
      try {
        proc.stdin.end();
      } catch {}
      return await proc.exited;
    },
  };
}

function spawnWorker(args: string[], envExtra: Record<string, string> = {}): WorkerProc {
  return spawnBinary(workerBin, args, envExtra);
}

beforeAll(async () => {
  workTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-zalo-e2e-"));
  const binDir = path.join(workTmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

  const bld = Bun.spawn(["bash", BUILD_SCRIPT, binDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const bldOut = await new Response(bld.stdout).text();
  const bldErr = await new Response(bld.stderr).text();
  const code = await bld.exited;
  if (code !== 0) {
    throw new Error(`build-rul-zalo-worker.sh failed (exit ${code}): ${bldErr}`);
  }
  workerBin = bldOut.trim().split("\n").pop()!.trim();
  if (!fs.existsSync(workerBin)) {
    throw new Error(`Expected worker binary not found at ${workerBin}`);
  }

  const rulBinDir = path.join(workTmpDir, "bin-rul");
  fs.mkdirSync(rulBinDir, { recursive: true, mode: 0o700 });
  const rulBld = Bun.spawn(["bash", RUL_WORKER_BUILD_SCRIPT, rulBinDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const rulOut = await new Response(rulBld.stdout).text();
  const rulErr = await new Response(rulBld.stderr).text();
  const rulCode = await rulBld.exited;
  if (rulCode !== 0) {
    throw new Error(`build-rul-worker.sh failed (exit ${rulCode}): ${rulErr}`);
  }
  rulWorkerBin = rulOut.trim().split("\n").pop()!.trim();
  if (!fs.existsSync(rulWorkerBin)) {
    throw new Error(`Expected rul worker binary not found at ${rulWorkerBin}`);
  }
});

afterAll(() => {
  if (workTmpDir && fs.existsSync(workTmpDir)) {
    fs.rmSync(workTmpDir, { recursive: true, force: true });
  }
});

describe("rustsale-zalo-worker (0-stub real ELF64: QR/Cookie Session, Strict GA-B4 Signkey & Real-Time WSS)", () => {
  test("1. CLI --version, --help, NDJSON ping (string & numeric id), zalo.info, error codes & 0700/0600 perms", async () => {
    const vProc = Bun.spawn([workerBin, "--version"], { stdout: "pipe", stderr: "pipe" });
    const vOut = await new Response(vProc.stdout).text();
    expect(await vProc.exited).toBe(0);
    expect(vOut).toBe("rustsale-zalo-worker 0.1.0\n");

    const hProc = Bun.spawn([workerBin, "--help"], { stdout: "pipe", stderr: "pipe" });
    const hOut = await new Response(hProc.stdout).text();
    expect(await hProc.exited).toBe(0);
    expect(hOut).toContain("--data-dir");
    expect(hOut).toContain("--zalo-base-url");

    const dataDir = path.join(workTmpDir, "case1-data");
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--secret-store", "env"]);
    try {
      w.send({ id: "sup-1", op: "ping" });
      expect(await w.nextLine()).toEqual({ id: "sup-1", ok: "pong" });

      w.send({ id: 42, op: "ping" });
      expect(await w.nextLine()).toEqual({ id: 42, ok: "pong" });

      w.send({ id: 43, op: "zalo.info" });
      const info = await w.nextLine();
      expect(info.id).toBe(43);
      expect(info.ok.name).toBe("rustsale-zalo-worker");
      expect(info.ok.version).toBe("0.1.0");
      expect(info.ok.pureRul).toBe(true);

      w.sendRaw("{not-valid-json\n");
      const badJson = await w.nextLine();
      expect(badJson.id).toBeNull();
      expect(badJson.err.code).toBe(-100);

      w.send({ id: "u-99", op: "nonexistent.op", args: {} });
      const unsup = await w.nextLine();
      expect(unsup.id).toBe("u-99");
      expect(unsup.err.code).toBe(-104);
    } finally {
      expect(await w.close()).toBe(0);
    }

    const dbPath = path.join(dataDir, "rustsale.db");
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(fs.statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
  });

  test("2. zalo.startQrLogin verifies strict GA-B4 outer signkey, 0600 PNG spool, SQLite persistence & WSS auto-connect", async () => {
    const dataDir = path.join(workTmpDir, "case2-data");
    const wsConnections: string[] = [];
    const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
    const cookieVal = "zpw_sek_super_secret_token_999";

    const wsServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response("ws only", { status: 400 });
      },
      websocket: {
        open(ws) {
          wsConnections.push("open");
          ws.send(encodeZaloWsFrame(1, 1, 1, { key: secretKeyB64 }));
        },
        message() {},
      },
    });

    let scanCalls = 0;
    let confirmCalls = 0;
    let spooledPathDuringLogin = "";
    let spooledModeDuringLogin = 0;
    let spooledHeaderOk = false;
    let signkeyAudit = { checked: false, matchesZcaJs: false, received: "", expected: "", missingKeys: [] as string[] };

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/account" || u.pathname === "/") {
          return new Response('<script src="main.645.js"></script>', {
            headers: {
              "content-type": "text/html",
              "set-cookie": `zpw_sek=${cookieVal}; Path=/; Domain=chat.zalo.me`,
            },
          });
        }
        if (u.pathname.includes("verify-client") || u.pathname.includes("verifyClient")) {
          return Response.json({ error_code: 0, data: { verified: true } });
        }
        if (u.pathname.includes("generate")) {
          return Response.json({
            error_code: 0,
            data: {
              code: "QR_CODE_M4_001",
              image: `data:image/png;base64,${SAMPLE_PNG_B64}`,
              token: "tok_internal_only",
            },
          });
        }
        if (u.pathname.includes("waiting-scan")) {
          scanCalls++;
          const spoolDir = path.join(dataDir, "qr-spool");
          if (fs.existsSync(spoolDir)) {
            const files = fs.readdirSync(spoolDir).filter((f) => f.endsWith(".png"));
            if (files.length > 0) {
              spooledPathDuringLogin = path.join(spoolDir, files[0]!);
              spooledModeDuringLogin = fs.statSync(spooledPathDuringLogin).mode & 0o777;
              const raw = fs.readFileSync(spooledPathDuringLogin);
              spooledHeaderOk = raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            }
          }
          return Response.json({
            error_code: 0,
            data: { avatar: "https://av.test/alice.png", display_name: "Alice Nguyen" },
          });
        }
        if (u.pathname.includes("waiting-confirm")) {
          confirmCalls++;
          return Response.json({ error_code: 0, data: { confirmed: true } });
        }
        if (u.pathname.includes("checksession") || u.pathname.includes("check-session")) {
          return new Response(JSON.stringify({ error_code: 0, data: {} }), {
            headers: {
              "content-type": "application/json",
              "set-cookie": `zpw_sek=${cookieVal}; Path=/; Domain=chat.zalo.me`,
            },
          });
        }
        if (u.pathname.includes("getLoginInfo")) {
          const zcid = u.searchParams.get("zcid") ?? "";
          const zcidExt = u.searchParams.get("zcid_ext") ?? "";
          const encVer = u.searchParams.get("enc_ver") ?? "";
          const paramsB64 = u.searchParams.get("params") ?? "";
          const qType = u.searchParams.get("type");
          const qVer = u.searchParams.get("client_version");
          const qNretry = u.searchParams.get("nretry");
          const missingKeys: string[] = [];
          if (qType === null) missingKeys.push("type");
          if (qVer === null) missingKeys.push("client_version");
          if (qNretry === null) missingKeys.push("nretry");

          const expected = computeZcaJsSignKey("getlogininfo", {
            zcid,
            zcid_ext: zcidExt,
            enc_ver: encVer,
            params: paramsB64,
            type: Number(qType ?? 30),
            client_version: Number(qVer ?? 645),
          });
          const received = u.searchParams.get("signkey") ?? "";
          signkeyAudit = {
            checked: true,
            matchesZcaJs: received === expected && missingKeys.length === 0,
            received,
            expected,
            missingKeys,
          };

          const key = deriveZcidEncryptKey(zcid, zcidExt);
          const payload = {
            uid: "90001",
            zpw_enk: secretKeyB64,
            zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws1`],
            zpw_service_map_v3: {
              chat: [`http://127.0.0.1:${httpServer.port}`],
              friend: [`http://127.0.0.1:${httpServer.port}`],
            },
          };
          return Response.json({
            error_code: 0,
            data: encryptAesZeroIvB64(key, JSON.stringify({ error_code: 0, error_message: "OK", data: payload })),
          });
        }
        if (u.pathname.includes("getServerInfo")) {
          return Response.json({ error_code: 0, data: { settings: {} } });
        }
        return Response.json({ error_code: 0, data: {} });
      },
    });

    const w = spawnWorker([
      "--stdio",
      "--data-dir",
      dataDir,
      "--zalo-base-url",
      `http://127.0.0.1:${httpServer.port}`,
    ]);
    try {
      w.send({ id: 1, op: "zalo.startQrLogin", args: {} });
      const evCode = await w.waitFor((m) => m.event === "zalo-qr-code");
      expect(evCode.data.code).toBe("QR_CODE_M4_001");
      expect(evCode.data.qr_raw).toBe("QR_CODE_M4_001");
      expect(typeof evCode.data.qr_path).toBe("string");
      expect(evCode.data.qr_path).toContain("/qr-spool/zalo-qr-");
      expect(evCode.data.image_base64).toBeUndefined();

      const evScan = await w.waitFor((m) => m.event === "zalo-qr-scanned");
      expect(evScan.data.avatar).toBe("https://av.test/alice.png");
      expect(evScan.data.display_name).toBe("Alice Nguyen");

      const evOk = await w.waitFor((m) => m.event === "zalo-qr-success");
      expect(typeof evOk.data.imei).toBe("string");
      expect(evOk.data.imei.length).toBeGreaterThan(10);

      const reply = await w.waitFor((m) => m.id === 1);
      expect(reply).toEqual({ id: 1, ok: null });

      // Strict GA-B4 audit: outer query keys & exact 6-field signkey!
      expect(signkeyAudit.checked).toBe(true);
      expect(signkeyAudit.missingKeys).toEqual([]);
      expect(signkeyAudit.received).toBe(signkeyAudit.expected);
      expect(signkeyAudit.matchesZcaJs).toBe(true);

      // Spool lifecycle
      expect(scanCalls).toBeGreaterThanOrEqual(1);
      expect(confirmCalls).toBeGreaterThanOrEqual(1);
      expect(spooledPathDuringLogin.length).toBeGreaterThan(0);
      expect(spooledModeDuringLogin).toBe(0o600);
      expect(spooledHeaderOk).toBe(true);
      expect(fs.existsSync(spooledPathDuringLogin)).toBe(false);
      expect(fs.statSync(path.join(dataDir, "qr-spool")).mode & 0o777).toBe(0o700);
      expect(wsConnections.length).toBeGreaterThanOrEqual(1);

      // Zero secret leakage
      expect(w.rawStdout()).not.toContain(secretKeyB64);
      expect(w.rawStdout()).not.toContain(cookieVal);
      expect(w.rawStderr()).not.toContain(secretKeyB64);
      expect(w.rawStderr()).not.toContain(cookieVal);

      // SQLite persistence
      const db = new Database(path.join(dataDir, "rustsale.db"), { readonly: true });
      const acc = db.query("SELECT id, provider_account_key, display_name, connection_status, self_external_id FROM channel_accounts").get() as any;
      expect(acc.connection_status).toBe("connected");
      expect(acc.self_external_id).toBe("90001");
      expect(acc.display_name).toBe("Alice Nguyen");

      const sess = db.query("SELECT imei, auth_status, zalo_uid, channel_account_id, cookies_json FROM zalo_sessions").get() as any;
      expect(sess.imei).toBe(evOk.data.imei);
      expect(sess.auth_status).toBe("valid");
      expect(sess.zalo_uid).toBe("90001");
      expect(sess.channel_account_id).toBe(acc.id);
      expect(sess.cookies_json).toContain("zpw_sek");
      db.close();
    } finally {
      await w.close();
      httpServer.stop(true);
      wsServer.stop(true);
    }
  });

  test("3. zalo.startQrLogin Declined and Expired emit proper events and delete spooled PNG", async () => {
    const dataDir = path.join(workTmpDir, "case3-data");
    let mode: "declined" | "expired" = "declined";

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/account" || u.pathname === "/") {
          return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        }
        if (u.pathname.includes("verify-client")) {
          return Response.json({ error_code: 0, data: { verified: true } });
        }
        if (u.pathname.includes("generate")) {
          return Response.json({
            error_code: 0,
            data: { code: mode === "declined" ? "QR_DEC" : "QR_EXP", image: SAMPLE_PNG_B64 },
          });
        }
        if (u.pathname.includes("waiting-scan")) {
          if (mode === "expired") {
            return Response.json({ error_code: -14, error_message: "expired" });
          }
          return Response.json({ error_code: 0, data: { avatar: "https://av.test/b.png", display_name: "Bob" } });
        }
        if (u.pathname.includes("waiting-confirm")) {
          return Response.json({ error_code: -13, error_message: "declined" });
        }
        return Response.json({ error_code: 0, data: {} });
      },
    });

    const w = spawnWorker([
      "--stdio",
      "--data-dir",
      dataDir,
      "--zalo-base-url",
      `http://127.0.0.1:${httpServer.port}`,
    ]);
    try {
      mode = "declined";
      w.send({ id: 10, op: "zalo.startQrLogin", args: {} });
      const c1 = await w.waitFor((m) => m.event === "zalo-qr-code");
      const p1 = c1.data.qr_path as string;
      await w.waitFor((m) => m.event === "zalo-qr-scanned");
      await w.waitFor((m) => m.event === "zalo-qr-declined");
      expect(await w.waitFor((m) => m.id === 10)).toEqual({ id: 10, ok: null });
      expect(fs.existsSync(p1)).toBe(false);

      mode = "expired";
      w.send({ id: 11, op: "zalo.startQrLogin", args: {} });
      const c2 = await w.waitFor((m) => m.event === "zalo-qr-code");
      const p2 = c2.data.qr_path as string;
      await w.waitFor((m) => m.event === "zalo-qr-expired");
      const r2 = await w.waitFor((m) => m.id === 11);
      expect(r2.err.code).toBe(-311);
      expect(fs.existsSync(p2)).toBe(false);
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  });

  test("4. zalo.verifySession (valid + expired) and zalo.deleteSession update SQLite accurately", async () => {
    const dataDir = path.join(workTmpDir, "case4-data");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");
    const seedDb = new Database(dbPath);
    seedDb.exec(`
      CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, provider_account_key TEXT NOT NULL, display_name TEXT, avatar_url TEXT, enabled INTEGER NOT NULL DEFAULT 1, connection_status TEXT NOT NULL DEFAULT 'disconnected', last_connected_at TEXT, last_error TEXT, capabilities_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, self_external_id TEXT, UNIQUE(channel, provider_account_key));
      CREATE TABLE zalo_sessions (imei TEXT PRIMARY KEY, user_agent TEXT NOT NULL, cookies_json TEXT NOT NULL, language TEXT NOT NULL, display_name TEXT, avatar TEXT, auth_status TEXT NOT NULL DEFAULT 'unknown', auth_checked_at TEXT, auth_error TEXT, zalo_uid TEXT, channel_account_id INTEGER REFERENCES channel_accounts(id) ON DELETE SET NULL);
      INSERT INTO channel_accounts (channel, provider_account_key, display_name, avatar_url, connection_status, created_at, updated_at, self_external_id) VALUES ('zalo', '90002', 'Verify User', 'https://av.test/v.png', 'disconnected', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '90002');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, zalo_uid, channel_account_id) VALUES ('imei-verify-01', 'zca-rl-test/1.0', '[{"name":"zpw_sek","value":"tok1","domain":"chat.zalo.me","path":"/"}]', 'vi', 'Verify User', 'https://av.test/v.png', 'unknown', '90002', 1);
    `);
    seedDb.close();
    fs.chmodSync(dbPath, 0o600);

    let loginValid = true;
    const secretKeyB64 = Buffer.from("abcdef0123456789abcdef0123456789", "utf8").toString("base64");
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("getLoginInfo")) {
          if (!loginValid) {
            return Response.json({ error_code: -1, error_message: "session expired" });
          }
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = { uid: "90002", zpw_enk: secretKeyB64, zpw_ws: [], zpw_service_map_v3: {} };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = spawnWorker([
      "--stdio",
      "--data-dir",
      dataDir,
      "--zalo-base-url",
      `http://127.0.0.1:${httpServer.port}`,
    ]);
    try {
      w.send({ id: 20, op: "zalo.verifySession", args: { imei: "imei-verify-01" } });
      const r1 = await w.waitFor((m) => m.id === 20);
      expect(r1.ok.imei).toBe("imei-verify-01");
      expect(r1.ok.is_valid).toBe(true);
      expect(r1.ok.display_name).toBe("Verify User");
      expect(r1.ok.error_message).toBeNull();

      loginValid = false;
      w.send({ id: 21, op: "zalo.verifySession", args: { imei: "imei-verify-01" } });
      const r2 = await w.waitFor((m) => m.id === 21);
      expect(r2.ok.is_valid).toBe(false);
      expect(typeof r2.ok.error_message).toBe("string");

      const checkDb1 = new Database(dbPath, { readonly: true });
      expect((checkDb1.query("SELECT auth_status FROM zalo_sessions WHERE imei='imei-verify-01'").get() as any).auth_status).toBe("expired");
      checkDb1.close();

      w.send({ id: 22, op: "zalo.deleteSession", args: { imei: "imei-verify-01" } });
      expect(await w.waitFor((m) => m.id === 22)).toEqual({ id: 22, ok: null });

      const checkDb2 = new Database(dbPath, { readonly: true });
      expect(checkDb2.query("SELECT COUNT(*) as c FROM zalo_sessions").get()).toEqual({ c: 0 });
      expect(checkDb2.query("SELECT COUNT(*) as c FROM channel_accounts").get()).toEqual({ c: 0 });
      checkDb2.close();
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  });

  test("5. Startup auto-WSS, 1-1/group/mention/quote/media/reaction/undo ingest, 3003/1006 rotation, 3000 stop & zalo.reconnect", async () => {
    const dataDir = path.join(workTmpDir, "case5-data");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");
    const seedDb = new Database(dbPath);
    seedDb.exec(`
      CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, provider_account_key TEXT NOT NULL, display_name TEXT, avatar_url TEXT, enabled INTEGER NOT NULL DEFAULT 1, connection_status TEXT NOT NULL DEFAULT 'disconnected', last_connected_at TEXT, last_error TEXT, capabilities_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, self_external_id TEXT, UNIQUE(channel, provider_account_key));
      CREATE TABLE zalo_sessions (imei TEXT PRIMARY KEY, user_agent TEXT NOT NULL, cookies_json TEXT NOT NULL, language TEXT NOT NULL, display_name TEXT, avatar TEXT, auth_status TEXT NOT NULL DEFAULT 'unknown', auth_checked_at TEXT, auth_error TEXT, zalo_uid TEXT, channel_account_id INTEGER REFERENCES channel_accounts(id) ON DELETE SET NULL);
      INSERT INTO channel_accounts (channel, provider_account_key, display_name, connection_status, created_at, updated_at, self_external_id) VALUES ('zalo', '90005', 'WS Owner', 'connected', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '90005');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-ws-05', 'zca-rl-test/1.0', '[{"name":"zpw_sek","value":"ws_tok","domain":"chat.zalo.me","path":"/"}]', 'vi', 'WS Owner', 'valid', '90005', 1);
    `);
    seedDb.close();
    fs.chmodSync(dbPath, 0o600);

    const cipherKeyBytes = crypto.randomBytes(32);
    const cipherKeyB64 = cipherKeyBytes.toString("base64");
    const secretKeyB64 = Buffer.from("fedcba9876543210fedcba9876543210", "utf8").toString("base64");
    const wsPathSequence: string[] = [];
    let connNum = 0;

    const wsServer = Bun.serve<{ reqPath: string }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const u = new URL(req.url);
        if (srv.upgrade(req, { data: { reqPath: u.pathname } })) return;
        return new Response("ws", { status: 400 });
      },
      websocket: {
        open(ws) {
          connNum++;
          wsPathSequence.push(ws.data.reqPath);
          ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));

          if (connNum === 1) {
            ws.send(
              encodeZaloWsFrame(1, 501, 0, makeWsEncryptedPayload(0, cipherKeyBytes, {
                data: {
                  msgs: [
                    {
                      msgId: "m_101",
                      cliMsgId: "cm_101",
                      uidFrom: "88001",
                      idTo: "90005",
                      dName: "Khach A",
                      ts: "1734200000000",
                      msgType: "webchat",
                      content: "Xin chao shop",
                    },
                  ],
                },
              })),
            );
            ws.send(
              encodeZaloWsFrame(1, 521, 0, makeWsEncryptedPayload(1, cipherKeyBytes, {
                data: {
                  groupMsgs: [
                    {
                      msgId: "gm_201",
                      cliMsgId: "gcm_201",
                      uidFrom: "88002",
                      idTo: "grp_777",
                      dName: "Nhom Ban Hang",
                      ts: "1734200001000",
                      msgType: "chat.photo",
                      content: {
                        title: "Anh san pham",
                        href: "https://cdn.test/photo.jpg",
                        thumb: "https://cdn.test/thumb.jpg",
                      },
                      mentions: [{ uid: "90005", pos: 0, len: 5 }],
                      quote: { globalMsgId: "m_101", cliMsgId: "cm_101", msg: "Xin chao shop" },
                    },
                  ],
                },
              })),
            );
            ws.send(
              encodeZaloWsFrame(1, 612, 0, makeWsEncryptedPayload(2, cipherKeyBytes, {
                data: {
                  reacts: [{ msgId: "m_101", uidFrom: "88001", idTo: "90005", rIcon: "/-heart", rType: 5 }],
                },
              })),
            );
            ws.send(
              encodeZaloWsFrame(1, 501, 0, makeWsEncryptedPayload(0, cipherKeyBytes, {
                data: {
                  msgs: [{ msgId: "m_102", content: { deleteMsg: { globalMsgId: "m_101", cliMsgId: "cm_101" } } }],
                },
              })),
            );
            setTimeout(() => ws.close(3003, "server restart"), 80);
          } else if (connNum === 2) {
            setTimeout(() => ws.terminate(), 60);
          } else if (connNum === 3) {
            setTimeout(() => ws.close(3000, "duplicate"), 60);
          }
        },
        message() {},
      },
    });

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("getLoginInfo")) {
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = {
            uid: "90005",
            zpw_enk: secretKeyB64,
            zpw_ws: [
              `ws://127.0.0.1:${wsServer.port}/ws1`,
              `ws://127.0.0.1:${wsServer.port}/ws2`,
            ],
            zpw_service_map_v3: {},
          };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = spawnWorker(
      ["--stdio", "--data-dir", dataDir],
      { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}` },
    );
    try {
      await w.waitFor((m) => m.event === "conversation-invalidated" && m.data?.reason === "account_status", 10000);

      const events = w.allLines();
      const deltas = events.filter((e) => e.event === "conversation-message-delta");
      expect(deltas.length).toBeGreaterThanOrEqual(2);
      expect(deltas.some((d) => d.data.message.providerMessageId === "m_101" && d.data.message.textContent === "Xin chao shop")).toBe(true);
      expect(deltas.some((d) => d.data.message.providerMessageId === "gm_201" && d.data.message.contentType === "image")).toBe(true);
      expect(events.filter((e) => e.event === "conversation-invalidated" && e.data?.reason === "reaction").length).toBeGreaterThanOrEqual(1);
      expect(wsPathSequence.slice(0, 3)).toEqual(["/ws1", "/ws2", "/ws1"]);

      const db = new Database(dbPath, { readonly: true });
      const m1 = db.query("SELECT text_content, status, removed_at FROM messages WHERE provider_message_id='m_101'").get() as any;
      expect(m1.text_content).toBe("Xin chao shop");
      expect(m1.status).toBe("removed");
      expect(m1.removed_at).toBeTruthy();

      const gm = db.query("SELECT content_type, content_json FROM messages WHERE provider_message_id='gm_201'").get() as any;
      expect(gm.content_type).toBe("image");
      const cj = JSON.parse(gm.content_json);
      expect(Array.isArray(cj.mentions)).toBe(true);
      expect(cj.quote?.globalMsgId).toBe("m_101");

      const att = db.query("SELECT attachment_type, remote_url, thumbnail_url FROM message_attachments").get() as any;
      expect(att.attachment_type).toBe("image");
      expect(att.remote_url).toBe("https://cdn.test/photo.jpg");

      const react = db.query("SELECT actor_external_id, reaction, count FROM message_reactions").get() as any;
      expect(react.actor_external_id).toBe("88001");
      expect(react.reaction).toBe("/-heart");
      db.close();

      w.send({ id: 55, op: "zalo.reconnect", args: { accountKey: "90005" } });
      expect(await w.waitFor((m) => m.id === 55)).toEqual({ id: 55, ok: null });
      expect(wsPathSequence.length).toBeGreaterThanOrEqual(4);
    } finally {
      await w.close();
      httpServer.stop(true);
      wsServer.stop(true);
    }
  });

  test("6. O_NOFOLLOW symlink refusal on rustsale.db", async () => {
    const symDir = path.join(workTmpDir, "case6-sym");
    fs.mkdirSync(symDir, { recursive: true, mode: 0o700 });
    const targetFile = path.join(workTmpDir, "target_untouched.db");
    fs.writeFileSync(targetFile, "DO_NOT_TOUCH");
    fs.symlinkSync(targetFile, path.join(symDir, "rustsale.db"));

    const wSym = spawnWorker(["--stdio", "--data-dir", symDir]);
    try {
      wSym.send({ id: 1, op: "ping" });
      expect(await wSym.nextLine()).toEqual({ id: 1, ok: "pong" });
      expect(fs.readFileSync(targetFile, "utf8")).toBe("DO_NOT_TOUCH");
    } finally {
      await wSym.close();
    }
  });

  test("7. Catch-up sync on startup, auto-reconnect & zalo.reconnect: checkpoints, multi-page pagination (max 5), 610/611 reactions & idempotency", async () => {
    const dataDir = path.join(workTmpDir, "case7-catchup");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");
    const seedDb = new Database(dbPath);
    seedDb.exec(`
      CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, provider_account_key TEXT NOT NULL, display_name TEXT, avatar_url TEXT, enabled INTEGER NOT NULL DEFAULT 1, connection_status TEXT NOT NULL DEFAULT 'disconnected', last_connected_at TEXT, last_error TEXT, capabilities_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, self_external_id TEXT, UNIQUE(channel, provider_account_key));
      CREATE TABLE zalo_sessions (imei TEXT PRIMARY KEY, user_agent TEXT NOT NULL, cookies_json TEXT NOT NULL, language TEXT NOT NULL, display_name TEXT, avatar TEXT, auth_status TEXT NOT NULL DEFAULT 'unknown', auth_checked_at TEXT, auth_error TEXT, zalo_uid TEXT, channel_account_id INTEGER REFERENCES channel_accounts(id) ON DELETE SET NULL);
      CREATE TABLE zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));
      INSERT INTO channel_accounts (channel, provider_account_key, display_name, connection_status, created_at, updated_at, self_external_id) VALUES ('zalo', '90007', 'Catchup Owner', 'connected', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z', '90007');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-ws-07', 'zca-rl-test/1.0', '[{"name":"zpw_sek","value":"ws_tok_7","domain":"chat.zalo.me","path":"/"}]', 'vi', 'Catchup Owner', 'valid', '90007', 1);
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msg', '1000', '2026-12-16T00:00:00Z');
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'group_msg', '2000', '2026-12-16T00:00:00Z');
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_react', '3000', '2026-12-16T00:00:00Z');
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'group_react', '4000', '2026-12-16T00:00:00Z');
    `);
    seedDb.close();
    fs.chmodSync(dbPath, 0o600);

    const cipherKeyBytes = crypto.randomBytes(32);
    const cipherKeyB64 = cipherKeyBytes.toString("base64");
    const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
    const framesByConn: Array<Array<{ cmd: number; subCmd: number; json: any }>> = [];
    let connNum = 0;

    const wsServer = Bun.serve<{ connId: number }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req, { data: { connId: connNum + 1 } })) return;
        return new Response("ws", { status: 400 });
      },
      websocket: {
        open(ws) {
          connNum++;
          framesByConn.push([]);
          // Send cipher_key first — worker must wait for it before sending 510/511/610/611
          ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
        },
        message(ws, raw) {
          if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
          const f = decodeZaloWsFrame(Buffer.from(raw));
          if (f.cmd === 2 && f.subCmd === 1) return; // ignore heartbeat ping
          const cIdx = ws.data.connId - 1;
          framesByConn[cIdx]!.push({ cmd: f.cmd, subCmd: f.subCmd, json: f.json });

          if (ws.data.connId === 1) {
            // Connection 1 (startup cookie restore):
            // 510: 3-page pagination: lastId="1000" -> [1001,1002], lastId="1002" -> [1003,1004], lastId="1004" -> []
            if (f.cmd === 510 && f.json.lastId === "1000") {
              ws.send(
                encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    msgs: [
                      { msgId: "1001", cliMsgId: "c1001", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200001000", msgType: "webchat", content: "Offline msg 1" },
                      { msgId: "1002", cliMsgId: "c1002", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200002000", msgType: "webchat", content: "Offline msg 2" },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 510 && f.json.lastId === "1002") {
              ws.send(
                encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    msgs: [
                      { msgId: "1003", cliMsgId: "c1003", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200003000", msgType: "webchat", content: "Offline msg 3" },
                      { msgId: "1004", cliMsgId: "c1004", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200004000", msgType: "webchat", content: "Offline msg 4" },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 510 && f.json.lastId === "1004") {
              // Empty terminal page + also send an out-of-order older live message "900" to prove monotonicity
              ws.send(
                encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: { msgs: [] },
                })),
              );
              ws.send(
                encodeZaloWsFrame(1, 501, 0, makeWsEncryptedPayload(0, cipherKeyBytes, {
                  data: {
                    msgs: [
                      { msgId: "900", cliMsgId: "c900", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734199000000", msgType: "webchat", content: "Older msg 900" },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 511) {
              // 511: test max-5-page safety cap (always returns next numeric ID!)
              const cur = Number(f.json.lastId ?? "2000");
              const nextId = String(cur + 1);
              ws.send(
                encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    groupMsgs: [
                      { msgId: nextId, cliMsgId: `cg_${nextId}`, uidFrom: "77002", idTo: "grp_900", dName: "Nhom 900", ts: "1734200005000", msgType: "webchat", content: `Grp page ${nextId}` },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 610 && f.json.lastId === "3000") {
              // Wait briefly so 510 page 1+2 messages exist, then emit user old_reaction
              setTimeout(() => {
                ws.send(
                  encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                    data: {
                      reacts: [
                        { actionId: "3005", msgId: "1001", uidFrom: "77001", idTo: "90007", rIcon: "/-heart", rType: 5 },
                      ],
                    },
                  })),
                );
              }, 25);
            } else if (f.cmd === 610 && f.json.lastId === "3005") {
              ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
            } else if (f.cmd === 611 && f.json.lastId === "4000") {
              setTimeout(() => {
                ws.send(
                  encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                    data: {
                      reactGroups: [
                        { actionId: "4005", msgId: "2001", uidFrom: "77002", idTo: "grp_900", rIcon: "/-strong", rType: 3 },
                      ],
                    },
                  })),
                );
              }, 25);
            } else if (f.cmd === 611 && f.json.lastId === "4005") {
              ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
              // Trigger 3003 to test auto-reconnect (connect point #4)!
              setTimeout(() => ws.close(3003, "rotate_test"), 80);
            }
          } else if (ws.data.connId === 2) {
            // Connection 2 (auto-reconnect from Func 68):
            // Replay overlapping msg 1004 + new msg 1005, and replay overlapping reaction 3005 to verify idempotency!
            if (f.cmd === 510 && f.json.lastId === "1004") {
              ws.send(
                encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    msgs: [
                      { msgId: "1004", cliMsgId: "c1004", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200004000", msgType: "webchat", content: "Offline msg 4" },
                      { msgId: "1005", cliMsgId: "c1005", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200005000", msgType: "webchat", content: "Auto-reconn msg 5" },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 510 && f.json.lastId === "1005") {
              ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
            } else if (f.cmd === 511) {
              ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
            } else if (f.cmd === 610 && f.json.lastId === "3005") {
              // Replay exact same reaction -> 0 duplicates, count stays 1, stops because cursor <= start_cp ("3005")
              ws.send(
                encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    reacts: [
                      { actionId: "3005", msgId: "1001", uidFrom: "77001", idTo: "90007", rIcon: "/-heart", rType: 5 },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 611) {
              ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
            }
          } else if (ws.data.connId === 3) {
            // Connection 3 (manual zalo.reconnect):
            if (f.cmd === 510 && f.json.lastId === "1005") {
              ws.send(
                encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                  data: {
                    msgs: [
                      { msgId: "1006", cliMsgId: "c1006", uidFrom: "77001", idTo: "90007", dName: "Khach 7", ts: "1734200006000", msgType: "webchat", content: "Manual reconn msg 6" },
                    ],
                  },
                })),
              );
            } else if (f.cmd === 510 && f.json.lastId === "1006") {
              ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
            } else if (f.cmd === 511) {
              ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
            } else if (f.cmd === 610) {
              ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
            } else if (f.cmd === 611) {
              ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
            }
          }
        },
      },
    });

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("getLoginInfo")) {
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = {
            uid: "90007",
            zpw_enk: secretKeyB64,
            zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws1`, `ws://127.0.0.1:${wsServer.port}/ws2`],
            zpw_service_map_v3: {},
          };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = spawnWorker(
      ["--stdio", "--data-dir", dataDir],
      { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}` },
    );
    try {
      // Wait for connection 2 (auto-reconnect) to ingest msg 1005
      await w.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "1005",
        10000,
      );

      // Now trigger connect point #3: manual zalo.reconnect
      w.send({ id: 70, op: "zalo.reconnect", args: { accountKey: "90007" } });
      expect(await w.waitFor((m) => m.id === 70)).toEqual({ id: 70, ok: null });

      // Wait for connection 3 to ingest msg 1006 via catch-up with lastId="1005"
      await w.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "1006",
        10000,
      );
      // Small settle for final empty page frames
      await Bun.sleep(60);

      // 1. Verify connection 1 (startup): all 4 commands sent with pre-seeded checkpoints + pagination + 5-page cap
      const c1 = framesByConn[0]!;
      const c1_510 = c1.filter((f) => f.cmd === 510).map((f) => f.json.lastId);
      expect(c1_510).toEqual(["1000", "1002", "1004"]);
      const c1_511 = c1.filter((f) => f.cmd === 511).map((f) => f.json.lastId);
      // Safety cap: max 5 pages (2000 -> 2001 -> 2002 -> 2003 -> 2004), stops at 5!
      expect(c1_511).toEqual(["2000", "2001", "2002", "2003", "2004"]);
      const c1_610 = c1.filter((f) => f.cmd === 610).map((f) => f.json.lastId);
      expect(c1_610).toEqual(["3000", "3005"]);
      const c1_611 = c1.filter((f) => f.cmd === 611).map((f) => f.json.lastId);
      expect(c1_611).toEqual(["4000", "4005"]);

      // 2. Verify connection 2 (auto-reconnect): resumes from advanced checkpoints!
      const c2 = framesByConn[1]!;
      expect(c2.filter((f) => f.cmd === 510).map((f) => f.json.lastId)).toEqual(["1004", "1005"]);
      expect(c2.filter((f) => f.cmd === 511)[0]?.json.lastId).toBe("2005");
      // 610 received replayed cursor 3005 (<= start_cp 3005), so it MUST NOT loop for a 2nd page!
      expect(c2.filter((f) => f.cmd === 610).map((f) => f.json.lastId)).toEqual(["3005"]);
      expect(c2.filter((f) => f.cmd === 611)[0]?.json.lastId).toBe("4005");

      // 3. Verify connection 3 (manual zalo.reconnect): resumes from 1005 -> ingests 1006!
      const c3 = framesByConn[2]!;
      expect(c3.filter((f) => f.cmd === 510).map((f) => f.json.lastId)).toEqual(["1005", "1006"]);
      expect(c3.some((f) => f.cmd === 511 && f.json.lastId === "2005")).toBe(true);
      expect(c3.some((f) => f.cmd === 610 && f.json.lastId === "3005")).toBe(true);
      expect(c3.some((f) => f.cmd === 611 && f.json.lastId === "4005")).toBe(true);

      // 4. Verify stdout events (conversation-message-delta + conversation-invalidated for messages & reactions)
      const all = w.allLines();
      const deltaIds = all.filter((e) => e.event === "conversation-message-delta").map((e) => e.data.message.providerMessageId);
      for (const expectedId of ["1001", "1002", "1003", "1004", "1005", "1006", "2001", "2005"]) {
        expect(deltaIds).toContain(expectedId);
      }
      const reactInvalidations = all.filter((e) => e.event === "conversation-invalidated" && e.data?.reason === "reaction");
      expect(reactInvalidations.length).toBeGreaterThanOrEqual(2);

      // 5. Verify SQLite idempotency (0 duplicates) & monotonic checkpoints
      const db = new Database(dbPath, { readonly: true });
      const msg1004Rows = db.query("SELECT COUNT(*) as c FROM messages WHERE provider_message_id='1004'").get() as any;
      expect(msg1004Rows.c).toBe(1);
      const totalMsgs = db.query("SELECT COUNT(*) as c FROM messages").get() as any;
      // 1001..1006 (6) + 900 (1) + 2001..2005 (5) = 12 unique messages, 0 duplicates
      expect(totalMsgs.c).toBe(12);

      const reactRows = db.query("SELECT actor_external_id, reaction, count FROM message_reactions ORDER BY reaction").all() as any[];
      expect(reactRows).toEqual([
        { actor_external_id: "77001", reaction: "/-heart", count: 1 },
        { actor_external_id: "77002", reaction: "/-strong", count: 1 },
      ]);

      const cps = db.query("SELECT stream, last_action_id FROM zalo_sync_checkpoints WHERE channel_account_id=1 ORDER BY stream").all() as any[];
      expect(cps).toEqual([
        { stream: "group_msg", last_action_id: "2005" },
        { stream: "group_react", last_action_id: "4005" },
        { stream: "user_msg", last_action_id: "1006" },
        { stream: "user_react", last_action_id: "3005" },
      ]);
      db.close();
    } finally {
      await w.close();
      httpServer.stop(true);
      wsServer.stop(true);
    }
  });

  test("8. Catch-up sync on QR login (connect point #2) with null initial lastId + plaintext fallback without cipher_key", async () => {
    const dataDir = path.join(workTmpDir, "case8-qr-catchup");
    const cipherKeyBytes = crypto.randomBytes(32);
    const cipherKeyB64 = cipherKeyBytes.toString("base64");
    const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
    const wsFrames: Array<{ cmd: number; subCmd: number; json: any }> = [];
    let sendCipherKey = true;

    const wsServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response("ws", { status: 400 });
      },
      websocket: {
        open(ws) {
          if (sendCipherKey) {
            ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
          }
        },
        message(ws, raw) {
          if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
          const f = decodeZaloWsFrame(Buffer.from(raw));
          if (f.cmd === 2 && f.subCmd === 1) return;
          wsFrames.push({ cmd: f.cmd, subCmd: f.subCmd, json: f.json });

          const encType = sendCipherKey ? 2 : 0;
          if (f.cmd === 510 && f.json.lastId === null) {
            ws.send(
              encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, {
                data: {
                  msgs: [
                    { msgId: "5001", cliMsgId: "c5001", uidFrom: "66001", idTo: "90008", dName: "QR Client", ts: "1734200010000", msgType: "webchat", content: "First QR catchup" },
                  ],
                },
              })),
            );
          } else if (f.cmd === 510 && f.json.lastId === "5001") {
            ws.send(
              encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, {
                data: {
                  msgs: sendCipherKey
                    ? []
                    : [{ msgId: "5002", cliMsgId: "c5002", uidFrom: "66001", idTo: "90008", dName: "QR Client", ts: "1734200011000", msgType: "webchat", content: "Plain fallback msg" }],
                },
              })),
            );
          } else if (f.cmd === 510) {
            ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, { data: { msgs: [] } })));
          } else if (f.cmd === 511) {
            ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, { data: { groupMsgs: [] } })));
          } else if (f.cmd === 610) {
            ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, { data: { reacts: [] } })));
          } else if (f.cmd === 611) {
            ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(encType, cipherKeyBytes, { data: { reactGroups: [] } })));
          }
        },
      },
    });

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/account" || u.pathname === "/") {
          return new Response('<script src="main.645.js"></script>', {
            headers: { "content-type": "text/html", "set-cookie": "zpw_sek=qr_tok_8; Path=/; Domain=chat.zalo.me" },
          });
        }
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) {
          return Response.json({ error_code: 0, data: { code: "QR_CATCHUP_8", image: `data:image/png;base64,${SAMPLE_PNG_B64}`, token: "tok_8" } });
        }
        if (u.pathname.includes("waiting-scan")) {
          return Response.json({ error_code: 0, data: { avatar: "https://av.test/8.png", display_name: "QR Catchup" } });
        }
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
        if (u.pathname.includes("checksession")) {
          return new Response(JSON.stringify({ error_code: 0, data: {} }), {
            headers: { "content-type": "application/json", "set-cookie": "zpw_sek=qr_tok_8; Path=/; Domain=chat.zalo.me" },
          });
        }
        if (u.pathname.includes("getLoginInfo")) {
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = {
            uid: "90008",
            zpw_enk: secretKeyB64,
            zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws_qr`],
            zpw_service_map_v3: {},
          };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = spawnWorker([
      "--stdio",
      "--data-dir",
      dataDir,
      "--zalo-base-url",
      `http://127.0.0.1:${httpServer.port}`,
    ]);
    try {
      w.send({ id: 80, op: "zalo.startQrLogin", args: {} });
      expect(await w.waitFor((m) => m.id === 80)).toEqual({ id: 80, ok: null });

      // QR login success must automatically fire 510/511/610/611 with lastId: null after cipher_key!
      const delta1 = await w.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "5001",
        10000,
      );
      expect(delta1.data.message.textContent).toBe("First QR catchup");
      await Bun.sleep(60);

      for (const cmd of [510, 511, 610, 611]) {
        expect(wsFrames.some((f) => f.cmd === cmd && f.subCmd === 1 && f.json.lastId === null)).toBe(true);
      }

      // Now test plaintext fallback without cipher_key on manual reconnect!
      sendCipherKey = false;
      w.send({ id: 81, op: "zalo.reconnect", args: { accountKey: "90008" } });
      expect(await w.waitFor((m) => m.id === 81)).toEqual({ id: 81, ok: null });

      const delta2 = await w.waitFor(
        (m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === "5002",
        10000,
      );
      expect(delta2.data.message.textContent).toBe("Plain fallback msg");

      const db = new Database(path.join(dataDir, "rustsale.db"), { readonly: true });
      const cp = db.query("SELECT last_action_id FROM zalo_sync_checkpoints WHERE stream='user_msg'").get() as any;
      expect(cp.last_action_id).toBe("5002");
      db.close();
    } finally {
      await w.close();
      httpServer.stop(true);
      wsServer.stop(true);
    }
  });

  test("10. RS #401 M2: conversation-message-delta carries senderAvatarUrl (stored avatar, else null - never an empty string)", async () => {
    const dataDir = path.join(workTmpDir, "case10-sender-avatar");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, "rustsale.db");
    const seedDb = new Database(dbPath);
    seedDb.exec("PRAGMA foreign_keys=OFF;");
    for (const stmt of fs.readFileSync(LEGACY_SCHEMA_PATH, "utf8").split("-- @@").map((x) => x.trim()).filter(Boolean)) {
      seedDb.exec(stmt);
    }
    seedDb.exec(`
      CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));
      INSERT INTO channel_accounts (channel, provider_account_key, display_name, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES ('zalo', '90010', 'Avatar Owner', 'connected', '{}', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z', '90010');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-ws-10', 'zca-rl-test/1.0', '[{"name":"zpw_sek","value":"ws_tok_10","domain":"chat.zalo.me","path":"/"}]', 'vi', 'Avatar Owner', 'valid', '90010', 1);
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msg', '7000', '2026-12-16T00:00:00Z');
      INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES ('zalo', 1, 'zalo_uid', '77101', 'Co Avatar', 'https://av.test/77101.jpg', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES ('zalo', 1, 'zalo_uid', '77102', 'Avatar Rong', '', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `);
    seedDb.close();
    fs.chmodSync(dbPath, 0o600);

    const cipherKeyBytes = crypto.randomBytes(32);
    const cipherKeyB64 = cipherKeyBytes.toString("base64");
    const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");

    const wsServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return;
        return new Response("ws", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
        },
        message(ws, raw) {
          if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
          const f = decodeZaloWsFrame(Buffer.from(raw));
          if (f.cmd === 510 && f.json.lastId === "7000") {
            ws.send(
              encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, {
                data: {
                  msgs: [
                    { msgId: "7001", cliMsgId: "c7001", uidFrom: "77101", idTo: "90010", dName: "Co Avatar", ts: "1734300001000", msgType: "webchat", content: "Co avatar" },
                    { msgId: "7002", cliMsgId: "c7002", uidFrom: "77102", idTo: "90010", dName: "Avatar Rong", ts: "1734300002000", msgType: "webchat", content: "Avatar rong" },
                    { msgId: "7003", cliMsgId: "c7003", uidFrom: "77103", idTo: "90010", dName: "Nguoi Moi", ts: "1734300003000", msgType: "webchat", content: "Nguoi moi" },
                  ],
                },
              })),
            );
          } else if (f.cmd === 510) {
            ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
          } else if (f.cmd === 511) {
            ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
          } else if (f.cmd === 610) {
            ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
          } else if (f.cmd === 611) {
            ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
          }
        },
      },
    });

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.includes("getLoginInfo")) {
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const payload = {
            uid: "90010",
            zpw_enk: secretKeyB64,
            zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws1`],
            zpw_service_map_v3: {},
          };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) });
        }
        return Response.json({ error_code: 0, data: { settings: {} } });
      },
    });

    const w = spawnWorker(["--stdio", "--data-dir", dataDir], { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}` });
    try {
      const pick = (id: string) =>
        w.waitFor((m) => m.event === "conversation-message-delta" && m.data?.message?.providerMessageId === id, 10000);
      const d1 = await pick("7001");
      const d2 = await pick("7002");
      const d3 = await pick("7003");
      expect(d1.data.message.senderName).toBe("Co Avatar");
      expect(d1.data.message.senderAvatarUrl).toBe("https://av.test/77101.jpg");
      // blank stored avatar and brand-new sender (no stored avatar) -> JSON null, never ""
      expect(d2.data.message.senderAvatarUrl).toBeNull();
      expect(d3.data.message.senderAvatarUrl).toBeNull();
      expect("senderAvatarUrl" in d2.data.message).toBe(true);
      expect(w.rawStdout()).not.toContain('"senderAvatarUrl":""');
    } finally {
      await w.close();
      httpServer.stop(true);
      wsServer.stop(true);
    }
  });

  test("9. RS #389 B1 E2E: zalo-worker opens empty dataDir before rul-worker db.open + self-heal old partial DB", async () => {
    // Reference expected columns directly from rul-core/db/legacy_schema.sql
    const refDb = new Database(":memory:");
    const legacySql = fs.readFileSync(LEGACY_SCHEMA_PATH, "utf8");
    refDb.exec("PRAGMA foreign_keys=OFF;");
    for (const stmt of legacySql.split("-- @@").map((s) => s.trim()).filter(Boolean)) {
      refDb.exec(stmt);
    }
    const refColsMap: Record<string, string[]> = {};
    for (const tbl of ["channel_identities", "conversation_staged_attachments", "message_send_batches"]) {
      refColsMap[tbl] = (refDb.query(`PRAGMA table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name);
    }
    const refCols = (tbl: string) => refColsMap[tbl]!;
    const refTables = (
      refDb.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>
    ).map((r) => r.name);
    refDb.close();

    // Part A: Fresh empty dataDir -> rustsale-zalo-worker FIRST (creates rustsale.db), THEN rustsale-rul-worker db.open
    const emptyDir = path.join(workTmpDir, "b1_empty_dir");
    fs.mkdirSync(emptyDir, { recursive: true, mode: 0o700 });

    const zw = spawnWorker(["--stdio", "--data-dir", emptyDir]);
    try {
      zw.send({ id: 1, op: "ping" });
      expect(await zw.waitFor((m) => m.id === 1)).toEqual({ id: 1, ok: "pong" });
      expect(fs.existsSync(path.join(emptyDir, "rustsale.db"))).toBe(true);
    } finally {
      await zw.close();
    }

    const rw = spawnBinary(rulWorkerBin, [], {}, emptyDir);
    try {
      rw.send({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } });
      const openRes = await rw.waitFor((m) => m.id === 1);
      expect(openRes.err).toBeUndefined();
      expect(typeof openRes.ok?.h).toBe("number");
      expect(openRes.ok.h).toBeGreaterThanOrEqual(0);
    } finally {
      await rw.close();
    }

    const dbA = new Database(path.join(emptyDir, "rustsale.db"), { readonly: true });
    try {
      const actualTables = new Set(
        (dbA.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      expect(actualTables.has("leads")).toBe(true);
      for (const tbl of refTables) {
        expect(actualTables.has(tbl)).toBe(true);
      }

      for (const tbl of ["channel_identities", "conversation_staged_attachments", "message_send_batches"]) {
        const cols = (dbA.query(`PRAGMA table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name);
        expect(cols).toEqual(refCols(tbl));
      }

      const idxCleanup = dbA
        .query("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_staged_attachments_cleanup'")
        .get() as any;
      expect(idxCleanup?.name).toBe("idx_staged_attachments_cleanup");
    } finally {
      dbA.close();
    }

    // Part B: Pre-existing old 0.1.0-10 partial DB (missing 14 columns across 3 tables, no leads table) -> rul-worker self-heals!
    const partialDir = path.join(workTmpDir, "b1_old_partial_dir");
    fs.mkdirSync(partialDir, { recursive: true, mode: 0o700 });
    const partialDbPath = path.join(partialDir, "rustsale.db");
    const seedOld = new Database(partialDbPath);
    seedOld.exec(`
      CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, provider_account_key TEXT NOT NULL, display_name TEXT, avatar_url TEXT, enabled INTEGER NOT NULL DEFAULT 1, connection_status TEXT NOT NULL DEFAULT 'disconnected', last_connected_at TEXT, last_error TEXT, capabilities_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, self_external_id TEXT, UNIQUE(channel, provider_account_key));
      CREATE TABLE channel_identities (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, channel TEXT NOT NULL, channel_account_id INTEGER, identity_namespace TEXT NOT NULL, external_id TEXT NOT NULL, normalized_address TEXT, display_name TEXT, avatar_url TEXT, link_source TEXT NOT NULL DEFAULT 'unlinked', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE message_send_batches (id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, channel_account_id INTEGER NOT NULL, client_batch_id TEXT, reply_to_message_id INTEGER, part_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'sending', completed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE conversation_staged_attachments (staged_attachment_id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, local_path TEXT NOT NULL, file_name TEXT, media_type TEXT, mime_type TEXT, file_size_bytes INTEGER, status TEXT NOT NULL DEFAULT 'staged', claimed_at TEXT, created_at TEXT NOT NULL);
    `);
    seedOld.close();

    const rwPartial = spawnBinary(rulWorkerBin, [], {}, partialDir);
    try {
      rwPartial.send({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } });
      const openPartialRes = await rwPartial.waitFor((m) => m.id === 1);
      expect(openPartialRes.err).toBeUndefined();
      expect(typeof openPartialRes.ok?.h).toBe("number");
      expect(openPartialRes.ok.h).toBeGreaterThanOrEqual(0);
    } finally {
      await rwPartial.close();
    }

    const dbB = new Database(partialDbPath, { readonly: true });
    try {
      const hasLeads = dbB.query("SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='leads'").get() as any;
      expect(hasLeads.c).toBe(1);
      for (const tbl of ["channel_identities", "conversation_staged_attachments", "message_send_batches"]) {
        const actualColSet = new Set(
          (dbB.query(`PRAGMA table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name),
        );
        for (const col of refCols(tbl)) {
          expect(actualColSet.has(col)).toBe(true);
        }
      }
      const idxCleanupB = dbB
        .query("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_staged_attachments_cleanup'")
        .get() as any;
      expect(idxCleanupB?.name).toBe("idx_staged_attachments_cleanup");
    } finally {
      dbB.close();
    }
  });
});
