/**
 * RS-V4 #380 (M3, Epic #131): End-to-End Test Suite for `rsale-scraper-worker`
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
  readdirSync,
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
const BIN_PATH = join(BIN_OUT_DIR, "rsale-scraper-worker");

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
  // 1. Build rsale-scraper-worker into /tmp/elsu-m3-bin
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
  elif [[ "$line" == *'"scrape_unit"'* ]]; then
    echo '{"event":"result","name":"Nha Khoa Sai Gon","phone":"0901234567","email":"info@nhakhoa.vn","address":"123 Le Loi, Q1","website":"https://nhakhoa.vn","place_id":"ChIJ_NK_01"}'
    echo '{"event":"result","name":"Cafe Highlands Q1","phone":"","email":"hi@highlands.vn","address":"45 Nguyen Hue, Q1","website":"https://highlands.vn","place_id":"ChIJ_CF_02"}'
    echo '{"event":"result","name":"Nha Khoa Kim","phone":"0909888777","email":"","address":"88 Dong Khoi, Q1","website":"","place_id":"ChIJ_NK_03"}'
    # Wait briefly so supervisor non-blocking poll() can answer ping/pauseJob mid-run
    sleep 0.35
    id="\${line#*\\"id\\":\\"}"
    echo "{\\"id\\":\\"\${id%%\\"*}\\",\\"ok\\":true,\\"result\\":{\\"places\\":[],\\"placeUrls\\":[],\\"reachedEnd\\":true}}"
  elif [[ "$line" == *'"enrich_email"'* ]]; then
    id="\${line#*\\"id\\":\\"}"
    echo "{\\"id\\":\\"\${id%%\\"*}\\",\\"ok\\":true,\\"result\\":{\\"status\\":\\"not_found\\",\\"email\\":null}}"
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

describe("rsale-scraper-worker pure Rul v1.3.1 E2E", () => {
  test("binary version & ldd has 0 missing libs and 0 GUI libs", () => {
    const ver = Bun.spawnSync({ cmd: [BIN_PATH, "--version"] });
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rsale-scraper-worker 0.1.0");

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
    // RS #655: the email step really runs now; the job is busy until the sidecar has answered every website.
    const emailDeadline = Date.now() + 5000;
    for (;;) {
      const probe = new Database(join(dataDir, "rustsale.db"));
      probe.run("PRAGMA busy_timeout=5000");
      const state = probe.query("SELECT status FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as { status: string };
      probe.close();
      if (state.status !== "running" || Date.now() > emailDeadline) break;
      await Bun.sleep(100);
    }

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

  test("RS #642 createJob: grid flags are validated by the worker, the cell cap is 10000, and start:true runs the job", async () => {
    const dataDir = join(tmpRoot, "gmaps-642-data");
    mkdirSync(dataDir, { recursive: true });
    const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
      RUSTSALE_SIDECAR_PATH: mockSidecarPath,
    });
    const grid = (extra: Record<string, unknown>) =>
      w.call("googleMaps.createJob", { mode: "grid", keyword: "nha khoa", location: "Q1", ...extra });
    const box = [10.76, 10.78, 106.69, 106.71];
    const rejected: Array<[Record<string, unknown>, string]> = [
      [{}, "--bbox (bbox) is required"],
      [{ bbox: [10.76, 10.78, 106.69] }, "--bbox (bbox) is required"],
      [{ bbox: [10.78, 10.76, 106.69, 106.71] }, "--bbox (bbox) min must be less than max"],
      [{ bbox: [10.76, 10.78, 106.71, 106.69] }, "--bbox (bbox) min must be less than max"],
      [{ bbox: [-91, 10.78, 106.69, 106.71] }, "--bbox (bbox) out of range"],
      [{ bbox: [10.76, 10.78, 106.69, 181] }, "--bbox (bbox) out of range"],
      [{ bbox: box, step_km: 0 }, "--step-km (step_km) must be from 0.2 to 50"],
      [{ bbox: box, step_km: -1 }, "--step-km (step_km) must be from 0.2 to 50"],
      [{ bbox: box, step_km: 51 }, "--step-km (step_km) must be from 0.2 to 50"],
      [{ bbox: box, step_km: "1km" }, "--step-km (step_km) must be from 0.2 to 50"],
      [{ bbox: box, stepKm: "1" }, "--step-km (step_km) must be from 0.2 to 50"],
      [{ bbox: "a,b,c,d" }, "--bbox (bbox) is required"],
      [{ bbox: [8, 23, 102, 110], step_km: 0.5 }, "grid exceeds 10000 cells"],
    ];
    for (const [extra, message] of rejected) {
      const r = await grid(extra);
      expect(r.err?.code).toBe(-100);
      expect(String(r.err?.message)).toContain(message);
    }

    // Between the old silent 1000 clamp and the 10000 cap: every planned cell becomes a unit.
    const wide = { bbox: [10.0, 10.3, 106.0, 106.3], step_km: 1.0 };
    const plan = await w.call("googleMapsMore.planGrid", wide);
    expect(plan.ok.estimated_cells).toBeGreaterThan(1000);
    const big = await grid(wide);
    expect(big.ok.status).toBe("queued");
    expect(big.ok.total_units).toBe(plan.ok.estimated_cells);

    // start:true runs the new job at once when the worker is idle (what the UI does with resumeJob).
    const started = await grid({ bbox: box, step_km: 1.0, start: true });
    expect(started.err).toBeUndefined();
    expect(started.ok.status).toBe("running");

    // While it runs, a second start:true job stays queued and the reply says so.
    const waiting = await grid({ bbox: box, step_km: 1.0, start: true });
    expect(waiting.err).toBeUndefined();
    expect(waiting.ok.status).toBe("queued");
    expect(String(waiting.ok.note)).toContain("maps resume");

    await w.call("googleMaps.cancelJob", { job_id: started.ok.id });
    expect(await w.close()).toBe(0);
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
        expect(info.ok).toEqual({ name: "rsale-scraper-worker", version: "0.1.0", pureRul: true });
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

  test("commit 6f424ec (#144) parity: !3d/!4d out-of-cell filter, inclusive boundaries, missing coords, saturation & novelty subdivision", async () => {
    // Helper: write a programmable bun-based mock cloak-runtime sidecar for each #144 scenario
    const makeNodeSidecar = (name: string, bodyJs: string): string => {
      const p = join(tmpRoot, `${name}.mjs`);
      const script = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
${bodyJs}
`;
      writeFileSync(p, script, "utf8");
      chmodSync(p, 0o755);
      return p;
    };

    // --- Scenario 1: Sparse cell (2 in-cell + 169 out-of-cell with in-cell @viewport, reached_end=true) ---
    // Must schedule ONLY 2 place units and 0 grid children (must NOT subdivide!).
    {
      const dataDir = join(tmpRoot, "p144-sparse");
      mkdirSync(dataDir, { recursive: true });
      const sidecar = makeNodeSidecar(
        "sidecar-p144-sparse",
        `
const urls = [
  "https://www.google.com/maps/place/Tap+Hoa+1/data=!4m7!3m6!1s0xin1!8m2!3d15.380!4d109.105",
  "https://www.google.com/maps/place/Tap+Hoa+2/data=!4m7!3m6!1s0xin2!8m2!3d15.395!4d109.120",
];
for (let idx = 0; idx < 169; idx++) {
  urls.push(\`https://www.google.com/maps/place/Outside+\${idx}/@15.385,109.11,14z/data=!4m7!3m6!1s0xout\${idx}!8m2!3d10.7769!4d106.\${String(6000 + idx).padStart(4, "0")}\`);
}
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    const ut = req.payload.unitType;
    if (ut === "grid_cell" || ut === "grid") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: urls, reached_end: true, raw_listing_count: urls.length } }) + "\\n");
    } else if (ut === "place") {
      const pu = req.payload.unitPayload?.place_url || "";
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { name: "Place " + req.payload.unitKey, place_id: req.payload.unitKey, place_url: pu, phone: "0901000001" } }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const created = await w.call("googleMaps.createJob", {
        mode: "grid",
        keyword: "tap hoa",
        location: "Ly Son",
        bbox: [15.375, 15.395, 109.10, 109.12],
        step_km: 5.0,
        headless: true,
      });
      expect(created.err).toBeUndefined();
      expect(created.ok.total_units).toBe(1);
      const jobId = created.ok.id as string;

      // Verify op_create_job populated GridCell bbox JSON in initial grid unit payload_json
      const dbInit = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const initUnit = dbInit.query("SELECT unit_type, payload_json FROM google_maps_scrape_units WHERE job_id=?").get(jobId) as any;
      dbInit.close();
      expect(initUnit.unit_type).toBe("grid_cell");
      const initCell = JSON.parse(initUnit.payload_json);
      expect(initCell.bbox.lat_min).toBeCloseTo(15.375, 5);
      expect(initCell.bbox.lat_max).toBeCloseTo(15.395, 5);
      expect(initCell.bbox.lng_min).toBeCloseTo(109.10, 5);
      expect(initCell.bbox.lng_max).toBeCloseTo(109.12, 5);

      const res = await w.call("googleMaps.resumeJob", { job_id: jobId });
      expect(res.ok.status).toBe("running");

      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
        5000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const units = db.query("SELECT unit_type, unit_key, payload_json, status FROM google_maps_scrape_units WHERE job_id=? ORDER BY id").all(jobId) as any[];
      const jobRow = db.query("SELECT status, coverage_truncated, businesses_discovered FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
      const results = db.query("SELECT place_id, canonical_url, latitude, longitude, inside_requested_area FROM google_maps_scrape_results WHERE job_id=?").all(jobId) as any[];
      db.close();

      const placeUnits = units.filter((u) => u.unit_type === "place");
      const gridUnits = units.filter((u) => u.unit_type === "grid_cell" || u.unit_type === "grid");
      expect(placeUnits).toHaveLength(2);
      expect(gridUnits).toHaveLength(1); // initial cell only, 0 subdivisions!
      expect(jobRow.status).toBe("completed");
      expect(jobRow.coverage_truncated).toBe(0);
      expect(jobRow.businesses_discovered).toBe(2);
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.inside_requested_area === 1)).toBe(true);
    }

    // --- Scenario 2: Dense cell (60 in-cell + 40 out-of-cell, reached_end=true) ---
    // Must schedule 60 place units AND subdivide into 4 depth-1 quartered grid cells!
    {
      const dataDir = join(tmpRoot, "p144-dense");
      mkdirSync(dataDir, { recursive: true });
      const sidecar = makeNodeSidecar(
        "sidecar-p144-dense",
        `
const urls = [];
for (let idx = 0; idx < 60; idx++) {
  const lat = (10.01 + idx * 0.001).toFixed(6);
  const lng = (106.01 + idx * 0.001).toFixed(6);
  urls.push(\`https://www.google.com/maps/place/Inside+\${idx}/data=!4m7!3m6!1s0xin\${idx}!8m2!3d\${lat}!4d\${lng}\`);
}
for (let idx = 0; idx < 40; idx++) {
  urls.push(\`https://www.google.com/maps/place/Outside+\${idx}/data=!4m7!3m6!1s0xout\${idx}!8m2!3d21.0285!4d105.\${String(8000 + idx).padStart(4, "0")}\`);
}
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    const ut = req.payload.unitType;
    const depth = req.payload.unitPayload?.depth ?? 0;
    if ((ut === "grid_cell" || ut === "grid") && depth === 0) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: urls, reached_end: true, raw_listing_count: urls.length } }) + "\\n");
    } else if (ut === "grid_cell" || ut === "grid") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: [], reached_end: true, raw_listing_count: 0 } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const created = await w.call("googleMaps.createJob", {
        mode: "grid",
        keyword: "cafe",
        bbox: [10.0, 10.1, 106.0, 106.1],
        step_km: 20.0,
        headless: true,
      });
      expect(created.err).toBeUndefined();
      expect(created.ok.total_units).toBe(1);
      const jobId = created.ok.id as string;

      await w.call("googleMaps.resumeJob", { job_id: jobId });
      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
        6000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const units = db.query("SELECT unit_type, depth, payload_json FROM google_maps_scrape_units WHERE job_id=?").all(jobId) as any[];
      db.close();

      const placeUnits = units.filter((u) => u.unit_type === "place");
      const childGrids = units.filter((u) => (u.unit_type === "grid_cell" || u.unit_type === "grid") && u.depth === 1);
      expect(placeUnits).toHaveLength(60);
      expect(childGrids).toHaveLength(4);
      const childBboxes = childGrids.map((g) => JSON.parse(g.payload_json).bbox);
      expect(childBboxes.some((b: any) => Math.abs(b.lat_min - 10.05) < 1e-5 && Math.abs(b.lat_max - 10.1) < 1e-5 && Math.abs(b.lng_min - 106.0) < 1e-5 && Math.abs(b.lng_max - 106.05) < 1e-5)).toBe(true);
      expect(childBboxes.some((b: any) => Math.abs(b.lat_min - 10.0) < 1e-5 && Math.abs(b.lat_max - 10.05) < 1e-5 && Math.abs(b.lng_min - 106.05) < 1e-5 && Math.abs(b.lng_max - 106.1) < 1e-5)).toBe(true);
    }

    // --- Scenario 3: Inclusive boundaries, missing/partial/viewport-only coords, AND direct result event bbox filtering ---
    {
      const dataDir = join(tmpRoot, "p144-boundary");
      mkdirSync(dataDir, { recursive: true });
      const inside = "https://www.google.com/maps/place/Inside/data=!1s0xin!8m2!3d15.385!4d109.11";
      const onSw = "https://www.google.com/maps/place/Corner+SW/data=!1s0xsw!8m2!3d15.375!4d109.10";
      const onNe = "https://www.google.com/maps/place/Corner+NE/data=!1s0xne!8m2!3d15.395!4d109.12";
      const onNorth = "https://www.google.com/maps/place/Edge+N/data=!1s0xn!8m2!3d15.395!4d109.11";
      const onWest = "https://www.google.com/maps/place/Edge+W/data=!1s0xw!8m2!3d15.385!4d109.10";
      const missingCoords = "https://www.google.com/maps/place/MissingCoords/data=!1s0xmiss";
      const partialCoords = "https://www.google.com/maps/place/Lat+Only/data=!1s0xpart!8m2!3d10.7769";
      const viewportOnlyOutside = "https://www.google.com/maps/place/Viewport+Only/@10.7769,106.7009,17z";
      const outsideSouth = "https://www.google.com/maps/place/OutSouth/data=!1s0xout1!8m2!3d15.3749!4d109.11";
      const outsideEast = "https://www.google.com/maps/place/OutEast/data=!1s0xout2!8m2!3d15.385!4d109.1201";
      const outsideWithCellVp = "https://www.google.com/maps/place/OutHCM/@15.385,109.11,14z/data=!1s0xout3!8m2!3d10.7769!4d106.7009";

      const allUrls = [
        inside, onSw, onNe, onNorth, onWest, missingCoords, partialCoords, viewportOnlyOutside,
        outsideSouth, outsideEast, outsideWithCellVp,
      ];
      const sidecar = makeNodeSidecar(
        "sidecar-p144-boundary",
        `
const urls = ${JSON.stringify(allUrls)};
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    const ut = req.payload.unitType;
    if (ut === "grid_cell" || ut === "grid") {
      // Emit streaming listing event + streaming result events (1 in-bbox, 2 out-of-bbox) + unit_done
      process.stdout.write(JSON.stringify({ event: "listing", place_urls: urls, reached_end: true }) + "\\n");
      process.stdout.write(JSON.stringify({ event: "result", name: "Stream Inside", place_id: "ChIJ_IN", place_url: ${JSON.stringify(inside)}, phone: "0901" }) + "\\n");
      process.stdout.write(JSON.stringify({ event: "result", name: "Stream Outside URL", place_id: "ChIJ_OUT_URL", place_url: ${JSON.stringify(outsideWithCellVp)}, phone: "0902" }) + "\\n");
      process.stdout.write(JSON.stringify({ event: "result", name: "Stream Outside LatLng", place_id: "ChIJ_OUT_LL", latitude: 10.7769, longitude: 106.7009, phone: "0903" }) + "\\n");
      process.stdout.write(JSON.stringify({ event: "unit_done" }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const created = await w.call("googleMaps.createJob", {
        mode: "grid",
        keyword: "tap hoa",
        bbox: [15.375, 15.395, 109.10, 109.12],
        step_km: 5.0,
        headless: true,
      });
      const jobId = created.ok.id as string;
      await w.call("googleMaps.resumeJob", { job_id: jobId });
      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
        5000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const placeRows = db.query("SELECT payload_json FROM google_maps_scrape_units WHERE job_id=? AND unit_type='place' ORDER BY rowid").all(jobId) as any[];
      const resRows = db.query("SELECT name, place_id, latitude, longitude FROM google_maps_scrape_results WHERE job_id=?").all(jobId) as any[];
      db.close();

      const scheduledUrls = placeRows.map((r) => JSON.parse(r.payload_json).place_url);
      expect(scheduledUrls).toEqual([
        inside, onSw, onNe, onNorth, onWest, missingCoords, partialCoords, viewportOnlyOutside,
      ]);
      // Direct streaming results: ONLY Stream Inside saved; both outside results dropped!
      expect(resRows).toHaveLength(1);
      expect(resRows[0].place_id).toBe("ChIJ_IN");
      expect(resRows[0].latitude).toBeCloseTo(15.385, 5);
      expect(resRows[0].longitude).toBeCloseTo(109.11, 5);
    }

    // --- Scenario 4: Out-of-cell listings do NOT inflate subdivision novelty ratio (low-yield stop!) ---
    {
      const dataDir = join(tmpRoot, "p144-novelty");
      mkdirSync(dataDir, { recursive: true });
      const knownInCell = "https://www.google.com/maps/place/AlreadyKnown/data=!1s0xknown!8m2!3d10.05!4d106.05";
      const sidecar = makeNodeSidecar(
        "sidecar-p144-novelty",
        `
const urls = [${JSON.stringify(knownInCell)}];
for (let idx = 0; idx < 80; idx++) {
  urls.push(\`https://www.google.com/maps/place/FarAway+\${idx}/data=!1s0xfar\${idx}!8m2!3d21.0285!4d105.\${String(8000 + idx).padStart(4, "0")}\`);
}
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    const ut = req.payload.unitType;
    if (ut === "grid" || ut === "grid_cell") {
      // reached_end=false, 81 raw listings, 1 in-cell (already known) -> novelty=0.0 -> low_yield 1->2 -> NO subdivision!
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: urls, reached_end: false, raw_listing_count: urls.length } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      // Bootstrap DB schema first
      const w0 = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {});
      expect((await w0.call("ping")).ok).toBe("pong");
      expect(await w0.close()).toBe(0);

      // Seed exact 6f424ec novelty scenario: depth=1, consecutive_low_yield_levels=1, existing pending place unit
      const dbSeed = new Database(join(dataDir, "rustsale.db"));
      const cellPayload = JSON.stringify({
        bbox: { lat_min: 10.0, lat_max: 10.1, lng_min: 106.0, lng_max: 106.1 },
        center_lat: 10.05,
        center_lng: 106.05,
        step_lat_deg: 0.1,
        step_lng_deg: 0.1,
        radius_m: 7800.0,
        depth: 1,
        parent_unit_id: "parent",
        consecutive_low_yield_levels: 1,
      });
      dbSeed.run(
        `INSERT INTO google_maps_scrape_jobs
         (id,mode,keyword,bbox_json,step_km,headless,profile_dir,status,stage,total_units,processed_units,failed_units,
          businesses_discovered,businesses_qualified,leads_created,event_sequence,version,run_generation,created_at,updated_at,coverage_truncated)
         VALUES ('job-nov-1','grid','coffee','[10.0,10.1,106.0,106.1]',10.0,1,'/tmp/p','queued','scraping',2,0,0,0,0,0,1,0,0,'2026-12-16T00:00:00Z','2026-12-16T00:00:00Z',0)`,
      );
      dbSeed.run(
        `INSERT INTO google_maps_scrape_units
         (id,job_id,unit_key,unit_type,payload_json,status,depth,attempt_count,created_at,updated_at)
         VALUES ('u-grid-1','job-nov-1','grid:cell:1','grid',?,'pending',1,0,'2026-12-16T00:00:01Z','2026-12-16T00:00:01Z')`,
        [cellPayload],
      );
      dbSeed.run(
        `INSERT INTO google_maps_scrape_units
         (id,job_id,unit_key,unit_type,payload_json,status,depth,attempt_count,created_at,updated_at)
         VALUES ('existing-place','job-nov-1','place:0xknown','place',?,'pending',0,0,'2026-12-16T00:00:02Z','2026-12-16T00:00:02Z')`,
        [JSON.stringify({ place_url: knownInCell })],
      );
      dbSeed.close();

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const res = await w.call("googleMaps.resumeJob", { job_id: "job-nov-1" });
      expect(res.ok.status).toBe("running");
      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === "job-nov-1" && ev.data.status === "completed",
        5000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const units = db.query("SELECT id, unit_type FROM google_maps_scrape_units WHERE job_id='job-nov-1' ORDER BY id").all() as any[];
      const jobRow = db.query("SELECT coverage_truncated FROM google_maps_scrape_jobs WHERE id='job-nov-1'").get() as any;
      db.close();

      // Zero new place units and zero new grid subdivisions!
      expect(units).toEqual([
        { id: "existing-place", unit_type: "place" },
        { id: "u-grid-1", unit_type: "grid" },
      ]);
      expect(jobRow.coverage_truncated).toBe(0);
    }

    // --- Scenario 5: Keyword mode job with job.bbox fallback filters out-of-area listings ---
    {
      const dataDir = join(tmpRoot, "p144-kw-bbox");
      mkdirSync(dataDir, { recursive: true });
      const inBbox = "https://www.google.com/maps/place/KwIn/data=!1s0xkwin!8m2!3d15.385!4d109.11";
      const outBbox = "https://www.google.com/maps/place/KwOut/data=!1s0xkwout!8m2!3d21.0285!4d105.8542";
      const sidecar = makeNodeSidecar(
        "sidecar-p144-kw",
        `
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    if (req.payload.unitType === "keyword_search") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: [${JSON.stringify(inBbox)}, ${JSON.stringify(outBbox)}], reached_end: true } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const created = await w.call("googleMaps.createJob", {
        mode: "keyword",
        keyword: "coffee",
        bbox: [15.375, 15.395, 109.10, 109.12],
        headless: true,
      });
      const jobId = created.ok.id as string;
      await w.call("googleMaps.resumeJob", { job_id: jobId });
      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
        5000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const placeRows = db.query("SELECT payload_json FROM google_maps_scrape_units WHERE job_id=? AND unit_type='place'").all(jobId) as any[];
      db.close();
      expect(placeRows.map((r) => JSON.parse(r.payload_json).place_url)).toEqual([inBbox]);
    }

    // --- Scenario 6: Negative coordinates, malformed !3d/!4d (kept conservatively), & duplicate URLs do NOT trigger saturation (<55 unique) ---
    {
      const dataDir = join(tmpRoot, "p144-neg-dup");
      mkdirSync(dataDir, { recursive: true });
      const urls: string[] = [];
      for (let idx = 0; idx < 52; idx++) {
        const lat = (-33.89 + idx * 0.0005).toFixed(6);
        const lng = (-122.44 + idx * 0.0005).toFixed(6);
        urls.push(`https://www.google.com/maps/place/NegIn+${idx}/data=!1s0xnegin${idx}!8m2!3d${lat}!4d${lng}`);
      }
      // Repeat first 20 in-cell URLs (72 raw, still only 52 unique so far)
      for (let idx = 0; idx < 20; idx++) {
        urls.push(urls[idx]!);
      }
      // Malformed !3d (double dot) -> conservatively kept (53rd unique)
      const malformedUrl = "https://www.google.com/maps/place/Malformed/data=!1s0xmal!8m2!3d-33..87!4d-122.42";
      // Valid negative in-cell (54th unique -> still < 55 saturation threshold!)
      const negEdge = "https://www.google.com/maps/place/NegEdge/data=!1s0xnegedge!8m2!3d-33.90!4d-122.45";
      // Valid negative out-of-cell -> MUST be dropped
      const negOut = "https://www.google.com/maps/place/NegOut/data=!1s0xnegout!8m2!3d-33.91!4d-122.42";
      urls.push(malformedUrl, negEdge, negOut);

      const sidecar = makeNodeSidecar(
        "sidecar-p144-neg-dup",
        `
const urls = ${JSON.stringify(urls)};
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.command === "scrape_unit") {
    const ut = req.payload.unitType;
    if (ut === "grid_cell" || ut === "grid") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { place_urls: urls, reached_end: true, raw_listing_count: urls.length } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    }
  } else if (req.command === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
    process.exit(0);
  }
}`,
      );

      const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], { RUSTSALE_SIDECAR_PATH: sidecar });
      const created = await w.call("googleMaps.createJob", {
        mode: "grid",
        keyword: "bakery",
        bbox: [-33.90, -33.85, -122.45, -122.40],
        step_km: 10.0,
        headless: true,
      });
      const jobId = created.ok.id as string;
      await w.call("googleMaps.resumeJob", { job_id: jobId });
      await w.waitForEvent(
        (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
        6000,
      );
      expect(await w.close()).toBe(0);

      const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
      const placeUnits = db.query("SELECT unit_key FROM google_maps_scrape_units WHERE job_id=? AND unit_type='place'").all(jobId) as any[];
      const gridUnits = db.query("SELECT id FROM google_maps_scrape_units WHERE job_id=? AND unit_type IN ('grid','grid_cell')").all(jobId) as any[];
      db.close();

      expect(placeUnits).toHaveLength(54); // 52 unique + malformed + negEdge; negOut dropped & 20 dups deduped
      expect(placeUnits.some((u) => u.unit_key === "place:0xnegout")).toBe(false);
      expect(placeUnits.some((u) => u.unit_key === "place:0xmal")).toBe(true);
      expect(placeUnits.some((u) => u.unit_key === "place:0xnegedge")).toBe(true);
      expect(gridUnits).toHaveLength(1); // 54 unique < 55 -> 0 subdivisions!
    }
  });

  test("RS #424 REAL-BINARY E2E: real rsale-scraper-worker + compiled cloak-runtime + real Chromium fixture (keyword, grid, leads auto-import, captcha/consent pause, error/stderr persistence & 0 orphan Chromium)", async () => {
    const findChromiumPidsForProfile = (profileDir: string): number[] => {
      if (process.platform !== "linux") return [];
      const pids: number[] = [];
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const cmd = readFileSync(`/proc/${entry}/cmdline`, "utf8");
          if (cmd.includes(`--user-data-dir=${profileDir}`)) {
            pids.push(Number.parseInt(entry, 10));
          }
        } catch {}
      }
      return pids;
    };

    const waitForNoProfileProcs = async (profileDir: string) => {
      for (let i = 0; i < 40; i++) {
        if (findChromiumPidsForProfile(profileDir).length === 0) return;
        await Bun.sleep(50);
      }
      expect(findChromiumPidsForProfile(profileDir)).toEqual([]);
    };

    // Resolve or compile the REAL cloak-runtime ELF64 binary
    let realSidecarPath = process.env.RUSTSALE_REAL_SIDECAR_PATH || "";
    if (!realSidecarPath || !existsSync(realSidecarPath)) {
      // Always built from this checkout: a leftover binary elsewhere would test old sidecar code.
      const sidecarOutDir = join(tmpRoot, "real-sidecar-bin");
      const buildSidecar = Bun.spawnSync({
        cmd: [join(REPO_ROOT, "packaging", "linux", "build-sidecar.sh"), sidecarOutDir],
        cwd: REPO_ROOT,
        env: { ...process.env, SKIP_CLEAN_ROOM_SMOKE: "1" },
      });
      if (buildSidecar.exitCode !== 0) {
        throw new Error(`Failed to build real cloak-runtime:\n${buildSidecar.stderr.toString()}`);
      }
      realSidecarPath = join(sidecarOutDir, "cloak-runtime");
    }
    expect(existsSync(realSidecarPath)).toBe(true);

    // Local HTTP Google Maps HTML fixture server (no external network needed!)
    let modeBehavior:
      | "single_redirect"
      | "feed_two"
      | "captcha"
      | "consent"
      | "zero_en"
      | "zero_vi"
      | "zero_unmatched"
      | "single_nofeed" = "single_redirect";
    const gmapsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const origin = `http://127.0.0.1:${gmapsServer.port}`;

        if (url.pathname.startsWith("/maps/search/")) {
          if (modeBehavior === "captcha") {
            return new Response(
              `<!doctype html><html><head><title>Sorry</title></head><body>
                <form id="captcha-form"><iframe src="/recaptcha/api2/anchor"></iframe></form>
                <p>Our systems have detected unusual traffic from your computer network.</p>
              </body></html>`,
              { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          if (modeBehavior === "consent") {
            return new Response(
              `<!doctype html><html><head><title>Before you continue to Google</title></head><body>
                <form action="https://consent.google.com/save"><button type="submit">Accept all</button></form>
                <p>Before you continue to Google</p>
              </body></html>`,
              { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          // RS #551: 0-result layouts (known EN/VI copy and an unrecognised locale) and a
          // single place rendered inline on the search URL, none with div[role="feed"].
          const zeroCopy: Record<string, string> = {
            zero_en: "Google Maps can't find van tai",
            zero_vi: "Google Maps không thể tìm thấy van tai",
            zero_unmatched: "検索結果はありません",
          };
          if (modeBehavior in zeroCopy) {
            return new Response(
              `<!doctype html><html><head><title>Google Maps</title></head><body>
                <input id="searchboxinput" name="q" value="van tai">
                <div role="main"><p>${zeroCopy[modeBehavior]}</p></div>
              </body></html>`,
              { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          if (modeBehavior === "single_nofeed") {
            return new Response(
              `<!doctype html><html><head><title>Google Maps</title>
                <meta property="og:url" content="${origin}/maps/place/Tiem+Don+Le/data=!4m7!3m6!1s0xnofeed_01!8m2!3d10.7712!4d106.6991">
              </head><body>
                <input id="searchboxinput" name="q" value="van tai">
                <div>
                  <h1>Tiệm Đơn Lẻ</h1>
                  <button data-item-id="phone:tel:0933333333" aria-label="Phone: 0933 333 333">0933 333 333</button>
                  <button data-item-id="address" aria-label="Address: 5 Nguyễn Huệ, Q1, TP.HCM">5 Nguyễn Huệ, Q1, TP.HCM</button>
                </div>
              </body></html>`,
              { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          if (modeBehavior === "single_redirect") {
            return new Response(null, {
              status: 302,
              headers: {
                Location: `${origin}/maps/place/Cong+Ty+Van+Tai+Sai+Gon/data=!4m7!3m6!1s0xvt_sg_01!8m2!3d10.7769!4d106.7009?hl=en`,
              },
            });
          }
          return new Response(
            `<!doctype html><html><head><title>Google Maps</title></head><body>
              <div role="feed" style="height:600px;overflow:auto">
                <a href="${origin}/maps/place/Van+Tai+Alpha/data=!4m7!3m6!1s0xgrid_01!8m2!3d10.7710!4d106.6950">Van Tai Alpha</a>
                <a href="${origin}/maps/place/Van+Tai+Beta/data=!4m7!3m6!1s0xgrid_02!8m2!3d10.7820!4d106.7050">Van Tai Beta</a>
                <div>You've reached the end of the list.</div>
              </div>
            </body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }

        if (url.pathname.includes("Cong+Ty+Van+Tai+Sai+Gon")) {
          return new Response(
            `<!doctype html><html><head><title>Công Ty Vận Tải Sài Gòn - Google Maps</title></head><body>
              <div role="main">
                <h1>Công Ty Vận Tải Sài Gòn</h1>
                <button data-item-id="phone:tel:0901234567" aria-label="Phone: 0901 234 567">0901 234 567</button>
                <button data-item-id="address" aria-label="Address: 123 Lê Lợi, Q1, TP.HCM">\uE0C8 123 Lê Lợi, Q1, TP.HCM</button>
                <a data-item-id="authority" href="https://vantaisaigon.vn">vantaisaigon.vn</a>
                <a href="https://facebook.com/vantaisaigon">Facebook</a>
                <a href="https://zalo.me/0901234567">Zalo</a>
              </div>
            </body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }

        if (url.pathname.includes("Van+Tai+Alpha")) {
          return new Response(
            `<!doctype html><html><head><title>Vận Tải Alpha - Google Maps</title></head><body>
              <div role="main">
                <h1>Vận Tải Alpha</h1>
                <button data-item-id="phone:tel:0912345678">0912 345 678</button>
                <button data-item-id="address" aria-label="Address: 10 Hàm Nghi, Q1, TP.HCM">10 Hàm Nghi, Q1, TP.HCM</button>
                <a data-item-id="authority" href="https://vantaialpha.vn">vantaialpha.vn</a>
              </div>
            </body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }

        if (url.pathname.includes("Van+Tai+Beta")) {
          return new Response(
            `<!doctype html><html><head><title>Vận Tải Beta - Google Maps</title></head><body>
              <div role="main">
                <h1>Vận Tải Beta</h1>
                <button data-item-id="phone:tel:0987654321">0987 654 321</button>
                <button data-item-id="address" aria-label="Address: 20 Pasteur, Q1, TP.HCM">20 Pasteur, Q1, TP.HCM</button>
                <a data-item-id="authority" href="https://vantaibeta.vn">vantaibeta.vn</a>
              </div>
            </body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      },
    });
    const fixtureMapsBase = `http://127.0.0.1:${gmapsServer.port}/maps`;

    try {
      // --- Case 1: Keyword mode single-place direct match -> processed_units=1, failed_units=0, real Chromium profile non-empty, leads auto-imported! ---
      {
        modeBehavior = "single_redirect";
        const dataDir = join(tmpRoot, "real-e2e-kw");
        mkdirSync(dataDir, { recursive: true });
        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: realSidecarPath,
          RUSTSALE_GMAPS_BASE_URL: fixtureMapsBase,
        });

        const created = await w.call("googleMaps.createJob", {
          mode: "keyword",
          keyword: "vận tải",
          location: "TP.HCM",
          headless: true,
        });
        expect(created.err).toBeUndefined();
        const jobId = created.ok.id as string;
        const profileDir = created.ok.profile_dir as string;

        const resumed = await w.call("googleMaps.resumeJob", { job_id: jobId });
        expect(resumed.err).toBeUndefined();
        expect(resumed.ok.status).toBe("running");

        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
          45_000,
        );
        expect(await w.close()).toBe(0);

        // RS #562: completed job profile_dir is auto-deleted immediately after child shutdown
        expect(existsSync(profileDir)).toBe(false);

        // Verify DB job, results, and auto-imported lead
        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, processed_units, failed_units, businesses_discovered, leads_created, last_error_kind, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const results = db.query("SELECT place_id, canonical_url, name, phone, address, website, facebook, zalo, import_status FROM google_maps_scrape_results WHERE job_id=?").all(jobId) as any[];
        const leads = db.query("SELECT name, phone, address, owner, status FROM leads").all() as any[];
        db.close();

        expect(jobRow.status).toBe("completed");
        expect(jobRow.processed_units).toBe(1);
        expect(jobRow.failed_units).toBe(0);
        expect(jobRow.businesses_discovered).toBe(1);
        expect(jobRow.leads_created).toBe(1);
        expect(jobRow.last_error_kind).toBeNull();
        expect(jobRow.last_error_message).toBeNull();

        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({
          place_id: "0xvt_sg_01",
          name: "Công Ty Vận Tải Sài Gòn",
          phone: "0901234567",
          address: "123 Lê Lợi, Q1, TP.HCM",
          website: "https://vantaisaigon.vn",
          facebook: "https://facebook.com/vantaisaigon",
          zalo: "https://zalo.me/0901234567",
          import_status: "imported",
        });

        expect(leads).toHaveLength(1);
        expect(leads[0]).toMatchObject({
          name: "Công Ty Vận Tải Sài Gòn",
          phone: "0901234567",
          address: "123 Lê Lợi, Q1, TP.HCM",
          owner: "Google Maps",
          status: "New",
        });

        // Verify 0 orphan Chromium processes!
        await waitForNoProfileProcs(profileDir);
      }

      // --- Case 2: Grid mode feed scroll (2 places in div[role="feed"]) -> 3 units processed, 0 failed, 2 results & 2 leads auto-imported! ---
      {
        modeBehavior = "feed_two";
        const dataDir = join(tmpRoot, "real-e2e-grid");
        mkdirSync(dataDir, { recursive: true });
        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: realSidecarPath,
          RUSTSALE_GMAPS_BASE_URL: fixtureMapsBase,
        });

        const created = await w.call("googleMaps.createJob", {
          mode: "grid",
          keyword: "vận tải",
          bbox: [10.75, 10.80, 106.68, 106.72],
          step_km: 10.0,
          headless: true,
        });
        const jobId = created.ok.id as string;
        const profileDir = created.ok.profile_dir as string;

        await w.call("googleMaps.resumeJob", { job_id: jobId });
        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
          45_000,
        );
        expect(await w.close()).toBe(0);

        // RS #562: completed grid job profile_dir is auto-deleted immediately
        expect(existsSync(profileDir)).toBe(false);

        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, total_units, processed_units, failed_units, businesses_discovered, leads_created FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const results = db.query("SELECT place_id, name, phone, website, import_status FROM google_maps_scrape_results WHERE job_id=? ORDER BY place_id").all(jobId) as any[];
        const leads = db.query("SELECT name, phone FROM leads ORDER BY phone").all() as any[];
        db.close();

        expect(jobRow).toMatchObject({
          status: "completed",
          total_units: 3,
          processed_units: 3,
          failed_units: 0,
          businesses_discovered: 2,
          leads_created: 2,
        });
        expect(results).toHaveLength(2);
        expect(results[0]).toMatchObject({ place_id: "0xgrid_01", name: "Vận Tải Alpha", phone: "0912345678", website: "https://vantaialpha.vn", import_status: "imported" });
        expect(results[1]).toMatchObject({ place_id: "0xgrid_02", name: "Vận Tải Beta", phone: "0987654321", website: "https://vantaibeta.vn", import_status: "imported" });
        expect(leads).toHaveLength(2);
        await waitForNoProfileProcs(profileDir);
      }

      // --- Case 2b (RS #551): 0 results (EN, VI, unrecognised locale) and one place without div[role="feed"]
      // complete the unit cleanly (no selector_changed, no failed unit, no retry) ---
      for (const [behavior, expectedResults] of [
        ["zero_en", 0],
        ["zero_vi", 0],
        ["zero_unmatched", 0],
        ["single_nofeed", 1],
      ] as const) {
        modeBehavior = behavior;
        const dataDir = join(tmpRoot, `real-e2e-551-${behavior}`);
        mkdirSync(dataDir, { recursive: true });
        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: realSidecarPath,
          RUSTSALE_GMAPS_BASE_URL: fixtureMapsBase,
        });

        const created = await w.call("googleMaps.createJob", {
          mode: "keyword",
          keyword: "vận tải",
          location: "TP.HCM",
          headless: true,
        });
        expect(created.err).toBeUndefined();
        const jobId = created.ok.id as string;
        const profileDir = created.ok.profile_dir as string;

        await w.call("googleMaps.resumeJob", { job_id: jobId });
        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "completed",
          45_000,
        );
        expect(await w.close()).toBe(0);

        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, processed_units, failed_units, businesses_discovered, last_error_kind, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const unitRow = db.query("SELECT status, last_error_kind FROM google_maps_scrape_units WHERE job_id=?").get(jobId) as any;
        const results = db.query("SELECT place_id, name, phone FROM google_maps_scrape_results WHERE job_id=?").all(jobId) as any[];
        db.close();

        expect(jobRow.status).toBe("completed");
        expect(jobRow.processed_units).toBe(1);
        expect(jobRow.failed_units).toBe(0);
        expect(jobRow.businesses_discovered).toBe(expectedResults);
        expect(jobRow.last_error_kind).toBeNull();
        expect(jobRow.last_error_message).toBeNull();
        expect(unitRow.status).not.toBe("failed");
        expect(unitRow.last_error_kind).toBeNull();
        expect(results).toHaveLength(expectedResults);
        if (expectedResults === 1) {
          expect(results[0]).toMatchObject({ place_id: "0xnofeed_01", name: "Tiệm Đơn Lẻ", phone: "0933333333" });
        }
        await waitForNoProfileProcs(profileDir);
      }

      // --- Case 3: CAPTCHA & Consent blocks -> paused_requires_action + blocked_url + action_required + non-empty errors + 0 orphan Chromium ---
      for (const [behavior, expectedKind] of [
        ["captcha", "captcha"],
        ["consent", "consent_required"],
      ] as const) {
        modeBehavior = behavior;
        const dataDir = join(tmpRoot, `real-e2e-${behavior}`);
        mkdirSync(dataDir, { recursive: true });
        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: realSidecarPath,
          RUSTSALE_GMAPS_BASE_URL: fixtureMapsBase,
        });

        const created = await w.call("googleMaps.createJob", {
          mode: "keyword",
          keyword: "vận tải",
          location: "TP.HCM",
          headless: true,
        });
        const jobId = created.ok.id as string;
        const profileDir = created.ok.profile_dir as string;

        await w.call("googleMaps.resumeJob", { job_id: jobId });
        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "paused_requires_action",
          45_000,
        );
        expect(await w.close()).toBe(0);

        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, action_required, blocked_url, last_error_kind, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const unitRow = db.query("SELECT status, last_error_kind, last_error_message FROM google_maps_scrape_units WHERE job_id=?").get(jobId) as any;
        db.close();

        expect(jobRow.status).toBe("paused_requires_action");
        expect(jobRow.action_required).toBe(expectedKind);
        expect(jobRow.blocked_url).toContain(`http://127.0.0.1:${gmapsServer.port}/maps/search/`);
        expect(jobRow.last_error_kind).toBe(expectedKind);
        expect(typeof jobRow.last_error_message).toBe("string");
        expect(jobRow.last_error_message.length).toBeGreaterThan(10);

        expect(unitRow.status).toBe("pending");
        expect(unitRow.last_error_kind).toBe(expectedKind);
        expect(unitRow.last_error_message.length).toBeGreaterThan(10);

        await waitForNoProfileProcs(profileDir);
      }

      // --- Case 4: Network failure (unreachable port) -> last_error_kind & last_error_message NEVER empty + 0 orphan Chromium ---
      {
        const dataDir = join(tmpRoot, "real-e2e-netfail");
        mkdirSync(dataDir, { recursive: true });
        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: realSidecarPath,
          RUSTSALE_GMAPS_BASE_URL: "http://127.0.0.1:1/maps",
        });

        const created = await w.call("googleMaps.createJob", {
          mode: "keyword",
          keyword: "vận tải",
          location: "TP.HCM",
          headless: true,
        });
        const jobId = created.ok.id as string;
        const profileDir = created.ok.profile_dir as string;

        await w.call("googleMaps.resumeJob", { job_id: jobId });
        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && (ev.data.status === "failed" || ev.data.status === "partial"),
          45_000,
        );
        expect(await w.close()).toBe(0);

        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, failed_units, last_error_kind, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const unitRow = db.query("SELECT status, last_error_kind, last_error_message FROM google_maps_scrape_units WHERE job_id=?").get(jobId) as any;
        db.close();

        expect(jobRow.status).toBe("failed");
        expect(jobRow.failed_units).toBe(1);
        expect(typeof jobRow.last_error_kind).toBe("string");
        expect(jobRow.last_error_kind.length).toBeGreaterThan(0);
        expect(typeof jobRow.last_error_message).toBe("string");
        expect(jobRow.last_error_message.length).toBeGreaterThan(0);

        expect(unitRow.status).toBe("failed");
        expect(unitRow.last_error_kind).toBe(jobRow.last_error_kind);
        expect(unitRow.last_error_message).toBe(jobRow.last_error_message);
        await waitForNoProfileProcs(profileDir);
      }

      // --- Case 5: Sidecar crash captures stderr into last_error_kind & last_error_message (NEVER empty!) ---
      {
        const dataDir = join(tmpRoot, "real-e2e-crash");
        mkdirSync(dataDir, { recursive: true });
        const crashSidecar = join(tmpRoot, "crash-sidecar.sh");
        writeFileSync(
          crashSidecar,
          `#!/usr/bin/env bash\nread -r _line\necho "boom: fatal chromium crash" >&2\nexit 1\n`,
          "utf8",
        );
        chmodSync(crashSidecar, 0o755);

        const w = new ScraperWorkerClient(BIN_PATH, ["--stdio", "--data-dir", dataDir], {
          RUSTSALE_SIDECAR_PATH: crashSidecar,
        });
        const created = await w.call("googleMaps.createJob", {
          mode: "keyword",
          keyword: "vận tải",
          location: "TP.HCM",
          headless: true,
        });
        const jobId = created.ok.id as string;
        await w.call("googleMaps.resumeJob", { job_id: jobId });
        await w.waitForEvent(
          (ev) => ev.event === "google-maps-scrape-job-event" && ev.data.job_id === jobId && ev.data.status === "failed",
          10_000,
        );
        expect(await w.close()).toBe(0);

        const db = new Database(join(dataDir, "rustsale.db"), { readonly: true });
        const jobRow = db.query("SELECT status, failed_units, last_error_kind, last_error_message FROM google_maps_scrape_jobs WHERE id=?").get(jobId) as any;
        const unitRow = db.query("SELECT status, last_error_kind, last_error_message FROM google_maps_scrape_units WHERE job_id=?").get(jobId) as any;
        db.close();

        expect(jobRow.status).toBe("failed");
        expect(jobRow.failed_units).toBe(1);
        expect(jobRow.last_error_kind).toBe("disconnected");
        expect(jobRow.last_error_message).toContain("boom: fatal chromium crash");
        expect(unitRow.status).toBe("failed");
        expect(unitRow.last_error_kind).toBe("disconnected");
        expect(unitRow.last_error_message).toContain("boom: fatal chromium crash");
      }
    } finally {
      gmapsServer.stop(true);
    }
  }, 180_000);
});
