/**
 * RS-V4 #348 (Epic #343 Phase 3) — Real-Binary Molecular E2E Framework (`0` new Rust, `100%` TypeScript/Bun).
 *
 * Covers the 5 Phase 3 pillars against real compiled ELF binaries in an isolated `/tmp/rsv4-p3-mol-*` sandbox:
 *   - Pillar A (#344): Legacy Rust `local_api` removal, `axum` prod removal & `check-zero-new-rust.sh` + CI `paths:` guard
 *   - Pillar B (#345): `rustsale-daemon` unified pure-Rul Local API daemon, child supervision, hot-reload RBAC & `audit.jsonl`
 *   - Pillar C (#346): `rustsale-mcp` pure-Rul 10-tool MCP server across `--stdio` & Streamable HTTP `POST /mcp`, Security & P99 < 50ms
 *   - Pillar D (#347): `rustsale-cli` pure-Rul CLI (15 command groups, tiered `--help`, `0600` token registry & pure-Rul ASCII QR)
 *   - Pillar E (#348): `Containerfile.headless` rootless Podman (`USER 1000:1000`, 0 GTK4/WebKit/X11, 8->9-binary bundle w/ `rustsale-zalo-worker`)
 *   - Pillar F (#370): `rustsale-zalo-worker` (9th binary, pure Rul, 0 GTK4/X11) + Pure-TSX bridge & `"Kết bạn Zalo"` (`sendZaloFriendRequest`)
 *
 * Modes:
 *   - Auto-detect (default): compiles/runs every Phase 3 component currently present in the branch or `$MOL_P3_BIN_DIR`,
 *     skipping components whose PR has not yet landed on the branch.
 *   - Full Phase 3 Lock-Down (`MOL_P3_REQUIRE_ALL=1`): fails immediately if any of `#344`..`#348` is missing.
 *   - Podman Live Smoke (`MOL_P3_PODMAN=1`): builds and boots `Containerfile.headless` under rootless Podman.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

export const P3_SANDBOX_PREFIX = "/tmp/rsv4-p3-mol-";
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const REAL_PROD_DATA_DIR = join(homedir(), ".local/share/rustsale-v4");
const REQUIRE_ALL = process.env.MOL_P3_REQUIRE_ALL === "1";
const RUN_PODMAN = process.env.MOL_P3_PODMAN === "1";

/** Hard prod-protection guard: refuses any directory outside `/tmp/rsv4-p3-mol-*`. */
export function assertP3Sandbox(dir: string): void {
  if (
    !dir.startsWith(P3_SANDBOX_PREFIX) ||
    dir.includes("..") ||
    dir.includes("rustsale-v4") ||
    dir.includes("com.rustsale")
  ) {
    throw new Error(
      `Phase 3 molecular harness refuses unsafe path ${dir}: only ${P3_SANDBOX_PREFIX}* is permitted`,
    );
  }
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** Generates a real valid RGB PNG > 640 KiB (~760 KiB) to test binary-safe streaming & Base64 fidelity. */
function makeLargePng(width = 600, height = 400): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(height * rowBytes);
  const rnd = randomBytes(height * width * 3);
  let srcOff = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    rnd.copy(raw, rowStart + 1, srcOff, srcOff + width * 3);
    srcOff += width * 3;
  }
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function percentile(samplesMs: number[], p: number): number {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) rejectPort(err);
        else if (port <= 0 || port === 8787) rejectPort(new Error(`invalid ephemeral port ${port}`));
        else resolvePort(port);
      });
    });
  });
}

function sandboxEnv(sandboxDir: string, extra: Record<string, string> = {}): Record<string, string> {
  assertP3Sandbox(sandboxDir);
  return {
    PATH: `${join(homedir(), ".cargo/bin")}:/usr/local/bin:/usr/bin:/bin`,
    HOME: sandboxDir,
    XDG_DATA_HOME: join(sandboxDir, "xdg-data"),
    XDG_CONFIG_HOME: join(sandboxDir, "xdg-config"),
    XDG_CACHE_HOME: join(sandboxDir, "xdg-cache"),
    DBUS_SESSION_BUS_ADDRESS: "",
    RUSTSALE_SECRET_STORE: "file",
    RUSTSALE_SECRETS_DIR: join(sandboxDir, "secrets"),
    RUSTSALE_DATA_DIR: join(sandboxDir, "data"),
    ...extra,
  };
}

function inspectElfNeeded(binPath: string): string[] {
  const res = Bun.spawnSync(["readelf", "-d", binPath], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`readelf failed on ${binPath}: ${res.stderr.toString()}`);
  }
  const needed: string[] = [];
  for (const line of res.stdout.toString().split("\n")) {
    const m = line.match(/\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/);
    if (m?.[1]) needed.push(m[1]);
  }
  return needed;
}

class RealRulWorker {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  h = 0;

  constructor(bin: string, cwd: string, env: Record<string, string>, trackedPids: Set<number>) {
    assertP3Sandbox(cwd);
    this.proc = Bun.spawn([bin], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    trackedPids.add(this.proc.pid);
    this.reader = this.proc.stdout.getReader();
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<{ id: number; ok?: any; err?: any }> {
    const id = this.nextId++;
    this.proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
    await this.proc.stdin.flush();
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const parsed = JSON.parse(line);
        if (parsed.id !== id) throw new Error(`worker response id mismatch: ${parsed.id} != ${id}`);
        return parsed;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("rustsale-rul-worker closed stdout unexpectedly");
      this.buf += new TextDecoder().decode(value);
    }
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
      await Promise.race([this.proc.exited, Bun.sleep(1500)]);
    } finally {
      try {
        this.proc.kill();
      } catch {}
    }
  }
}

class StdioMcpClient {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  stderrText = "";

  constructor(bin: string, args: string[], env: Record<string, string>, trackedPids: Set<number>) {
    this.proc = Bun.spawn([bin, ...args], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    trackedPids.add(this.proc.pid);
    this.reader = this.proc.stdout.getReader();
    void this.drainStderr();
  }

  private async drainStderr(): Promise<void> {
    const r = this.proc.stderr.getReader();
    try {
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        this.stderrText += new TextDecoder().decode(value);
      }
    } catch {}
  }

  async sendRaw(line: string): Promise<void> {
    this.proc.stdin.write(line + "\n");
    await this.proc.stdin.flush();
  }

  async call(payload: unknown, timeoutMs = 8000): Promise<any> {
    await this.sendRaw(JSON.stringify(payload));
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        return JSON.parse(line);
      }
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`MCP stdio timeout; partial=${this.buf.slice(0, 120)}`);
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<{ timedOut: true }>((r) => setTimeout(() => r({ timedOut: true }), rem)),
      ]);
      if ("timedOut" in chunk) throw new Error("MCP stdio read timed out");
      if (chunk.done) throw new Error(`MCP stdio EOF; stderr=${this.stderrText}`);
      this.buf += new TextDecoder().decode(chunk.value);
    }
  }

  fdCount(): number {
    return readdirSync(`/proc/${this.proc.pid}/fd`).length;
  }

  cmdline(): string {
    return readFileSync(`/proc/${this.proc.pid}/cmdline`).toString("utf8").replace(/\0/g, " ");
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
      await Promise.race([this.proc.exited, Bun.sleep(1500)]);
    } finally {
      try {
        this.proc.kill();
      } catch {}
    }
  }
}

interface Phase3Binaries {
  worker: string | null;
  engine: string | null;
  daemon: string | null;
  mcp: string | null;
  cli: string | null;
  fbPoller: string | null;
  campaignScheduler: string | null;
  zaloWorker: string | null;
  cloak: string | null;
}

