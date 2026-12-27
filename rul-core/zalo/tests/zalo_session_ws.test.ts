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

// ---------------------------------------------------------------------------
// RS #415 helpers: Zalo session state machine (boot / verifySession / reconnect / deleteSession)
// ---------------------------------------------------------------------------
const EXPIRED_VI = "Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitUntil timeout");
    await sleep(40);
  }
}

function seedRs415Db(
  dbPath: string,
  o: { uid: string; imei: string; connection: string; auth: string; cookie?: string; enabled?: number },
): void {
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys=OFF;");
  for (const stmt of fs.readFileSync(LEGACY_SCHEMA_PATH, "utf8").split("-- @@").map((x) => x.trim()).filter(Boolean)) {
    db.exec(stmt);
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS zalo_sync_checkpoints (channel_account_id INTEGER NOT NULL, stream TEXT NOT NULL, last_action_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, stream));",
  );
  db.query(
    "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES ('zalo', ?1, 'RS415 User', ?2, ?3, '{}', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', ?1)",
  ).run(o.uid, o.enabled ?? 1, o.connection);
  const cookies = JSON.stringify([{ name: "zpw_sek", value: o.cookie ?? "old_tok", domain: "chat.zalo.me", path: "/" }]);
  db.query(
    "INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES (?1, 'zca-rl-test/1.0', ?2, 'vi', 'RS415 User', ?3, ?4, 1)",
  ).run(o.imei, cookies, o.auth, o.uid);
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function queryRs415(dbPath: string): { acc: any; sess: any } {
  const db = new Database(dbPath, { readonly: true });
  try {
    const acc = db.query("SELECT id, enabled, connection_status, last_error FROM channel_accounts ORDER BY id LIMIT 1").get() as any;
    const sess = db.query("SELECT imei, auth_status, auth_error, cookies_json, channel_account_id FROM zalo_sessions LIMIT 1").get() as any;
    return { acc, sess };
  } finally {
    db.close();
  }
}

async function waitRs415(dbPath: string, pred: (r: { acc: any; sess: any }) => boolean, timeoutMs = 10000): Promise<{ acc: any; sess: any }> {
  const t0 = Date.now();
  let last = queryRs415(dbPath);
  while (Date.now() - t0 < timeoutMs) {
    last = queryRs415(dbPath);
    if (pred(last)) return last;
    await sleep(60);
  }
  throw new Error(`waitRs415 timeout; last=${JSON.stringify({ acc: last.acc, sess: { ...last.sess, cookies_json: "…" } })}`);
}

interface Rs415Zalo {
  mode: { v: "ok" | "auth" };
  setCookie: { v: string | null };
  wsOpens: () => number;
  wsCloses: () => number;
  logins: () => number;
  httpPort: number;
  startHttp: () => void;
  stopHttp: () => void;
  stopAll: () => void;
}

