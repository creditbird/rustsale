import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh");

// Valid minimal 1x1 transparent PNG (67 bytes)
const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let workTmpDir = "";
let workerBin = "";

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

function spawnWorker(args: string[], envExtra: Record<string, string> = {}): WorkerProc {
  const proc = Bun.spawn([workerBin, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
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
});