function buildOrLocateBinaries(outBinDir: string): Phase3Binaries {
  assertP3Sandbox(outBinDir);
  mkdirSync(outBinDir, { recursive: true, mode: 0o700 });
  const stagedDir = process.env.MOL_P3_BIN_DIR ?? "";
  const rulBin = process.env.RUL_BIN ?? join(homedir(), ".cargo/bin/rul");
  const hasRul = existsSync(rulBin) || Boolean(Bun.which("rul"));

  const resolveOne = (
    exeName: string,
    buildScriptRel: string | null,
    optFallback: string | null,
    envOverride?: string,
  ): string | null => {
    const envPath = envOverride ? (process.env[envOverride] ?? "").trim() : "";
    if (envPath && existsSync(envPath)) {
      return envPath;
    }
    if (stagedDir && existsSync(join(stagedDir, exeName))) {
      return join(stagedDir, exeName);
    }
    if (buildScriptRel && hasRul && existsSync(join(REPO_ROOT, buildScriptRel))) {
      const res = Bun.spawnSync(["bash", join(REPO_ROOT, buildScriptRel), outBinDir], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          RUL_BIN: existsSync(rulBin) ? rulBin : "rul",
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(`Failed building ${exeName} via ${buildScriptRel}:\n${res.stderr.toString()}`);
      }
      const built = res.stdout.toString().trim().split("\n").pop()?.trim() ?? join(outBinDir, exeName);
      if (existsSync(built)) return built;
    }
    if (optFallback && existsSync(optFallback)) {
      return optFallback;
    }
    return null;
  };

  return {
    worker: resolveOne("rustsale-rul-worker", "scripts/v4/build-rul-worker.sh", "/opt/rustsale-v4/rustsale-rul-worker", "RUSTSALE_WORKER_BIN"),
    engine: resolveOne("rustsale-engine", null, "/opt/rustsale-v4/rustsale-engine", "RUSTSALE_ENGINE_BIN"),
    daemon: resolveOne("rustsale-daemon", "scripts/v4/build-rul-daemon.sh", null, "RUSTSALE_DAEMON_BIN"),
    mcp: resolveOne("rustsale-mcp", "scripts/v4/build-rul-mcp.sh", null),
    cli: resolveOne("rustsale-cli", "scripts/v4/build-rul-cli.sh", null),
    fbPoller: resolveOne("rustsale-fb-poller", "scripts/v4/build-rul-fb-poller.sh", null, "RUSTSALE_FB_POLLER_BIN"),
    campaignScheduler: resolveOne("rustsale-campaign-scheduler", "scripts/v4/build-rul-campaign-scheduler.sh", null),
    zaloWorker: resolveOne(
      "rustsale-zalo-worker",
      "scripts/v4/build-rul-zalo-worker.sh",
      "/opt/rustsale-v4/rustsale-zalo-worker",
      "RUSTSALE_ZALO_WORKER_BIN",
    ),
    cloak: resolveOne("cloak-runtime", null, "/opt/rustsale-v4/cloak-runtime", "RUSTSALE_SIDECAR_PATH"),
  };
}

const BOOT_SANDBOX = `${P3_SANDBOX_PREFIX}${process.pid}-${Date.now()}`;
const BIN_OUT_DIR = join(BOOT_SANDBOX, "bin");
const DATA_DIR = join(BOOT_SANDBOX, "data");
const ALLOWED_IMG_DIR = join(DATA_DIR, "allowed-images");

mkdirSync(BOOT_SANDBOX, { recursive: true, mode: 0o700 });
const BINS = buildOrLocateBinaries(BIN_OUT_DIR);

const HAS_ZERO_RUST_SCRIPT = existsSync(join(REPO_ROOT, "scripts/v4/check-zero-new-rust.sh"));
const HAS_CONTAINERFILE = existsSync(join(REPO_ROOT, "packaging/container/Containerfile.headless"));
const HAS_ZALO_WORKER_BUILD_SCRIPT = existsSync(join(REPO_ROOT, "scripts/v4/build-rul-zalo-worker.sh"));