// Mock Zalo: getLoginInfo (ok / auth-rejected / server down = network error) + a WSS endpoint.
function startRs415Zalo(uid: string): Rs415Zalo {
  const cipherKeyBytes = crypto.randomBytes(32);
  const cipherKeyB64 = cipherKeyBytes.toString("base64");
  const secretKeyB64 = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
  let opens = 0;
  let closes = 0;
  let logins = 0;
  const mode: { v: "ok" | "auth" } = { v: "ok" };
  const setCookie: { v: string | null } = { v: null };
  const wsServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req, { data: {} })) return;
      return new Response("ws", { status: 400 });
    },
    websocket: {
      open(ws) {
        opens++;
        ws.send(encodeZaloWsFrame(1, 1, 1, { key: cipherKeyB64 }));
      },
      close() {
        closes++;
      },
      message(ws, raw) {
        if (!(raw instanceof Uint8Array || Buffer.isBuffer(raw))) return;
        const f = decodeZaloWsFrame(Buffer.from(raw));
        if (f.cmd === 510) ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
        else if (f.cmd === 511) ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
        else if (f.cmd === 610) ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
        else if (f.cmd === 611) ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
      },
    },
  });
  const handler = (req: Request): Response => {
    const u = new URL(req.url);
    if (u.pathname.includes("getLoginInfo")) {
      logins++;
      if (mode.v === "auth") return Response.json({ error_code: -1, error_message: "session expired" });
      const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
      const payload = { uid, zpw_enk: secretKeyB64, zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws1`], zpw_service_map_v3: {} };
      const headers: Record<string, string> = {};
      if (setCookie.v) headers["Set-Cookie"] = setCookie.v;
      return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify(payload)) }, { headers });
    }
    if (u.pathname === "/account" || u.pathname === "/") {
      return new Response('<script src="main.645.js"></script>', {
        headers: { "content-type": "text/html", "set-cookie": "zpw_sek=qr_tok; Path=/; Domain=chat.zalo.me" },
      });
    }
    if (u.pathname.includes("generate")) {
      return Response.json({ error_code: 0, data: { code: "QR_RS415", image: `data:image/png;base64,${SAMPLE_PNG_B64}`, token: "tok" } });
    }
    if (u.pathname.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/z.png", display_name: "RS415 User" } });
    if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
    if (u.pathname.includes("verify-client") || u.pathname.includes("verifyClient")) return Response.json({ error_code: 0, data: { verified: true } });
    return Response.json({ error_code: 0, data: { settings: {} } });
  };
  let http: ReturnType<typeof Bun.serve> | null = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  const httpPort = http.port as number;
  return {
    mode,
    setCookie,
    wsOpens: () => opens,
    wsCloses: () => closes,
    logins: () => logins,
    httpPort,
    // stop => connection refused => network error on the worker side
    stopHttp: () => {
      http?.stop(true);
      http = null;
    },
    startHttp: () => {
      http = Bun.serve({ port: httpPort, hostname: "127.0.0.1", fetch: handler });
    },
    stopAll: () => {
      http?.stop(true);
      wsServer.stop(true);
    },
  };
}

beforeAll(async () => {
  workTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-zalo-e2e-"));

  const preZalo = process.env.RSALE_ZALO_WORKER_BIN || process.env.RUSTSALE_ZALO_WORKER_BIN;
  if (preZalo && fs.existsSync(preZalo)) {
    workerBin = preZalo;
  } else {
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
  }

  const preRul = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
  if (preRul && fs.existsSync(preRul)) {
    rulWorkerBin = preRul;
  } else {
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
  }
});

afterAll(() => {
  if (workTmpDir && fs.existsSync(workTmpDir)) {
    fs.rmSync(workTmpDir, { recursive: true, force: true });
  }
});

describe("rsale-zalo-worker (0-stub real ELF64: QR/Cookie Session, Strict GA-B4 Signkey & Real-Time WSS)", () => {
  test("1. CLI --version, --help, NDJSON ping (string & numeric id), zalo.info, error codes & 0700/0600 perms", async () => {
    const vProc = Bun.spawn([workerBin, "--version"], { stdout: "pipe", stderr: "pipe" });
    const vOut = await new Response(vProc.stdout).text();
    expect(await vProc.exited).toBe(0);
    expect(vOut).toBe("rsale-zalo-worker 0.1.0\n");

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
      expect(info.ok.name).toBe("rsale-zalo-worker");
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
      expect(r2.ok.error_message).toBe("Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.");
      expect(JSON.stringify(r2)).not.toContain("Session expired or invalid");

      const checkDb1 = new Database(dbPath, { readonly: true });
      const expSess = checkDb1.query("SELECT auth_status, auth_error FROM zalo_sessions WHERE imei='imei-verify-01'").get() as any;
      expect(expSess.auth_status).toBe("expired");
      expect(expSess.auth_error).toBe("Phiên Zalo đã hết hạn. Bấm Kết nối lại để quét mã QR.");
      expect(checkDb1.query("SELECT connection_status FROM channel_accounts WHERE id=1").get()).toEqual({ connection_status: "disconnected" });
      checkDb1.close();

      w.send({ id: 22, op: "zalo.deleteSession", args: { imei: "imei-verify-01" } });
      expect(await w.waitFor((m) => m.id === 22)).toEqual({ id: 22, ok: null });

      const checkDb2 = new Database(dbPath, { readonly: true });
      expect(checkDb2.query("SELECT COUNT(*) as c FROM zalo_sessions").get()).toEqual({ c: 0 });
      // RS #415 Bug D: removing a session must keep the channel account (and so its conversation history).
      expect(checkDb2.query("SELECT COUNT(*) as c FROM channel_accounts").get()).toEqual({ c: 1 });
      expect(checkDb2.query("SELECT enabled, connection_status, last_error FROM channel_accounts WHERE id=1").get()).toEqual({
        enabled: 0,
        connection_status: "disconnected",
        last_error: null,
      });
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
      expect(react.reaction).toBe("heart");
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
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msgid', '1000', '2026-12-16T00:00:00Z');
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'group_msgid', '2000', '2026-12-16T00:00:00Z');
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
      { RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${httpServer.port}`, RUSTSALE_ZALO_CATCHUP_MAX_PAGES: "5" },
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
      // RS #474: forward paging from the msgId cursor, no lastId=null re-ask (null returns the OLDEST page).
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
        { actor_external_id: "77001", reaction: "heart", count: 1 },
        { actor_external_id: "77002", reaction: "like", count: 1 },
      ]);

      const cps = db.query("SELECT stream, last_action_id FROM zalo_sync_checkpoints WHERE channel_account_id=1 ORDER BY stream").all() as any[];
      expect(cps).toEqual([
        { stream: "group_msgid", last_action_id: "2005" },
        { stream: "group_react", last_action_id: "4005" },
        { stream: "user_msgid", last_action_id: "1006" },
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
      const cp = db.query("SELECT last_action_id FROM zalo_sync_checkpoints WHERE stream='user_msgid'").get() as any;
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
      INSERT INTO zalo_sync_checkpoints (channel_account_id, stream, last_action_id, updated_at) VALUES (1, 'user_msgid', '7000', '2026-12-16T00:00:00Z');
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

    // Part A: Fresh empty dataDir -> rsale-zalo-worker FIRST (creates rustsale.db), THEN rsale-rul-worker db.open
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

  // ---------------------------------------------------------------------------
  // RS #415: Zalo session state machine + history preservation
  // ---------------------------------------------------------------------------
  const rs415Env = (z: Rs415Zalo) => ({ RUSTSALE_ZALO_BASE_URL: `http://127.0.0.1:${z.httpPort}` });
  const rs415Dir = (name: string) => {
    const dataDir = path.join(workTmpDir, name);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    return { dataDir, dbPath: path.join(dataDir, "rustsale.db") };
  };

  test("11. RS #415 A1: boot with a valid cookie saves the rotated Set-Cookie, marks valid + connected", async () => {
    const { dataDir, dbPath } = rs415Dir("case11-boot-ok");
    seedRs415Db(dbPath, { uid: "91011", imei: "imei-rs415-11", connection: "connected", auth: "unknown" });
    const z = startRs415Zalo("91011");
    z.setCookie.v = "zpw_sek=rotated_tok_11; Domain=chat.zalo.me; Path=/";
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      const r = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.sess.auth_status === "valid" && x.sess.cookies_json.includes("rotated_tok_11"));
      expect(r.sess.cookies_json).not.toContain("old_tok");
      expect(z.wsOpens()).toBe(1);
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("12. RS #415 A2: boot with an expired cookie -> expired + disconnected (never expired+connected), no WS, invalidated event", async () => {
    const { dataDir, dbPath } = rs415Dir("case12-boot-expired");
    seedRs415Db(dbPath, { uid: "91012", imei: "imei-rs415-12", connection: "connected", auth: "valid" });
    const z = startRs415Zalo("91012");
    z.mode.v = "auth";
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      const seen: string[] = [];
      const t0 = Date.now();
      let r = queryRs415(dbPath);
      while (Date.now() - t0 < 8000 && r.sess.auth_status !== "expired") {
        seen.push(`${r.sess.auth_status}/${r.acc.connection_status}`);
        await sleep(40);
        r = queryRs415(dbPath);
      }
      await w.waitFor((m) => m.event === "conversation-invalidated" && m.data?.reason === "account_status", 5000);
      r = queryRs415(dbPath);
      expect(r.sess.auth_status).toBe("expired");
      expect(r.sess.auth_error).toBe(EXPIRED_VI);
      expect(r.acc.connection_status).toBe("disconnected");
      for (let i = 0; i < 6; i++) {
        await sleep(100);
        const x = queryRs415(dbPath);
        expect(`${x.sess.auth_status}/${x.acc.connection_status}`).toBe("expired/disconnected");
      }
      expect(seen.includes("expired/connected")).toBe(false);
      expect(z.wsOpens()).toBe(0);
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("13. RS #415 A3: boot network error keeps auth_status, goes disconnected with a VI message, retry re-logins and connects once the server is up", async () => {
    const { dataDir, dbPath } = rs415Dir("case13-boot-net");
    seedRs415Db(dbPath, { uid: "91013", imei: "imei-rs415-13", connection: "connected", auth: "valid" });
    const z = startRs415Zalo("91013");
    z.stopHttp();
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      const down = await waitRs415(dbPath, (x) => x.acc.connection_status === "disconnected" && x.acc.last_error !== null);
      expect(down.sess.auth_status).toBe("valid");
      expect(down.acc.last_error).toContain("lỗi mạng");
      expect(z.wsOpens()).toBe(0);

      z.startHttp();
      const up = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected", 15000);
      expect(up.sess.auth_status).toBe("valid");
      expect(z.wsOpens()).toBeGreaterThanOrEqual(1);
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("14. RS #415 B: zalo.verifySession valid (WS live + WS down), expired (VI text, WS closed) and network error (never expired)", async () => {
    // --- valid with a live WS: forced reconnect with the fresh key
    {
      const { dataDir, dbPath } = rs415Dir("case14a-verify-live");
      seedRs415Db(dbPath, { uid: "91014", imei: "imei-rs415-14", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91014");
      z.setCookie.v = "zpw_sek=rotated_tok_14; Domain=chat.zalo.me; Path=/";
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await waitUntil(() => z.wsOpens() >= 1);
        await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
        expect(z.wsOpens()).toBe(1);
        w.send({ id: 140, op: "zalo.verifySession", args: { imei: "imei-rs415-14" } });
        const r = await w.waitFor((m) => m.id === 140);
        expect(r.ok.is_valid).toBe(true);
        expect(r.ok.error_message).toBeNull();
        const db = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.sess.cookies_json.includes("rotated_tok_14"));
        expect(db.sess.auth_status).toBe("valid");
        expect(z.wsOpens()).toBeGreaterThanOrEqual(2);
        expect(z.wsCloses()).toBeGreaterThanOrEqual(1);
      } finally {
        await w.close();
        z.stopAll();
      }
    }
    // --- valid with no WS running: verifySession brings the account online
    {
      const { dataDir, dbPath } = rs415Dir("case14b-verify-down");
      seedRs415Db(dbPath, { uid: "91015", imei: "imei-rs415-15", connection: "disconnected", auth: "expired" });
      const z = startRs415Zalo("91015");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await sleep(300);
        expect(z.wsOpens()).toBe(0);
        w.send({ id: 141, op: "zalo.verifySession", args: { imei: "imei-rs415-15" } });
        const r = await w.waitFor((m) => m.id === 141);
        expect(r.ok.is_valid).toBe(true);
        const db = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.sess.auth_status === "valid");
        expect(db.sess.auth_error).toBeNull();
        expect(z.wsOpens()).toBe(1);
      } finally {
        await w.close();
        z.stopAll();
      }
    }
    // --- expired: VI text everywhere, WS closed and no reconnect loop
    {
      const { dataDir, dbPath } = rs415Dir("case14c-verify-expired");
      seedRs415Db(dbPath, { uid: "91016", imei: "imei-rs415-16", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91016");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await waitUntil(() => z.wsOpens() >= 1);
        await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
        z.mode.v = "auth";
        w.send({ id: 142, op: "zalo.verifySession", args: { imei: "imei-rs415-16" } });
        const r = await w.waitFor((m) => m.id === 142);
        expect(r.ok.is_valid).toBe(false);
        expect(r.ok.error_message).toBe(EXPIRED_VI);
        const db = await waitRs415(dbPath, (x) => x.sess.auth_status === "expired" && x.acc.connection_status === "disconnected");
        expect(db.sess.auth_error).toBe(EXPIRED_VI);
        const opens = z.wsOpens();
        await sleep(1200);
        expect(z.wsOpens()).toBe(opens);
        expect(z.wsCloses()).toBeGreaterThanOrEqual(1);
        expect(w.rawStdout()).not.toContain("Session expired or invalid");
        expect(JSON.stringify(queryRs415(dbPath))).not.toContain("Session expired or invalid");
      } finally {
        await w.close();
        z.stopAll();
      }
    }
    // --- network error: not expired, VI network message
    {
      const { dataDir, dbPath } = rs415Dir("case14d-verify-net");
      seedRs415Db(dbPath, { uid: "91017", imei: "imei-rs415-17", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91017");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await waitUntil(() => z.wsOpens() >= 1);
        await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
        z.stopHttp();
        w.send({ id: 143, op: "zalo.verifySession", args: { imei: "imei-rs415-17" } });
        const r = await w.waitFor((m) => m.id === 143);
        expect(r.ok.is_valid).toBe(false);
        expect(r.ok.error_message).toContain("lỗi mạng");
        expect(queryRs415(dbPath).sess.auth_status).toBe("valid");
        // the running account recovers through the retry loop once the network is back
        z.startHttp();
        const up = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected", 15000);
        expect(up.sess.auth_status).toBe("valid");
      } finally {
        await w.close();
        z.stopAll();
      }
    }
  });

  test("14e. RS #424: verifySession với cookie hợp lệ + WS đang rớt phản ánh đúng trạng thái thật; kết nối lại thì last_error = NULL", async () => {
    // --- (1) tài khoản đang lỗi cũ (last_error đặt sẵn), cookie hợp lệ, WS chưa chạy -> verify nối lại và xoá last_error
    {
      const { dataDir, dbPath } = rs415Dir("case14e-verify-clear-error");
      seedRs415Db(dbPath, { uid: "91024", imei: "imei-rs424-24", connection: "disconnected", auth: "expired" });
      const seed = new Database(dbPath);
      seed.query("UPDATE channel_accounts SET connection_status='error', last_error='Không kết nối được Zalo do lỗi mạng. Hệ thống sẽ tự thử lại.' WHERE id=1").run();
      seed.close();
      const z = startRs415Zalo("91024");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await sleep(300);
        expect(z.wsOpens()).toBe(0);
        expect(queryRs415(dbPath).acc.last_error).not.toBeNull();
        w.send({ id: 240, op: "zalo.verifySession", args: { imei: "imei-rs424-24" } });
        const r = await w.waitFor((m) => m.id === 240);
        expect(r.ok.is_valid).toBe(true);
        const db = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
        expect(db.acc.last_error).toBeNull();
        expect(db.sess.auth_status).toBe("valid");
        expect(z.wsOpens()).toBe(1);
      } finally {
        await w.close();
        z.stopAll();
      }
    }
    // --- (2) đang connected, mạng/HTTP rớt: verify phải báo trạng thái thật (không "connected" ảo, có last_error), rồi tự nối lại và xoá lỗi
    {
      const { dataDir, dbPath } = rs415Dir("case14e-verify-down-then-up");
      seedRs415Db(dbPath, { uid: "91025", imei: "imei-rs424-25", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91025");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await waitUntil(() => z.wsOpens() >= 1);
        await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
        z.stopHttp();
        w.send({ id: 241, op: "zalo.verifySession", args: { imei: "imei-rs424-25" } });
        const r = await w.waitFor((m) => m.id === 241);
        expect(r.ok.is_valid).toBe(false);
        const down = await waitRs415(dbPath, (x) => x.acc.connection_status !== "connected");
        expect(down.acc.last_error).toContain("lỗi mạng");
        expect(down.sess.auth_status).toBe("valid");
        z.startHttp();
        const up = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.acc.last_error === null, 15000);
        expect(up.sess.auth_status).toBe("valid");
        w.send({ id: 242, op: "zalo.verifySession", args: { imei: "imei-rs424-25" } });
        expect((await w.waitFor((m) => m.id === 242)).ok.is_valid).toBe(true);
        const fin = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.acc.last_error === null);
        expect(fin.acc.last_error).toBeNull();
      } finally {
        await w.close();
        z.stopAll();
      }
    }
  });

  test("15. RS #415 C: zalo.reconnect success from expired, expired -> -307, network error -> -314", async () => {
    const { dataDir, dbPath } = rs415Dir("case15-reconnect");
    seedRs415Db(dbPath, { uid: "91018", imei: "imei-rs415-18", connection: "disconnected", auth: "expired" });
    const z = startRs415Zalo("91018");
    z.setCookie.v = "zpw_sek=rotated_tok_15; Domain=chat.zalo.me; Path=/";
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      w.send({ id: 150, op: "zalo.reconnect", args: { accountKey: "imei-rs415-18" } });
      expect(await w.waitFor((m) => m.id === 150)).toEqual({ id: 150, ok: null });
      const ok = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.sess.auth_status === "valid");
      expect(ok.sess.cookies_json).toContain("rotated_tok_15");
      expect(ok.sess.auth_error).toBeNull();
      expect(w.allLines().some((m) => m.event === "conversation-invalidated" && m.data?.reason === "account_status")).toBe(true);

      // expired -> -307 (provider_auth) + expired/disconnected
      z.mode.v = "auth";
      w.send({ id: 151, op: "zalo.reconnect", args: { accountKey: "imei-rs415-18" } });
      const e1 = await w.waitFor((m) => m.id === 151);
      expect(e1.err.code).toBe(-307);
      expect(e1.err.message).toBe(EXPIRED_VI);
      const exp = await waitRs415(dbPath, (x) => x.sess.auth_status === "expired" && x.acc.connection_status === "disconnected");
      expect(exp.sess.auth_error).toBe(EXPIRED_VI);

      // network error -> -314, auth_status untouched
      z.mode.v = "ok";
      z.stopHttp();
      w.send({ id: 152, op: "zalo.reconnect", args: { accountKey: "imei-rs415-18" } });
      const e2 = await w.waitFor((m) => m.id === 152);
      expect(e2.err.code).toBe(-314);
      expect(e2.err.message).toContain("lỗi mạng");
      const net = queryRs415(dbPath);
      expect(net.acc.connection_status).toBe("disconnected");
      expect(net.sess.auth_status).toBe("expired");
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("16. RS #415 D: zalo.deleteSession keeps the channel account + 100% of conversation history; re-scan reuses the same account id", async () => {
    const { dataDir, dbPath } = rs415Dir("case16-history");
    seedRs415Db(dbPath, { uid: "91019", imei: "imei-rs415-19", connection: "disconnected", auth: "valid" });
    const seed = new Database(dbPath);
    seed.exec("PRAGMA foreign_keys=ON;");
    seed.exec(`
      INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES (1, 'thr-1', 'direct', 'Khach A', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z');
      INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES (1, 'grp-1', 'group', 'Nhom B', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z');
    `);
    for (let i = 0; i < 7; i++) {
      seed.query("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, ingested_at) VALUES (?1, 'inbound', ?2, 'text', ?3, '2026-12-17T00:00:00Z')").run(i % 2 === 0 ? 1 : 2, `pm-${i}`, `tin nhan ${i}`);
    }
    seed.close();

    const z = startRs415Zalo("91019");
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      w.send({ id: 160, op: "zalo.deleteSession", args: { imei: "imei-rs415-19" } });
      expect(await w.waitFor((m) => m.id === 160)).toEqual({ id: 160, ok: null });

      // Verify with FK enforcement ON: nothing cascaded away.
      const chk = new Database(dbPath);
      chk.exec("PRAGMA foreign_keys=ON;");
      expect(chk.query("SELECT COUNT(*) AS c FROM zalo_sessions").get()).toEqual({ c: 0 });
      expect(chk.query("SELECT COUNT(*) AS c FROM channel_accounts").get()).toEqual({ c: 1 });
      expect(chk.query("SELECT id, enabled, connection_status, last_error FROM channel_accounts").get()).toEqual({
        id: 1,
        enabled: 0,
        connection_status: "disconnected",
        last_error: null,
      });
      expect(chk.query("SELECT COUNT(*) AS c FROM channel_conversations").get()).toEqual({ c: 2 });
      expect(chk.query("SELECT COUNT(*) AS c FROM messages").get()).toEqual({ c: 7 });
      expect(
        chk.query("SELECT COUNT(*) AS c FROM messages m JOIN channel_conversations c ON c.id=m.conversation_id JOIN channel_accounts a ON a.id=c.channel_account_id").get(),
      ).toEqual({ c: 7 });
      expect(chk.query("PRAGMA foreign_key_check").all()).toEqual([]);
      chk.close();
      expect(w.allLines().some((m) => m.event === "conversation-invalidated" && m.data?.reason === "account_status")).toBe(true);
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("17. RS #415 D2: re-scan QR for a removed account re-enables the same channel_accounts row (same id), 0 messages lost", async () => {
    const { dataDir, dbPath } = rs415Dir("case17-rescan");
    seedRs415Db(dbPath, { uid: "91020", imei: "imei-rs415-20", connection: "disconnected", auth: "valid" });
    const seed = new Database(dbPath);
    seed.exec("PRAGMA foreign_keys=ON;");
    seed.exec(`INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES (1, 'thr-9', 'direct', 'Khach Z', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z');`);
    for (let i = 0; i < 5; i++) {
      seed.query("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, ingested_at) VALUES (1, 'inbound', ?1, 'text', 'hi', '2026-12-17T00:00:00Z')").run(`pm9-${i}`);
    }
    seed.close();
    const z = startRs415Zalo("91020");
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      w.send({ id: 170, op: "zalo.deleteSession", args: { imei: "imei-rs415-20" } });
      expect(await w.waitFor((m) => m.id === 170)).toEqual({ id: 170, ok: null });
      expect(queryRs415(dbPath).acc.enabled).toBe(0);
      expect(queryRs415(dbPath).sess).toBeNull();

      w.send({ id: 171, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-success", 15000);
      expect(await w.waitFor((m) => m.id === 171)).toEqual({ id: 171, ok: null });

      const chk = new Database(dbPath);
      chk.exec("PRAGMA foreign_keys=ON;");
      expect(chk.query("SELECT COUNT(*) AS c FROM channel_accounts").get()).toEqual({ c: 1 });
      const acc = chk.query("SELECT id, enabled, connection_status FROM channel_accounts").get() as any;
      expect(acc).toEqual({ id: 1, enabled: 1, connection_status: "connected" });
      const sess = chk.query("SELECT zalo_uid, channel_account_id, auth_status FROM zalo_sessions").get() as any;
      expect(sess).toEqual({ zalo_uid: "91020", channel_account_id: 1, auth_status: "valid" });
      expect(chk.query("SELECT COUNT(*) AS c FROM channel_conversations").get()).toEqual({ c: 1 });
      expect(chk.query("SELECT COUNT(*) AS c FROM messages").get()).toEqual({ c: 5 });
      chk.close();
    } finally {
      await w.close();
      z.stopAll();
    }
  });

  test("18. RS #415 D3: deleteSession of another account never cuts the running account's WS", async () => {
    const { dataDir, dbPath } = rs415Dir("case18-multi");
    seedRs415Db(dbPath, { uid: "91031", imei: "imei-rs415-31", connection: "connected", auth: "valid" });
    const seed = new Database(dbPath);
    seed.exec(`
      INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at, self_external_id) VALUES ('zalo', '91032', 'Other', 1, 'disconnected', '{}', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', '91032');
      INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, zalo_uid, channel_account_id) VALUES ('imei-rs415-32', 'zca-rl-test/1.0', '[{"name":"zpw_sek","value":"other_tok","domain":"chat.zalo.me","path":"/"}]', 'vi', 'Other', 'valid', '91032', 2);
    `);
    seed.close();
    const z = startRs415Zalo("91031");
    const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
    try {
      await waitUntil(() => z.wsOpens() >= 1);
        await waitRs415(dbPath, (x) => x.acc.connection_status === "connected");
      expect(z.wsOpens()).toBe(1);
      w.send({ id: 180, op: "zalo.deleteSession", args: { imei: "imei-rs415-32" } });
      expect(await w.waitFor((m) => m.id === 180)).toEqual({ id: 180, ok: null });
      await sleep(700);
      expect(z.wsCloses()).toBe(0);
      expect(z.wsOpens()).toBe(1);
      const chk = new Database(dbPath, { readonly: true });
      expect(chk.query("SELECT connection_status, enabled FROM channel_accounts WHERE id=1").get()).toEqual({ connection_status: "connected", enabled: 1 });
      expect(chk.query("SELECT connection_status, enabled FROM channel_accounts WHERE id=2").get()).toEqual({ connection_status: "disconnected", enabled: 0 });
      expect(chk.query("SELECT COUNT(*) AS c FROM zalo_sessions").get()).toEqual({ c: 1 });
      chk.close();

      // deleting the running account does cut its WS
      w.send({ id: 181, op: "zalo.deleteSession", args: { imei: "imei-rs415-31" } });
      expect(await w.waitFor((m) => m.id === 181)).toEqual({ id: 181, ok: null });
      const t0 = Date.now();
      while (z.wsCloses() < 1 && Date.now() - t0 < 4000) await sleep(50);
      expect(z.wsCloses()).toBeGreaterThanOrEqual(1);
      const opens = z.wsOpens();
      await sleep(800);
      expect(z.wsOpens()).toBe(opens);
    } finally {
      await w.close();
      z.stopAll();
    }
  });
  test("19. RS #415 A4: restart after a boot network error auto-reconnects (disconnected+valid); expired/unknown+disconnected, enabled=0 and a removed session never auto-boot", async () => {
    // Boot #1: server down -> disconnected + valid (+ VI error). Worker stops. Boot #2 (fresh worker, server up) re-logins, saves the rotated cookie, connects.
    {
      const { dataDir, dbPath } = rs415Dir("case19-restart-after-net");
      seedRs415Db(dbPath, { uid: "91019", imei: "imei-rs415-19", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91019");
      z.setCookie.v = "zpw_sek=rotated_tok_19; Domain=chat.zalo.me; Path=/";
      z.stopHttp();
      const w1 = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        const down = await waitRs415(dbPath, (x) => x.acc.connection_status === "disconnected" && x.acc.last_error !== null);
        expect(down.sess.auth_status).toBe("valid");
        expect(z.wsOpens()).toBe(0);
      } finally {
        await w1.close();
      }
      const frozen = queryRs415(dbPath);
      expect(frozen.acc.connection_status).toBe("disconnected");
      expect(frozen.sess.auth_status).toBe("valid");
      expect(frozen.sess.cookies_json).not.toContain("rotated_tok_19");

      z.startHttp();
      const w2 = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        const up = await waitRs415(dbPath, (x) => x.acc.connection_status === "connected" && x.sess.cookies_json.includes("rotated_tok_19"), 15000);
        expect(up.sess.auth_status).toBe("valid");
        expect(up.acc.last_error).toBeNull();
        expect(up.acc.enabled).toBe(1);
        expect(z.logins()).toBeGreaterThanOrEqual(1);
        expect(z.wsOpens()).toBeGreaterThanOrEqual(1);
      } finally {
        await w2.close();
        z.stopAll();
      }
    }

    // Boundary rows that must NOT auto-boot: getLoginInfo is never called, DB untouched, no WS.
    const noBoot: { name: string; conn: string; auth: string; enabled: number }[] = [
      { name: "expired-disc", conn: "disconnected", auth: "expired", enabled: 1 },
      { name: "unknown-disc", conn: "disconnected", auth: "unknown", enabled: 1 },
      { name: "valid-disabled", conn: "disconnected", auth: "valid", enabled: 0 },
      { name: "connected-disabled", conn: "connected", auth: "valid", enabled: 0 },
    ];
    for (const c of noBoot) {
      const { dataDir, dbPath } = rs415Dir(`case19-noboot-${c.name}`);
      seedRs415Db(dbPath, { uid: "91020", imei: "imei-rs415-20", connection: c.conn, auth: c.auth, enabled: c.enabled });
      const z = startRs415Zalo("91020");
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        w.send({ id: 190, op: "zalo.info", args: {} });
        await w.waitFor((m) => m.id === 190);
        await sleep(900);
        expect(z.logins()).toBe(0);
        expect(z.wsOpens()).toBe(0);
        const r = queryRs415(dbPath);
        expect(`${r.sess.auth_status}/${r.acc.connection_status}/${r.acc.enabled}`).toBe(`${c.auth}/${c.conn}/${c.enabled}`);
      } finally {
        await w.close();
        z.stopAll();
      }
    }

    // A removed session (deleteSession => enabled=0 + zalo_sessions row gone) is not auto-booted after restart.
    {
      const { dataDir, dbPath } = rs415Dir("case19-noboot-removed");
      seedRs415Db(dbPath, { uid: "91021", imei: "imei-rs415-21", connection: "connected", auth: "valid" });
      const z = startRs415Zalo("91021");
      const w1 = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        await waitUntil(() => z.wsOpens() >= 1);
        w1.send({ id: 191, op: "zalo.deleteSession", args: { imei: "imei-rs415-21" } });
        expect(await w1.waitFor((m) => m.id === 191)).toEqual({ id: 191, ok: null });
      } finally {
        await w1.close();
      }
      const logins0 = z.logins();
      const opens0 = z.wsOpens();
      const w2 = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        w2.send({ id: 192, op: "zalo.info", args: {} });
        await w2.waitFor((m) => m.id === 192);
        await sleep(900);
        expect(z.logins()).toBe(logins0);
        expect(z.wsOpens()).toBe(opens0);
        const chk = new Database(dbPath, { readonly: true });
        expect(chk.query("SELECT enabled, connection_status FROM channel_accounts WHERE id=1").get()).toEqual({ enabled: 0, connection_status: "disconnected" });
        expect(chk.query("SELECT COUNT(*) AS c FROM zalo_sessions").get()).toEqual({ c: 0 });
        chk.close();
      } finally {
        await w2.close();
        z.stopAll();
      }
    }

    // Stale DB from 0.1.0-15 (connected + expired cookie): boot still runs and self-heals to expired + disconnected.
    {
      const { dataDir, dbPath } = rs415Dir("case19-stale-connected-expired");
      seedRs415Db(dbPath, { uid: "91022", imei: "imei-rs415-22", connection: "connected", auth: "expired" });
      const z = startRs415Zalo("91022");
      z.mode.v = "auth";
      const w = spawnWorker(["--stdio", "--data-dir", dataDir], rs415Env(z));
      try {
        const r = await waitRs415(dbPath, (x) => x.acc.connection_status === "disconnected" && x.sess.auth_status === "expired");
        expect(r.sess.auth_error).toBe(EXPIRED_VI);
        expect(z.logins()).toBeGreaterThanOrEqual(1);
        expect(z.wsOpens()).toBe(0);
      } finally {
        await w.close();
        z.stopAll();
      }
    }
  }, { timeout: 15000 });

  test("20. RS #418 A: /account/* sends Origin+Referer id.zalo.me, a UA is always sent", async () => {
    const dataDir = path.join(workTmpDir, "case20-headers");
    const seen: Array<{ path: string; origin: string; referer: string; ua: string }> = [];
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        seen.push({
          path: u.pathname + u.search,
          origin: req.headers.get("origin") ?? "",
          referer: req.headers.get("referer") ?? "",
          ua: req.headers.get("user-agent") ?? "",
        });
        if (u.pathname === "/account") return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) return Response.json({ error_code: 0, data: { code: "QR_418_A", image: SAMPLE_PNG_B64 } });
        if (u.pathname.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/a.png", display_name: "A" } });
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: -13, error_message: "declined" });
        return Response.json({ error_code: 0, data: {} });
      },
    });
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--zalo-base-url", `http://127.0.0.1:${httpServer.port}`]);
    try {
      w.send({ id: 200, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-declined");
      const acct = seen.filter((r) => r.path === "/account" || r.path.startsWith("/account/") || r.path.startsWith("/account?"));
      expect(acct.length).toBeGreaterThanOrEqual(4);
      for (const r of acct) {
        expect(r.origin).toBe("https://id.zalo.me");
        expect(r.referer).toBe("https://id.zalo.me/account?continue=https%3A%2F%2Fchat.zalo.me%2F");
        expect(r.ua.length).toBeGreaterThan(20);
      }
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  });

  test("21. RS #418 B: a waiting-scan/waiting-confirm long-poll slower than 250ms/400ms never emits zalo-qr-error and still completes", async () => {
    const dataDir = path.join(workTmpDir, "case21-longpoll");
    let scanCalls = 0;
    let confirmCalls = 0;
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/account") return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) return Response.json({ error_code: 0, data: { code: "QR_418_B", image: SAMPLE_PNG_B64 } });
        if (u.pathname.includes("waiting-scan")) {
          scanCalls++;
          await sleep(900);
          return Response.json({ error_code: 0, data: { avatar: "https://av.test/b.png", display_name: "LongPoll" } });
        }
        if (u.pathname.includes("waiting-confirm")) {
          confirmCalls++;
          await sleep(900);
          return Response.json({ error_code: -13, error_message: "declined" });
        }
        return Response.json({ error_code: 0, data: {} });
      },
    });
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--zalo-base-url", `http://127.0.0.1:${httpServer.port}`]);
    try {
      w.send({ id: 210, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-code");
      await w.waitFor((m) => m.event === "zalo-qr-scanned");
      await w.waitFor((m) => m.event === "zalo-qr-declined");
      expect(w.allLines().some((m) => m.event === "zalo-qr-error")).toBe(false);
      expect(scanCalls).toBe(1);
      expect(confirmCalls).toBe(1);
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  }, 30000);

  test("22. RS #418 B2: a poll that gets no HTTP status inside the 15s read slice is retried (QR stays alive, 0 zalo-qr-error)", async () => {
    const dataDir = path.join(workTmpDir, "case22-slice-timeout");
    let scanCalls = 0;
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/account") return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) return Response.json({ error_code: 0, data: { code: "QR_418_B2", image: SAMPLE_PNG_B64 } });
        if (u.pathname.includes("waiting-scan")) {
          scanCalls++;
          if (scanCalls === 1) await sleep(17000);
          return Response.json({ error_code: 0, data: { avatar: "https://av.test/c.png", display_name: "Slice" } });
        }
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: -13, error_message: "declined" });
        return Response.json({ error_code: 0, data: {} });
      },
    });
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--zalo-base-url", `http://127.0.0.1:${httpServer.port}`]);
    try {
      w.send({ id: 220, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-code");
      await w.waitFor((m) => m.event === "zalo-qr-scanned", 40000);
      await w.waitFor((m) => m.event === "zalo-qr-declined", 10000);
      expect(w.allLines().some((m) => m.event === "zalo-qr-error")).toBe(false);
      expect(scanCalls).toBeGreaterThanOrEqual(2);
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  }, 60000);

  test("23. RS #418 C: relative Location '/account/...' is followed on the same authority; protocol-relative '//host' is refused", async () => {
    const dataDir = path.join(workTmpDir, "case23-redirect");
    const hits: string[] = [];
    const evilHits: string[] = [];
    const evil = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        evilHits.push(new URL(req.url).pathname);
        return new Response("evil", { status: 200 });
      },
    });
    let mode: "relative" | "protocol-relative" = "relative";
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        hits.push(u.pathname);
        if (u.pathname === "/account") {
          const loc = mode === "relative" ? "/account/landing?x=1" : `//127.0.0.1:${evil.port}/stolen`;
          return new Response(null, { status: 302, headers: { location: loc } });
        }
        if (u.pathname === "/account/landing") return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) return Response.json({ error_code: 0, data: { code: "QR_418_C", image: SAMPLE_PNG_B64 } });
        if (u.pathname.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/d.png", display_name: "Rel" } });
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: -13, error_message: "declined" });
        return Response.json({ error_code: 0, data: {} });
      },
    });
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--zalo-base-url", `http://127.0.0.1:${httpServer.port}`]);
    try {
      mode = "relative";
      w.send({ id: 230, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-declined");
      await w.waitFor((m) => m.id === 230);
      expect(hits).toContain("/account/landing");
      expect(evilHits.length).toBe(0);

      mode = "protocol-relative";
      hits.length = 0;
      w.send({ id: 231, op: "zalo.startQrLogin", args: {} });
      const err = await w.waitFor((m) => m.event === "zalo-qr-error");
      expect(typeof err.data.message).toBe("string");
      expect(err.data.message).toBe("Không đăng nhập được Zalo. Vui lòng thử lại.");
      expect((await w.waitFor((m) => m.id === 231)).err.code).toBe(-310);
      expect(evilHits.length).toBe(0);
      expect(hits).not.toContain("/stolen");
    } finally {
      await w.close();
      httpServer.stop(true);
      evil.stop(true);
    }
  }, 30000);

  // -------------------------------------------------------------------------
  // RS #420: post-confirm failure (getServerInfo 18022 / cookie jar RFC 6265 / zpw_sek multi-domain / diagnostic code)
  // -------------------------------------------------------------------------
  type Rs420Opts = {
    // zpw_sek candidates: [domain, value]; the worker must try the most specific domain first and fall back on 102.
    sek: Array<[string, string]>;
    goodSek: string | null; // null => every candidate gets error_code 102
    bigCookies?: number; // number of ~1500-byte pad cookies (header > 4096 bytes)
    strictServerInfo?: boolean;
  };
  function startRs420Zalo(opts: Rs420Opts) {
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
          if (f.cmd === 510) ws.send(encodeZaloWsFrame(1, 510, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { msgs: [] } })));
          else if (f.cmd === 511) ws.send(encodeZaloWsFrame(1, 511, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { groupMsgs: [] } })));
          else if (f.cmd === 610) ws.send(encodeZaloWsFrame(1, 610, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reacts: [] } })));
          else if (f.cmd === 611) ws.send(encodeZaloWsFrame(1, 611, 1, makeWsEncryptedPayload(2, cipherKeyBytes, { data: { reactGroups: [] } })));
        },
      },
    });
    const log = {
      loginCookies: [] as string[],
      serverInfoQueries: [] as string[],
      serverInfoCookies: [] as string[],
      serverInfoReplies: [] as number[],
      preServerInfo: [] as string[], // RS #434: anonymous pre-session getServerInfo (zca-js v2.4.0), logged apart from the post-login call
      redirectHit: 0,
    };
    const pad = (i: number) => `PAD${i}_` + "p".repeat(1480);
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        const cookieHdr = req.headers.get("cookie") ?? "";
        if (u.pathname === "/account" || u.pathname === "/") {
          return new Response('<script src="main.645.js"></script>', { headers: { "content-type": "text/html" } });
        }
        if (u.pathname.includes("verify-client")) return Response.json({ error_code: 0, data: { verified: true } });
        if (u.pathname.includes("generate")) {
          return Response.json({ error_code: 0, data: { code: "QR_RS420", image: `data:image/png;base64,${SAMPLE_PNG_B64}`, token: "tok420" } });
        }
        if (u.pathname.includes("waiting-scan")) return Response.json({ error_code: 0, data: { avatar: "https://av.test/420.png", display_name: "RS420 User" } });
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: 0, data: { confirmed: true } });
        if (u.pathname.includes("checksession")) {
          const h = new Headers({ location: "/index.html" });
          h.append("set-cookie", "zlogtype=EXPIRED; Path=/; Domain=127.0.0.1; Expires=Thu, 01-Jan-1970 00:00:00 GMT; Max-Age=0");
          for (const [dom, val] of opts.sek) h.append("set-cookie", `zpw_sek=${val}; Path=/; Domain=${dom}; HttpOnly`);
          for (let i = 0; i < (opts.bigCookies ?? 0); i++) h.append("set-cookie", `big${i}=${pad(i)}; Path=/; Domain=127.0.0.1`);
          return new Response(null, { status: 302, headers: h });
        }
        if (u.pathname === "/index.html") {
          log.redirectHit++;
          return new Response("ok", { headers: { "content-type": "text/html" } });
        }
        if (u.pathname.includes("getLoginInfo")) {
          log.loginCookies.push(cookieHdr);
          const key = deriveZcidEncryptKey(u.searchParams.get("zcid") ?? "", u.searchParams.get("zcid_ext") ?? "");
          const sekVals = [...cookieHdr.matchAll(/(?:^|; )zpw_sek=([^;]*)/g)].map((m) => m[1]);
          const good = opts.goodSek !== null && sekVals.length === 1 && sekVals[0] === opts.goodSek;
          if (!good) {
            return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify({ error_code: 102, error_message: "Invalid session" })) });
          }
          const payload = {
            uid: "90420",
            zpw_enk: secretKeyB64,
            zpw_ws: [`ws://127.0.0.1:${wsServer.port}/ws420`],
            zpw_service_map_v3: {},
          };
          return Response.json({ error_code: 0, data: encryptAesZeroIvB64(key, JSON.stringify({ error_code: 0, error_message: "OK", data: payload })) });
        }
        if (u.pathname.includes("getServerInfo") && !u.searchParams.has("floatMenuPos")) {
          // RS #434: pre-session (best-effort, no floatMenuPos): signed, never rejected here
          log.preServerInfo.push(u.search);
          return Response.json({ error_code: 0, error_message: "Success", data: { setttings: { features: { dr_config: { supportMaintenance: 0, bucketId: 3 } } } } });
        }
        if (u.pathname.includes("getServerInfo")) {
          log.serverInfoQueries.push(u.search);
          log.serverInfoCookies.push(cookieHdr);
          // Zalo-faithful: signed WITHOUT zpw_ver/zpw_type (zca-js makeURL(..., apiVersion=false)).
          const params: Record<string, string> = {};
          for (const [k, v] of u.searchParams.entries()) if (k !== "signkey") params[k] = v;
          const hasZpw = u.searchParams.has("zpw_ver") || u.searchParams.has("zpw_type");
          const expected = computeZcaJsSignKey("getserverinfo", params);
          const sekVals = [...cookieHdr.matchAll(/(?:^|; )zpw_sek=([^;]*)/g)].map((m) => m[1]);
          const cookieOk = opts.goodSek !== null && sekVals.length === 1 && sekVals[0] === opts.goodSek;
          if ((opts.strictServerInfo ?? true) && (hasZpw || u.searchParams.get("signkey") !== expected || !cookieOk)) {
            log.serverInfoReplies.push(18022);
            return Response.json({ error_code: 18022, error_message: "Invalid Signature", data: null });
          }
          log.serverInfoReplies.push(0);
          return Response.json({ error_code: 0, error_message: "Success", data: { settings: { features: { pad: "s".repeat(46000) } } } });
        }
        return Response.json({ error_code: 0, data: {} });
      },
    });
    return {
      http,
      log,
      pad,
      stop: () => {
        http.stop(true);
        wsServer.stop(true);
      },
    };
  }

  async function runRs420Qr(z: ReturnType<typeof startRs420Zalo>, dir: string, id: number) {
    const w = spawnWorker(["--stdio", "--data-dir", path.join(workTmpDir, dir), "--zalo-base-url", `http://127.0.0.1:${z.http.port}`]);
    w.send({ id, op: "zalo.startQrLogin", args: {} });
    return w;
  }

  test("24. RS #420 A: getServerInfo is signed without zpw_ver/zpw_type (Zalo 18022 'Invalid Signature' fixed), 46KB reply, zpw_sek on the longest domain first, EXPIRED cookie evicted", async () => {
    const z = startRs420Zalo({ sek: [["0.0.1", "STALE_SEK_420"], ["127.0.0.1", "GOOD_SEK_420"]], goodSek: "GOOD_SEK_420" });
    const w = await runRs420Qr(z, "case24-rs420-a", 240);
    try {
      await w.waitFor((m) => m.event === "zalo-qr-success", 15000);
      expect((await w.waitFor((m) => m.id === 240)).ok).toBeNull();
      // best candidate first => getLoginInfo hit exactly once with ONE zpw_sek value, the specific-domain one
      expect(z.log.loginCookies.length).toBe(1);
      expect(z.log.loginCookies[0]).toContain("zpw_sek=GOOD_SEK_420");
      expect(z.log.loginCookies[0]).not.toContain("STALE_SEK_420");
      expect(z.log.loginCookies[0]).not.toContain("zlogtype"); // Max-Age=0 / Expires 1970 => evicted
      // getServerInfo: no zpw_ver/zpw_type, valid signature, same cookie, reply 0 (not 18022)
      expect(z.log.preServerInfo.length).toBe(1); // RS #434 pre-session call
      expect(z.log.preServerInfo[0]).toContain("type=30");
      expect(z.log.preServerInfo[0]).toContain("sp_mtn=-1");
      expect(z.log.preServerInfo[0]).not.toContain("floatMenuPos");
      expect(z.log.serverInfoQueries.length).toBe(1);
      expect(z.log.serverInfoQueries[0]).toContain("floatMenuPos=null");
      expect(z.log.serverInfoQueries[0]).not.toContain("zpw_ver");
      expect(z.log.serverInfoQueries[0]).not.toContain("zpw_type");
      expect(z.log.serverInfoQueries[0]).toContain("?"); // separator fix: first param after the path uses '?'
      expect(z.log.serverInfoReplies).toEqual([0]);
      expect(z.log.redirectHit).toBe(1);
      expect(w.allLines().some((m) => m.event === "zalo-qr-error")).toBe(false);
    } finally {
      await w.close();
      z.stop();
    }
  }, 40000);

  test("25. RS #420 B: first zpw_sek candidate returns error_code 102 -> retry with the next candidate; getServerInfo uses the winner; slot reset (next login works)", async () => {
    // Longest domain (127.0.0.1) holds the STALE value; the shorter domain (0.0.1) holds the valid one.
    const z = startRs420Zalo({ sek: [["127.0.0.1", "STALE_SEK_420"], ["0.0.1", "GOOD_SEK_420"]], goodSek: "GOOD_SEK_420" });
    const w = await runRs420Qr(z, "case25-rs420-b", 250);
    try {
      await w.waitFor((m) => m.event === "zalo-qr-success", 15000);
      expect((await w.waitFor((m) => m.id === 250)).ok).toBeNull();
      expect(z.log.loginCookies.length).toBe(2);
      expect(z.log.loginCookies[0]).toContain("zpw_sek=STALE_SEK_420");
      expect(z.log.loginCookies[1]).toContain("zpw_sek=GOOD_SEK_420");
      for (const c of z.log.loginCookies) expect((c.match(/zpw_sek=/g) ?? []).length).toBe(1);
      expect(z.log.serverInfoCookies.length).toBe(1);
      expect(z.log.serverInfoCookies[0]).toContain("zpw_sek=GOOD_SEK_420");
      expect(z.log.serverInfoReplies).toEqual([0]);
      expect(w.allLines().some((m) => m.event === "zalo-qr-error")).toBe(false);
      // the winner slot is reset on every exit: a second QR login starts again from the best candidate (STALE first)
      w.send({ id: 251, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.id === 251, 15000);
      expect(z.log.loginCookies.length).toBe(4);
      expect(z.log.loginCookies[2]).toContain("zpw_sek=STALE_SEK_420");
      expect(z.log.loginCookies[3]).toContain("zpw_sek=GOOD_SEK_420");
      expect(z.log.serverInfoReplies).toEqual([0, 0]);
    } finally {
      await w.close();
      z.stop();
    }
  }, 40000);

  test("26. RS #420 C: a Cookie header larger than 4096 bytes (~7.5KB) is sent intact to getLoginInfo and getServerInfo", async () => {
    const z = startRs420Zalo({ sek: [["127.0.0.1", "GOOD_SEK_420"]], goodSek: "GOOD_SEK_420", bigCookies: 5 });
    const w = await runRs420Qr(z, "case26-rs420-c", 260);
    try {
      await w.waitFor((m) => m.event === "zalo-qr-success", 15000);
      expect(z.log.loginCookies.length).toBe(1);
      const h = z.log.loginCookies[0]!;
      expect(h.length).toBeGreaterThan(6000);
      for (let i = 0; i < 5; i++) expect(h).toContain(z.pad(i));
      expect(h).toContain("zpw_sek=GOOD_SEK_420");
      expect(z.log.serverInfoCookies[0]!.length).toBeGreaterThan(6000);
      expect(z.log.serverInfoReplies).toEqual([0]);
    } finally {
      await w.close();
      z.stop();
    }
  }, 40000);

  test("27. RS #420 D: every zpw_sek rejected (102) -> zalo-qr-error carries a non-sensitive diagnostic code, same text in the -310 response, no secret leaked", async () => {
    const z = startRs420Zalo({ sek: [["127.0.0.1", "SECRET_SEK_AAA420"], ["0.0.1", "SECRET_SEK_BBB420"]], goodSek: null });
    const w = await runRs420Qr(z, "case27-rs420-d", 270);
    try {
      const err = await w.waitFor((m) => m.event === "zalo-qr-error", 15000);
      const msg: string = err.data.message;
      expect(msg.startsWith("Đăng nhập Zalo thất bại (mã -9")).toBe(true);
      expect(msg).toMatch(/API 102\)\. Thử lại\.$/);
      const resp = await w.waitFor((m) => m.id === 270);
      expect(resp.err.code).toBe(-310);
      expect(resp.err.message).toBe(msg);
      // both candidates were tried, in order, then it stopped (no endless retry)
      expect(z.log.loginCookies.length).toBe(2);
      expect(z.log.serverInfoQueries.length).toBe(0);
      const everything = JSON.stringify(w.allLines()) + w.rawStderr();
      for (const secret of ["SECRET_SEK_AAA420", "SECRET_SEK_BBB420", "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY"]) {
        expect(everything).not.toContain(secret);
      }
    } finally {
      await w.close();
      z.stop();
    }
  }, 40000);
  test("28. RS #434: 2-layer QR (waiting-scan data.status=4) rewrites the QR PNG spool and re-emits zalo-qr-code with the new code; old PNG deleted, 0 zalo-qr-error", async () => {
    const dataDir = path.join(workTmpDir, "case28-second-scan");
    const png2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("second-layer-qr-image")]).toString("base64");
    let scanCalls = 0;
    const scanBodies: string[] = [];
    const genBodies: string[] = [];
    let verifyClient = 0;
    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/account") return new Response("zpw_ver=645", { headers: { "content-type": "text/html" } });
        if (u.pathname.includes("verify-client")) {
          verifyClient++;
          return Response.json({ error_code: 0, data: { verified: true } });
        }
        if (u.pathname.includes("generate")) {
          genBodies.push(await req.text());
          return Response.json({ error_code: 0, data: { code: "QR_434_L1", image: "data:image/png;base64," + SAMPLE_PNG_B64, token: "tok434a" } });
        }
        if (u.pathname.includes("waiting-scan")) {
          scanCalls++;
          scanBodies.push(await req.text());
          if (scanCalls === 1) {
            return Response.json({ error_code: 0, data: { status: 4, code: "QR_434_L2", image: "data:image/png;base64," + png2, token: "tok434b" } });
          }
          return Response.json({ error_code: 0, data: { avatar: "https://av.test/s.png", display_name: "Layer2" } });
        }
        if (u.pathname.includes("waiting-confirm")) return Response.json({ error_code: -13, error_message: "declined" });
        return Response.json({ error_code: 0, data: {} });
      },
    });
    const w = spawnWorker(["--stdio", "--data-dir", dataDir, "--zalo-base-url", `http://127.0.0.1:${httpServer.port}`]);
    try {
      w.send({ id: 280, op: "zalo.startQrLogin", args: {} });
      await w.waitFor((m) => m.event === "zalo-qr-scanned");
      await w.waitFor((m) => m.event === "zalo-qr-declined");
      const codes = w.allLines().filter((m) => m.event === "zalo-qr-code");
      expect(codes.length).toBe(2);
      expect(codes[0].data.code).toBe("QR_434_L1");
      expect(codes[1].data.code).toBe("QR_434_L2");
      expect(codes[0].data.qr_raw).toBe("QR_434_L1");
      expect(codes[1].data.qr_raw).toBe("QR_434_L2");
      expect(codes[1].data.qr_path).not.toBe(codes[0].data.qr_path);
      // the declined flow cleans the spool: neither file may remain, and the first one was removed when the second was written
      expect(fs.existsSync(codes[0].data.qr_path)).toBe(false);
      expect(fs.existsSync(codes[1].data.qr_path)).toBe(false);
      expect(w.allLines().some((m) => m.event === "zalo-qr-error")).toBe(false);
      // v2.4.0 form: cliGenQR=0, continue on every step, new code used for the next poll, no verify-client
      expect(genBodies[0]).toContain("cliGenQR=0");
      expect(genBodies[0]).toContain("continue=https%3A%2F%2Fchat.zalo.me%2F");
      expect(scanBodies[0]).toContain("code=QR_434_L1");
      expect(scanBodies[1]).toContain("code=QR_434_L2");
      expect(verifyClient).toBe(0);
    } finally {
      await w.close();
      httpServer.stop(true);
    }
  }, 40000);
});
