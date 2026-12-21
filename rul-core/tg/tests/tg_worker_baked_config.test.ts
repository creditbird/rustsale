/**
 * Compile-time Telegram API baking & runtime precedence tests for `rsale-tg-worker`.
 * Uses fake test credentials and a local scripted mock Telegram DC (no real network, never real secrets).
 *
 * Verifies:
 *   1. Baked build (`RSALE_TG_API_ID` + `RSALE_TG_API_HASH`, uppercase hex normalized to lowercase):
 *      - temporary `tg_baked.rul` and `rsale-tg-worker.rl` are cleaned up after build
 *      - works with NO runtime env and NO `<dataDir>/telegram-api.json` on both `startTelegramQr` and
 *        cold-boot `sup_boot` (auto-connect from DB + saved `.tgs` session without login op)
 *      - mock DC verifies exact baked `api_id` and `api_hash` on the wire
 *   2. Runtime precedence: `RSALE_TG_API_*` env > legacy `RUSTSALE_TG_API_*` env > `telegram-api.json` > baked
 *   3. Unbaked build (empty build env): fails with `reason: "api_config"` on login and stays disconnected on `sup_boot`
 *   4. Fail-closed build validation: partial, non-numeric, zero, negative, 32-bit overflow, whitespace/control,
 *      bad hash length/non-hex all exit != 0 and never echo the input values to stdout/stderr.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { keyBlob, le32, Rd, rpcError, rpcResult, unwrapInit, withDc, type Handler, type Req } from "./tg_mock";
import { authorization, ID, loginToken, loginUpdate } from "./tg_srp";

const REPO = path.resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = path.join(REPO, "scripts/v4/build-rul-tg-worker.sh");
const SCHEMA_SQL = fs.readFileSync(path.join(REPO, "rul-core/db/legacy_schema.sql"), "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-baked-"));

const BAKED_ID = 123456;
const BAKED_HASH_INPUT = "0123456789ABCDEF0123456789abcdef";
const BAKED_HASH_LOWER = BAKED_HASH_INPUT.toLowerCase();

const FILE_ID = 234567;
const FILE_HASH = "fedcba9876543210fedcba9876543210";

const ENV_ID = 345678;
const ENV_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const LEGACY_ENV_ID = 456789;
const LEGACY_ENV_HASH = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

let BAKED_BIN = "";
let UNBAKED_BIN = "";

function cleanBuildEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "RSALE_TG_API_ID" || k === "RSALE_TG_API_HASH" || k === "RUSTSALE_TG_API_ID" || k === "RUSTSALE_TG_API_HASH") continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function buildWorker(outDir: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(BUILD_SCRIPT, [outDir], {
    encoding: "utf8",
    timeout: 240000,
    env: cleanBuildEnv(extraEnv),
  });
}

beforeAll(() => {
  const bakedDir = path.join(TMP, "bin-baked");
  const r1 = buildWorker(bakedDir, { RSALE_TG_API_ID: String(BAKED_ID), RSALE_TG_API_HASH: BAKED_HASH_INPUT });
  if (r1.status !== 0) throw new Error("baked build failed:\n" + r1.stdout + r1.stderr);
  BAKED_BIN = path.join(bakedDir, "rsale-tg-worker");
  expect(fs.existsSync(BAKED_BIN)).toBe(true);
  // Temp pure-Rul module and linked .rl must be cleaned up by trap EXIT
  expect(fs.existsSync(path.join(bakedDir, "tg_baked.rul"))).toBe(false);
  expect(fs.existsSync(path.join(bakedDir, "rsale-tg-worker.rl"))).toBe(false);

  const unbakedDir = path.join(TMP, "bin-unbaked");
  const r2 = buildWorker(unbakedDir);
  if (r2.status !== 0) throw new Error("unbaked build failed:\n" + r2.stdout + r2.stderr);
  UNBAKED_BIN = path.join(unbakedDir, "rsale-tg-worker");
  expect(fs.existsSync(UNBAKED_BIN)).toBe(true);
  expect(fs.existsSync(path.join(unbakedDir, "tg_baked.rul"))).toBe(false);
}, 250000);

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

type Msg = Record<string, any>;
class Worker {
  lines: Msg[] = [];
  raw = "";
  waiters: (() => void)[] = [];
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  constructor(public bin: string, public dir: string, env: Record<string, string> = {}) {
    this.proc = Bun.spawn([bin, "--data-dir", dir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    void this.pump();
  }
  async pump() {
    const rd = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      const chunk = Buffer.from(value).toString("utf8");
      buf += chunk;
      this.raw += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          this.lines.push(JSON.parse(l));
        } catch {
          this.lines.push({ _bad: l });
        }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  write(s: string) {
    (this.proc.stdin as any).write(s);
    (this.proc.stdin as any).flush();
  }
  call(op: string, args?: Msg) {
    const id = this.nextId++;
    this.write(JSON.stringify({ id, op, args }) + "\n");
    return id;
  }
  async until<T>(f: () => T | undefined | Promise<T | undefined>, ms = 20000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error("timeout; lines=" + JSON.stringify(this.lines.slice(-15)));
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(res, 50);
      });
    }
  }
  reply(id: number, ms?: number) {
    return this.until(() => this.lines.find((l) => l.id === id), ms);
  }
  async rpc(op: string, args?: Msg) {
    return this.reply(this.call(op, args));
  }
  event(name: string, from = 0, ms?: number) {
    return this.until(() => {
      const i = this.lines.findIndex((l, k) => k >= from && l.event === name);
      return i >= 0 ? { ev: this.lines[i], idx: i } : undefined;
    }, ms);
  }
  async stop() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 5000))]);
    this.proc.kill();
  }
}

const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({
  RUSTSALE_TG_EDGE_HOST: "127.0.0.1",
  RUSTSALE_TG_EDGE_PORT: String(port),
  RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex"),
});
const newDir = (pfx: string) => fs.mkdtempSync(path.join(TMP, pfx));

const vec = (items: Buffer[]) => Buffer.concat([le32(0x1cb5c415), le32(items.length), ...items]);
const tlDialogsEmpty = () => Buffer.concat([le32(0x15ba6c40), vec([]), vec([]), vec([]), vec([])]);
const tlState = (pts: number, seq = 1) => Buffer.concat([le32(0xa56c2a3e), le32(pts), le32(0), le32(1_800_000_100), le32(seq), le32(0)]);
const M_GET_DIALOGS = 0xa0f4cb4f;
const M_GET_STATE = 0xedd4882a;

function createLegacyDb(dir: string) {
  const db = new Database(path.join(dir, "rustsale.db"));
  for (const stmt of SCHEMA_SQL.split("-- @@")) {
    const s = stmt.trim();
    if (s) db.exec(s);
  }
  db.close();
}

function captureQrHandler(uid = 777001n) {
  const tok = crypto.randomBytes(32);
  const seen = {
    initApiIds: [] as number[],
    exportApiIds: [] as number[],
    exportApiHashes: [] as string[],
    getDialogsCount: 0,
  };
  let exports = 0;
  const h: Handler = (r: Req) => {
    const w = unwrapInit(r.body);
    if (w) seen.initApiIds.push(w.apiId);
    const q = w?.query ?? r.body;
    const id = q.readUInt32LE(0);
    if (id === ID.exportLoginToken) {
      const rd = new Rd(q, 4);
      seen.exportApiIds.push(rd.u32());
      seen.exportApiHashes.push(rd.str().toString("utf8"));
      exports++;
      if (exports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
      return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(uid)]))];
    }
    if (id === M_GET_DIALOGS) {
      seen.getDialogsCount++;
      return [rpcResult(r.mid, tlDialogsEmpty())];
    }
    if (id === M_GET_STATE) {
      return [rpcResult(r.mid, tlState(1, 1))];
    }
    return [rpcError(r.mid, 400, "UNEXPECTED")];
  };
  return { h, seen };
}

describe("baked Telegram API config", () => {
  test("baked binary works with NO env and NO telegram-api.json for both QR login and cold-boot sup_boot", async () => {
    const dir = newDir("baked-");
    createLegacyDb(dir);

    // 1) QR login without env or telegram-api.json -> uses baked api_id & lowercase api_hash
    const dc1 = captureQrHandler(777101n);
    await withDc(dc1.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, edgeEnv(port, key, salt));
      try {
        const rep = await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "baked1" });
        expect(rep.ok).toEqual({ attemptId: "baked1", phase: "connecting" });
        const ok = (await w.event("telegram-login-success")).ev;
        expect(ok.data.userId).toBe(777101);
        expect(ok.data.accountId).toBeGreaterThan(0);
        expect(dc1.seen.initApiIds).toContain(BAKED_ID);
        expect(dc1.seen.exportApiIds[0]).toBe(BAKED_ID);
        expect(dc1.seen.exportApiHashes[0]).toBe(BAKED_HASH_LOWER);
        // Never leaks baked hash on stdout
        expect(w.raw.includes(BAKED_HASH_LOWER)).toBe(false);
        expect(w.raw.includes(BAKED_HASH_INPUT)).toBe(false);
      } finally {
        await w.stop();
      }
    });

    // 2) Cold-boot sup_boot on a fresh worker process (NO login op, NO env, NO telegram-api.json)
    const dc2 = captureQrHandler(777101n);
    await withDc(dc2.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, edgeEnv(port, key, salt));
      try {
        await w.until(async () => {
          const st = await w.rpc("telegram.status");
          return st.ok?.connected === true ? st : undefined;
        }, 15000);
        const st = await w.rpc("telegram.status");
        expect(st.ok).toMatchObject({ connected: true, userId: 777101 });
        expect(dc2.seen.initApiIds).toContain(BAKED_ID);
        expect(dc2.seen.getDialogsCount).toBeGreaterThan(0);
      } finally {
        await w.stop();
      }
    });

    // 3) Same DB + session with UNBAKED binary and no env/file must NOT connect on sup_boot
    const dc3 = captureQrHandler(777101n);
    await withDc(dc3.h, async (port, key, salt) => {
      const w = new Worker(UNBAKED_BIN, dir, edgeEnv(port, key, salt));
      try {
        await new Promise((r) => setTimeout(r, 400));
        const st = await w.rpc("telegram.status");
        expect(st.ok?.connected).toBe(false);
        expect(dc3.seen.initApiIds).toEqual([]);
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("precedence: RSALE_TG_API_* env > RUSTSALE_TG_API_* env > telegram-api.json > baked", async () => {
    const dir = newDir("prec-");
    fs.writeFileSync(path.join(dir, "telegram-api.json"), JSON.stringify({ api_id: FILE_ID, api_hash: FILE_HASH }), { mode: 0o600 });

    // A) telegram-api.json overrides baked
    const dcFile = captureQrHandler(777201n);
    await withDc(dcFile.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "p-file" });
        await w.event("telegram-login-success");
        expect(dcFile.seen.initApiIds).toContain(FILE_ID);
        expect(dcFile.seen.exportApiIds[0]).toBe(FILE_ID);
        expect(dcFile.seen.exportApiHashes[0]).toBe(FILE_HASH);
      } finally {
        await w.stop();
      }
    });

    // B) RSALE_TG_API_* env overrides telegram-api.json and baked
    const dcEnv = captureQrHandler(777202n);
    await withDc(dcEnv.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, {
        ...edgeEnv(port, key, salt),
        RSALE_TG_API_ID: String(ENV_ID),
        RSALE_TG_API_HASH: ENV_HASH,
      });
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "p-env" });
        await w.event("telegram-login-success");
        expect(dcEnv.seen.initApiIds).toContain(ENV_ID);
        expect(dcEnv.seen.exportApiIds[0]).toBe(ENV_ID);
        expect(dcEnv.seen.exportApiHashes[0]).toBe(ENV_HASH);
      } finally {
        await w.stop();
      }
    });

    // C) Legacy RUSTSALE_TG_API_* overrides file & baked when RSALE_TG_API_* is unset
    const dcLegacy = captureQrHandler(777203n);
    await withDc(dcLegacy.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, {
        ...edgeEnv(port, key, salt),
        RUSTSALE_TG_API_ID: String(LEGACY_ENV_ID),
        RUSTSALE_TG_API_HASH: LEGACY_ENV_HASH,
      });
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "p-legacy" });
        await w.event("telegram-login-success");
        expect(dcLegacy.seen.initApiIds).toContain(LEGACY_ENV_ID);
        expect(dcLegacy.seen.exportApiIds[0]).toBe(LEGACY_ENV_ID);
        expect(dcLegacy.seen.exportApiHashes[0]).toBe(LEGACY_ENV_HASH);
      } finally {
        await w.stop();
      }
    });

    // D) RSALE_TG_API_* takes priority over RUSTSALE_TG_API_* when both are set
    const dcBoth = captureQrHandler(777204n);
    await withDc(dcBoth.h, async (port, key, salt) => {
      const w = new Worker(BAKED_BIN, dir, {
        ...edgeEnv(port, key, salt),
        RSALE_TG_API_ID: String(ENV_ID),
        RSALE_TG_API_HASH: ENV_HASH,
        RUSTSALE_TG_API_ID: String(LEGACY_ENV_ID),
        RUSTSALE_TG_API_HASH: LEGACY_ENV_HASH,
      });
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "p-both" });
        await w.event("telegram-login-success");
        expect(dcBoth.seen.exportApiIds[0]).toBe(ENV_ID);
        expect(dcBoth.seen.exportApiHashes[0]).toBe(ENV_HASH);
      } finally {
        await w.stop();
      }
    });
  }, 60000);

  test("unbaked binary returns api_config error when env and telegram-api.json are absent", async () => {
    const dir = newDir("unbaked-");
    const w = new Worker(UNBAKED_BIN, dir);
    try {
      await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "ub1" });
      const e = (await w.event("telegram-login-error")).ev;
      expect(e.data).toMatchObject({ attemptId: "ub1", reason: "api_config", fatal: true });
      expect(fs.readdirSync(path.join(dir, "telegram-sessions"))).toEqual([]);
    } finally {
      await w.stop();
    }
  }, 30000);

  test("malformed runtime override fails closed instead of silently using baked config", async () => {
    const dir = newDir("bad-ovr-");
    const w = new Worker(BAKED_BIN, dir, { RSALE_TG_API_ID: "99999", RSALE_TG_API_HASH: "not-hex" });
    try {
      await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "bo1" });
      const e = (await w.event("telegram-login-error")).ev;
      expect(e.data).toMatchObject({ attemptId: "bo1", reason: "api_config", fatal: true });
    } finally {
      await w.stop();
    }
  }, 30000);

  test("build accepts max signed 32-bit api_id (2147483647)", () => {
    const out = path.join(TMP, "bin-max32");
    const r = buildWorker(out, { RSALE_TG_API_ID: "2147483647", RSALE_TG_API_HASH: BAKED_HASH_LOWER });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(out, "rsale-tg-worker"))).toBe(true);
    expect(fs.existsSync(path.join(out, "tg_baked.rul"))).toBe(false);
  }, 60000);
});

describe("build-rul-tg-worker.sh fail-closed validation", () => {
  const cases: { name: string; env: Record<string, string>; secrets: string[] }[] = [
    {
      name: "only RSALE_TG_API_ID set",
      env: { RSALE_TG_API_ID: "9876543" },
      secrets: ["9876543"],
    },
    {
      name: "only RSALE_TG_API_HASH set",
      env: { RSALE_TG_API_HASH: "deadbeef0123456789abcdef01234567" },
      secrets: ["deadbeef0123456789abcdef01234567"],
    },
    {
      name: "api_id non-numeric",
      env: { RSALE_TG_API_ID: "not_a_number_99", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["not_a_number_99", BAKED_HASH_LOWER],
    },
    {
      name: "api_id zero",
      env: { RSALE_TG_API_ID: "0", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: [BAKED_HASH_LOWER],
    },
    {
      name: "api_id negative",
      env: { RSALE_TG_API_ID: "-424242", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["-424242", BAKED_HASH_LOWER],
    },
    {
      name: "api_id exceeds signed 32-bit max",
      env: { RSALE_TG_API_ID: "2147483648", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["2147483648", BAKED_HASH_LOWER],
    },
    {
      name: "api_id huge overflow string",
      env: { RSALE_TG_API_ID: "99999999999999999999", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["99999999999999999999", BAKED_HASH_LOWER],
    },
    {
      name: "api_id with leading space",
      env: { RSALE_TG_API_ID: " 123456", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["123456", BAKED_HASH_LOWER],
    },
    {
      name: "api_id with trailing newline",
      env: { RSALE_TG_API_ID: "123456\n", RSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["123456", BAKED_HASH_LOWER],
    },
    {
      name: "api_hash too short (31 chars)",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "0123456789abcdef0123456789abcde" },
      secrets: ["123456", "0123456789abcdef0123456789abcde"],
    },
    {
      name: "api_hash too long (33 chars)",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "0123456789abcdef0123456789abcdef0" },
      secrets: ["123456", "0123456789abcdef0123456789abcdef0"],
    },
    {
      name: "api_hash non-hex char",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "g123456789abcdef0123456789abcdef" },
      secrets: ["123456", "g123456789abcdef0123456789abcdef"],
    },
    {
      name: "api_hash with newline",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "0123456789abcdef0123456789abcde\n" },
      secrets: ["123456", "0123456789abcdef0123456789abcde"],
    },
    {
      name: "api_hash with space",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "0123456789abcdef0123456789abcde " },
      secrets: ["123456", "0123456789abcdef0123456789abcde"],
    },
    {
      name: "api_hash with quotes",
      env: { RSALE_TG_API_ID: "123456", RSALE_TG_API_HASH: "\"123456789abcdef0123456789abcde\"" },
      secrets: ["123456", "123456789abcdef0123456789abcde"],
    },
    {
      name: "partial RSALE_TG_API_ID does not silently mix with RUSTSALE_TG_API_HASH",
      env: { RSALE_TG_API_ID: "654321", RUSTSALE_TG_API_HASH: BAKED_HASH_LOWER },
      secrets: ["654321", BAKED_HASH_LOWER],
    },
  ];

  for (const c of cases) {
    test(`rejects ${c.name} without echoing input`, () => {
      const out = path.join(TMP, "bad-" + crypto.randomBytes(4).toString("hex"));
      const r = buildWorker(out, c.env);
      expect(r.status).not.toBe(0);
      const combined = (r.stdout ?? "") + "\n" + (r.stderr ?? "");
      for (const secret of c.secrets) {
        expect(combined.includes(secret)).toBe(false);
      }
      expect(fs.existsSync(path.join(out, "rsale-tg-worker"))).toBe(false);
      expect(fs.existsSync(path.join(out, "tg_baked.rul"))).toBe(false);
    });
  }
});