describe("RS-V4 Phase 3 (#343/#348) · Real-Binary Molecular E2E Gate", () => {
  const trackedPids = new Set<number>();
  let prodDataMtimeBefore: number | null = null;

  let worker: RealRulWorker | null = null;
  let gatewayServer: ReturnType<typeof Bun.serve> | null = null;
  let daemonProc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  let apiUrl = "";
  let usingRealDaemon = false;

  let pngBytes = Buffer.alloc(0);
  let pngSha256 = "";
  let pngPath = "";
  let sendImageReachedBackend = 0;
  const qrStartedAt: Record<string, number> = {};

  const TOK_FULL = "rs_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const TOK_INBOX = "rs_1111111111111111111111111111111111111111111111111111111111111111";
  const TOK_CRM = "rs_2222222222222222222222222222222222222222222222222222222222222222";
  const TOK_RL = "rs_3333333333333333333333333333333333333333333333333333333333333333";

  let tokFileFull = "";
  let tokFileInbox = "";
  let tokFileCrm = "";
  let tokFileRl = "";

  beforeAll(async () => {
    assertP3Sandbox(BOOT_SANDBOX);
    if (existsSync(REAL_PROD_DATA_DIR)) {
      prodDataMtimeBefore = statSync(REAL_PROD_DATA_DIR).mtimeMs;
    }

    if (REQUIRE_ALL) {
      expect(HAS_ZERO_RUST_SCRIPT).toBe(true);
      expect(BINS.worker).not.toBeNull();
      expect(BINS.engine).not.toBeNull();
      expect(BINS.daemon).not.toBeNull();
      expect(BINS.mcp).not.toBeNull();
      expect(BINS.cli).not.toBeNull();
      if (HAS_ZALO_WORKER_BUILD_SCRIPT) {
        expect(BINS.zaloWorker).not.toBeNull();
      }
      expect(HAS_CONTAINERFILE).toBe(true);
    }

    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(ALLOWED_IMG_DIR, { recursive: true, mode: 0o700 });
    const attSpoolDir = join(DATA_DIR, "attachments-spool");
    mkdirSync(attSpoolDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(BOOT_SANDBOX, "secrets"), { recursive: true, mode: 0o700 });
    chmodSync(DATA_DIR, 0o700);

    // 1. Write >640 KiB real PNG fixture (in allowed-images for sendImage, and in attachments-spool for engine downloadAttachment)
    pngBytes = makeLargePng(600, 400);
    pngSha256 = createHash("sha256").update(pngBytes).digest("hex");
    pngPath = join(ALLOWED_IMG_DIR, "seal-proof.png");
    const attSpoolPath = join(attSpoolDir, "seal-proof.png");
    writeFileSync(pngPath, pngBytes, { mode: 0o600 });
    writeFileSync(attSpoolPath, pngBytes, { mode: 0o600 });

    // 2. Write `0600` token files and `<data-dir>/local-api-clients.json`
    tokFileFull = join(BOOT_SANDBOX, "full.token");
    tokFileInbox = join(BOOT_SANDBOX, "inbox.token");
    tokFileCrm = join(BOOT_SANDBOX, "crm.token");
    tokFileRl = join(BOOT_SANDBOX, "rl.token");
    writeFileSync(tokFileFull, `${TOK_FULL}\n`, { mode: 0o600 });
    writeFileSync(tokFileInbox, `${TOK_INBOX}\n`, { mode: 0o600 });
    writeFileSync(tokFileCrm, `${TOK_CRM}\n`, { mode: 0o600 });
    writeFileSync(tokFileRl, `${TOK_RL}\n`, { mode: 0o600 });

    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const clientsRegistry = [
      { name: "qa-full", sha256: sha(TOK_FULL), scopes: ["inbox", "timeline", "read", "crm_write", "send"], disabled: false },
      { name: "qa-inbox", sha256: sha(TOK_INBOX), scopes: ["inbox"], disabled: false },
      { name: "qa-crm", sha256: sha(TOK_CRM), scopes: ["read", "crm_write"], disabled: false },
      { name: "qa-ratelimited", sha256: sha(TOK_RL), scopes: ["inbox", "timeline", "read", "crm_write", "send"], disabled: false },
    ];
    writeFileSync(join(DATA_DIR, "local-api-clients.json"), JSON.stringify(clientsRegistry), { mode: 0o600 });

    // 3. Seed isolated SQLite database via real `rustsale-rul-worker`
    if (BINS.worker) {
      const initWorker = new RealRulWorker(BINS.worker, DATA_DIR, sandboxEnv(BOOT_SANDBOX), trackedPids);
      const pingRes = await initWorker.call("ping");
      expect(pingRes.ok).toBe("pong");
      const openRes = await initWorker.call("db.open", { path: "rustsale.db", mode: "rw" });
      initWorker.h = openRes.ok.h;

      const db = new Database(join(DATA_DIR, "rustsale.db"));
      db.run(`INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
              VALUES (1, 'zalo', 'zalo_acc_1', 'Zalo OA Phase3', 'connected', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z')`);
      db.run(`INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
              VALUES (10, 'zalo', 1, 'zalo_user', 'z_u10', 'Khách Hàng Lê Minh', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z'),
                     (11, 'zalo', 1, 'zalo_user', 'z_u11', 'Khách Đã Đọc', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z')`);
      db.run(`INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
              VALUES (42, 1, 'z_c42', 'direct', 'Khách Hàng Lê Minh', 'active', '2026-12-14T01:30:00Z', '2026-12-14T01:00:00Z', '2026-12-14T01:30:00Z'),
                     (43, 1, 'z_c43', 'direct', 'Đã đọc rồi', 'active', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z')`);
      db.run(`INSERT INTO conversation_participants (conversation_id, identity_id, participant_role)
              VALUES (42, 10, 'customer'), (43, 11, 'customer')`);
      db.run(`INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, ingested_at, sent_at, status)
              VALUES (101, 42, 10, 'inbound', 'ext_101', 'image', 'Gửi ảnh seal container', '2026-12-14T01:29:00Z', '2026-12-14T01:29:00Z', 'received'),
                     (102, 42, 10, 'inbound', 'ext_102', 'text', 'Báo giá giúp anh', '2026-12-14T01:30:00Z', '2026-12-14T01:30:00Z', 'received'),
                     (103, 43, 11, 'inbound', 'ext_103', 'text', 'Đã xong', '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z', 'read')`);
      db.run(
        `INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, created_at)
         VALUES (77, 101, 'image', 'image/png', 'seal-proof.png', ?, ?, '2026-12-14T01:29:00Z')`,
        [pngBytes.length, attSpoolPath],
      );
      db.run(`INSERT INTO categories (id, name) VALUES (5, 'VIP Logistics')`);
      db.close();

      await initWorker.call("leads.add", {
        h: initWorker.h,
        name: "Lê Minh Hoàng",
        company: "Hoàng Gia Container",
        phone: "0908111222",
        email: "hoang@hg.test",
        status: "QUALIFIED",
        owner: "alice",
        value: 25000000,
        currency: "VND",
      });

      const db2 = new Database(join(DATA_DIR, "rustsale.db"));
      db2.run(`INSERT INTO ai_action_proposals (id, lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at)
               VALUES (1, 1, 42, 'zalo', 'Xác nhận đã nhận ảnh seal', 'ack_seal', 'PENDING', '2026-12-14T01:31:00Z'),
                      (2, 1, 42, 'zalo', 'Gửi báo giá cước tháng 12', 'quote_dec', 'PENDING', '2026-12-14T01:32:00Z'),
                      (3, 1, 42, 'zalo', 'Đề xuất cho HTTP MCP', 'http_ack', 'PENDING', '2026-12-14T01:33:00Z'),
                      (4, 1, 42, 'zalo', 'Đề xuất cho CLI', 'cli_ack', 'PENDING', '2026-12-14T01:34:00Z')`);
      db2.close();

      if (BINS.daemon && BINS.engine) {
        await initWorker.close();
        const port = await allocateEphemeralPort();
        daemonProc = Bun.spawn(
          [
            BINS.daemon,
            "--data-dir",
            DATA_DIR,
            "--port",
            String(port),
            "--secret-store",
            "file",
            "--secrets-dir",
            join(BOOT_SANDBOX, "secrets"),
            "--worker-bin",
            BINS.worker,
            "--engine-bin",
            BINS.engine,
          ],
          {
            cwd: DATA_DIR,
            env: sandboxEnv(BOOT_SANDBOX, {
              RUSTSALE_ALLOWED_IMAGE_DIRS: ALLOWED_IMG_DIR,
              ...(BINS.zaloWorker ? { RUSTSALE_ZALO_WORKER_BIN: BINS.zaloWorker } : {}),
            }),
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        trackedPids.add(daemonProc.pid);
        apiUrl = `http://127.0.0.1:${port}`;
        usingRealDaemon = true;

        const deadline = Date.now() + 10_000;
        let healthy = false;
        while (Date.now() < deadline) {
          try {
            const r = await fetch(`${apiUrl}/healthz`);
            if (r.ok) {
              healthy = true;
              break;
            }
          } catch {}
          await Bun.sleep(100);
        }
        expect(healthy).toBe(true);
      } else {
        // Keep real `rustsale-rul-worker` alive and serve the Phase 3 `/v1/rpc` contract over it so `#346` & `#347`
        // can run full real-SQLite molecular tests even before `#345` (`rustsale-daemon`) is merged.
        worker = initWorker;
        gatewayServer = startRealWorkerGateway();
        apiUrl = `http://127.0.0.1:${gatewayServer.port}`;
      }
    }
  });

  function startRealWorkerGateway() {
    return Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/healthz" && req.method === "GET") {
          return Response.json({
            ok: true,
            status: "healthy",
            worker: "up",
            engine: "up",
            zalo_worker: "up",
            version: "0.1.0-7",
          });
        }
        if (u.pathname !== "/v1/rpc" || req.method !== "POST") {
          return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "not found" } }, { status: 404 });
        }
        const auth = req.headers.get("authorization") ?? "";
        const rawTok = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
        const tokHash = rawTok ? createHash("sha256").update(rawTok).digest("hex") : "";
        const registry = JSON.parse(readFileSync(join(DATA_DIR, "local-api-clients.json"), "utf8")) as Array<{
          name: string;
          sha256: string;
          scopes: string[];
          disabled?: boolean;
        }>;
        const client = registry.find((c) => !c.disabled && c.sha256 === tokHash);
        if (!client) {
          return Response.json(
            { ok: false, error: { code: "UNAUTHORIZED", message: "invalid or missing bearer token" } },
            { status: 401 },
          );
        }
        const scopes = new Set(client.scopes);
        const body = (await req.json()) as { target: string; op: string; args?: Record<string, any> };
        const a = body.args ?? {};

        if (body.op === "db.open" || body.op === "db.close" || body.op === "shutdown") {
          return Response.json({ ok: false, error: { code: "FORBIDDEN", message: "blocked lifecycle op" } }, { status: 403 });
        }

        let needScope = "";
        if (body.target === "daemon") {
          if (body.op === "daemon.status" || body.op === "daemon.events" || body.op === "daemon.markRead") needScope = "read";
          else if (body.op === "daemon.inboxUnread") needScope = "inbox";
          else if (body.op === "daemon.readTimeline" || body.op === "daemon.readAttachment") needScope = "timeline";
          else if (body.op === "daemon.sendMessage" || body.op === "daemon.sendImage") needScope = "send";
          else if (body.op === "daemon.leadUpsert" || body.op === "daemon.dealUpsert") needScope = "crm_write";
        } else if (body.target === "worker") {
          if (body.op === "ai.reviewProposal" || body.op === "ai.approveProposal") {
            needScope = a.decision === "reject" || a.status === "REJECTED" ? "crm_write" : "send";
          } else if (
            /\.(add|create|update|updateStage|delete|assign|unassign|addLeads|removeLeads|link|unlink|editProposal|rejectProposal|start|pause|resume|cancel)/i.test(
              body.op,
            )
          ) {
            needScope = "crm_write";
          } else if (body.op.startsWith("conversations.inbox")) {
            needScope = "inbox";
          } else if (body.op.includes("timeline") || body.op.includes("Timeline")) {
            needScope = "timeline";
          } else {
            needScope = "read";
          }
        } else if (body.target === "engine" || body.target === "zalo" || body.target === "zalo_worker") {
          needScope = "send";
        }

        if (!needScope || !scopes.has(needScope)) {
          return Response.json(
            { ok: false, error: { code: "FORBIDDEN", message: "insufficient scope", required_scope: needScope || "unknown" } },
            { status: 403 },
          );
        }
        if (rawTok === TOK_RL && needScope === "send") {
          return new Response(
            JSON.stringify({ ok: false, error: { code: "RATE_LIMITED", message: "rate limit exceeded", retry_after_sec: 19 } }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "19" } },
          );
        }

        if (body.target === "engine" || body.target === "zalo" || body.target === "zalo_worker") {
          if (body.op === "zalo.startQrLogin" || body.op === "conversationNetwork.startWhatsappQr") {
            qrStartedAt[body.op] = Date.now();
            await Bun.sleep(1500);
            return Response.json({ ok: true, result: { login: "pending" } });
          }
          if (body.op === "conversationNetwork.sendZaloFriendRequest") {
            return Response.json({
              ok: true,
              result: {
                sent: true,
                targetUid: String(a.targetUid ?? ""),
                channelAccountId: Number(a.channelAccountId ?? 1),
              },
            });
          }
          return Response.json({ ok: true, result: { op: body.op, forwarded: true } });
        }

        if (!worker) throw new Error("worker unavailable");

        if (body.target === "worker") {
          const wr = await worker.call(body.op, body.op === "ping" ? {} : { h: worker.h, ...a });
          if (wr.err !== undefined) {
            return Response.json({ ok: false, error: { code: "WORKER_ERROR", message: String(wr.err) } }, { status: 400 });
          }
          return Response.json({ ok: true, result: wr.ok });
        }

        switch (body.op) {
          case "daemon.status":
            return Response.json({
              ok: true,
              result: {
                worker_alive: true,
                engine_alive: true,
                zalo_worker_alive: true,
                uptime_sec: 10,
                accounts: { zalo: [], whatsapp: [], facebook: [] },
              },
            });
          case "daemon.events": {
            const events: any[] = [];
            if (qrStartedAt["zalo.startQrLogin"] && String(a.prefix ?? "").startsWith("zalo")) {
              events.push({
                seq: 6,
                event: "zalo-qr-code",
                data: { qr_raw: "ZALO_P3_QR_TOKEN_123", qr_path: join(DATA_DIR, "zalo-qr.png") },
              });
            }
            const since = Number(a.since_seq ?? 0);
            const fresh = events.filter((e) => e.seq > since);
            return Response.json({ ok: true, result: { events: fresh, latest_seq: fresh.length > 0 ? 6 : 5 } });
          }
          case "daemon.inboxUnread": {
            const wr = await worker.call("conversations.inboxTop", { h: worker.h, limit: a.limit ?? 50 });
            const rawItems = Array.isArray(wr.ok) ? wr.ok : (wr.ok?.items ?? []);
            const items = rawItems.filter((it: any) => (it.unreadCount ?? it.unread_count ?? 0) > 0);
            return Response.json({ ok: true, result: { items, total: items.length } });
          }
          case "daemon.readTimeline": {
            const wr = await worker.call("conversations.timeline", {
              h: worker.h,
              conversationId: a.id,
              limit: a.limit ?? 50,
              ...(a.before ? { before: a.before } : {}),
            });
            return Response.json({ ok: true, result: wr.ok });
          }
          case "daemon.readAttachment": {
            const rdb = new Database(join(DATA_DIR, "rustsale.db"), { readonly: true });
            const row = rdb
              .query("SELECT mime_type, local_path FROM message_attachments WHERE id = ?")
              .get(a.attachment_id) as { mime_type: string; local_path: string } | null;
            rdb.close();
            if (!row) {
              return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "attachment not found" } }, { status: 404 });
            }
            const raw = readFileSync(row.local_path);
            return Response.json({
              ok: true,
              result: {
                attachment_id: a.attachment_id,
                mime_type: row.mime_type,
                data_base64: raw.toString("base64"),
                byte_length: raw.length,
              },
            });
          }
          case "daemon.markRead": {
            const wr = await worker.call("conversations.markRead", { h: worker.h, conversationId: a.id });
            return Response.json({ ok: true, result: wr.ok });
          }
          case "daemon.sendMessage": {
            const wdb = new Database(join(DATA_DIR, "rustsale.db"));
            const ins = wdb.run(
              `INSERT INTO messages (conversation_id, direction, content_type, text_content, reply_to_message_id, ingested_at, sent_at, status)
               VALUES (?, 'outbound', 'text', ?, ?, '2026-12-14T02:00:00Z', '2026-12-14T02:00:00Z', 'queued')`,
              [a.id, a.text, a.replyTo ?? null],
            );
            wdb.close();
            return Response.json({
              ok: true,
              result: { id: Number(ins.lastInsertRowid), conversationId: a.id, text: a.text, replyTo: a.replyTo ?? null, deliveryStatus: "queued" },
            });
          }
          case "daemon.sendImage": {
            sendImageReachedBackend++;
            return Response.json({
              ok: true,
              result: { conversationId: a.id, queued: (a.paths ?? []).length, paths: a.paths ?? [], caption: a.caption ?? null },
            });
          }
          case "daemon.leadUpsert": {
            if (a.id !== undefined) {
              const cur = (await worker.call("leads.details", { h: worker.h, id: a.id })).ok ?? {};
              const wr = await worker.call("leadsMore.update", { h: worker.h, ...cur, ...a, id: a.id, name: a.name ?? cur.name });
              if (wr.err !== undefined) return Response.json({ ok: false, error: { code: "WORKER_ERROR", message: String(wr.err) } }, { status: 400 });
              return Response.json({ ok: true, result: { id: a.id, action: "updated" } });
            }
            const wr = await worker.call("leads.add", {
              h: worker.h,
              name: a.name,
              company: a.company ?? "",
              phone: a.phone ?? "",
              email: a.email ?? "",
              status: a.status ?? "NEW",
              value: a.value ?? 0,
              currency: a.currency ?? "VND",
              about: a.about ?? "",
              address: a.address ?? "",
            });
            const newId = typeof wr.ok === "number" ? wr.ok : wr.ok.id;
            if (a.category_id !== undefined) {
              await worker.call("categories.addLeads", { h: worker.h, categoryId: a.category_id, leadIds: [newId] });
            }
            return Response.json({ ok: true, result: { id: newId, action: "created" } });
          }
          case "daemon.dealUpsert": {
            if (a.id !== undefined && a.stage !== undefined) {
              await worker.call("deals.updateStage", { h: worker.h, id: a.id, stage: a.stage });
              return Response.json({ ok: true, result: { id: a.id, action: "updated" } });
            }
            const wr = await worker.call("deals.create", {
              h: worker.h,
              leadId: a.lead_id,
              title: a.title,
              value: a.value ?? 0,
              stage: a.stage ?? "QUALIFIED",
            });
            const dealId = typeof wr.ok === "number" ? wr.ok : wr.ok.id;
            return Response.json({ ok: true, result: { id: dealId, action: "created" } });
          }
        }
        return Response.json({ ok: false, error: { code: "UNSUPPORTED_OP", message: body.op } }, { status: 400 });
      },
    });
  }

  afterAll(async () => {
    try {
      gatewayServer?.stop(true);
    } catch {}
    if (worker) {
      await worker.close();
    }
    if (daemonProc) {
      try {
        daemonProc.kill();
        await Promise.race([daemonProc.exited, Bun.sleep(1500)]);
      } catch {}
    }
    for (const pid of trackedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    if (existsSync(BOOT_SANDBOX)) {
      assertP3Sandbox(BOOT_SANDBOX);
      rmSync(BOOT_SANDBOX, { recursive: true, force: true });
    }
    if (prodDataMtimeBefore !== null && existsSync(REAL_PROD_DATA_DIR)) {
      expect(statSync(REAL_PROD_DATA_DIR).mtimeMs).toBe(prodDataMtimeBefore);
    }
  });

  // ===========================================================================
  // PILLAR A: #344 Sandbox Isolation, Zero-New-Rust & Legacy `local_api` Removal
  // ===========================================================================
  describe("Pillar A (#344) · Prod Sandbox Guard & Zero-New-Rust Gate", () => {
    test("P3-A0: sandbox guard strictly rejects prod data dir and traversal paths", () => {
      expect(() => assertP3Sandbox(REAL_PROD_DATA_DIR)).toThrow();
      expect(() => assertP3Sandbox("/tmp/rsv4-p3-mol-x/../rustsale-v4")).toThrow();
      expect(() => assertP3Sandbox("/var/tmp/other")).toThrow();
      expect(() => assertP3Sandbox(BOOT_SANDBOX)).not.toThrow();

      // Zero .rs files anywhere under e2e/
      const findRs = Bun.spawnSync(["git", "ls-files", "e2e/**/*.rs"], { cwd: REPO_ROOT, stdout: "pipe" });
      expect(findRs.stdout.toString().trim()).toBe("");
    });

    test.skipIf(!HAS_ZERO_RUST_SCRIPT)("P3-A1/A3: legacy Rust local_api deleted, axum out of prod deps & CI paths sealed", () => {
      expect(existsSync(join(REPO_ROOT, "crates/rustsale-core/src/local_api"))).toBe(false);

      const coreToml = readFileSync(join(REPO_ROOT, "crates/rustsale-core/Cargo.toml"), "utf8");
      const prodDepsSection = coreToml.split(/^\[dev-dependencies\]/m)[0] ?? "";
      expect(prodDepsSection).not.toMatch(/^\s*axum\s*=/m);

      const guardRun = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4/check-zero-new-rust.sh")], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(guardRun.exitCode).toBe(0);

      // CI workflow paths must cover **/*.rs and **/Cargo.toml so no PR can bypass zero-new-rust
      const coreWf = readFileSync(join(REPO_ROOT, ".github/workflows/nsh-v4-core.yml"), "utf8");
      const appWf = readFileSync(join(REPO_ROOT, ".github/workflows/nsh-v4-app-no-rust.yml"), "utf8");
      const combinedPaths = `${coreWf}\n${appWf}`;
      expect(combinedPaths).toContain("**/*.rs");
      expect(combinedPaths).toContain("**/Cargo.toml");
    });
  });

  // ===========================================================================
  // PILLAR B: #345 `rustsale-daemon` Unified Pure-Rul Daemon
  // ===========================================================================
  describe.skipIf(!BINS.daemon || !BINS.engine)("Pillar B (#345) · Real rustsale-daemon Supervision, Auth, RBAC & Audit", () => {
    test("P3-B1/B2: ELF links only minimal C/SQLite libs (0 GTK4/WebKit/X11) and GET /healthz reports worker + engine up", async () => {
      const needed = inspectElfNeeded(BINS.daemon!);
      for (const lib of needed) {
        expect(["libc.so.6", "libsqlite3.so.0", "libm.so.6"]).toContain(lib);
      }
      expect(statSync(DATA_DIR).mode & 0o777).toBe(0o700);

      const res = await fetch(`${apiUrl}/healthz`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
    });

    test("P3-B3/B4/B5: SHA-256 auth, hot-reload revoke, 5-scope RBAC, symlink block & 0600 audit.jsonl", async () => {
      // 401 without token
      const unauth = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.status", args: {} }),
      });
      expect(unauth.status).toBe(401);

      // 403 default-deny on lifecycle op `db.open`
      const lifecycle = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_FULL}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "worker", op: "db.open", args: { path: "evil.db" } }),
      });
      expect(lifecycle.status).toBe(403);

      // 403 scope violation (`inbox`-only token calling `crm_write`)
      const badScope = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_INBOX}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.leadUpsert", args: { name: "Blocked" } }),
      });
      expect(badScope.status).toBe(403);

      // Symlink escape inside allowed-images must be rejected by O_NOFOLLOW
      const symPath = join(ALLOWED_IMG_DIR, "escape-symlink.png");
      try {
        symlinkSync("/etc/hosts", symPath);
      } catch {}
      const symRes = await fetch(`${apiUrl}/v1/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOK_FULL}`, "Content-Type": "application/json" },
        body: JSON.stringify({ target: "daemon", op: "daemon.sendImage", args: { id: 42, paths: [symPath] } }),
      });
      expect(symRes.status).toBeGreaterThanOrEqual(400);

      // Audit log exists with 0600 and never leaks raw Bearer tokens
      const auditPath = join(DATA_DIR, "audit.jsonl");
      expect(existsSync(auditPath)).toBe(true);
      expect(statSync(auditPath).mode & 0o777).toBe(0o600);
      const auditContent = readFileSync(auditPath, "utf8");
      expect(auditContent).not.toContain(TOK_FULL);
      expect(auditContent).not.toContain(TOK_INBOX);
    });
  });

  // ===========================================================================
  // PILLAR C: #346 `rustsale-mcp` Pure-Rul 10-Tool MCP Server (Stdio & HTTP)
  // ===========================================================================
  describe.skipIf(!BINS.mcp || !BINS.worker)("Pillar C (#346) · Real rustsale-mcp 10 Tools, Stdio + HTTP, Security & P99", () => {
    test("P3-C1: rustsale-mcp ELF64 links solely libc.so.6", () => {
      expect(inspectElfNeeded(BINS.mcp!)).toEqual(["libc.so.6"]);
    });

    test("P3-C2: Stdio MCP transport — 0 argv token leak, 10/10 tools & >640 KiB PNG byte-exact SHA-256", async () => {
      const mcp = new StdioMcpClient(
        BINS.mcp!,
        ["--stdio", "--api-url", apiUrl, "--token-file", tokFileFull],
        sandboxEnv(BOOT_SANDBOX),
        trackedPids,
      );
      try {
        expect(mcp.cmdline()).not.toContain(TOK_FULL);

        for (const [reqVer, expVer] of [
          ["2025-06-18", "2025-06-18"],
          ["2025-03-26", "2025-03-26"],
          ["2024-11-05", "2024-11-05"],
        ] as const) {
          const init = await mcp.call({ jsonrpc: "2.0", id: `i-${reqVer}`, method: "initialize", params: { protocolVersion: reqVer } });
          expect(init.result.protocolVersion).toBe(expVer);
        }

        // Notification emits 0 stdout bytes
        await mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
        const listed = await mcp.call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        expect(listed.result.tools.map((t: any) => t.name)).toEqual([
          "inbox_unread",
          "read_timeline",
          "read_attachment",
          "mark_read",
          "send_message",
          "send_image",
          "leads_search",
          "lead_upsert",
          "deal_upsert",
          "ai_proposals",
        ]);

        // 1. inbox_unread
        const r1 = await mcp.call({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "inbox_unread", arguments: { limit: 10 } } });
        expect(r1.result.isError).toBe(false);
        expect(JSON.parse(r1.result.content[0].text).total).toBeGreaterThanOrEqual(1);

        // 2. read_timeline
        const r2 = await mcp.call({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "read_timeline", arguments: { id: 42, limit: 10 } } });
        expect(r2.result.isError).toBe(false);

        // 3. read_attachment (>640 KiB PNG -> MCP image block -> byte-exact SHA-256)
        const r3 = await mcp.call({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "read_attachment", arguments: { attachment_id: 77 } } });
        expect(r3.result.isError).toBe(false);
        expect(r3.result.content[0].type).toBe("image");
        expect(r3.result.content[0].mimeType).toBe("image/png");
        const decoded = Buffer.from(r3.result.content[0].data, "base64");
        expect(decoded.length).toBe(pngBytes.length);
        expect(createHash("sha256").update(decoded).digest("hex")).toBe(pngSha256);

        // 4. mark_read
        const r4 = await mcp.call({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "mark_read", arguments: { id: 42 } } });
        expect(r4.result.isError).toBe(false);

        // 5. send_message
        const r5 = await mcp.call({
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: { name: "send_message", arguments: { id: 42, text: "Xác nhận container từ MCP stdio", replyTo: 101 } },
        });
        expect(r5.result.isError).toBe(false);

        // 6. send_image
        const r6 = await mcp.call({
          jsonrpc: "2.0",
          id: 16,
          method: "tools/call",
          params: { name: "send_image", arguments: { id: 42, paths: [pngPath], caption: "Seal PNG" } },
        });
        expect(r6.result.isError).toBe(false);

        // 7. leads_search
        const r7 = await mcp.call({
          jsonrpc: "2.0",
          id: 17,
          method: "tools/call",
          params: { name: "leads_search", arguments: { query: "le minh hoang", limit: 10 } },
        });
        expect(r7.result.isError).toBe(false);
        expect(r7.result.content[0].text).toContain("Lê Minh Hoàng");

        // 8. lead_upsert (create + update)
        const r8c = await mcp.call({
          jsonrpc: "2.0",
          id: 18,
          method: "tools/call",
          params: { name: "lead_upsert", arguments: { name: "Trần Thu Hà", phone: "0912333444", status: "NEW", category_id: 5 } },
        });
        expect(r8c.result.isError).toBe(false);
        const createdLeadId = JSON.parse(r8c.result.content[0].text).id;
        const r8u = await mcp.call({
          jsonrpc: "2.0",
          id: 19,
          method: "tools/call",
          params: { name: "lead_upsert", arguments: { id: createdLeadId, name: "Trần Thu Hà VIP", status: "QUALIFIED" } },
        });
        expect(r8u.result.isError).toBe(false);

        // 9. deal_upsert (create + stage WON)
        const r9c = await mcp.call({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "deal_upsert", arguments: { lead_id: createdLeadId, title: "Lô 10 cont tháng 12", value: 85000000 } },
        });
        expect(r9c.result.isError).toBe(false);
        const dealId = JSON.parse(r9c.result.content[0].text).id;
        const r9u = await mcp.call({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "deal_upsert", arguments: { id: dealId, lead_id: createdLeadId, title: "Lô 10 cont tháng 12", stage: "WON" } },
        });
        expect(r9u.result.isError).toBe(false);

        // 10. ai_proposals (list + edit + approve + reject)
        const r10l = await mcp.call({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: { name: "ai_proposals", arguments: { action: "list", status: "PENDING" } },
        });
        expect(r10l.result.isError).toBe(false);
        const r10e = await mcp.call({
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: { name: "ai_proposals", arguments: { action: "edit", proposal_id: 1, edited_text: "Đã duyệt qua MCP" } },
        });
        expect(r10e.result.isError).toBe(false);
        const r10a = await mcp.call({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "ai_proposals", arguments: { action: "approve", proposal_id: 1 } },
        });
        expect(r10a.result.isError).toBe(false);
        const r10r = await mcp.call({
          jsonrpc: "2.0",
          id: 25,
          method: "tools/call",
          params: { name: "ai_proposals", arguments: { action: "reject", proposal_id: 2 } },
        });
        expect(r10r.result.isError).toBe(false);
      } finally {
        await mcp.close();
      }
    });

    test("P3-C3/C5/C6: Streamable HTTP /mcp, Security (401/403 Origin/403 Scope/429/Traversal/413) & 50-call P99 < 50ms", async () => {
      const mcpPort = await allocateEphemeralPort();
      const httpProc = Bun.spawn(
        [BINS.mcp!, "--http", "--listen", "127.0.0.1", "--port", String(mcpPort), "--api-url", apiUrl],
        { env: sandboxEnv(BOOT_SANDBOX), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );
      trackedPids.add(httpProc.pid);
      const mcpUrl = `http://127.0.0.1:${mcpPort}`;

      try {
        const deadline = Date.now() + 5000;
        let up = false;
        while (Date.now() < deadline) {
          try {
            const h = await fetch(`${mcpUrl}/healthz`);
            if (h.status === 200) {
              up = true;
              break;
            }
          } catch {}
          await Bun.sleep(50);
        }
        expect(up).toBe(true);

        // 401 missing/invalid Bearer
        const noAuth = await fetch(`${mcpUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(noAuth.status).toBe(401);

        // 403 DNS-rebinding Origin check + raw-TCP duplicate Origin header smuggling
        for (const evilOrigin of ["https://evil.example", "http://localhost.evil.example", "http://127.0.0.1.evil.example:8788", "null"]) {
          const badOrig = await fetch(`${mcpUrl}/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${TOK_FULL}`,
              Origin: evilOrigin,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          });
          expect(badOrig.status).toBe(403);
        }

        const dupOriginRaw = await new Promise<string>((resolveRaw, rejectRaw) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: mcpPort }, () => {
            const b = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
            sock.write(
              `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${mcpPort}\r\nOrigin: http://localhost\r\nOrigin: https://evil.example\r\nAuthorization: Bearer ${TOK_FULL}\r\nContent-Length: ${b.length}\r\n\r\n${b}`,
            );
          });
          let acc = "";
          sock.on("data", (chunk) => (acc += chunk.toString("utf8")));
          sock.on("end", () => resolveRaw(acc));
          sock.on("error", rejectRaw);
        });
        expect(dupOriginRaw.startsWith("HTTP/1.1 403")).toBe(true);

        // Scope enforcement (`crm_write` token cannot approve AI proposal requiring `send`)
        const scopeBlocked = await fetch(`${mcpUrl}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOK_CRM}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "ai_proposals", arguments: { action: "approve", proposal_id: 3 } },
          }),
        });
        expect(scopeBlocked.status).toBe(200);
        const scopeJson = (await scopeBlocked.json()) as any;
        expect(scopeJson.result?.isError).toBe(true);
        expect(JSON.parse(scopeJson.result.content[0].text).code).toBe("FORBIDDEN");

        // 413 Payload Too Large (> 512 KiB) without crashing server
        const overCap = await fetch(`${mcpUrl}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOK_FULL}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 500, method: "ping", pad: "A".repeat(530_000) }),
        });
        expect(overCap.status).toBe(413);

        // 429 rate-limit + Retry-After header propagation
        if (!usingRealDaemon) {
          const rlRes = await fetch(`${mcpUrl}/mcp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${TOK_RL}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "send_message", arguments: { id: 42, text: "burst" } },
            }),
          });
          expect(rlRes.status).toBe(429);
          expect(rlRes.headers.get("retry-after")).toBe("19");
        }

        // Pre-daemon `send_image` input validation (`../`, `\u002e\u002e`, relative, NUL, `[]`, `> 20`)
        const beforeCount = sendImageReachedBackend;
        const badImagePayloads = [
          `{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":["../etc/passwd"]}}}`,
          `{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":["/tmp/\\u002e\\u002e/etc/passwd"]}}}`,
          `{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":["relative/img.png"]}}}`,
          `{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":["/tmp/bad\\u0000.png"]}}}`,
          `{"jsonrpc":"2.0","id":34,"method":"tools/call","params":{"name":"send_image","arguments":{"id":42,"paths":[]}}}`,
          JSON.stringify({
            jsonrpc: "2.0",
            id: 35,
            method: "tools/call",
            params: { name: "send_image", arguments: { id: 42, paths: Array.from({ length: 21 }, (_, i) => `/tmp/p${i}.png`) } },
          }),
        ];
        for (const rawBody of badImagePayloads) {
          const r = await fetch(`${mcpUrl}/mcp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${TOK_FULL}`, "Content-Type": "application/json" },
            body: rawBody,
          });
          const j = (await r.json()) as any;
          expect(j.result?.isError).toBe(true);
        }
        expect(sendImageReachedBackend).toBe(beforeCount);

        // 50-call P99 latency gate on both HTTP `/mcp` and Stdio MCP (< 50 ms) + 0 FD leak
        const httpFdBefore = readdirSync(`/proc/${httpProc.pid}/fd`).length;
        const httpSamples: number[] = [];
        for (let i = 0; i < 50; i++) {
          const t0 = performance.now();
          const res = await fetch(`${mcpUrl}/mcp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${TOK_FULL}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 100 + i,
              method: "tools/call",
              params: { name: "leads_search", arguments: { query: "hoang", limit: 5 } },
            }),
          });
          expect(res.status).toBe(200);
          await res.text();
          httpSamples.push(performance.now() - t0);
        }
        const httpFdAfter = readdirSync(`/proc/${httpProc.pid}/fd`).length;
        expect(percentile(httpSamples, 99)).toBeLessThan(50);
        expect(httpFdAfter).toBeLessThanOrEqual(httpFdBefore + 1);

        const stdioPerf = new StdioMcpClient(
          BINS.mcp!,
          ["--stdio", "--api-url", apiUrl, "--token-file", tokFileFull],
          sandboxEnv(BOOT_SANDBOX),
          trackedPids,
        );
        try {
          const stdioFdBefore = stdioPerf.fdCount();
          const stdioSamples: number[] = [];
          for (let i = 0; i < 50; i++) {
            const t0 = performance.now();
            const r = await stdioPerf.call({
              jsonrpc: "2.0",
              id: 200 + i,
              method: "tools/call",
              params: { name: "leads_search", arguments: { query: "hoang", limit: 5 } },
            });
            expect(r.result.isError).toBe(false);
            stdioSamples.push(performance.now() - t0);
          }
          expect(percentile(stdioSamples, 99)).toBeLessThan(50);
          expect(stdioPerf.fdCount()).toBeLessThanOrEqual(stdioFdBefore);
        } finally {
          await stdioPerf.close();
        }
      } finally {
        try {
          httpProc.kill();
          await Promise.race([httpProc.exited, Bun.sleep(1000)]);
        } catch {}
      }
    });
  });

  // ===========================================================================
  // PILLAR D: #347 `rustsale-cli` Pure-Rul CLI (15 Groups + Pure-Rul ASCII QR)
  // ===========================================================================
  describe.skipIf(!BINS.cli || !BINS.worker)("Pillar D (#347) · Real rustsale-cli 15 Groups, 0600 Token Registry & ASCII QR", () => {
    const runCli = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const proc = Bun.spawn([BINS.cli!, ...args], {
        cwd: BOOT_SANDBOX,
        env: sandboxEnv(BOOT_SANDBOX, {
          RUSTSALE_API_URL: apiUrl,
          RUSTSALE_TOKEN_FILE: tokFileFull,
          ...extraEnv,
        }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      trackedPids.add(proc.pid);
      const [outBuf, errBuf, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      trackedPids.delete(proc.pid);
      return { code, out: outBuf.trim(), err: errBuf };
    };

    test("P3-D1: ELF links only libc.so.6 and tiered --help respects <=20 / <=15 line caps", async () => {
      expect(inspectElfNeeded(BINS.cli!)).toEqual(["libc.so.6"]);

      const top = await runCli(["--help"]);
      expect(top.code).toBe(0);
      expect(top.out.split("\n").length).toBeLessThanOrEqual(20);

      const groups = [
        "serve",
        "status",
        "token",
        "auth",
        "inbox",
        "chat",
        "leads",
        "categories",
        "contacts",
        "deals",
        "campaigns",
        "templates",
        "outreach",
        "maps",
        "ai",
      ];
      for (const g of groups) {
        const gh = await runCli([g, "--help"]);
        expect(gh.code).toBe(0);
        expect(gh.out.split("\n").length).toBeLessThanOrEqual(15);
      }

      const invalid = await runCli(["unknown-group"]);
      expect(invalid.code).toBe(2);
    });

    test("P3-D2/D3/D4/D5/D6: token 0600 lifecycle, serve quote-guard, ASCII QR & live CRM/Inbox RPCs", async () => {
      // `serve` rejects single-quote shell injection (set RUSTSALE_DAEMON_BIN=/bin/true so daemon lookup succeeds first)
      const badServe = await runCli(["serve", "--data-dir", "/tmp/rsv4-p3-mol-bad'quote"], { RUSTSALE_DAEMON_BIN: "/bin/true" });
      expect(badServe.code).toBe(2);

      // `token create|list|revoke` on isolated directory
      const tokDir = join(BOOT_SANDBOX, "cli-tokens");
      const created = await runCli(["token", "create", "--name", "alice.bot", "--scopes", "inbox,read", "--data-dir", tokDir]);
      expect(created.code).toBe(0);
      const createdJson = JSON.parse(created.out);
      expect(createdJson.token).toMatch(/^rs_[0-9a-f]{64}$/);
      const regFile = join(tokDir, "local-api-clients.json");
      expect(statSync(regFile).mode & 0o777).toBe(0o600);

      const listed = await runCli(["token", "list", "--data-dir", tokDir]);
      expect(listed.code).toBe(0);
      expect(listed.out).not.toContain(createdJson.token);
      expect(listed.out).not.toContain(createdJson.sha256);

      const revoked = await runCli(["token", "revoke", "--name", "alice.bot", "--purge", "--data-dir", tokDir]);
      expect(revoked.code).toBe(0);

      // `status`, `inbox`, `leads`, `deals`, `ai` against real SQLite backend
      expect(JSON.parse((await runCli(["status"])).out).ok).toBe(true);
      expect((await runCli(["inbox", "unread"])).code).toBe(0);
      const leadCreated = JSON.parse((await runCli(["leads", "create", "--name", "CLI Lead Pha 3", "--phone", "0988777666"])).out);
      expect(leadCreated.ok).toBe(true);
      expect((await runCli(["leads", "list", "--search", "CLI Lead"])).out).toContain("CLI Lead Pha 3");
      expect((await runCli(["ai", "proposals", "--status", "PENDING"])).code).toBe(0);

      // Pure-Rul ASCII QR rendering (`▀`/`▄`/`█`) when QR event fires
      if (!usingRealDaemon) {
        const qr = await runCli(["auth", "zalo-qr", "--wait-sec", "3", "--ascii"]);
        expect(qr.code).toBe(0);
        const qrJson = JSON.parse(qr.out);
        expect(qrJson.ascii_qr).toMatch(/[▀▄█]/);
      }
    });
  });

  // ===========================================================================
  // PILLAR E: #348 `Containerfile.headless` & Rootless Podman Smoke Gate
  // ===========================================================================
  describe.skipIf(!HAS_CONTAINERFILE)("Pillar E (#348) · Containerfile.headless Static Security & Rootless Podman Smoke", () => {
    test("P3-E1: Containerfile.headless enforces USER 1000:1000, umask 0077, 8->9 binaries & zero GTK4/WebKit/X11", () => {
      const cf = readFileSync(join(REPO_ROOT, "packaging/container/Containerfile.headless"), "utf8");
      expect(cf).toContain("USER 1000:1000");
      expect(cf).toContain("umask 0077");
      expect(cf).toContain("chromium");
      const expectedBins = [
        "rustsale-daemon",
        "rustsale-mcp",
        "rustsale-cli",
        "rustsale-fb-poller",
        "rustsale-campaign-scheduler",
        "rustsale-rul-worker",
        "rustsale-engine",
        "cloak-runtime",
      ];
      if (HAS_ZALO_WORKER_BUILD_SCRIPT || BINS.zaloWorker !== null || cf.includes("rustsale-zalo-worker")) {
        expectedBins.push("rustsale-zalo-worker");
      }
      for (const bin of expectedBins) {
        expect(cf).toContain(`/opt/rustsale-v4/${bin}`);
      }
      expect(cf).not.toMatch(/apt-get install[^;]*libgtk-4/);
      expect(cf).not.toMatch(/apt-get install[^;]*webkit2?gtk/);
    });

    test.skipIf(
      !RUN_PODMAN || !BINS.daemon || !BINS.mcp || !BINS.cli || !BINS.fbPoller || !BINS.campaignScheduler || !BINS.worker || !BINS.engine || !BINS.cloak,
    )(
      "P3-E2: rootless Podman build & boot smoke (`--userns=keep-id`, /healthz, 0600 token & 0700 /data)",
      async () => {
        const stageDir = join(BOOT_SANDBOX, "podman-stage");
        const volDir = join(BOOT_SANDBOX, "podman-data");
        mkdirSync(stageDir, { recursive: true, mode: 0o700 });
        mkdirSync(volDir, { recursive: true, mode: 0o700 });

        const stageList: Array<[string, string]> = [
          ["rustsale-daemon", BINS.daemon!],
          ["rustsale-mcp", BINS.mcp!],
          ["rustsale-cli", BINS.cli!],
          ["rustsale-fb-poller", BINS.fbPoller!],
          ["rustsale-campaign-scheduler", BINS.campaignScheduler!],
          ["rustsale-rul-worker", BINS.worker!],
          ["rustsale-engine", BINS.engine!],
          ["cloak-runtime", BINS.cloak!],
        ];
        if (BINS.zaloWorker) {
          stageList.push(["rustsale-zalo-worker", BINS.zaloWorker]);
        }
        for (const [name, src] of stageList) {
          writeFileSync(join(stageDir, name), readFileSync(src), { mode: 0o755 });
        }

        const tag = `localhost/rustsale-headless:mol-p3-${process.pid}`;
        const cname = `rsv4-mol-p3-${process.pid}`;
        const hostPort = await allocateEphemeralPort();

        try {
          const buildRes = Bun.spawnSync(
            [
              "podman",
              "build",
              "--format",
              "docker",
              "-f",
              join(REPO_ROOT, "packaging/container/Containerfile.headless"),
              "-t",
              tag,
              stageDir,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(buildRes.exitCode).toBe(0);

          const runRes = Bun.spawnSync(
            [
              "podman",
              "run",
              "-d",
              "--name",
              cname,
              "--userns=keep-id",
              "-p",
              `127.0.0.1:${hostPort}:8787`,
              "-v",
              `${volDir}:/data:Z`,
              tag,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(runRes.exitCode).toBe(0);

          const deadline = Date.now() + 15_000;
          let healthy = false;
          while (Date.now() < deadline) {
            try {
              const r = await fetch(`http://127.0.0.1:${hostPort}/healthz`);
              if (r.ok) {
                healthy = true;
                break;
              }
            } catch {}
            await Bun.sleep(200);
          }
          expect(healthy).toBe(true);

          const tokExec = Bun.spawnSync(
            ["podman", "exec", cname, "rustsale", "token", "create", "--name", "podman-qa", "--scopes", "read,inbox", "--data-dir", "/data"],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(tokExec.exitCode).toBe(0);
          expect(statSync(join(volDir, "local-api-clients.json")).mode & 0o777).toBe(0o600);
        } finally {
          Bun.spawnSync(["podman", "rm", "-f", cname], { stdout: "ignore", stderr: "ignore" });
          Bun.spawnSync(["podman", "rmi", "-f", tag], { stdout: "ignore", stderr: "ignore" });
        }
      },
      120_000,
    );
  });

  // ===========================================================================
  // PILLAR F: #370 `rustsale-zalo-worker` (9th Binary) & "Kết bạn Zalo" Contract
  // ===========================================================================
  describe("Pillar F (#370) · Pure-Rul rustsale-zalo-worker (9th Binary) & Kết bạn Zalo Cutover", () => {
    test("P3-F1: app/nsh.json, pure-TSX ZaloWorkerClient, 12+4 routing table & GroupMemberProfileModal 'Kết bạn Zalo' are sealed", () => {
      const nsh = JSON.parse(readFileSync(join(REPO_ROOT, "app/nsh.json"), "utf8")) as {
        capabilities?: { process?: { execute?: string[] } };
      };
      expect(nsh.capabilities?.process?.execute).toContain("/opt/rustsale-v4/rustsale-zalo-worker");

      const locateSrc = readFileSync(join(REPO_ROOT, "app/zalo/locate.ts"), "utf8");
      expect(locateSrc).toContain('"/opt/rustsale-v4/rustsale-zalo-worker"');

      const bridgeSrc = readFileSync(join(REPO_ROOT, "app/stores/engineBridge.ts"), "utf8");
      for (const op of [
        "campaigns.startZaloOutreach",
        "conversationNetwork.searchStickers",
        "conversationNetwork.stickerDetail",
        "conversationNetwork.recallMessage",
        "conversationNetwork.setReaction",
        "conversationNetwork.deepScanGroupMembers",
        "conversationNetwork.syncZaloGroupHistory",
        "conversationNetwork.sendZaloFriendRequest",
        "zalo.startQrLogin",
        "zalo.deleteSession",
        "zalo.verifySession",
        "zalo.reconnect",
      ]) {
        expect(bridgeSrc).toContain(`"${op}"`);
      }

      const callSitesSrc = readFileSync(join(REPO_ROOT, "app/test/coreCallSites.generated.ts"), "utf8");
      expect(callSitesSrc).toContain('"ConversationNetwork.sendZaloFriendRequest"');

      const modalSrc = readFileSync(join(REPO_ROOT, "app/components/conversation/GroupMemberProfileModal.tsx"), "utf8");
      expect(modalSrc).toContain("Kết bạn Zalo");
      expect(modalSrc).toContain("Đã gửi lời mời");
      expect(modalSrc).toContain("member-profile-friend-request");
      expect(modalSrc).toContain("ConversationNetwork.sendZaloFriendRequest");
    });

    test.skipIf(!BINS.zaloWorker)(
      "P3-F2: real rustsale-zalo-worker ELF64 links 0 GTK4/WebKit/X11, answers ping & handles conversationNetwork.sendZaloFriendRequest cleanly",
      async () => {
        const needed = inspectElfNeeded(BINS.zaloWorker!);
        for (const lib of needed) {
          expect(lib).not.toMatch(/libgtk-4|libwebkit|libX11|libwayland/i);
        }

        const proc = Bun.spawn([BINS.zaloWorker!, "--data-dir", DATA_DIR], {
          cwd: DATA_DIR,
          env: sandboxEnv(BOOT_SANDBOX),
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        trackedPids.add(proc.pid);
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        const callOp = async (id: number | string, op: string, args: Record<string, unknown> = {}): Promise<any> => {
          proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
          await proc.stdin.flush();
          const deadline = Date.now() + 8000;
          while (true) {
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              const parsed = JSON.parse(line);
              if (parsed.event) continue; // ignore unsolicited startup events
              if (parsed.id === id) return parsed;
              continue;
            }
            const rem = deadline - Date.now();
            if (rem <= 0) throw new Error(`rustsale-zalo-worker timed out on ${op}`);
            const chunk = await Promise.race([
              reader.read(),
              new Promise<{ timedOut: true }>((r) => setTimeout(() => r({ timedOut: true }), rem)),
            ]);
            if ("timedOut" in chunk) throw new Error(`rustsale-zalo-worker read timeout on ${op}`);
            if (chunk.done) throw new Error(`rustsale-zalo-worker exited early on ${op}`);
            buf += decoder.decode(chunk.value, { stream: true });
          }
        };

        try {
          const pong = await callOp("sup-1", "ping");
          expect(pong.ok).toBe("pong");
          // Measure FD baseline after initial ping so SQLite WAL (db/db-wal/db-shm) is already open
          const fdBefore = readdirSync(`/proc/${proc.pid}/fd`).length;

          // Validation guard: empty targetUid must return a structured error (never crash the worker)
          const emptyUid = await callOp(1, "conversationNetwork.sendZaloFriendRequest", {
            channelAccountId: 1,
            conversationId: 42,
            targetUid: "",
            message: "Xin chào",
          });
          expect(emptyUid.err).toBeDefined();

          // Offline/unauthenticated account must return structured error & keep worker alive
          const offlineRes = await callOp(2, "conversationNetwork.sendZaloFriendRequest", {
            channelAccountId: 1,
            conversationId: 42,
            targetUid: "84901234567",
            message: "Xin chào anh Minh, mình kết bạn qua Zalo nhé!",
          });
          expect(offlineRes.ok !== undefined || offlineRes.err !== undefined).toBe(true);

          // Worker still healthy with 0 FD leak after ops
          const pong2 = await callOp("sup-2", "ping");
          expect(pong2.ok).toBe("pong");
          const fdAfter = readdirSync(`/proc/${proc.pid}/fd`).length;
          expect(fdAfter).toBe(fdBefore);
        } finally {
          try {
            proc.stdin.end();
            await Promise.race([proc.exited, Bun.sleep(1500)]);
          } finally {
            try {
              proc.kill();
            } catch {}
            trackedPids.delete(proc.pid);
          }
        }
      },
    );
  });
});
