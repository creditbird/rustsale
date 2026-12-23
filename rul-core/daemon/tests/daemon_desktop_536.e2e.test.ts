import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { DesktopDaemonClient, type DaemonChannelStatePayload } from "../../../app/daemon/client";
import type { ChildExit, ChildLike } from "../../../app/worker/client";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_DAEMON = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const BUILD_ZALO = join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh");
const BUILD_WORKER = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");
const BUILD_WA = join(REPO_ROOT, "scripts/v4/build-rul-wa-worker.sh");
const BUILD_TG = join(REPO_ROOT, "scripts/v4/build-rul-tg-worker.sh");
const BUILD_MCP = join(REPO_ROOT, "scripts/v4/build-rul-mcp.sh");

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function listChildPids(parentPid: number): Array<{ pid: number; comm: string; cmdline: string; state: string }> {
  const out: Array<{ pid: number; comm: string; cmdline: string; state: string }> = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) continue;
      const comm = stat.slice(stat.indexOf("(") + 1, rparen);
      const rest = stat.slice(rparen + 2).split(" ");
      const state = rest[0] || "";
      const ppid = Number(rest[1]);
      if (ppid === parentPid) {
        let cmdline = comm;
        try {
          cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").trim() || comm;
        } catch {
          // ignore
        }
        out.push({ pid: Number(entry), comm, cmdline, state });
      }
    } catch {
      // process exited while scanning
    }
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class NdjsonProc {
  proc: ReturnType<typeof Bun.spawn>;
  lines: any[] = [];
  rawLines: string[] = [];
  private waiters: Array<(line: any) => void> = [];
  stderrPath: string;
  private closed = false;

  constructor(
    cmd: string[],
    opts: { env?: Record<string, string>; stderrPath: string },
  ) {
    this.stderrPath = opts.stderrPath;
    this.proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(opts.stderrPath),
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    this.pumpStdout();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const raw = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (raw.trim().length > 0) {
            this.rawLines.push(raw);
            let parsed: any = { _raw: raw };
            try {
              parsed = JSON.parse(raw);
            } catch {
              // keep raw
            }
            this.lines.push(parsed);
            const ws = this.waiters.splice(0, this.waiters.length);
            for (const w of ws) w(parsed);
          }
          idx = buf.indexOf("\n");
        }
      }
    } catch {
      // stream closed
    }
  }

  send(obj: unknown) {
    const stdin = this.proc.stdin as any;
    stdin.write(JSON.stringify(obj) + "\n");
    stdin.flush?.();
  }

  closeStdin() {
    if (this.closed) return;
    this.closed = true;
    (this.proc.stdin as any).end();
  }

  async waitFor(pred: (msg: any) => boolean, timeoutMs = 8000): Promise<any> {
    for (const m of this.lines) {
      if (pred(m)) return m;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      const hit = await new Promise<any>((resolveWait) => {
        const timer = setTimeout(() => resolveWait(null), Math.min(rem, 200));
        this.waiters.push((m) => {
          clearTimeout(timer);
          resolveWait(m);
        });
      });
      if (hit && pred(hit)) return hit;
      for (const m of this.lines) {
        if (pred(m)) return m;
      }
    }
    const stderr = existsSync(this.stderrPath) ? readFileSync(this.stderrPath, "utf8") : "";
    throw new Error(
      `waitFor timed out after ${timeoutMs}ms.\nCaptured stdout lines (${this.lines.length}): ${JSON.stringify(this.lines.slice(-8))}\nstderr:\n${stderr}`,
    );
  }

  async rpc(req: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    const id = req.id;
    this.send(req);
    return this.waitFor((m) => m && Object.prototype.hasOwnProperty.call(m, "id") && m.id === id, timeoutMs);
  }

  stderrText(): string {
    return existsSync(this.stderrPath) ? readFileSync(this.stderrPath, "utf8") : "";
  }

  async stop() {
    try {
      this.closeStdin();
      await Promise.race([this.proc.exited, Bun.sleep(2500)]);
      if (this.proc.exitCode === null) {
        this.proc.kill("SIGTERM");
        await Promise.race([this.proc.exited, Bun.sleep(1500)]);
      }
      if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function waitForListeningPort(stderrPath: string, timeoutMs = 8000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(stderrPath)) {
      const txt = readFileSync(stderrPath, "utf8");
      const m = txt.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) return Number(m[1]);
    }
    await Bun.sleep(40);
  }
  const txt = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
  throw new Error(`daemon did not bind HTTP port within ${timeoutMs}ms. stderr:\n${txt}`);
}

function seedConversationsDb(dbPath: string): { waConvId: number; zaloConvId: number } {
  const db = new Database(dbPath);
  const nowIso = new Date().toISOString();
  db.run(
    `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
     VALUES ('whatsapp', 'wa-acc-536', 'WA Test 536', 1, 'disconnected', ?, ?)`,
    [nowIso, nowIso],
  );
  const waAccId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

  db.run(
    `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
     VALUES ('zalo', 'zalo-acc-536', 'Zalo Test 536', 1, 'disconnected', ?, ?)`,
    [nowIso, nowIso],
  );
  const zaloAccId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

  db.run(
    `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
     VALUES (?, '84901234567@s.whatsapp.net', 'direct', 'Khach WA 536', 'active', ?, ?, ?)`,
    [waAccId, nowIso, nowIso, nowIso],
  );
  const waConvId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

  db.run(
    `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
     VALUES (?, '1234567890', 'direct', 'Khach Zalo 536', 'active', ?, ?, ?)`,
    [zaloAccId, nowIso, nowIso, nowIso],
  );
  const zaloConvId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);

  db.run(
    `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
     VALUES ('whatsapp', ?, 'whatsapp_jid', '84901234567@s.whatsapp.net', 'Khach WA 536', ?, ?)`,
    [waAccId, nowIso, nowIso],
  );
  const waIdentId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
  db.run(
    `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
     VALUES (?, ?, 'member', ?)`,
    [waConvId, waIdentId, nowIso],
  );

  db.run(
    `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
     VALUES ('zalo', ?, 'zalo_uid', '1234567890', 'Khach Zalo 536', ?, ?)`,
    [zaloAccId, nowIso, nowIso],
  );
  const zaloIdentId = Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
  db.run(
    `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
     VALUES (?, ?, 'member', ?)`,
    [zaloConvId, zaloIdentId, nowIso],
  );

  db.run(
    `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
     VALUES (?, ?, 'inbound', 'text', 'Xin chao WA', ?, ?, 'received')`,
    [waConvId, waIdentId, nowIso, nowIso],
  );
  db.run(
    `INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
     VALUES (?, ?, 'inbound', 'text', 'Xin chao Zalo', ?, ?, 'received')`,
    [zaloConvId, zaloIdentId, nowIso, nowIso],
  );
  db.close();
  return { waConvId, zaloConvId };
}

