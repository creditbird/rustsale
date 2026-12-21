/**
 * RS #499 M4: rsale-tg-worker login flows against a scripted mock Telegram DC (no real network, fake api_id/api_hash).
 *   (1) QR success                       (2) QR -> 2FA password (SRP, independent BigInt server)
 *   (3) phone + code -> 2FA              (4) phone + code, no 2FA
 *   plus: wrong code / wrong password (Vietnamese error, phase kept), FLOOD_WAIT countdown, argument + line limits,
 *   the 2FA password never reaches stdout/disk, session files are 0600, cancel removes a half-open session.
 *
 *   RUSTSALE_TG_WORKER_BIN=/path/rsale-tg-worker bun test rul-core/tg/tests/tg_worker_login.test.ts
 * (without the env var the test builds the worker with scripts/v4/build-rul-tg-worker.sh into a temp dir). Everything lives in mkdtemp dirs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { keyBlob, le32, Rd, rpcError, rpcResult, tlstr, unwrapInit, withDc, type Handler, type Req } from "./tg_mock";
import { authorization, b64url, ID, loginToken, loginUpdate, phoneHash, sentCode, srpServer } from "./tg_srp";

const API_ID = "4242";
const API_HASH = "0123456789abcdef0123456789abcdef";
const REPO = path.resolve(import.meta.dir, "../../..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tgw-login-"));
let BIN = process.env.RUSTSALE_TG_WORKER_BIN || "";

beforeAll(() => {
  if (BIN) return;
  const out = path.join(TMP, "bin");
  const r = spawnSync(path.join(REPO, "scripts/v4/build-rul-tg-worker.sh"), [out], { encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error("build-rul-tg-worker.sh failed:\n" + r.stdout + r.stderr);
  BIN = path.join(out, "rsale-tg-worker");
}, 250000);
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

type Msg = Record<string, any>;
class Worker {
  lines: Msg[] = [];
  raw = "";
  waiters: (() => void)[] = [];
  proc: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  constructor(public dir: string, env: Record<string, string>) {
    this.proc = Bun.spawn([BIN, "--data-dir", dir], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", RUSTSALE_TG_API_ID: API_ID, RUSTSALE_TG_API_HASH: API_HASH, ...env },
    });
    void this.pump();
  }
  async pump() {
    const rd = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8"); this.raw += Buffer.from(value).toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        try { this.lines.push(JSON.parse(l)); } catch { this.lines.push({ _bad: l }); }
        this.waiters.splice(0).forEach((w) => w());
      }
    }
    this.waiters.splice(0).forEach((w) => w());
  }
  write(s: string) { (this.proc.stdin as any).write(s); (this.proc.stdin as any).flush(); }
  call(op: string, args?: Msg) { const id = this.nextId++; this.write(JSON.stringify({ id, op, args }) + "\n"); return id; }
  async until<T>(f: () => T | undefined, ms = 20000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
      const v = f(); if (v !== undefined) return v;
      if (Date.now() - t0 > ms) throw new Error("timeout; lines=" + JSON.stringify(this.lines.map((l) => l.event ?? l)));
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 100); });
    }
  }
  reply(id: number, ms?: number) { return this.until(() => this.lines.find((l) => l.id === id), ms); }
  async rpc(op: string, args?: Msg) { return this.reply(this.call(op, args)); }
  event(name: string, from = 0, ms?: number) {
    return this.until(() => { const i = this.lines.findIndex((l, k) => k >= from && l.event === name); return i >= 0 ? { ev: this.lines[i], idx: i } : undefined; }, ms);
  }
  mark() { return this.lines.length; }
  async stop() { try { (this.proc.stdin as any).end(); } catch {} await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 5000))]); this.proc.kill(); }
}

const query = (r: Req) => (unwrapInit(r.body)?.query ?? r.body);
const cid = (r: Req) => query(r).readUInt32LE(0);
const mode = (p: string) => fs.statSync(p).mode & 0o777;
const edgeEnv = (port: number, key: Buffer, salt: Buffer) => ({ RUSTSALE_TG_EDGE_HOST: "127.0.0.1", RUSTSALE_TG_EDGE_PORT: String(port), RUSTSALE_TG_EDGE_KEY: keyBlob(key, salt).toString("hex") });
const newDir = () => fs.mkdtempSync(path.join(TMP, "d-"));
const allFiles = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(path.join(d, e.name)) : [path.join(d, e.name)]));

// ---- scripted DC ----
function qrHandler(o: { password?: string; uid?: bigint; twoFa?: boolean }) {
  const srp = o.twoFa ? srpServer(o.password ?? "pw", 3) : null;
  const tok = crypto.randomBytes(32);
  const st = { exports: 0, checks: 0, okProof: false, devices: new Set<string>(), tok, floodOnce: 0, floodChecks: 0 };
  const h: Handler = (r) => {
    const w = unwrapInit(r.body); if (w) st.devices.add(w.deviceModel + "/" + w.apiId);
    const id = cid(r);
    if (id === ID.exportLoginToken) {
      st.exports++;
      if (st.exports === 1) return [rpcResult(r.mid, loginToken(Math.floor(Date.now() / 1000) + 30, tok)), loginUpdate()];
      if (srp) return [rpcError(r.mid, 401, "SESSION_PASSWORD_NEEDED")];
      return [rpcResult(r.mid, Buffer.concat([le32(ID.loginTokenSuccess), authorization(o.uid ?? 777001n)]))];
    }
    if (id === ID.getPassword) return [rpcResult(r.mid, srp!.accountPassword)];
    if (id === ID.checkPassword) {
      st.checks++;
      if (st.floodChecks > 0) { st.floodChecks--; return [rpcError(r.mid, 420, "FLOOD_WAIT_2")]; }
      const rd = new Rd(query(r), 4); expect(rd.u32()).toBe(0xd27ff082);
      const sid = rd.i64(); const A = Buffer.from(rd.str()); const M1 = Buffer.from(rd.str());
      if (srp!.verify(A, M1, sid)) { st.okProof = true; return [rpcResult(r.mid, authorization(o.uid ?? 777001n))]; }
      return [rpcError(r.mid, 400, "PASSWORD_HASH_INVALID")];
    }
    return [rpcError(r.mid, 400, "UNEXPECTED")];
  };
  return { h, st };
}
function phoneHandler(o: { password?: string; flood?: number }) {
  const srp = o.password ? srpServer(o.password, 3) : null;
  const st = { sendCodes: 0, signIns: 0, checks: 0, okProof: false, phones: [] as string[], floodLeft: o.flood ?? 0 };
  const h: Handler = (r) => {
    const q = query(r); const id = q.readUInt32LE(0);
    if (id === ID.sendCode) {
      st.sendCodes++;
      if (st.floodLeft > 0) { st.floodLeft--; return [rpcError(r.mid, 420, "FLOOD_WAIT_3")]; }
      return [rpcResult(r.mid, sentCode())];
    }
    if (id === ID.signIn) {
      st.signIns++;
      const rd = new Rd(q, 4); rd.u32(); const phone = rd.str().toString(); const hash = rd.str(); const code = rd.str().toString();
      st.phones.push(phone); expect(hash.equals(phoneHash)).toBe(true);
      if (code !== "12345") return [rpcError(r.mid, 400, "PHONE_CODE_INVALID")];
      if (srp) return [rpcError(r.mid, 401, "SESSION_PASSWORD_NEEDED")];
      return [rpcResult(r.mid, authorization(555n))];
    }
    if (id === ID.getPassword) return [rpcResult(r.mid, srp!.accountPassword)];
    if (id === ID.checkPassword) {
      st.checks++;
      const rd = new Rd(q, 4); rd.u32(); const sid = rd.i64(); const A = Buffer.from(rd.str()); const M1 = Buffer.from(rd.str());
      if (srp!.verify(A, M1, sid)) { st.okProof = true; return [rpcResult(r.mid, authorization(555n))]; }
      return [rpcError(r.mid, 400, "PASSWORD_HASH_INVALID")];
    }
    return [rpcError(r.mid, 400, "UNEXPECTED")];
  };
  return { h, st };
}
function checkSessionFiles(dir: string, sessionFile: string) {
  const sd = path.join(dir, "telegram-sessions");
  const f = path.join(sd, sessionFile);
  expect(fs.existsSync(f)).toBe(true);
  expect(mode(f)).toBe(0o600);
  expect(fs.existsSync(f + ".key")).toBe(true);
  expect(mode(f + ".key")).toBe(0o600);
  expect(mode(sd)).toBe(0o700);
  expect(mode(dir)).toBe(0o700);
}
function assertNoSecret(w: Worker, dir: string, secret: string) {
  expect(w.raw.includes(secret)).toBe(false);
  for (const f of allFiles(dir)) { if (fs.statSync(f).isFile()) expect(fs.readFileSync(f).includes(Buffer.from(secret))).toBe(false); }
}

describe("rsale-tg-worker protocol basics", () => {
  test("ping / engine.info / unknown op / bad id / bad json / line limits", async () => {
    const w = new Worker(newDir(), {});
    try {
      expect((await w.rpc("ping")).ok).toBe("pong");
      expect((await w.rpc("engine.info")).ok).toEqual({ name: "rsale-tg-worker", version: "0.1.0", protocol: 1 });
      expect((await w.rpc("nope")).err.code).toBe(-104);
      w.write("not json\n"); const bad = await w.until(() => w.lines.find((l) => l.err?.code === -100 && l.id === null)); expect(bad).toBeTruthy();
      w.write(JSON.stringify({ id: "a".repeat(129), op: "ping" }) + "\n"); await w.until(() => w.lines.find((l) => l.err?.code === -107));
      w.write("\n\r\n   \n");
      const big = "x".repeat(300000);
      w.write(JSON.stringify({ id: 99, op: "ping", args: { z: big } }) + "\n");
      await w.until(() => w.lines.find((l) => l.err?.code === -106 || l.err?.code === -100) ?? w.lines.find((l) => l.id === 99));
      expect((await w.rpc("ping")).ok).toBe("pong");
      // args validation
      for (const a of [{}, { attemptId: "" }, { attemptId: "a b" }, { attemptId: "../x" }, { attemptId: "ok", extra: "1" }, { attemptId: 5 }]) {
        const r = await w.rpc("conversationNetwork.startTelegramQr", a as Msg); expect(r.err?.code).toBe(-100);
      }
      expect((await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "p1", phone: "abc" })).err).toBeTruthy();
      expect((await w.rpc("conversationNetwork.submitTelegramCode", { attemptId: "p1", code: "12345" })).err).toBeTruthy(); // no attempt in progress
      expect((await w.rpc("conversationNetwork.cancelTelegramLogin", { attemptId: "p1" })).ok).toBeNull();
    } finally { await w.stop(); }
  }, 60000);

  test("data dir rules: relative / '..' / missing / lock busy exit codes", async () => {
    const run = (args: string[]) => spawnSync(BIN, args, { input: "", encoding: "utf8", timeout: 10000 });
    expect(run([]).status).toBe(64);
    expect(run(["--data-dir", "rel/path"]).status).toBe(64);
    expect(run(["--data-dir", "/tmp/../tmp/x"]).status).toBe(78);
    expect(run(["--data-dir", path.join(TMP, "missing")]).status).toBe(78);
    expect(run(["--data-dir", "/home/x/com.rustsale.crm"]).status).toBe(78);
    const d = newDir();
    const w = new Worker(d, {});
    try {
      await w.rpc("ping");
      expect(run(["--data-dir", d]).status).toBe(75);
    } finally { await w.stop(); }
  }, 30000);
});

describe("login branch 1: QR success", () => {
  test("QR code event (tg://login url), updateLoginToken -> success, session 0600, no config leak", async () => {
    const { h, st } = qrHandler({});
    const dir = newDir();
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        const rep = await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "qr1" });
        expect(rep.ok).toEqual({ attemptId: "qr1", phase: "connecting" });
        const { ev } = await w.event("telegram-qr-code");
        expect(ev.data.attemptId).toBe("qr1");
        expect(ev.data.url).toBe("tg://login?token=" + b64url(st.tok));
        expect(ev.data.sequence).toBe(1);
        expect(ev.data.expiresInSec).toBeGreaterThan(0);
        const ok = (await w.event("telegram-login-success")).ev;
        expect(ok.data.userId).toBe(777001);
        expect(ok.data.sessionFile).toBe("tg_qr1.tgs");
        checkSessionFiles(dir, ok.data.sessionFile);
        expect([...st.devices][0]).toBe("RSale/4242");
        expect(w.raw.includes(API_HASH)).toBe(false);
        for (const f of allFiles(dir)) expect(fs.readFileSync(f).includes(Buffer.from(API_HASH))).toBe(false);
        expect((await w.rpc("ping")).ok).toBe("pong"); // worker stays up after success
      } finally { await w.stop(); }
    });
  }, 60000);
});

describe("login branch 2: QR then 2FA", () => {
  test("password-needed (hint) -> wrong password (vi error, retry allowed) -> right password -> success; password never persisted", async () => {
    const PW = "S3cret-Pa$$ w0rd/ü\"\\";
    const { h, st } = qrHandler({ twoFa: true, password: PW });
    const dir = newDir();
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "qr2" });
        const need = (await w.event("telegram-password-needed")).ev;
        expect(need.data).toMatchObject({ attemptId: "qr2", hint: "hint", hasRecovery: false });
        // wrong password -> non-fatal, same phase
        const m1 = w.mark();
        const r1 = await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "qr2", password: "wrong-password" });
        expect(r1.ok).toEqual({ attemptId: "qr2", phase: "verifying" });
        const bad = (await w.event("telegram-login-error", m1)).ev;
        expect(bad.data).toMatchObject({ attemptId: "qr2", reason: "password_invalid", fatal: false });
        expect(bad.data.error).toBe("Mật khẩu không đúng. Vui lòng thử lại.");
        // stale attempt id is refused
        expect((await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "other", password: PW })).err).toBeTruthy();
        const m2 = w.mark();
        await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "qr2", password: PW });
        const ok = (await w.event("telegram-login-success", m2)).ev;
        expect(ok.data.userId).toBe(777001);
        expect(st.okProof).toBe(true);
        expect(st.checks).toBe(2);
        checkSessionFiles(dir, ok.data.sessionFile);
        assertNoSecret(w, dir, PW); assertNoSecret(w, dir, "wrong-password");
        // RS #499: RSS <= 20 MiB (peak over the whole 2FA login) and THP disabled for the process
        const status = fs.readFileSync(`/proc/${w.proc.pid}/status`, "utf8");
        expect(Number(/VmHWM:\s+(\d+) kB/.exec(status)![1])).toBeLessThan(20 * 1024);
        expect(/THP_enabled:\s+0/.test(status)).toBe(true);
      } finally { await w.stop(); }
    });
  }, 90000);

  test("FLOOD_WAIT on the password step: countdown event, early re-submit rejected with the remaining seconds", async () => {
    const { h, st } = qrHandler({ twoFa: true, password: "pw" });
    st.floodChecks = 1;
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(newDir(), edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "qr3" });
        await w.event("telegram-password-needed");
        const m = w.mark();
        await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "qr3", password: "pw" });
        const fl = (await w.event("telegram-flood-wait", m)).ev;
        expect(fl.data).toMatchObject({ attemptId: "qr3", seconds: 2, scope: "password", fatal: false });
        expect(fl.data.until).toBeGreaterThan(Math.floor(Date.now() / 1000) - 1);
        const early = await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "qr3", password: "pw" });
        expect(early.err).toContain("chờ");
        await new Promise((r) => setTimeout(r, 2300));
        const m2 = w.mark();
        await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "qr3", password: "pw" });
        await w.event("telegram-login-success", m2);
      } finally { await w.stop(); }
    });
  }, 90000);
});

describe("login branch 3: phone + code then 2FA", () => {
  test("code-sent -> wrong code (non-fatal) -> code -> password-needed -> password -> success", async () => {
    const PW = "hunter2-ZZ";
    const { h, st } = phoneHandler({ password: PW });
    const dir = newDir();
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        const rep = await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "ph1", phone: "+84 901-234-567" });
        expect(rep.ok).toEqual({ attemptId: "ph1", phase: "connecting" });
        const sent = (await w.event("telegram-code-sent")).ev;
        expect(sent.data).toMatchObject({ attemptId: "ph1", phone: "+84901234567" });
        const m1 = w.mark();
        await w.rpc("conversationNetwork.submitTelegramCode", { attemptId: "ph1", code: "99999" });
        const bad = (await w.event("telegram-login-error", m1)).ev;
        expect(bad.data).toMatchObject({ reason: "code_invalid", fatal: false });
        expect(bad.data.error).toContain("Mã xác nhận");
        expect((await w.rpc("conversationNetwork.submitTelegramCode", { attemptId: "ph1", code: "12a45" })).err).toBeTruthy();
        const m2 = w.mark();
        await w.rpc("conversationNetwork.submitTelegramCode", { attemptId: "ph1", code: "12345" });
        const need = (await w.event("telegram-password-needed", m2)).ev;
        expect(need.data).toMatchObject({ attemptId: "ph1", hint: "hint" });
        const m3 = w.mark();
        await w.rpc("conversationNetwork.submitTelegramPassword", { attemptId: "ph1", password: PW });
        const ok = (await w.event("telegram-login-success", m3)).ev;
        expect(ok.data).toMatchObject({ attemptId: "ph1", userId: 555, sessionFile: "tg_ph1.tgs" });
        expect(st.phones.every((p) => p === "+84901234567")).toBe(true);
        expect(st.okProof).toBe(true);
        checkSessionFiles(dir, ok.data.sessionFile);
        assertNoSecret(w, dir, PW);
      } finally { await w.stop(); }
    });
  }, 90000);

  test("phone + code without 2FA -> success; sendCode FLOOD_WAIT -> flood event", async () => {
    const { h, st } = phoneHandler({});
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(newDir(), edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "ph2", phone: "+84901234567" });
        await w.event("telegram-code-sent");
        const m = w.mark();
        await w.rpc("conversationNetwork.submitTelegramCode", { attemptId: "ph2", code: "12345" });
        const ok = (await w.event("telegram-login-success", m)).ev;
        expect(ok.data.userId).toBe(555);
        expect(st.signIns).toBe(1);
      } finally { await w.stop(); }
    });
    const f = phoneHandler({ flood: 1 });
    await withDc(f.h, async (port, key, salt) => {
      const w = new Worker(newDir(), edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "ph3", phone: "+84901234567" });
        const fl = (await w.event("telegram-flood-wait")).ev;
        expect(fl.data).toMatchObject({ attemptId: "ph3", seconds: 3, scope: "start" });
      } finally { await w.stop(); }
    });
  }, 90000);

  test("cancel and stdin EOF remove a half-open (never authorised) session", async () => {
    const { h } = phoneHandler({});
    const dir = newDir();
    await withDc(h, async (port, key, salt) => {
      const w = new Worker(dir, edgeEnv(port, key, salt));
      try {
        await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "ph4", phone: "+84901234567" });
        await w.event("telegram-code-sent");
        expect(fs.readdirSync(path.join(dir, "telegram-sessions")).length).toBeGreaterThan(0);
        expect((await w.rpc("conversationNetwork.cancelTelegramLogin", { attemptId: "ph4" })).ok).toBeNull();
        expect(fs.readdirSync(path.join(dir, "telegram-sessions"))).toEqual([]);
        await w.rpc("conversationNetwork.startTelegramPhone", { attemptId: "ph5", phone: "+84901234567" });
        await w.event("telegram-code-sent", 0);
      } finally { await w.stop(); }
      expect(fs.readdirSync(path.join(dir, "telegram-sessions")).filter((x) => x.startsWith("tg_ph5"))).toEqual([]);
    });
  }, 60000);
});

describe("config", () => {
  test("missing api_id/api_hash -> api_config error, no network, nothing written", async () => {
    const dir = newDir();
    const w = new Worker(dir, { RUSTSALE_TG_API_ID: "", RUSTSALE_TG_API_HASH: "" });
    try {
      await w.rpc("conversationNetwork.startTelegramQr", { attemptId: "c1" });
      const e = (await w.event("telegram-login-error")).ev;
      expect(e.data).toMatchObject({ reason: "api_config", fatal: true });
      expect(fs.readdirSync(path.join(dir, "telegram-sessions"))).toEqual([]);
    } finally { await w.stop(); }
  }, 30000);
});
