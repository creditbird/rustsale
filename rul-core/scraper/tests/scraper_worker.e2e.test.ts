/**
 * RS-V4 #380 (M3, Epic #131): End-to-End Test Suite for `rustsale-scraper-worker`
 *
 * Tests the compiled pure-Rul v1.3.1 binary (`scripts/v4/build-rul-scraper-worker.sh`):
 *  - Binary sanity: --version, ldd (0 missing, 0 GUI/GTK/WebKit/X11 libs)
 *  - NET-1: facebook.discoverPages, facebook.saveAccount (AES-256-GCM decrypt parity with fb_vault.rul,
 *    zero plaintext token leakage, spent pageRef -> -110), catalog.loadCountry (GeoNames ZIP via zip.rul
 *    + catalog-progress events + catalog.db verification)
 *  - SSRF Guard: rejects cloud metadata (169.254.169.254), RFC1918 (10/8, 192.168/16), non-allowlist HTTP,
 *    and HTTP 302 redirects with -112
 *  - Google Maps & Bounds (all 12 ops): runtimeStatus, prepareRuntime, planGrid, resolveBounds, geocodeBbox,
 *    createJob -> resumeJob -> non-blocking ping -> pauseJob -> resumeJob -> cancelJob -> resultsPage
 *    (search, hasPhone, keyset cursor pagination), retryFailedUnits, retryEmailEnrichment
 *  - Crash recovery (running -> interrupted on startup) & 0 zombie/orphan child processes on EOF/pause/cancel.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-scraper-worker.sh");
const BIN_OUT_DIR = "/tmp/elsu-m3-bin";
const BIN_PATH = join(BIN_OUT_DIR, "rustsale-scraper-worker");

const VAULT_KEY_RAW = randomBytes(32);
const VAULT_KEY_B64 = VAULT_KEY_RAW.toString("base64");

// --- Minimal PKWARE ZIP builder (DEFLATE method 8 + valid CRC-32) for GeoNames test ---
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipArchive(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const comp = deflateRawSync(e.content);
    const crc = crc32(e.content);

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8); // DEFLATE
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(e.content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, comp);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10); // DEFLATE
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(e.content.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    cdParts.push(cdh);

    offset += lfh.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// --- AES-256-GCM decryptor matching fb_vault.rul & facebook/vault.rs byte-for-byte ---
function decryptVaultToken(
  masterKey: Buffer,
  channelAccountId: number,
  pageId: string,
  ciphertextB64: string,
): string {
  const raw = Buffer.from(ciphertextB64.trim(), "base64");
  expect(raw.length).toBeGreaterThanOrEqual(28);
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const aadId = Buffer.alloc(8);
  aadId.writeBigInt64LE(BigInt(channelAccountId), 0);
  const aad = Buffer.concat([aadId, Buffer.from(pageId, "utf8")]);
  const dec = createDecipheriv("aes-256-gcm", masterKey, nonce);
  dec.setAAD(aad);
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(ct), dec.final()]).toString("utf8");
}

// --- NDJSON Worker Client ---
class ScraperWorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  events: Array<{ event: string; data: any }> = [];
  rawStdout = "";
  rawStderr = "";
  private replies = new Map<string, (msg: any) => void>();
  private queuedReplies = new Map<string, any>();
  private eventWaiters: Array<() => void> = [];
  private buf = "";
  private nextId = 1;

  constructor(
    binPath: string,
    args: string[],
    env: Record<string, string | undefined>,
    cwd?: string,
  ) {
    this.proc = Bun.spawn({
      cmd: [binPath, ...args],
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  async sendRaw(payload: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    const key = String(payload.id);
    (this.proc.stdin as any).write(JSON.stringify(payload) + "\n");
    if (this.queuedReplies.has(key)) {
      const msg = this.queuedReplies.get(key);
      this.queuedReplies.delete(key);
      return msg;
    }
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.replies.delete(key);
        rejectPromise(new Error(`Timeout waiting for raw ${String(payload.op)} (id=${key}); stderr=${this.rawStderr}`));
      }, timeoutMs);
      this.replies.set(key, (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
    });
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = dec.decode(value, { stream: true });
        this.rawStdout += text;
        this.buf += text;
        let idx = this.buf.indexOf("\n");
        while (idx !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (line.length > 0) {
            const parsed = JSON.parse(line);
            if (typeof parsed.event === "string") {
              this.events.push(parsed);
              const ws = this.eventWaiters.splice(0);
              for (const w of ws) w();
            } else {
              const key = String(parsed.id);
              const resolver = this.replies.get(key);
              if (resolver) {
                this.replies.delete(key);
                resolver(parsed);
              } else {
                this.queuedReplies.set(key, parsed);
              }
            }
          }
          idx = this.buf.indexOf("\n");
        }
      }
    } catch {
      // stream closed
    }
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.rawStderr += dec.decode(value, { stream: true });
      }
    } catch {
      // stream closed
    }
  }

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 8000): Promise<any> {
    const id = this.nextId++;
    const key = String(id);
    const line = JSON.stringify({ id, op, args }) + "\n";
    (this.proc.stdin as any).write(line);

    if (this.queuedReplies.has(key)) {
      const msg = this.queuedReplies.get(key);
      this.queuedReplies.delete(key);
      return msg;
    }

    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.replies.delete(key);
        rejectPromise(new Error(`Timeout waiting for ${op} (id=${id}); stderr=${this.rawStderr}`));
      }, timeoutMs);
      this.replies.set(key, (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
    });
  }

  async waitForEvent(
    predicate: (ev: { event: string; data: any }) => boolean,
    timeoutMs = 5000,
  ): Promise<{ event: string; data: any }> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = this.events.find(predicate);
      if (hit) return hit;
      await new Promise<void>((res) => {
        const t = setTimeout(res, 50);
        this.eventWaiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
    throw new Error(`Timed out waiting for event. Collected: ${JSON.stringify(this.events)}`);
  }

  async close(): Promise<number> {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    return await this.proc.exited;
  }
}

// --- Shared fixtures ---
let tmpRoot = "";
let mockServer: ReturnType<typeof Bun.serve> | null = null;
let mockBaseUrl = "";
let mockSidecarPath = "";
let mockPidFile = "";
let nominatimCalls = 0;
let geonamesVnCalls = 0;

const SECRET_PAGE_TOKEN = "EAAGm0PX4ZCps_SUPER_SECRET_PAGE_TOKEN_999999";

const SAMPLE_VN_TSV = [
  "1566083\tHo Chi Minh City\tHo Chi Minh City\tSaigon,TPHCM\t10.82302\t106.62965\tA\tADM1\tVN\t\t20\t\t\t\t9000000\t\t19\tAsia/Ho_Chi_Minh\t2026-10-01",
  "1580578\tQuan 1\tQuan 1\tDistrict 1\t10.77565\t106.70042\tA\tADM2\tVN\t\t20\t001\t\t\t200000\t\t10\tAsia/Ho_Chi_Minh\t2026-10-05",
  "1581130\tBen Nghe\tBen Nghe\tPhuong Ben Nghe\t10.77800\t106.70200\tP\tPPL\tVN\t\t20\t001\t\t\t35000\t\t10\tAsia/Ho_Chi_Minh\t2026-10-05",
  // Non-retained hydrographic feature (must be ignored!)
  "9999999\tSaigon River\tSaigon River\tSong Sai Gon\t10.78000\t106.71000\tH\tSTM\tVN\t\t20\t\t\t\t0\t\t1\tAsia/Ho_Chi_Minh\t2026-10-01",
].join("\n") + "\n";

const SAMPLE_VN_ZIP = buildZipArchive([
  { name: "VN.txt", content: Buffer.from(SAMPLE_VN_TSV, "utf8") },
]);

beforeAll(async () => {
  // 1. Build rustsale-scraper-worker into /tmp/elsu-m3-bin
  rmSync(BIN_OUT_DIR, { recursive: true, force: true });
  const build = Bun.spawnSync({
    cmd: [BUILD_SCRIPT, BIN_OUT_DIR],
    env: {
      ...process.env,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
    },
  });
  if (build.exitCode !== 0) {
    throw new Error(`Build failed (${build.exitCode}):\n${build.stderr.toString()}`);
  }
  expect(existsSync(BIN_PATH)).toBe(true);

  tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-m3-e2e-"));
  mockPidFile = join(tmpRoot, "mock-sidecar.pid");

  // 2. Create executable mock cloak-runtime script
  mockSidecarPath = join(tmpRoot, "mock-cloak-runtime.sh");
  const mockScript = `#!/usr/bin/env bash
echo $$ >> "${mockPidFile}"
while IFS= read -r line; do
  if [[ "$line" == *'"runtime_status"'* ]] || [[ "$line" == *'"ensure_runtime"'* ]]; then
    echo '{"id":"rt-1","ok":true,"result":{"installed":true,"version":"146.0.7680.177.5","bundledVersion":"146.0.7680.177.5","tier":"free","platform":"linux-x64","binaryPath":"/mock/chromium","cacheDir":"/mock/cache","downloadUrl":null,"wrapperVersion":"0.5.1"}}'
  elif [[ "$line" == *'"evaluate"'* ]]; then
    echo '{"event":"result","name":"Nha Khoa Sai Gon","phone":"0901234567","email":"info@nhakhoa.vn","address":"123 Le Loi, Q1","website":"https://nhakhoa.vn","place_id":"ChIJ_NK_01"}'
    echo '{"event":"result","name":"Cafe Highlands Q1","phone":"","email":"hi@highlands.vn","address":"45 Nguyen Hue, Q1","website":"https://highlands.vn","place_id":"ChIJ_CF_02"}'
    echo '{"event":"result","name":"Nha Khoa Kim","phone":"0909888777","email":"","address":"88 Dong Khoi, Q1","website":"","place_id":"ChIJ_NK_03"}'
    # Wait briefly so supervisor non-blocking poll() can answer ping/pauseJob mid-run
    sleep 0.35
    echo '{"event":"unit_done"}'
  elif [[ "$line" == *'"shutdown"'* ]]; then
    echo '{"id":"sd-1","ok":true,"result":{"closed":true}}'
    exit 0
  fi
done
`;
  writeFileSync(mockSidecarPath, mockScript, "utf8");
  chmodSync(mockSidecarPath, 0o755);

  // 3. Start local loopback HTTP mock server (Graph API + GeoNames ZIP + Nominatim)
  mockServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v26.0/me/accounts") {
        const auth = req.headers.get("authorization") || "";
        if (auth === "Bearer redirect-token") {
          return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data/" } });
        }
        if (auth !== "Bearer user-valid-token") {
          return Response.json({ error: { message: "Invalid OAuth access token", code: 190 } }, { status: 400 });
        }
        return Response.json({
          data: [
            {
              id: "100200300",
              name: "RustSale Demo Page",
              category: "Software Company",
              access_token: SECRET_PAGE_TOKEN,
              tasks: ["MANAGE", "MESSAGING", "CREATE_CONTENT"],
              picture: { data: { url: "https://cdn.example.com/avatar.png" } },
            },
          ],
        });
      }
      if (url.pathname === "/v26.0/me") {
        const auth = req.headers.get("authorization") || "";
        if (auth === `Bearer ${SECRET_PAGE_TOKEN}`) {
          return Response.json({
            id: "100200300",
            name: "RustSale Demo Page",
            category: "Software Company",
            picture: { data: { url: "https://cdn.example.com/direct-avatar.png" } },
          });
        }
        return Response.json({ error: { message: "Invalid token", code: 190 } }, { status: 401 });
      }
      if (url.pathname === "/export/dump/VN.zip") {
        geonamesVnCalls++;
        return new Response(SAMPLE_VN_ZIP, {
          status: 200,
          headers: { "Content-Type": "application/zip" },
        });
      }
      if (url.pathname === "/export/dump/ZZ.zip") {
        return new Response(Buffer.from("not-a-valid-zip-archive"), {
          status: 200,
          headers: { "Content-Type": "application/zip" },
        });
      }
      if (url.pathname === "/search") {
        nominatimCalls++;
        const q = url.searchParams.get("q") || "";
        if (q.includes("NoMatchPlace")) {
          return Response.json([]);
        }
        return Response.json([
          {
            boundingbox: ["10.7500", "10.8000", "106.6800", "106.7200"],
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  mockBaseUrl = `http://127.0.0.1:${mockServer.port}`;
});

afterAll(() => {
  mockServer?.stop(true);
  if (tmpRoot && existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (existsSync(BIN_OUT_DIR)) {
    rmSync(BIN_OUT_DIR, { recursive: true, force: true });
  }
});

describe("rustsale-scraper-worker pure Rul v1.3.1 E2E", () => {
  test("binary version & ldd has 0 missing libs and 0 GUI libs", () => {
    const ver = Bun.spawnSync({ cmd: [BIN_PATH, "--version"] });
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rustsale-scraper-worker 0.1.0");

    const ldd = Bun.spawnSync({ cmd: ["ldd", BIN_PATH] });
    expect(ldd.exitCode).toBe(0);
    const out = ldd.stdout.toString();
    expect(out).not.toContain("not found");
    for (const forbidden of ["libgtk", "libwebkit", "libX11", "libQt", "libgdk", "libwayland"]) {
      expect(out.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(out).toContain("libc.so.6");
    expect(out).toContain("libsqlite3.so.0");
    expect(out).toContain("libssl.so.3");
    expect(out).toContain("libcrypto.so.3");
    expect(out).toContain("libz.so.1");
  });

  test("NET-1 facebook.discoverPages & facebook.saveAccount vault AES-256-GCM round-trip + no token leak", async () => {
    const dataDir = join(tmpRoot, "fb-data");
    mkdirSync(dataDir, { recursive: true });

    const w = new ScraperWorkerClient(
      BIN_PATH,
      ["--stdio", "--data-dir", dataDir],
      {
        RUSTSALE_NET1_TEST_BASE_URL: mockBaseUrl,
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: VAULT_KEY_B64,
      },
    );

    const disc = await w.call("facebook.discoverPages", { token: "user-valid-token" });
    expect(disc.err).toBeUndefined();
    expect(disc.ok.pages).toHaveLength(1);
    const page = disc.ok.pages[0];
    expect(page.id).toBe("100200300");
    expect(page.name).toBe("RustSale Demo Page");
    expect(page.category).toBe("Software Company");
    expect(page.avatarUrl).toBe("https://cdn.example.com/avatar.png");
    expect(page.pageRef).toMatch(/^pr_[0-9a-f]{32}$/);

    // Plaintext page token must NEVER cross stdout or stderr!
    expect(w.rawStdout).not.toContain(SECRET_PAGE_TOKEN);
    expect(w.rawStderr).not.toContain(SECRET_PAGE_TOKEN);

    // Save account using opaque pageRef
    const saved = await w.call("facebook.saveAccount", {
      pageRef: page.pageRef,
      pageName: "RustSale Custom Name",
    });
    expect(saved.ok).toEqual({ ok: true });

    // Reusing spent pageRef must fail with -110 (ERR_PAGE_REF_EXPIRED)
    const reuse = await w.call("facebook.saveAccount", { pageRef: page.pageRef });
    expect(reuse.err.code).toBe(-110);

    // HTTP 302 redirect on Graph API must be rejected with -112
    const redir = await w.call("facebook.discoverPages", { token: "redirect-token" });
    expect(redir.err.code).toBe(-112);

    expect(await w.close()).toBe(0);

    // Verify SQLite WAL rustsale.db contents & AES-256-GCM decrypt parity with fb_vault.rul
    const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const acc = db
      .query("SELECT id, channel, provider_account_key, display_name, connection_status FROM channel_accounts WHERE provider_account_key = ?")
      .get("100200300") as any;
    expect(acc).toBeTruthy();
    expect(acc.channel).toBe("messenger");
    expect(acc.display_name).toBe("RustSale Custom Name");
    expect(acc.connection_status).toBe("connected");

    const tokRow = db
      .query("SELECT channel_account_id, page_id, access_token_encrypted, token_status FROM facebook_page_tokens WHERE page_id = ?")
      .get("100200300") as any;
    expect(tokRow).toBeTruthy();
    expect(tokRow.channel_account_id).toBe(acc.id);
    expect(tokRow.token_status).toBe("valid");
    expect(tokRow.access_token_encrypted).not.toContain(SECRET_PAGE_TOKEN);

    // Decrypt using exact fb_vault.rul / facebook/vault.rs contract!
    const decrypted = decryptVaultToken(
      VAULT_KEY_RAW,
      Number(acc.id),
      "100200300",
      tokRow.access_token_encrypted,
    );
    expect(decrypted).toBe(SECRET_PAGE_TOKEN);
    db.close();

    // Also verify --secret-store file mode (0600 O_NOFOLLOW key creation & round-trip decrypt)
    const fileDataDir = join(tmpRoot, "fb-file-data");
    const secretsDir = join(tmpRoot, "fb-secrets");
    mkdirSync(fileDataDir, { recursive: true });
    mkdirSync(secretsDir, { recursive: true });
    const wf = new ScraperWorkerClient(
      BIN_PATH,
      ["--stdio", "--data-dir", fileDataDir, "--secret-store", "file", "--secrets-dir", secretsDir],
      {
        RUSTSALE_NET1_TEST_BASE_URL: mockBaseUrl,
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: "",
      },
    );
    const d2 = await wf.call("facebook.discoverPages", { token: "user-valid-token" });
    expect(d2.err).toBeUndefined();
    const s2 = await wf.call("facebook.saveAccount", { pageRef: d2.ok.pages[0].pageRef });
    expect(s2.ok).toEqual({ ok: true });
    expect(await wf.close()).toBe(0);

    const keyFilePath = join(secretsDir, "facebook_vault_key.secret");
    expect(existsSync(keyFilePath)).toBe(true);
    expect(statSync(keyFilePath).mode & 0o777).toBe(0o600);
    const fileKeyRaw = Buffer.from(readFileSync(keyFilePath, "utf8").trim(), "base64");
    expect(fileKeyRaw.length).toBe(32);

    const fdb = new Database(join(fileDataDir, "rustsale.db"), { readonly: true });
    const fAcc = fdb.query("SELECT id FROM channel_accounts WHERE provider_account_key = ?").get("100200300") as any;
    const fTok = fdb.query("SELECT access_token_encrypted FROM facebook_page_tokens WHERE page_id = ?").get("100200300") as any;
    expect(decryptVaultToken(fileKeyRaw, Number(fAcc.id), "100200300", fTok.access_token_encrypted)).toBe(SECRET_PAGE_TOKEN);
    fdb.close();

    // Direct Page token fallback (saveManualAccount flow in netEngine.ts: /me/accounts returns HTTP 400 -> /me succeeds)
    const manualDir = join(tmpRoot, "fb-manual-data");
    mkdirSync(manualDir, { recursive: true });
    const wm = new ScraperWorkerClient(
      BIN_PATH,
      [`--data-dir=${manualDir}`, "--secret-store=env"],
      {
        RUSTSALE_NET1_TEST_BASE_URL: mockBaseUrl,
        RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: VAULT_KEY_B64,
      },
    );
    const dm = await wm.call("facebook.discoverPages", { token: SECRET_PAGE_TOKEN });
    expect(dm.err).toBeUndefined();
    expect(dm.ok.pages).toHaveLength(1);
    expect(dm.ok.pages[0].id).toBe("100200300");
    expect(dm.ok.pages[0].avatarUrl).toBe("https://cdn.example.com/direct-avatar.png");
    expect(wm.rawStdout).not.toContain(SECRET_PAGE_TOKEN);
    const sm = await wm.call("facebook.saveAccount", { pageRef: dm.ok.pages[0].pageRef });
    expect(sm.ok).toEqual({ ok: true });
    expect(await wm.close()).toBe(0);
    expect(existsSync(join(manualDir, "rustsale.db"))).toBe(true);
  });

  test("NET-1 catalog.loadCountry downloads GeoNames ZIP via zip.rul, emits catalog-progress, writes catalog.db, and blocks SSRF", async () => {
    const dataDir = join(tmpRoot, "cat-data");
    mkdirSync(dataDir, { recursive: true });

    const w = new ScraperWorkerClient(
      BIN_PATH,
      ["--stdio", "--data-dir", dataDir],
      {
        RUSTSALE_GEONAMES_BASE_URL: mockBaseUrl,
        RUSTSALE_NOMINATIM_BASE_URL: mockBaseUrl,
      },
    );

    // Invalid ISO-2 rejected with -100
    const badCode = await w.call("catalog.loadCountry", { code: "VNM" });
    expect(badCode.err.code).toBe(-100);

    // Load VN from mock GeoNames ZIP
    geonamesVnCalls = 0;
    const loaded = await w.call("catalog.loadCountry", { code: "vn", forceRefresh: true });
    expect(loaded.err).toBeUndefined();
    expect(loaded.ok.country_code).toBe("VN");
    expect(loaded.ok.state).toBe("ready");
    expect(loaded.ok.record_count).toBe(3); // 4 TSV rows - 1 H/STM = 3 retained areas
    expect(Array.isArray(loaded.ok.bbox)).toBe(true);
    expect(loaded.ok.bbox).toHaveLength(4);
    expect(geonamesVnCalls).toBe(1);

    // Cached load (forceRefresh: false) returns ready without re-downloading!
    const cached = await w.call("catalog.loadCountry", { code: "VN", forceRefresh: false });
    expect(cached.err).toBeUndefined();
    expect(cached.ok.state).toBe("ready");
    expect(cached.ok.record_count).toBe(3);
    expect(geonamesVnCalls).toBe(1);

    // Corrupt ZIP archive recorded as state='failed' with last_error & failed progress event (matching net1/catalog.rs)
    const corrupt = await w.call("catalog.loadCountry", { code: "ZZ", forceRefresh: true });
    expect(corrupt.err).toBeUndefined();
    expect(corrupt.ok.country_code).toBe("ZZ");
    expect(corrupt.ok.state).toBe("failed");
    expect(corrupt.ok.last_error).toContain("zip");
    expect(w.events.some((e) => e.event === "catalog-progress" && e.data.code === "ZZ" && e.data.phase === "failed")).toBe(true);

    // Verify catalog-progress events emitted (download-country, importing, done)
    const phases = w.events
      .filter((e) => e.event === "catalog-progress" && e.data.code === "VN")
      .map((e) => e.data.phase);
    expect(phases).toContain("download-country");
    expect(phases).toContain("importing");
    expect(phases).toContain("done");

    // Verify catalog.db rows
    const catDb = new Database(join(dataDir, "administrative-catalog", "catalog.db"), { readonly: true });
    const areas = catDb
      .query("SELECT geoname_id, parent_id, name, feature_code, administrative_level, kind FROM administrative_catalog_areas ORDER BY geoname_id")
      .all() as any[];
    expect(areas).toHaveLength(3);
    expect(areas[0]).toMatchObject({ geoname_id: 1566083, parent_id: null, feature_code: "ADM1", administrative_level: 1, kind: "administrative" });
    expect(areas[1]).toMatchObject({ geoname_id: 1580578, parent_id: 1566083, feature_code: "ADM2", administrative_level: 2, kind: "administrative" });
    expect(areas[2]).toMatchObject({ geoname_id: 1581130, parent_id: 1580578, feature_code: "PPL", administrative_level: null, kind: "populated_place" });
    catDb.close();

    // Test googleMapsMore.resolveBounds (Nominatim -> cached in catalog.db!)
    nominatimCalls = 0;
    const b1 = await w.call("googleMapsMore.resolveBounds", { geoname_id: 1580578 });
    expect(b1.err).toBeUndefined();
    expect(b1.ok.source).toBe("nominatim");
    expect(b1.ok.min_lat).toBeCloseTo(10.75, 3);
    expect(nominatimCalls).toBe(1);

    // Second call must hit SQLite cache (0 extra Nominatim HTTP requests!)
    const b2 = await w.call("googleMapsMore.resolveBounds", { geonameId: 1580578 });
    expect(b2.err).toBeUndefined();
    expect(b2.ok.source).toBe("nominatim");
    expect(nominatimCalls).toBe(1);

    // Test googleMapsMore.geocodeBbox
    const g1 = await w.call("googleMapsMore.geocodeBbox", { query: "Quan 1, Ho Chi Minh", country_code: "VN" });
    expect(g1.err).toBeUndefined();
    expect(g1.ok).toHaveLength(4);
    expect(g1.ok[0]).toBeCloseTo(10.75, 3);

    expect(await w.close()).toBe(0);

    // SSRF guard: cloud metadata, RFC1918 10/8, 192.168/16, non-allowlist HTTP must ALL be rejected with -112!
    for (const forbiddenUrl of [
      "http://169.254.169.254",
      "http://10.0.0.1:8080",
      "http://192.168.1.1:8080",
      "http://172.16.0.5:8080",
      "http://evil.example.com",
    ]) {
      const ws = new ScraperWorkerClient(
        BIN_PATH,
        ["--stdio", "--data-dir", dataDir],
        {
          RUSTSALE_GEONAMES_BASE_URL: forbiddenUrl,
          RUSTSALE_NOMINATIM_BASE_URL: forbiddenUrl,
        },
      );
      const rCat = await ws.call("catalog.loadCountry", { code: "US", forceRefresh: true });
      expect(rCat.err?.code).toBe(-112);
      const rGeo = await ws.call("googleMapsMore.geocodeBbox", { query: "Hanoi" });
      expect(rGeo.err?.code).toBe(-112);
      expect(await ws.close()).toBe(0);
    }
  });

  test("Google Maps 12 ops: runtimeStatus, prepareRuntime, planGrid, createJob -> resume -> pause -> resume -> cancel -> resultsPage + retry ops + 0 zombies", async () => {
    const dataDir = join(tmpRoot, "gmaps-data");
    mkdirSync(dataDir, { recursive: true });

    const w = new ScraperWorkerClient(
      BIN_PATH,
      ["--stdio", "--data-dir", dataDir],
      {
        RUSTSALE_SIDECAR_PATH: mockSidecarPath,
      },
    );

    // 1. runtimeStatus & prepareRuntime via mock cloak-runtime
    const rt = await w.call("googleMaps.runtimeStatus", {});
    expect(rt.err).toBeUndefined();
    expect(rt.ok.installed).toBe(true);
    expect(rt.ok.binaryPath).toBe("/mock/chromium");

    const prep = await w.call("googleMapsMore.prepareRuntime", {});
    expect(prep.err).toBeUndefined();
    expect(prep.ok.installed).toBe(true);

    // 2. planGrid (small & oversized bbox with bisection)
    const smallPlan = await w.call("googleMapsMore.planGrid", {
      bbox: [10.754, 10.798, 106.680, 106.714],
      step_km: 1.0,
    });
    expect(smallPlan.err).toBeUndefined();
    expect(smallPlan.ok.exceeds_limit).toBe(false);
    expect(smallPlan.ok.estimated_cells).toBe(20);
    expect(smallPlan.ok.recommended_step_km).toBeNull();

    const hugePlan = await w.call("googleMapsMore.planGrid", {
      bbox: [8.0, 23.0, 102.0, 110.0],
      stepKm: 0.5,
    });
    expect(hugePlan.err).toBeUndefined();
    expect(hugePlan.ok.exceeds_limit).toBe(true);
    expect(hugePlan.ok.recommended_step_km).toBeGreaterThan(5.0);

    const safePlan = await w.call("googleMapsMore.planGrid", {
      bbox: [8.0, 23.0, 102.0, 110.0],
      step_km: hugePlan.ok.recommended_step_km,
    });
    expect(safePlan.ok.exceeds_limit).toBe(false);

    // 3. createJob (grid with 4 units so pause/resume/cancel all observe live work)
    const created = await w.call("googleMaps.createJob", {
      mode: "grid",
      keyword: "nha khoa",
      location: "Quan 1, TPHCM",
      bbox: [10.76, 10.78, 106.69, 106.71],
      step_km: 1.0,
      headless: true,
    });
    expect(created.err).toBeUndefined();
    const jobId = created.ok.id as string;
    expect(jobId).toMatch(/^gmaps-/);
    expect(created.ok.status).toBe("queued");
    expect(created.ok.total_units).toBeGreaterThanOrEqual(4);

    // 4. resumeJob -> spawns mock cloak-runtime, streams JSONL results & google-maps-scrape-job-event
    const resumed = await w.call("googleMaps.resumeJob", { job_id: jobId });
    expect(resumed.err).toBeUndefined();
    expect(resumed.ok.status).toBe("running");

    // Wait for at least 3 discovered results to be streamed while cloak-runtime is still sleeping before unit_done
    await w.waitForEvent(
      (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.businesses_discovered >= 3,
      4000,
    );

    // Non-blocking responsiveness: ping must answer immediately while scrape is running!
    const t0 = performance.now();
    const pong = await w.call("ping", {});
    expect(pong.ok).toBe("pong");
    expect(performance.now() - t0).toBeLessThan(200);

    // 5. pauseJob mid-scrape -> cleanly terminates mock cloak-runtime (SIGTERM/SIGKILL + waitpid)
    const paused = await w.call("googleMaps.pauseJob", { jobId });
    expect(paused.err).toBeUndefined();
    expect(paused.ok.status).toBe("paused");

    // 6. resumeJob again -> then cancelJob cleanly terminates child!
    const resumed2 = await w.call("googleMaps.resumeJob", { job_id: jobId });
    expect(resumed2.err).toBeUndefined();
    expect(resumed2.ok.status).toBe("running");

    const cancelled = await w.call("googleMaps.cancelJob", { job_id: jobId });
    expect(cancelled.err).toBeUndefined();
    expect(cancelled.ok.status).toBe("cancelled");

    // 7. resultsPage: search filter, hasPhone filter, keyset cursor pagination (limit=1)
    const allRes = await w.call("googleMaps.resultsPage", { job_id: jobId, limit: 10 });
    expect(allRes.err).toBeUndefined();
    expect(allRes.ok.total).toBe(3);
    expect(allRes.ok.items).toHaveLength(3);
    expect(allRes.ok.nextCursor).toBeNull();

    const p1 = await w.call("googleMaps.resultsPage", { job_id: jobId, limit: 1 });
    expect(p1.ok.items).toHaveLength(1);
    expect(p1.ok.nextCursor).toBeTruthy();

    const p2 = await w.call("googleMaps.resultsPage", { job_id: jobId, limit: 1, cursor: p1.ok.nextCursor });
    expect(p2.ok.items).toHaveLength(1);
    expect(p2.ok.items[0].id).not.toBe(p1.ok.items[0].id);

    const searchRes = await w.call("googleMaps.resultsPage", {
      job_id: jobId,
      query: { search: "nha khoa", hasPhone: true },
    });
    expect(searchRes.ok.total).toBe(2);
    expect(searchRes.ok.items).toHaveLength(2);

    // 8. retryFailedUnits & retryEmailEnrichment
    const db = new Database(join(dataDir, "rustsale.db"));
    db.run("UPDATE google_maps_scrape_units SET status='failed' WHERE job_id=?", [jobId]);
    db.run("UPDATE google_maps_scrape_jobs SET status='partial', failed_units=1 WHERE id=?", [jobId]);
    db.run("UPDATE google_maps_scrape_results SET enrichment_status='failed' WHERE job_id=?", [jobId]);
    db.close();

    const retryEmail = await w.call("googleMapsMore.retryEmailEnrichment", { job_id: jobId });
    expect(retryEmail.err).toBeUndefined();
    expect(retryEmail.ok.status).toBe("running");
    expect(retryEmail.ok.stage).toBe("email_enrichment");

    const retryUnits = await w.call("googleMapsMore.retryFailedUnits", { job_id: jobId });
    expect(retryUnits.err).toBeUndefined();
    expect(retryUnits.ok.status).toBe("running");

    // 9. Clean EOF shutdown while child is running -> 0 zombie/orphan child processes!
    expect(await w.close()).toBe(0);

    // Verify all spawned mock-cloak-runtime PIDs are completely gone (reaped, not running or zombie!)
    if (existsSync(mockPidFile)) {
      const pids = readFileSync(mockPidFile, "utf8")
        .split("\n")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      expect(pids.length).toBeGreaterThan(0);
      await Bun.sleep(100);
      for (const pid of pids) {
        const procStat = `/proc/${pid}/stat`;
        expect(existsSync(procStat)).toBe(false);
      }
    }
  });

  test("startup crash recovery marks stale running jobs as interrupted and restores unit attempt_count", async () => {
    const dataDir = join(tmpRoot, "crash-data");
    mkdirSync(dataDir, { recursive: true });

    // Bootstrap schema with a first worker run
    const w0 = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {});
    expect((await w0.call("ping")).ok).toBe("pong");
    expect(await w0.close()).toBe(0);

    // Seed a crashed 'running' job and 'running' unit (attempt_count=2)
    const db = new Database(join(dataDir, "rustsale.db"));
    db.run(
      `INSERT INTO google_maps_scrape_jobs
       (id,mode,keyword,headless,profile_dir,status,stage,total_units,processed_units,failed_units,
        businesses_discovered,businesses_qualified,leads_created,event_sequence,version,run_generation,
        created_at,updated_at,coverage_truncated)
       VALUES ('job-crashed-1','keyword','coffee',1,'/tmp/p','running','scraping',1,0,0,0,0,0,1,1,1,
               '2026-12-16T00:00:00Z','2026-12-16T00:00:00Z',0)`,
    );
    db.run(
      `INSERT INTO google_maps_scrape_units
       (id,job_id,unit_key,unit_type,payload_json,status,depth,attempt_count,created_at,updated_at)
       VALUES ('u-crashed-1','job-crashed-1','kw:0','keyword_search','{}','running',0,2,
               '2026-12-16T00:00:00Z','2026-12-16T00:00:00Z')`,
    );
    db.close();

    // Start fresh worker -> startup crash recovery runs immediately!
    const w1 = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {});
    expect((await w1.call("ping")).ok).toBe("pong");
    expect(await w1.close()).toBe(0);

    const dbCheck = new Database(join(dataDir, "rustsale.db"), { readonly: true });
    const jobRow = dbCheck.query("SELECT status, event_sequence, version FROM google_maps_scrape_jobs WHERE id=?").get("job-crashed-1") as any;
    expect(jobRow.status).toBe("interrupted");
    expect(jobRow.event_sequence).toBe(2);
    expect(jobRow.version).toBe(2);

    const unitRow = dbCheck.query("SELECT status, attempt_count FROM google_maps_scrape_units WHERE id=?").get("u-crashed-1") as any;
    expect(unitRow.status).toBe("pending");
    expect(unitRow.attempt_count).toBe(1);
    dbCheck.close();

    // Missing sidecar path -> runtimeStatus reports installed:false; prepareRuntime returns 'unavailable' (coreError.ts parity)
    const wNoSidecar = new ScraperWorkerClient(
      BIN_PATH,
      ["--stdio", "--data-dir", dataDir],
      { RUSTSALE_SIDECAR_PATH: "/nonexistent/path/to/cloak-runtime" },
    );
    const rtMiss = await wNoSidecar.call("googleMaps.runtimeStatus", {});
    expect(rtMiss.err).toBeUndefined();
    expect(rtMiss.ok.installed).toBe(false);
    const prepMiss = await wNoSidecar.call("googleMapsMore.prepareRuntime", {});
    expect(typeof prepMiss.err).toBe("string");
    expect(prepMiss.err).toContain("unavailable");
    expect(prepMiss.err).not.toContain("not found");
    expect(await wNoSidecar.close()).toBe(0);
  });

  test("M4 integration contract parity: CLI flags (--data-dir= / no --stdio / --stdio only in RO dir), worker.info, districts deep-scan & conflict phrases", async () => {
    // 1. --stdio without --data-dir inside a read-only CWD (build-deb.yml smoke check): answers ping/worker.info/scraper.info/engine.info & never writes ./rustsale.db
    const roDir = join(tmpRoot, "ro-cwd");
    mkdirSync(roDir, { recursive: true });
    chmodSync(roDir, 0o555);
    try {
      const wStdio = new ScraperWorkerClient(BIN_PATH, ["--stdio"], { RUSTSALE_DATA_DIR: "" }, roDir);
      const pSup = await wStdio.sendRaw({ id: "sup-1", op: "ping" });
      expect(pSup).toEqual({ id: "sup-1", ok: "pong" });
      for (const infoOp of ["worker.info", "scraper.info", "engine.info"]) {
        const info = await wStdio.call(infoOp);
        expect(info.err).toBeUndefined();
        expect(info.ok).toEqual({ name: "rustsale-scraper-worker", version: "0.1.0", pureRul: true });
      }
      expect(await wStdio.close()).toBe(0);
      expect(existsSync(join(roDir, "rustsale.db"))).toBe(false);
    } finally {
      chmodSync(roDir, 0o755);
    }

    // 2. --data-dir <dir> without --stdio (app/zalo/supervisor.ts) + keyword deep scan districts[] + error phrase parity
    const supDataDir = join(tmpRoot, "sup-data");
    mkdirSync(supDataDir, { recursive: true });
    const wSup = new ScraperWorkerClient(BIN_PATH, ["--data-dir", supDataDir], {});
    expect(await wSup.sendRaw({ id: "sup-1", op: "ping" })).toEqual({ id: "sup-1", ok: "pong" });

    // Keyword deep scan with districts[] (scraperRuntime.ts)
    const deepJob = await wSup.call("googleMaps.createJob", {
      mode: "keyword",
      keyword: "spa",
      location: "Vietnam",
      districts: ["Quan 1, Ho Chi Minh City, VN", "Quan 3, Ho Chi Minh City, VN"],
      headless: true,
    });
    expect(deepJob.err).toBeUndefined();
    expect(deepJob.ok.total_units).toBe(2);

    // > 500 districts rejected with -100 (DISTRICT_LIMIT)
    const tooMany = Array.from({ length: 501 }, (_, idx) => `District ${idx}`);
    const rejDist = await wSup.call("googleMaps.createJob", {
      mode: "keyword",
      keyword: "spa",
      districts: tooMany,
    });
    expect(rejDist.err?.code).toBe(-100);

    // Grid mode without bbox rejected with -100
    const rejGrid = await wSup.call("googleMaps.createJob", {
      mode: "grid",
      keyword: "spa",
    });
    expect(rejGrid.err?.code).toBe(-100);

    // Cancel job then try pause -> error matches coreError.ts CONFLICT_PHRASES ("invalid transition")
    const canc = await wSup.call("googleMaps.cancelJob", { job_id: deepJob.ok.id });
    expect(canc.ok.status).toBe("cancelled");
    const badPause = await wSup.call("googleMaps.pauseJob", { job_id: deepJob.ok.id });
    expect(typeof badPause.err).toBe("string");
    expect(badPause.err.toLowerCase()).toContain("invalid transition");

    expect(await wSup.close()).toBe(0);

    // Verify district units persisted in rustsale.db with {"location":"..."} payload
    const db = new Database(join(supDataDir, "rustsale.db"), { readonly: true });
    const units = db
      .query("SELECT unit_key, unit_type, payload_json FROM google_maps_scrape_units WHERE job_id = ? ORDER BY unit_key")
      .all(deepJob.ok.id) as any[];
    expect(units).toHaveLength(2);
    expect(units[0]).toEqual({
      unit_key: "district:0",
      unit_type: "keyword_search",
      payload_json: '{"location":"Quan 1, Ho Chi Minh City, VN"}',
    });
    expect(units[1]).toEqual({
      unit_key: "district:1",
      unit_type: "keyword_search",
      payload_json: '{"location":"Quan 3, Ho Chi Minh City, VN"}',
    });
    db.close();

    // 3. --data-dir=<dir> --secret-store=file --secrets-dir=<sdir> (daemon_children.rul execl form!)
    const eqDataDir = join(tmpRoot, "eq-data");
    const eqSecDir = join(tmpRoot, "eq-sec");
    mkdirSync(eqDataDir, { recursive: true });
    mkdirSync(eqSecDir, { recursive: true });
    const wEq = new ScraperWorkerClient(
      BIN_PATH,
      [`--data-dir=${eqDataDir}`, "--secret-store=file", `--secrets-dir=${eqSecDir}`],
      { RUSTSALE_NET1_TEST_BASE_URL: mockBaseUrl, RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: "" },
    );
    const dEq = await wEq.call("facebook.discoverPages", { token: "user-valid-token" });
    expect(dEq.err).toBeUndefined();
    const sEq = await wEq.call("facebook.saveAccount", { pageRef: dEq.ok.pages[0].pageRef });
    expect(sEq.ok).toEqual({ ok: true });
    expect(await wEq.close()).toBe(0);
    expect(existsSync(join(eqDataDir, "rustsale.db"))).toBe(true);
    expect(existsSync(join(eqSecDir, "facebook_vault_key.secret"))).toBe(true);
    expect(statSync(join(eqSecDir, "facebook_vault_key.secret")).mode & 0o777).toBe(0o600);
  });
});