describe("RS #536: Unified Single-Owner rsale-daemon + zalo-worker.lock + clients sync", () => {
  let rootTmp = "";
  let binDir = "";
  let daemonBin = "";
  let zaloBin = "";
  let workerBin = "";
  let waBin = "";
  let tgBin = "";
  let mcpBin = "";

  beforeAll(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "rs536-e2e-"));
    binDir = join(rootTmp, "bin");
    mkdirSync(binDir, { recursive: true });

    const ensureBin = (envVar: string, name: string, script: string): string => {
      const fromEnv = process.env[envVar];
      if (fromEnv && existsSync(fromEnv)) return fromEnv;
      const r = Bun.spawnSync(["bash", script, binDir], { cwd: REPO_ROOT });
      if (r.exitCode !== 0) {
        throw new Error(`failed to build ${name}: ${r.stderr.toString()}`);
      }
      return join(binDir, name);
    };

    daemonBin = ensureBin("RUSTSALE_DAEMON_BIN", "rsale-daemon", BUILD_DAEMON);
    zaloBin = ensureBin("RUSTSALE_ZALO_WORKER_BIN", "rsale-zalo-worker", BUILD_ZALO);
    workerBin = ensureBin("RUSTSALE_WORKER_BIN", "rsale-rul-worker", BUILD_WORKER);
    waBin = ensureBin("RUSTSALE_WA_WORKER_BIN", "rsale-wa-worker", BUILD_WA);
    tgBin = ensureBin("RUSTSALE_TG_WORKER_BIN", "rsale-tg-worker", BUILD_TG);
    mcpBin = ensureBin("RUSTSALE_MCP_BIN", "rsale-mcp", BUILD_MCP);
  });

  afterAll(() => {
    if (rootTmp && existsSync(rootTmp)) {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  test("1. zalo-worker.lock: instance 2 exits 75 with clear stderr, lock mode 0600, --version/--help unaffected", async () => {
    const dir = join(rootTmp, "t1-zalo-lock");
    mkdirSync(dir, { recursive: true });

    const first = new NdjsonProc([zaloBin, "--stdio", "--data-dir", dir], {
      stderrPath: join(rootTmp, "t1-zalo-1.err"),
    });
    try {
      const pong = await first.rpc({ id: 1, op: "ping" });
      expect(pong.ok).toBe("pong");

      const lockPath = join(dir, "zalo-worker.lock");
      expect(existsSync(lockPath)).toBe(true);
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);

      // --version and --help must NOT be blocked by the lock
      const ver = Bun.spawnSync([zaloBin, "--version"]);
      expect(ver.exitCode).toBe(0);
      expect(ver.stdout.toString()).toContain("rsale-zalo-worker");
      const help = Bun.spawnSync([zaloBin, "--help"]);
      expect(help.exitCode).toBe(0);

      // Second instance on same data-dir MUST exit 75
      const second = Bun.spawnSync([zaloBin, "--stdio", "--data-dir", dir]);
      expect(second.exitCode).toBe(75);
      expect(second.stderr.toString()).toContain("zalo-worker.lock");
    } finally {
      await first.stop();
    }
  });

  test("2. --desktop --port 0: dual-plane Desktop NDJSON + HTTP + rsale-mcp (WA+Zalo), 1 worker PID each, live conversation-invalidated, missing TG -105 ENOENT, EADDRINUSE fallback", async () => {
    const dir = join(rootTmp, "t2-desktop");
    mkdirSync(dir, { recursive: true });
    const adminToken = "tok-rs536-admin-secret";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([{ name: "e2e-admin", sha256: sha256Hex(adminToken), scopes: ["admin"] }]),
      { mode: 0o600 },
    );

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
        "--zalo-worker-bin",
        zaloBin,
        "--tg-worker-bin",
        join(rootTmp, "nonexistent-rsale-tg-worker"),
      ],
      { stderrPath: join(rootTmp, "t2-daemon.err") },
    );

    try {
      // Initial daemon-channel-state pushed immediately on boot (clean DB -> WA stays lazy/stopped per #392/#394)
      const initEv = await d.waitFor((m) => m.event === "daemon-channel-state");
      expect(initEv.data.httpListening).toBe(true);
      expect(initEv.data.httpPort).toBeGreaterThan(0);
      expect(initEv.data.wa).toBe("stopped");
      expect(initEv.data.zalo).toBe("running");
      expect(initEv.data.tg).toBe("stopped");

      const port: number = initEv.data.httpPort;
      const baseUrl = `http://127.0.0.1:${port}`;

      // Supervisor ping preserves string id
      const supPing = await d.rpc({ id: "sup-1", op: "ping" });
      expect(supPing).toEqual({ id: "sup-1", ok: "pong" });

      // daemon.info reports primary mode, bound httpPort, pid, and all channels (WA lazy/stopped on clean DB)
      const info = await d.rpc({ id: 42, target: "daemon", op: "daemon.info" });
      expect(info.id).toBe(42);
      expect(info.ok.mode).toBe("primary");
      expect(info.ok.httpPort).toBe(port);
      expect(info.ok.httpListening).toBe(true);
      expect(info.ok.pid).toBe(d.proc.pid);
      expect(info.ok.channels).toEqual({
        worker: "running",
        wa: "stopped",
        zalo: "running",
        tg: "stopped",
      });
      expect(listChildPids(d.proc.pid).filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(0);

      // Desktop RPC to wa lazy-spawns rsale-wa-worker & preserves raw ids (string & numeric)
      const waInfo = await d.rpc({ id: "wa-info-1", target: "wa", op: "engine.info", args: {} });
      expect(waInfo.id).toBe("wa-info-1");
      expect(waInfo.ok).toBeTruthy();
      const waUpEv = await d.waitFor((m) => m.event === "daemon-channel-state" && m.data.wa === "running");
      expect(waUpEv.data.wa).toBe("running");

      const zaloInfo = await d.rpc({ id: 77, target: "zalo", op: "zalo.info", args: {} });
      expect(zaloInfo.id).toBe(77);
      expect(zaloInfo.ok).toBeTruthy();

      // Missing rsale-tg-worker returns -105 with ENOENT / is missing for UI TELEGRAM_WORKER_MISSING_VI mapping
      const tgErr = await d.rpc({ id: "tg-1", target: "tg", op: "telegram.status", args: {} });
      expect(tgErr.id).toBe("tg-1");
      expect(tgErr.err.code).toBe(-105);
      expect(tgErr.err.message).toContain("is missing");
      expect(tgErr.err.message).toContain("ENOENT");

      // stopChannel / startChannel lifecycle for zalo + live daemon-channel-state push
      const stopRes = await d.rpc({
        id: "ctl-1",
        target: "daemon",
        op: "daemon.stopChannel",
        args: { channel: "zalo" },
      });
      expect(stopRes).toEqual({ id: "ctl-1", ok: { channel: "zalo", state: "stopped" } });
      const stopEv = await d.waitFor((m) => m.event === "daemon-channel-state" && m.data.zalo === "stopped");
      expect(stopEv.data.zalo).toBe("stopped");

      const startRes = await d.rpc({
        id: "ctl-2",
        target: "daemon",
        op: "daemon.startChannel",
        args: { channel: "zalo" },
      });
      expect(startRes).toEqual({ id: "ctl-2", ok: { channel: "zalo", state: "running" } });
      const startEv = await d.waitFor(
        (m) => m.event === "daemon-channel-state" && m.data.zalo === "running" && m !== initEv,
      );
      expect(startEv.data.zalo).toBe("running");

      // HTTP /healthz works simultaneously on Plane A
      const hz = await fetch(`${baseUrl}/healthz`);
      expect(hz.status).toBe(200);
      const hzJson = await hz.json();
      expect(hzJson.ok).toBe(true);
      expect(hzJson.worker).toBe(true);
      expect(hzJson.engine).toBe(true);

      // Verify exactly 1 wa-worker PID and 1 zalo-worker PID (zero duplicate spawns, zero lock errors)
      const children = listChildPids(d.proc.pid);
      const waChildren = children.filter((c) => c.cmdline.includes("rsale-wa-worker"));
      const zaloChildren = children.filter((c) => c.cmdline.includes("rsale-zalo-worker"));
      expect(waChildren.length).toBe(1);
      expect(zaloChildren.length).toBe(1);
      expect(d.stderrText()).not.toContain("lock");

      // Seed DB with WA + Zalo conversations (worker already initialized schema)
      const { waConvId, zaloConvId } = seedConversationsDb(join(dir, "rustsale.db"));

      // Run real rsale-mcp over stdio pointing at the desktop daemon's HTTP endpoint!
      const mcp = new NdjsonProc([mcpBin, "--api-url", baseUrl], {
        stderrPath: join(rootTmp, "t2-mcp.err"),
        env: {
          RSALE_TOKEN: adminToken,
        },
      });
      try {
        const initMcp = await mcp.rpc({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        });
        expect(initMcp.result.serverInfo.name).toBeTruthy();

        const unread = await mcp.rpc({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "inbox_unread", arguments: { limit: 10 } },
        });
        expect(unread.result.isError).toBe(false);
        expect(unread.result.content[0].text).toContain("Khach WA 536");
        expect(unread.result.content[0].text).toContain("Khach Zalo 536");

        const tl = await mcp.rpc({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "read_timeline", arguments: { id: zaloConvId, limit: 10 } },
        });
        expect(tl.result.isError).toBe(false);
        expect(tl.result.content[0].text).toContain("Xin chao Zalo");

        // mark_read via MCP -> HTTP -> MUST push live conversation-invalidated event to desktop stdout!
        const mr = await mcp.rpc({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "mark_read", arguments: { id: zaloConvId } },
        });
        expect(mr.result.isError).toBe(false);
        const invEv1 = await d.waitFor(
          (m) =>
            m.event === "conversation-invalidated" &&
            m.data?.conversationId === zaloConvId &&
            m.data?.reason === "local_api",
          3000,
        );
        expect(invEv1.data.conversationId).toBe(zaloConvId);

        // Also test direct POST /v1/rpc conversations.markUnread -> pushes conversation-invalidated!
        const muRes = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            target: "worker",
            op: "conversations.markUnread",
            args: { conversationId: waConvId },
          }),
        });
        expect(muRes.status).toBe(200);
        const invEv2 = await d.waitFor(
          (m) =>
            m.event === "conversation-invalidated" &&
            m.data?.conversationId === waConvId &&
            m.data?.reason === "local_api",
          3000,
        );
        expect(invEv2.data.conversationId).toBe(waConvId);

        // send_message for both WA and Zalo routes cleanly to the single owned workers (no DAEMON_UNAVAILABLE, no lock error)
        const sendWa = await mcp.rpc({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "send_message", arguments: { id: waConvId, text: "Test WA reply" } },
        });
        expect(sendWa.result.content[0].text).not.toContain("DAEMON_UNAVAILABLE");
        expect(sendWa.result.content[0].text).not.toContain("CHILD_UNAVAILABLE");

        const sendZalo = await mcp.rpc({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "send_message", arguments: { id: zaloConvId, text: "Test Zalo reply" } },
        });
        expect(sendZalo.result.content[0].text).not.toContain("DAEMON_UNAVAILABLE");
        expect(sendZalo.result.content[0].text).not.toContain("CHILD_UNAVAILABLE");
      } finally {
        await mcp.stop();
      }

      // Still exactly 1 WA + 1 Zalo PID and 0 lock errors
      const childrenAfter = listChildPids(d.proc.pid);
      expect(childrenAfter.filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(1);
      expect(childrenAfter.filter((c) => c.cmdline.includes("rsale-zalo-worker")).length).toBe(1);
      expect(d.stderrText()).not.toContain("lock");
    } finally {
      await d.stop();
    }

    // Also verify --desktop continues in stdio mode if HTTP port is EADDRINUSE
    const busySrv = createServer();
    await new Promise<void>((res) => busySrv.listen(0, "127.0.0.1", () => res()));
    const busyPort = (busySrv.address() as any).port;
    const dir2 = join(rootTmp, "t2-eaddrinuse");
    mkdirSync(dir2, { recursive: true });
    const d2 = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir2,
        "--secret-store",
        "env",
        "--port",
        String(busyPort),
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
        "--zalo-worker-bin",
        zaloBin,
      ],
      { stderrPath: join(rootTmp, "t2-eaddrinuse.err") },
    );
    try {
      const ev = await d2.waitFor((m) => m.event === "daemon-channel-state");
      expect(ev.data.httpListening).toBe(false);
      expect(ev.data.httpPort).toBe(0);
      const ping = await d2.rpc({ id: "sup-busy", op: "ping" });
      expect(ping).toEqual({ id: "sup-busy", ok: "pong" });
      expect(d2.stderrText()).toContain("continuing in desktop stdio mode");
    } finally {
      await d2.stop();
      busySrv.close();
    }
  });

  test("3 & 4. Standalone primary -> --desktop PROXY mode via daemon.sock (EOF exits 0, primary lives; primary death -> proxy exits 1); 2nd standalone exits 75", async () => {
    const dir = join(rootTmp, "t3-proxy");
    mkdirSync(dir, { recursive: true });
    const token = "tok-rs536-proxy";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([{ name: "proxy-test", sha256: sha256Hex(token), scopes: ["admin"] }]),
      { mode: 0o600 },
    );

    const errPath = join(rootTmp, "t3-standalone.err");
    const standalone = Bun.spawn(
      [
        daemonBin,
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
        "--zalo-worker-bin",
        zaloBin,
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: Bun.file(errPath),
        env: { ...process.env },
      },
    );

    try {
      const port = await waitForListeningPort(errPath);
      const baseUrl = `http://127.0.0.1:${port}`;

      // Verify daemon.sock permissions 0600
      const sockPath = join(dir, "daemon.sock");
      expect(existsSync(sockPath)).toBe(true);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // (4) Second standalone instance MUST exit 75 immediately
      const secondStandalone = Bun.spawnSync([
        daemonBin,
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ], { env: { ...process.env } });
      expect(secondStandalone.exitCode).toBe(75);
      expect(secondStandalone.stderr.toString()).toContain("daemon.lock");

      // (3) --desktop enters PROXY BRIDGE MODE via daemon.sock
      const proxy = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
        ],
        { stderrPath: join(rootTmp, "t3-proxy.err") },
      );

      // Proxy receives initial daemon-channel-state pushed from primary
      const ev = await proxy.waitFor((m) => m.event === "daemon-channel-state");
      expect(ev.data.httpPort).toBe(port);
      expect(ev.data.httpListening).toBe(true);

      const p1 = await proxy.rpc({ id: "sup-p1", op: "ping" });
      expect(p1).toEqual({ id: "sup-p1", ok: "pong" });

      const info = await proxy.rpc({ id: 101, target: "daemon", op: "daemon.info" });
      expect(info.ok.mode).toBe("primary");
      expect(info.ok.pid).toBe(standalone.pid);
      expect(info.ok.httpPort).toBe(port);

      const waResp = await proxy.rpc({ id: "wa-via-proxy", target: "wa", op: "engine.info", args: {} });
      expect(waResp.id).toBe("wa-via-proxy");
      expect(waResp.ok).toBeTruthy();

      // Proxy must NOT spawn any child workers of its own
      expect(listChildPids(proxy.proc.pid).length).toBe(0);

      // Closing proxy stdin -> proxy exits 0, standalone primary keeps running!
      proxy.closeStdin();
      const proxyCode = await Promise.race([proxy.proc.exited, Bun.sleep(3000).then(() => -999)]);
      expect(proxyCode).toBe(0);

      const hzAfter = await fetch(`${baseUrl}/healthz`);
      expect(hzAfter.status).toBe(200);

      // Attach a second proxy, then kill primary -> proxy MUST exit 1 so supervisor can promote
      const proxy2 = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
        ],
        { stderrPath: join(rootTmp, "t3-proxy2.err") },
      );
      await proxy2.waitFor((m) => m.event === "daemon-channel-state");
      standalone.kill("SIGKILL");
      await standalone.exited;
      const proxy2Code = await Promise.race([proxy2.proc.exited, Bun.sleep(3000).then(() => -999)]);
      expect(proxy2Code).toBe(1);
    } finally {
      try {
        standalone.kill("SIGKILL");
        await standalone.exited;
      } catch {
        // already dead
      }
    }
  });

  test("5. Desktop primary stdin EOF: stops and reaps all child workers (0 zombies) + unlinks daemon.sock", async () => {
    const dir = join(rootTmp, "t5-shutdown");
    mkdirSync(dir, { recursive: true });
    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
        "--zalo-worker-bin",
        zaloBin,
      ],
      { stderrPath: join(rootTmp, "t5-daemon.err") },
    );

    await d.waitFor((m) => m.event === "daemon-channel-state");
    const sockPath = join(dir, "daemon.sock");
    expect(existsSync(sockPath)).toBe(true);

    // Lazy-spawn WA so all 3 core children (worker + wa + zalo) are verified reaped on stdin EOF
    const waWarm = await d.rpc({ id: "t5-wa", target: "wa", op: "engine.info", args: {} });
    expect(waWarm.ok).toBeTruthy();

    const childrenBefore = listChildPids(d.proc.pid);
    expect(childrenBefore.length).toBeGreaterThanOrEqual(3); // worker + wa + zalo
    const childPids = childrenBefore.map((c) => c.pid);

    // Send stdin EOF
    d.closeStdin();
    const exitCode = await Promise.race([d.proc.exited, Bun.sleep(5000).then(() => -999)]);
    expect(exitCode).toBe(0);

    // daemon.sock MUST be unlinked
    expect(existsSync(sockPath)).toBe(false);

    // All children MUST be dead (0 survivors / 0 zombies)
    await Bun.sleep(100);
    for (const pid of childPids) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });

  test("6. local-api-clients.json auto-sync in daemon: copies 0600 + auth OK, rejects symlink, never overwrites [], skips non-'rsale' dirs", async () => {
    // 6a. <tmp>/.local/share/rsale syncs from com.rustsale.crm -> mode 0600 + auth works
    const baseA = join(rootTmp, "t6a", ".local", "share");
    const rsaleA = join(baseA, "rsale");
    const crmA = join(baseA, "com.rustsale.crm");
    mkdirSync(rsaleA, { recursive: true });
    mkdirSync(crmA, { recursive: true });
    const syncedTok = "tok-synced-from-crm-536";
    writeFileSync(
      join(crmA, "local-api-clients.json"),
      JSON.stringify([{ name: "synced-cli", sha256: sha256Hex(syncedTok), scopes: ["inbox", "read"] }]),
    );

    const dA = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        rsaleA,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      {
        stderrPath: join(rootTmp, "t6a.err"),
        env: { RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: "" },
      },
    );
    try {
      const ev = await dA.waitFor((m) => m.event === "daemon-channel-state");
      const dst = join(rsaleA, "local-api-clients.json");
      expect(existsSync(dst)).toBe(true);
      expect(statSync(dst).mode & 0o777).toBe(0o600);
      // Auth with synced token MUST succeed
      const r = await fetch(`http://127.0.0.1:${ev.data.httpPort}/v1/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${syncedTok}`,
        },
        body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
      });
      expect(r.status).toBe(200);
    } finally {
      await dA.stop();
    }

    // 6b. Symlink source rejected
    const baseB = join(rootTmp, "t6b", ".local", "share");
    const rsaleB = join(baseB, "rsale");
    const crmB = join(baseB, "com.rustsale.crm");
    mkdirSync(rsaleB, { recursive: true });
    mkdirSync(crmB, { recursive: true });
    const outside = join(rootTmp, "outside-clients.json");
    writeFileSync(outside, JSON.stringify([{ name: "leak", sha256: sha256Hex("x"), scopes: ["admin"] }]));
    symlinkSync(outside, join(crmB, "local-api-clients.json"));

    const dB = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        rsaleB,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      {
        stderrPath: join(rootTmp, "t6b.err"),
        env: { RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: "" },
      },
    );
    try {
      await dB.waitFor((m) => m.event === "daemon-channel-state");
      expect(existsSync(join(rsaleB, "local-api-clients.json"))).toBe(false);
    } finally {
      await dB.stop();
    }

    // 6c. Existing target [] is NEVER overwritten
    const baseC = join(rootTmp, "t6c", ".local", "share");
    const rsaleC = join(baseC, "rsale");
    const crmC = join(baseC, "com.rustsale.crm");
    mkdirSync(rsaleC, { recursive: true });
    mkdirSync(crmC, { recursive: true });
    writeFileSync(join(rsaleC, "local-api-clients.json"), "[]");
    writeFileSync(
      join(crmC, "local-api-clients.json"),
      JSON.stringify([{ name: "old", sha256: sha256Hex("old"), scopes: ["admin"] }]),
    );

    const dC = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        rsaleC,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      {
        stderrPath: join(rootTmp, "t6c.err"),
        env: { RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: "" },
      },
    );
    try {
      await dC.waitFor((m) => m.event === "daemon-channel-state");
      expect(readFileSync(join(rsaleC, "local-api-clients.json"), "utf8")).toBe("[]");
    } finally {
      await dC.stop();
    }

    // 6d. Non-'rsale' basename sandbox MUST NOT sync from sibling com.rustsale.crm
    const baseD = join(rootTmp, "t6d", ".local", "share");
    const otherD = join(baseD, "test-sandbox");
    const crmD = join(baseD, "com.rustsale.crm");
    mkdirSync(otherD, { recursive: true });
    mkdirSync(crmD, { recursive: true });
    writeFileSync(
      join(crmD, "local-api-clients.json"),
      JSON.stringify([{ name: "old", sha256: sha256Hex("old"), scopes: ["admin"] }]),
    );

    const dD = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        otherD,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      {
        stderrPath: join(rootTmp, "t6d.err"),
        env: { RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: "" },
      },
    );
    try {
      await dD.waitFor((m) => m.event === "daemon-channel-state");
      expect(existsSync(join(otherD, "local-api-clients.json"))).toBe(false);
    } finally {
      await dD.stop();
    }

    // 6e. rustsale-v4 (real dir) takes precedence over com.rustsale.crm; rustsale-v4 symlink is skipped
    const baseE = join(rootTmp, "t6e", ".local", "share");
    const rsaleE = join(baseE, "rsale");
    const v4E = join(baseE, "rustsale-v4");
    const crmE = join(baseE, "com.rustsale.crm");
    mkdirSync(rsaleE, { recursive: true });
    mkdirSync(v4E, { recursive: true });
    mkdirSync(crmE, { recursive: true });
    const v4Tok = "tok-from-v4-536";
    writeFileSync(
      join(v4E, "local-api-clients.json"),
      JSON.stringify([{ name: "v4-client", sha256: sha256Hex(v4Tok), scopes: ["inbox"] }]),
    );
    writeFileSync(
      join(crmE, "local-api-clients.json"),
      JSON.stringify([{ name: "crm-client", sha256: sha256Hex("tok-crm"), scopes: ["inbox"] }]),
    );
    const dE = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        rsaleE,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      {
        stderrPath: join(rootTmp, "t6e.err"),
        env: { RSALE_LOCAL_API_CLIENTS_FILE: "", RUSTSALE_LOCAL_API_CLIENTS_FILE: "" },
      },
    );
    try {
      await dE.waitFor((m) => m.event === "daemon-channel-state");
      expect(readFileSync(join(rsaleE, "local-api-clients.json"), "utf8")).toContain("v4-client");
    } finally {
      await dE.stop();
    }
  });

  test("7. Security: daemon.sock 0600, HTTP Plane A never bypasses Bearer auth (401), scope (403), or MCP Origin (403) in --desktop mode", async () => {
    const dir = join(rootTmp, "t7-sec");
    mkdirSync(dir, { recursive: true });
    const inboxOnlyTok = "tok-inbox-only-536";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([{ name: "inbox-bot", sha256: sha256Hex(inboxOnlyTok), scopes: ["inbox"] }]),
      { mode: 0o600 },
    );

    const d = new NdjsonProc(
      [
        daemonBin,
        "--desktop",
        "--data-dir",
        dir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        workerBin,
        "--wa-worker-bin",
        waBin,
      ],
      { stderrPath: join(rootTmp, "t7-sec.err") },
    );
    try {
      const ev = await d.waitFor((m) => m.event === "daemon-channel-state");
      const baseUrl = `http://127.0.0.1:${ev.data.httpPort}`;

      expect(statSync(join(dir, "daemon.sock")).mode & 0o777).toBe(0o600);

      // 401 without Bearer token
      const r401 = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
      });
      expect(r401.status).toBe(401);

      // 403 insufficient scope (inbox-only token trying daemon.sendMessage)
      const r403Scope = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${inboxOnlyTok}`,
        },
        body: JSON.stringify({ target: "daemon", op: "daemon.sendMessage", args: { id: 1, text: "hi" } }),
      });
      expect(r403Scope.status).toBe(403);

      // 403 disallowed Origin on POST /mcp
      const r403Origin = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${inboxOnlyTok}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(r403Origin.status).toBe(403);
    } finally {
      await d.stop();
    }
  });

  test("8. Integrated FE+BE: real app/daemon/client.ts DesktopDaemonClient <-> real rsale-daemon --desktop + concurrent HTTP", async () => {
    const dir = join(rootTmp, "t8-fe-be");
    mkdirSync(dir, { recursive: true });
    const tok = "tok-fe-be-536";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([{ name: "fe-be-bot", sha256: sha256Hex(tok), scopes: ["inbox", "timeline", "read", "crm_write", "send"] }]),
      { mode: 0o600 },
    );

    const bunChildSpawn = (command: string, args: string[]): ChildLike => {
      const proc = Bun.spawn([command, ...args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          RUSTSALE_WORKER_BIN: workerBin,
          RUSTSALE_WA_WORKER_BIN: waBin,
          RUSTSALE_ZALO_WORKER_BIN: zaloBin,
        },
      });
      const listeners: Record<string, Array<(p: any) => void>> = { stdout: [], stderr: [], exit: [] };
      const emit = (ev: string, p: any) => {
        for (const fn of listeners[ev] ?? []) fn(p);
      };
      const pump = async (stream: ReadableStream<Uint8Array>, ev: "stdout" | "stderr") => {
        const reader = stream.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl = buf.indexOf("\n");
            while (nl >= 0) {
              const line = buf.slice(0, nl).replace(/\r$/, "");
              buf = buf.slice(nl + 1);
              if (line.length > 0) emit(ev, line);
              nl = buf.indexOf("\n");
            }
          }
        } catch {
          // ignore
        }
      };
      void pump(proc.stdout as ReadableStream<Uint8Array>, "stdout");
      void pump(proc.stderr as ReadableStream<Uint8Array>, "stderr");
      void proc.exited.then((code) => emit("exit", { code, signal: null } satisfies ChildExit));
      return {
        pid: proc.pid,
        write: (text: string) => {
          (proc.stdin as any).write(text);
          (proc.stdin as any).flush();
        },
        end: () => {
          try {
            (proc.stdin as any).end();
          } catch {
            // ignore
          }
        },
        kill: () => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        },
        on: (ev: string, fn: any) => {
          (listeners[ev] ??= []).push(fn);
        },
      } as unknown as ChildLike;
    };

    const coreEvents: Array<{ name: string; payload: unknown }> = [];
    const channelStates: DaemonChannelStatePayload[] = [];
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const client = new DesktopDaemonClient({
      dataDir: dir,
      port: 0,
      command: daemonBin,
      spawn: bunChildSpawn,
      onCoreEvent: (name, payload) => coreEvents.push({ name, payload }),
      onChannelState: (st) => channelStates.push(st),
      onEvent: (e) => {
        if (e.type === "ready") readyResolve();
      },
    });

    try {
      client.start();
      await Promise.race([
        readyPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("DesktopDaemonClient ready timeout")), 10_000)),
      ]);
      expect(client.state).toBe("running");

      const info = (await client.callTarget("daemon", "daemon.info")) as any;
      expect(info.mode).toBe("primary");
      expect(info.httpListening).toBe(true);
      expect(info.httpPort).toBeGreaterThan(0);
      expect(info.channels.wa).toBe("stopped");
      expect(info.channels.zalo).toBe("running");

      // Wait for initial daemon-channel-state event to have been observed (WA lazy/stopped on clean DB)
      expect(channelStates.some((s) => s.wa === "stopped" && s.zalo === "running" && s.httpListening === true)).toBe(true);

      // Verify direct targeted channel RPCs through real DesktopDaemonClient (WA lazy-spawns on first op)
      const waInfo = (await client.callTarget("wa", "engine.info")) as any;
      expect(waInfo).toBeTruthy();
      const waEvDeadline = Date.now() + 3000;
      while (Date.now() < waEvDeadline && !channelStates.some((s) => s.wa === "running")) {
        await Bun.sleep(25);
      }
      expect(channelStates.some((s) => s.wa === "running" && s.zalo === "running")).toBe(true);
      const zaloInfo = (await client.callTarget("zalo", "zalo.info")) as any;
      expect(zaloInfo.name).toBe("rsale-zalo-worker");

      // Seed DB & prove concurrent HTTP /healthz + /v1/rpc daemon.markRead pushes conversation-invalidated into onCoreEvent
      const { zaloConvId } = seedConversationsDb(join(dir, "rustsale.db"));
      const baseUrl = `http://127.0.0.1:${info.httpPort}`;
      const hz = await fetch(`${baseUrl}/healthz`);
      expect(hz.status).toBe(200);

      const mr = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ target: "daemon", op: "daemon.markRead", args: { id: zaloConvId } }),
      });
      expect(mr.status).toBe(200);

      // Wait briefly for live event delivery via stdout into DesktopDaemonClient.onCoreEvent
      const evDeadline = Date.now() + 3000;
      while (
        Date.now() < evDeadline &&
        !coreEvents.some((e) => e.name === "conversation-invalidated" && (e.payload as any)?.conversationId === zaloConvId)
      ) {
        await Bun.sleep(25);
      }
      expect(
        coreEvents.some((e) => e.name === "conversation-invalidated" && (e.payload as any)?.conversationId === zaloConvId),
      ).toBe(true);

      // Stop WA channel only via DesktopDaemonClient: Zalo + HTTP keep running, then start WA back
      const stopRes = (await client.callTarget("daemon", "daemon.stopChannel", { channel: "wa" })) as any;
      expect(stopRes).toEqual({ channel: "wa", state: "stopped" });
      const zaloStill = (await client.callTarget("zalo", "zalo.info")) as any;
      expect(zaloStill.name).toBe("rsale-zalo-worker");

      const startRes = (await client.callTarget("daemon", "daemon.startChannel", { channel: "wa" })) as any;
      expect(startRes).toEqual({ channel: "wa", state: "running" });
      const hz2 = await fetch(`${baseUrl}/healthz`);
      expect(hz2.status).toBe(200);

      const dpid = client.pid!;
      await client.stop();
      expect(client.state).toBe("stopped");
      await Bun.sleep(150);
      expect(isPidAlive(dpid)).toBe(false);
      expect(existsSync(join(dir, "daemon.sock"))).toBe(false);
    } finally {
      await client.stop().catch(() => undefined);
    }
  });

  test("9. QA B1 + N1 regression: stopChannel blocks unauthenticated /healthz & HTTP RPC respawn (no split-brain) and pipe2 O_CLOEXEC prevents sibling pipe FD inheritance", async () => {
    const dir = join(rootTmp, "t9-stop-channel-b1-n1");
    mkdirSync(dir, { recursive: true });
    const tok = "rs_live_536_b1_n1_regression_token_00000009";
    writeFileSync(
      join(dir, "local-api-clients.json"),
      JSON.stringify([
        {
          id: "c-b1",
          name: "b1-test",
          token_hash: sha256Hex(tok),
          scopes: ["read:inbox", "write:conversations", "write:messages"],
          enabled: true,
        },
      ]),
      { mode: 0o600 },
    );

    const proc = new NdjsonProc([daemonBin, "--desktop", "--data-dir", dir, "--port", "0"], {
      env: {
        RUSTSALE_WORKER_BIN: workerBin,
        RUSTSALE_WA_WORKER_BIN: waBin,
        RUSTSALE_ZALO_WORKER_BIN: zaloBin,
        RUSTSALE_TG_WORKER_BIN: join(rootTmp, "missing-tg-bin"),
        RUSTSALE_CAMPAIGN_TICK_MS: "0",
      },
      stderrPath: join(rootTmp, "t9-daemon.err"),
    });

    const countPipeFds = (pid: number): number => {
      let n = 0;
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          if (readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith("pipe:")) n++;
        } catch {
          // ignore race
        }
      }
      return n;
    };

    try {
      const pong = await proc.rpc({ id: "p9", op: "ping" });
      expect(pong.ok).toBe("pong");
      const info0 = await proc.rpc({ id: 1, target: "daemon", op: "daemon.info", args: {} });
      expect(info0.ok.channels.wa).toBe("stopped");
      expect(info0.ok.channels.zalo).toBe("running");
      const baseUrl = `http://127.0.0.1:${info0.ok.httpPort}`;

      // Start WA via explicit startChannel so both WA and Zalo are running for N1 + B1 checks
      const initStartWa = await proc.rpc({ id: "1b", target: "daemon", op: "daemon.startChannel", args: { channel: "wa" } });
      expect(initStartWa.ok).toEqual({ channel: "wa", state: "running" });

      // N1: sibling workers MUST NOT inherit each other's pipe FDs (each worker only has its own stdin+stdout pipes <= 2)
      const kids0 = listChildPids(proc.proc.pid);
      const wa0 = kids0.find((c) => c.cmdline.includes("wa-worker"));
      const zalo0 = kids0.find((c) => c.cmdline.includes("zalo-worker"));
      expect(wa0).toBeDefined();
      expect(zalo0).toBeDefined();
      expect(countPipeFds(wa0!.pid)).toBeLessThanOrEqual(2);
      expect(countPipeFds(zalo0!.pid)).toBeLessThanOrEqual(2);

      // B1-a: stop WA channel -> unauthenticated GET /healthz AND HTTP /v1/rpc MUST NOT respawn rsale-wa-worker
      const stopWa = await proc.rpc({ id: 2, target: "daemon", op: "daemon.stopChannel", args: { channel: "wa" } });
      expect(stopWa.ok).toEqual({ channel: "wa", state: "stopped" });

      const waStoppedDesktop = await proc.rpc({ id: 3, target: "wa", op: "engine.info", args: {} });
      expect(waStoppedDesktop.err?.code).toBe(-105);

      const hzStopped = await fetch(`${baseUrl}/healthz`);
      expect(hzStopped.status).toBe(503);
      const hzBody = (await hzStopped.json()) as any;
      expect(hzBody.worker).toBe(true);
      expect(hzBody.engine).toBe(false);

      const httpWaRpc = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ target: "engine", op: "engine.info", args: {} }),
      });
      expect(httpWaRpc.status).not.toBe(200);

      await Bun.sleep(100);
      const infoAfterWaStop = await proc.rpc({ id: 4, target: "daemon", op: "daemon.info", args: {} });
      expect(infoAfterWaStop.ok.channels.wa).toBe("stopped");
      expect(listChildPids(proc.proc.pid).some((c) => c.cmdline.includes("wa-worker"))).toBe(false);

      // B1-b: stop Zalo channel -> authenticated HTTP /v1/rpc MUST NOT respawn rsale-zalo-worker
      const stopZalo = await proc.rpc({ id: 5, target: "daemon", op: "daemon.stopChannel", args: { channel: "zalo" } });
      expect(stopZalo.ok).toEqual({ channel: "zalo", state: "stopped" });

      const httpZaloRpc = await fetch(`${baseUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ target: "engine", op: "zalo.info", args: {} }),
      });
      expect(httpZaloRpc.status).not.toBe(200);

      await Bun.sleep(100);
      const infoAfterZaloStop = await proc.rpc({ id: 6, target: "daemon", op: "daemon.info", args: {} });
      expect(infoAfterZaloStop.ok.channels.zalo).toBe("stopped");
      expect(listChildPids(proc.proc.pid).some((c) => c.cmdline.includes("zalo-worker"))).toBe(false);

      // Explicit startChannel restores both WA & Zalo cleanly with zero split-brain and zero leaked sibling pipes
      const startWa = await proc.rpc({ id: 7, target: "daemon", op: "daemon.startChannel", args: { channel: "wa" } });
      expect(startWa.ok).toEqual({ channel: "wa", state: "running" });
      const startZalo = await proc.rpc({ id: 8, target: "daemon", op: "daemon.startChannel", args: { channel: "zalo" } });
      expect(startZalo.ok).toEqual({ channel: "zalo", state: "running" });

      const waBack = await proc.rpc({ id: 9, target: "wa", op: "engine.info", args: {} });
      expect(waBack.ok?.name ?? waBack.ok).toBeTruthy();
      const zaloBack = await proc.rpc({ id: 10, target: "zalo", op: "zalo.info", args: {} });
      expect(zaloBack.ok?.name).toBe("rsale-zalo-worker");
      const hzBack = await fetch(`${baseUrl}/healthz`);
      expect(hzBack.status).toBe(200);

      // N1 after stop/start churn: still <= 2 pipe FDs in both restarted workers
      const kids1 = listChildPids(proc.proc.pid);
      const wa1 = kids1.find((c) => c.cmdline.includes("wa-worker"));
      const zalo1 = kids1.find((c) => c.cmdline.includes("zalo-worker"));
      expect(wa1).toBeDefined();
      expect(zalo1).toBeDefined();
      expect(countPipeFds(wa1!.pid)).toBeLessThanOrEqual(2);
      expect(countPipeFds(zalo1!.pid)).toBeLessThanOrEqual(2);
    } finally {
      await proc.stop();
    }
  });

  test("10. Lazy WA cold-boot (#392/#394) & independent TG auto-start regression (else-if fix)", async () => {
    const seedAccount = (dir: string, channel: "whatsapp" | "telegram", enabled: 0 | 1, key: string) => {
      // Ensure schema exists first by opening rustsale.db with a quick worker db.open if missing
      const dbPath = join(dir, "rustsale.db");
      if (!existsSync(dbPath)) {
        const w = Bun.spawnSync([workerBin], {
          cwd: dir,
          stdin: new TextEncoder().encode(
            JSON.stringify({ id: 1, op: "db.open", args: { path: "rustsale.db", mode: "rw" } }) + "\n",
          ),
        });
        if (w.exitCode !== 0 && !existsSync(dbPath)) {
          throw new Error(`failed to seed schema in ${dir}: ${w.stderr.toString()}`);
        }
      }
      if (channel === "telegram") {
        const m = Bun.spawnSync([tgBin, `--data-dir=${dir}`], {
          cwd: dir,
          stdin: new TextEncoder().encode(JSON.stringify({ id: 1, op: "telegram.migrateDb", args: {} }) + "\n"),
        });
        if (m.exitCode !== 0 && !m.stdout.toString().includes('"ok"')) {
          throw new Error(`failed to migrate telegram schema in ${dir}: ${m.stdout.toString()} ${m.stderr.toString()}`);
        }
      }
      const db = new Database(dbPath);
      const nowIso = new Date().toISOString();
      db.run(
        `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'disconnected', ?, ?)`,
        [channel, key, `${channel}-${key}`, enabled, nowIso, nowIso],
      );
      db.close();
    };

    // 10a. --desktop on clean DB (0 WA accounts): WA NOT spawned; /healthz & daemon.status stay read-only; first WA op lazy-spawns cleanly
    {
      const dir = join(rootTmp, "t10a-clean-desktop");
      mkdirSync(dir, { recursive: true });
      const tok = "tok-t10a-lazy-wa";
      writeFileSync(
        join(dir, "local-api-clients.json"),
        JSON.stringify([{ name: "t10a", sha256: sha256Hex(tok), scopes: ["admin"] }]),
        { mode: 0o600 },
      );

      const d = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
          "--tg-worker-bin",
          tgBin,
        ],
        { stderrPath: join(rootTmp, "t10a.err") },
      );

      try {
        const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
        expect(ev0.data.wa).toBe("stopped");
        expect(ev0.data.zalo).toBe("running");
        expect(ev0.data.tg).toBe("stopped");
        expect(ev0.data.httpListening).toBe(true);
        const baseUrl = `http://127.0.0.1:${ev0.data.httpPort}`;

        // Settle briefly and assert 0 rsale-wa-worker & 0 rsale-tg-worker children
        await Bun.sleep(250);
        const kids0 = listChildPids(d.proc.pid);
        expect(kids0.filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(0);
        expect(kids0.filter((c) => c.cmdline.includes("rsale-tg-worker")).length).toBe(0);
        expect(kids0.filter((c) => c.cmdline.includes("rsale-zalo-worker")).length).toBe(1);

        // Passive /healthz returns 200 healthy (worker:true, engine:false) and MUST NOT spawn rsale-wa-worker
        const hz0 = await fetch(`${baseUrl}/healthz`);
        expect(hz0.status).toBe(200);
        const hz0Json = (await hz0.json()) as any;
        expect(hz0Json).toEqual({
          ok: true,
          status: "healthy",
          worker: true,
          engine: false,
          version: "0.1.0",
        });

        // daemon.status returns 200 with worker_alive:true, engine_alive:false and MUST NOT spawn rsale-wa-worker
        const st0 = await fetch(`${baseUrl}/v1/rpc`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
        });
        expect(st0.status).toBe(200);
        const st0Json = (await st0.json()) as any;
        expect(st0Json.ok).toBe(true);
        expect(st0Json.result.worker_alive).toBe(true);
        expect(st0Json.result.engine_alive).toBe(false);
        expect(listChildPids(d.proc.pid).filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(0);

        // First WA command lazy-spawns rsale-wa-worker smoothly and pushes wa="running"
        const waReply = await d.rpc({ id: "t10a-wa-lazy", target: "wa", op: "engine.info", args: {} });
        expect(waReply.ok?.name).toBe("rsale-wa-worker");
        const evUp = await d.waitFor((m) => m.event === "daemon-channel-state" && m.data.wa === "running");
        expect(evUp.data.wa).toBe("running");
        expect(listChildPids(d.proc.pid).filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(1);

        const hz1 = await fetch(`${baseUrl}/healthz`);
        expect(hz1.status).toBe(200);
        const hz1Json = (await hz1.json()) as any;
        expect(hz1Json.engine).toBe(true);
      } finally {
        await d.stop();
      }
    }

    // 10b. --desktop with disabled WA account (enabled=0): MUST NOT auto-spawn rsale-wa-worker
    {
      const dir = join(rootTmp, "t10b-disabled-wa");
      mkdirSync(dir, { recursive: true });
      seedAccount(dir, "whatsapp", 0, "wa-disabled-1");

      const d = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
          "--tg-worker-bin",
          tgBin,
        ],
        { stderrPath: join(rootTmp, "t10b.err") },
      );

      try {
        const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
        expect(ev0.data.wa).toBe("stopped");
        expect(listChildPids(d.proc.pid).filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(0);
      } finally {
        await d.stop();
      }
    }

    // 10c. --desktop with enabled WA account (enabled=1): MUST auto-spawn rsale-wa-worker on boot
    {
      const dir = join(rootTmp, "t10c-enabled-wa");
      mkdirSync(dir, { recursive: true });
      seedAccount(dir, "whatsapp", 1, "wa-enabled-1");

      const d = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
          "--tg-worker-bin",
          tgBin,
        ],
        { stderrPath: join(rootTmp, "t10c.err") },
      );

      try {
        const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
        expect(ev0.data.wa).toBe("running");
        expect(listChildPids(d.proc.pid).filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(1);
      } finally {
        await d.stop();
      }
    }

    // 10d. --desktop with enabled TG account (enabled=1, 0 WA accounts) AND wa-worker binary present:
    //      TG MUST auto-spawn while WA stays lazy/stopped (proves else-if bug fix!)
    {
      const dir = join(rootTmp, "t10d-tg-with-wa-bin");
      mkdirSync(dir, { recursive: true });
      seedAccount(dir, "telegram", 1, "tg-enabled-1");

      const d = new NdjsonProc(
        [
          daemonBin,
          "--desktop",
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
          "--tg-worker-bin",
          tgBin,
        ],
        { stderrPath: join(rootTmp, "t10d.err") },
      );

      try {
        const ev0 = await d.waitFor((m) => m.event === "daemon-channel-state");
        expect(ev0.data.wa).toBe("stopped");
        expect(ev0.data.zalo).toBe("running");
        expect(ev0.data.tg).toBe("running");

        const kids = listChildPids(d.proc.pid);
        expect(kids.filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(0);
        expect(kids.filter((c) => c.cmdline.includes("rsale-tg-worker")).length).toBe(1);
      } finally {
        await d.stop();
      }
    }

    // 10e. Standalone mode with enabled TG account AND wa-worker binary present:
    //      BOTH WA and TG auto-start cleanly (else-if fix + standalone backward compat)
    {
      const dir = join(rootTmp, "t10e-standalone-tg-and-wa");
      mkdirSync(dir, { recursive: true });
      seedAccount(dir, "telegram", 1, "tg-standalone-1");

      const errPath = join(rootTmp, "t10e.err");
      const standalone = Bun.spawn(
        [
          daemonBin,
          "--data-dir",
          dir,
          "--secret-store",
          "env",
          "--port",
          "0",
          "--worker-bin",
          workerBin,
          "--wa-worker-bin",
          waBin,
          "--zalo-worker-bin",
          zaloBin,
          "--tg-worker-bin",
          tgBin,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: Bun.file(errPath), env: { ...process.env } },
      );

      try {
        const port = await waitForListeningPort(errPath);
        const hz = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(hz.status).toBe(200);
        const hzJson = (await hz.json()) as any;
        expect(hzJson.worker).toBe(true);
        expect(hzJson.engine).toBe(true);

        const kids = listChildPids(standalone.pid);
        expect(kids.filter((c) => c.cmdline.includes("rsale-wa-worker")).length).toBe(1);
        expect(kids.filter((c) => c.cmdline.includes("rsale-tg-worker")).length).toBe(1);
      } finally {
        try {
          standalone.kill("SIGTERM");
          await Promise.race([standalone.exited, Bun.sleep(2000)]);
          if (standalone.exitCode === null) standalone.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
});
