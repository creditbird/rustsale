// RS #529: conversationNetwork.downloadWhatsappMedia - incoming WhatsApp E2E media (video first) downloaded from the media CDN, verified and
// decrypted by the pure-Rul worker (0 Rust), written into <dataDir>/attachments-spool. Drives the real `rsale-wa-worker` against a loopback
// HTTPS CDN (strict TLS, RUSTSALE_WA_CA_CERT) and an isolated mktemp DB (never the real one).
//   RUSTSALE_WA_WORKER_BIN=/path/to/rsale-wa-worker bun test rul-core/wa/tests/wa_media_decrypt_rs529.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { encodeWaTextMessage, initLegacyDb, MockSignalSession, MockWaEdgeServer, resolveWaWorkerBin, spawnWaWorker, openSqlite } from "./mock_wa_edge";

const OP = "conversationNetwork.downloadWhatsappMedia";
const INFO: Record<string, string> = {
  image: "WhatsApp Image Keys",
  video: "WhatsApp Video Keys",
  audio: "WhatsApp Audio Keys",
  document: "WhatsApp Document Keys",
};

let tmp = "";
let bin: string | null = null;

function makeCert(dir: string): { cert: string; key: string } {
  const cert = path.join(dir, "cdn.crt");
  const key = path.join(dir, "cdn.key");
  const r = spawnSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,DNS:127.0.0.1,IP:127.0.0.1",
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  return { cert, key };
}

/** WhatsApp media encryption (what the sender does): HKDF-SHA256(mediaKey, info) -> iv|cipherKey|macKey|ref, AES-256-CBC, 10 byte MAC. */
function waEncrypt(plain: Buffer, mediaKey: Buffer, kind: keyof typeof INFO) {
  const d = Buffer.from(crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(0), INFO[kind]!, 112));
  const iv = d.subarray(0, 16);
  const c = crypto.createCipheriv("aes-256-cbc", d.subarray(16, 48), iv);
  const enc = Buffer.concat([c.update(plain), c.final()]);
  const mac = crypto.createHmac("sha256", d.subarray(48, 80)).update(iv).update(enc).digest().subarray(0, 10);
  const blob = Buffer.concat([enc, mac]);
  return { blob, sha256: crypto.createHash("sha256").update(plain).digest(), encSha256: crypto.createHash("sha256").update(blob).digest() };
}

interface Hit { path: string; host: string | null; origin: string | null; method: string }

function startCdn(cert: string, key: string) {
  const hits: Hit[] = [];
  const routes = new Map<string, { status: number; body: Uint8Array }>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    fetch(req) {
      const u = new URL(req.url);
      hits.push({ path: u.pathname + u.search, host: req.headers.get("host"), origin: req.headers.get("origin"), method: req.method });
      const r = routes.get(u.pathname + u.search);
      if (!r) return new Response("missing", { status: 404 });
      return new Response(r.body, { status: r.status });
    },
  });
  return { server, hits, routes };
}

let seq = 0;
let dataDir = "";
let db: Database;
let worker: ReturnType<typeof spawnWaWorker>;
let cdn: ReturnType<typeof startCdn>;
let convId = 0;
let waAccountId = 0;
let zaloConvId = 0;
const logs: string[] = [];

interface Seed {
  type?: string;
  mime?: string | null;
  meta?: Record<string, unknown> | string;
  channelConv?: number;
  sizeBytes?: number | null;
  localPath?: string | null;
}

function seed(s: Seed): number {
  const now = new Date().toISOString();
  const cv = s.channelConv ?? convId;
  const mid = Number(
    db
      .query(`INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status) VALUES (?, 'inbound', 'video', '', ?, 'received')`)
      .run(cv, now).lastInsertRowid,
  );
  const meta = typeof s.meta === "string" ? s.meta : JSON.stringify(s.meta ?? {});
  return Number(
    db
      .query(
        `INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at)
         VALUES (?, ?, 'x', ?, ?, ?, ?, ?)`,
      )
      .run(mid, s.type ?? "video", s.mime === undefined ? "video/mp4" : s.mime, s.sizeBytes ?? null, s.localPath ?? null, meta, now).lastInsertRowid,
  );
}

/** a complete valid attachment: encrypts `plain`, serves the blob at a fresh directPath and seeds the DB row. */
function valid(plain: Buffer, kind: keyof typeof INFO, over: Partial<{ type: string; mime: string | null; meta: Record<string, unknown>; tamper: (b: Buffer) => Buffer; status: number }> = {}) {
  const key = crypto.randomBytes(32);
  const e = waEncrypt(plain, key, kind);
  const dp = `/v/t62.7161-24/${(++seq).toString(16)}${crypto.randomBytes(4).toString("hex")}_n.enc?ccb=11-4&oh=01_AbC-d_E&oe=6FFFFFFF&_nc_sid=5e03e0`;
  const body = over.tamper ? over.tamper(e.blob) : e.blob;
  cdn.routes.set(dp, { status: over.status ?? 200, body });
  const meta = {
    media_type: kind,
    mime_type: over.mime ?? "video/mp4",
    direct_path: dp,
    media_key: key.toString("base64"),
    file_sha256: e.sha256.toString("base64"),
    file_enc_sha256: e.encSha256.toString("base64"),
    ...(over.meta ?? {}),
  };
  const id = seed({ type: over.type ?? (kind === "document" ? "file" : kind), mime: over.mime === undefined ? "video/mp4" : over.mime, meta, sizeBytes: plain.length });
  return { id, key, dp, meta, enc: e };
}

let rid = 0;
async function call(args: unknown, op = OP, timeout = 30000): Promise<any> {
  const id = `m529-${++rid}`;
  worker.send({ id, op, args });
  const r = await worker.waitFor((m: any) => m.id === id, timeout);
  logs.push(JSON.stringify(r));
  return r;
}

function localPathOf(id: number): string | null {
  return (db.query("SELECT local_path FROM message_attachments WHERE id = ?").get(id) as { local_path: string | null }).local_path;
}
function spoolFiles(): string[] {
  const d = path.join(dataDir, "attachments-spool");
  return fs.existsSync(d) ? fs.readdirSync(d).sort() : [];
}
function fdCount(pid: number) { return fs.readdirSync(`/proc/${pid}/fd`).length; }

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-wa-media529-"));
  bin = resolveWaWorkerBin(path.join(tmp, "bin"));
  if (!bin) {
    console.log("[wa_media_decrypt_rs529] no rsale-wa-worker binary (set RUSTSALE_WA_WORKER_BIN): skipping");
    return;
  }
  dataDir = path.join(tmp, "data");
  const dbPath = initLegacyDb(dataDir);
  db = openSqlite(dbPath);
  const now = new Date().toISOString();
  waAccountId = Number(db.query(`INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('whatsapp', '84900000001', ?, ?)`).run(now, now).lastInsertRowid);
  const zaloId = Number(db.query(`INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('zalo', 'z1', ?, ?)`).run(now, now).lastInsertRowid);
  convId = Number(db.query(`INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (?, '84909991122@s.whatsapp.net', 'direct', ?, ?)`).run(waAccountId, now, now).lastInsertRowid);
  zaloConvId = Number(db.query(`INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (?, 'zthread', 'direct', ?, ?)`).run(zaloId, now, now).lastInsertRowid);
  const c = makeCert(tmp);
  cdn = startCdn(c.cert, c.key);
  worker = spawnWaWorker(bin, dataDir, {
    RUSTSALE_WA_WS_INSECURE_LOOPBACK: "0",
    RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${cdn.server.port}`,
    RUSTSALE_WA_CA_CERT: c.cert,
    SSL_CERT_FILE: c.cert,
  });
  const p = await call({}, "ping");
  expect(p.ok).toBe("pong");
});

afterAll(async () => {
  if (worker) await worker.close().catch(() => {});
  if (cdn) cdn.server.stop(true);
  if (db) db.close();
  if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
});

const skip = () => !bin;
const T = 40000;

describe("RS #529 downloadWhatsappMedia: decryption", () => {
  test("video: download + HKDF 'WhatsApp Video Keys' + MAC + sha256 -> plaintext file in attachments-spool (0600), DB row updated", async () => {
    if (skip()) return;
    const plain = crypto.randomBytes(300_000 + 7);
    const v = valid(plain, "video");
    const before = cdn.hits.length;
    const r = await call({ attachmentId: v.id });
    expect(r.err).toBeUndefined();
    const hashHex = crypto.createHash("sha256").update(plain).digest("hex");
    const expectPath = path.join(dataDir, "attachments-spool", `${hashHex}.mp4`);
    expect(r.ok).toEqual({ localPath: expectPath, mimeType: "video/mp4", sizeBytes: plain.length });
    expect(Buffer.compare(fs.readFileSync(expectPath), plain)).toBe(0);
    expect(fs.statSync(expectPath).mode & 0o777).toBe(0o600);
    expect(localPathOf(v.id)).toBe(`attachments-spool/${hashHex}.mp4`);
    expect(spoolFiles().some((f) => f.endsWith(".part"))).toBe(false);
    // the request: GET to the media host only, with the Origin header, never anything else
    const h = cdn.hits.slice(before);
    expect(h.length).toBe(1);
    expect(h[0]!.method).toBe("GET");
    expect(h[0]!.path).toBe(v.dp);
    expect(h[0]!.host).toBe(`localhost:${cdn.server.port}`);
    expect(h[0]!.origin).toBe("https://web.whatsapp.com");
  }, T);

  test("media kind table: image / audio / document use their own HKDF info and extension (jpeg, ogg, pdf, fallback .bin)", async () => {
    if (skip()) return;
    const cases: Array<[keyof typeof INFO, string, string, string]> = [
      ["image", "image/jpeg", "jpg", "image"],
      ["audio", "audio/ogg; codecs=opus", "ogg", "audio"],
      ["document", "application/pdf", "pdf", "file"],
      ["document", "application/x-unknown", "bin", "file"],
    ];
    for (const [kind, mime, ext, type] of cases) {
      const plain = crypto.randomBytes(1000 + kind.length);
      const v = valid(plain, kind, { mime, type });
      const r = await call({ attachmentId: v.id });
      expect(r.err).toBeUndefined();
      const hashHex = crypto.createHash("sha256").update(plain).digest("hex");
      expect(r.ok.localPath).toBe(path.join(dataDir, "attachments-spool", `${hashHex}.${ext}`));
      expect(localPathOf(v.id)).toBe(`attachments-spool/${hashHex}.${ext}`);
      expect(Buffer.compare(fs.readFileSync(r.ok.localPath), plain)).toBe(0);
    }
  }, T);

  test("a key from the wrong HKDF info (video blob declared as image) fails the MAC", async () => {
    if (skip()) return;
    const v = valid(crypto.randomBytes(500), "video", { type: "image", mime: "image/jpeg" });
    const r = await call({ attachmentId: v.id });
    expect(String(r.err)).toContain("wa_media:bad_mac");
    expect(localPathOf(v.id)).toBeNull();
  }, T);

  test("alias attachment_id accepted; the optional hashes may be absent (MAC + AES still enforced)", async () => {
    if (skip()) return;
    const plain = crypto.randomBytes(2048);
    const v = valid(plain, "video");
    const meta = { ...v.meta } as Record<string, unknown>;
    delete meta.file_sha256; delete meta.file_enc_sha256;
    db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), v.id);
    const r = await call({ attachment_id: v.id });
    expect(r.ok.sizeBytes).toBe(2048);
    expect(Buffer.compare(fs.readFileSync(r.ok.localPath), plain)).toBe(0);
  }, T);

  test("re-download dedups content-addressed file; a symlink at the final sha256 path is refused (O_NOFOLLOW), its target untouched", async () => {
    if (skip()) return;
    const plain = crypto.randomBytes(4096);
    const v = valid(plain, "video");
    const hashHex = crypto.createHash("sha256").update(plain).digest("hex");
    const victim = path.join(tmp, "victim.txt");
    fs.writeFileSync(victim, "do not touch");
    fs.mkdirSync(path.join(dataDir, "attachments-spool"), { recursive: true, mode: 0o700 });
    const fin = path.join(dataDir, "attachments-spool", `${hashHex}.mp4`);
    fs.symlinkSync(victim, fin);
    const rBad = await call({ attachmentId: v.id });
    expect(String(rBad.err)).toContain("wa_media:io");
    expect(fs.readFileSync(victim, "utf8")).toBe("do not touch");
    fs.unlinkSync(fin);
    const r = await call({ attachmentId: v.id });
    expect(r.ok.localPath).toBe(fin);
    expect(fs.lstatSync(fin).isSymbolicLink()).toBe(false);
    expect(Buffer.compare(fs.readFileSync(fin), plain)).toBe(0);
    const r2 = await call({ attachmentId: v.id });
    expect(r2.ok.localPath).toBe(fin);
  }, T);

  test("~6 MiB video (decrypt + sha256 of a large blob) and no fd leak across the calls", async () => {
    if (skip()) return;
    const pid = worker.proc.pid;
    const base = fdCount(pid);
    const plain = crypto.randomBytes(6 * 1024 * 1024 + 5);
    const v = valid(plain, "video");
    const r = await call({ attachmentId: v.id }, OP, 60000);
    expect(r.ok.sizeBytes).toBe(plain.length);
    expect(crypto.createHash("sha256").update(fs.readFileSync(r.ok.localPath)).digest("hex")).toBe(crypto.createHash("sha256").update(plain).digest("hex"));
    expect(fdCount(pid)).toBe(base);
  }, 90000);
});

describe("RS #529 downloadWhatsappMedia: integrity failures (fail closed, nothing written)", () => {
  async function expectNoOutput(id: number, token: string, before: string[]) {
    const r = await call({ attachmentId: id });
    expect(r.ok).toBeUndefined();
    expect(String(r.err)).toContain(`wa_media:${token}`);
    expect(localPathOf(id)).toBeNull();
    expect(spoolFiles()).toEqual(before);
  }

  test("wrong MAC (last byte of the ciphertext tag flipped, hashes absent so the MAC check is the one that fires)", async () => {
    if (skip()) return;
    const before = spoolFiles();
    const v = valid(crypto.randomBytes(900), "video", { tamper: (b) => { const c = Buffer.from(b); c[c.length - 1] ^= 1; return c; } });
    const meta = { ...v.meta } as Record<string, unknown>;
    delete meta.file_enc_sha256;
    db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), v.id);
    await expectNoOutput(v.id, "bad_mac", before);
  }, T);

  test("tampered ciphertext (one bit) fails the MAC", async () => {
    if (skip()) return;
    const before = spoolFiles();
    const v = valid(crypto.randomBytes(900), "video", { tamper: (b) => { const c = Buffer.from(b); c[5] ^= 0x80; return c; } });
    const meta = { ...v.meta } as Record<string, unknown>;
    delete meta.file_enc_sha256;
    db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), v.id);
    await expectNoOutput(v.id, "bad_mac", before);
  }, T);

  test("wrong file_enc_sha256 -> enc_hash", async () => {
    if (skip()) return;
    const before = spoolFiles();
    const v = valid(crypto.randomBytes(900), "video", { meta: { file_enc_sha256: crypto.randomBytes(32).toString("base64") } });
    await expectNoOutput(v.id, "enc_hash", before);
  }, T);

  test("wrong file_sha256 (MAC ok) -> plain_hash, no file", async () => {
    if (skip()) return;
    const before = spoolFiles();
    const v = valid(crypto.randomBytes(900), "video", { meta: { file_sha256: crypto.randomBytes(32).toString("base64") } });
    await expectNoOutput(v.id, "plain_hash", before);
  }, T);

  test("wrong media key (32 random bytes) -> bad_mac", async () => {
    if (skip()) return;
    const before = spoolFiles();
    const v = valid(crypto.randomBytes(900), "video", { meta: { media_key: crypto.randomBytes(32).toString("base64") } });
    const meta = { ...v.meta, media_key: crypto.randomBytes(32).toString("base64") } as Record<string, unknown>;
    delete meta.file_enc_sha256;
    db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), v.id);
    await expectNoOutput(v.id, "bad_mac", before);
  }, T);

  test("blob of the wrong shape (too short / not a multiple of 16)", async () => {
    if (skip()) return;
    const before = spoolFiles();
    for (const n of [5, 26 + 3]) {
      const v = valid(crypto.randomBytes(100), "video", { tamper: () => crypto.randomBytes(n) });
      const meta = { ...v.meta } as Record<string, unknown>;
      delete meta.file_enc_sha256;
      db.query("UPDATE message_attachments SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), v.id);
      await expectNoOutput(v.id, "blob", before);
    }
  }, T);
});

describe("RS #529 downloadWhatsappMedia: metadata, SSRF and error handling", () => {
  test("missing / malformed media_key -> no_key, no network request", async () => {
    if (skip()) return;
    const h0 = cdn.hits.length;
    const bad: Array<Record<string, unknown>> = [
      { direct_path: "/v/t62/a.enc" },
      { direct_path: "/v/t62/a.enc", media_key: "" },
      { direct_path: "/v/t62/a.enc", media_key: crypto.randomBytes(16).toString("base64") },
      { direct_path: "/v/t62/a.enc", media_key: crypto.randomBytes(33).toString("base64") },
      { direct_path: "/v/t62/a.enc", media_key: "!!!notbase64!!!" },
    ];
    for (const meta of bad) {
      const id = seed({ meta });
      const r = await call({ attachmentId: id });
      expect(String(r.err)).toContain("wa_media:no_key");
      expect(String(r.err)).toContain("khoá giải mã");
    }
    const id2 = seed({ meta: "this is not json" });
    expect(String((await call({ attachmentId: id2 })).err)).toContain("wa_media:no_key");
    expect(cdn.hits.length).toBe(h0);
  }, T);

  test("missing direct_path -> no_path", async () => {
    if (skip()) return;
    const id = seed({ meta: { media_key: crypto.randomBytes(32).toString("base64") } });
    expect(String((await call({ attachmentId: id })).err)).toContain("wa_media:no_path");
  }, T);

  test("malicious directPath (CRLF header injection, space, '..', no leading '/', '//host', absolute URL, backslash, NUL, '#') is rejected before any request", async () => {
    if (skip()) return;
    const h0 = cdn.hits.length;
    const key = crypto.randomBytes(32).toString("base64");
    const evil = [
      "/v/a.enc HTTP/1.1\r\nHost: evil.example\r\n\r\n",
      "/v/a.enc\r\nX-Injected: 1",
      "/v/a b.enc",
      "/v/../../etc/passwd",
      "/v/a/../b.enc",
      "v/t62/a.enc",
      "//evil.example/a.enc",
      "https://evil.example/a.enc",
      "http://127.0.0.1:1/a.enc",
      "/v/a\\b.enc",
      "/v/a\u0000b.enc",
      "/v/a#frag",
      "/",
      "/v/" + "a".repeat(2100),
    ];
    for (const dp of evil) {
      const id = seed({ meta: { media_key: key, direct_path: dp } });
      const r = await call({ attachmentId: id });
      expect(r.ok).toBeUndefined();
      expect(String(r.err)).toMatch(/wa_media:(bad_path|no_path|bad_metadata)/);
      expect(localPathOf(id)).toBeNull();
    }
    expect(cdn.hits.length).toBe(h0);
  }, T);

  test("a stored URL / host in the metadata never changes the target host (always the fixed media host)", async () => {
    if (skip()) return;
    const plain = crypto.randomBytes(777);
    const v = valid(plain, "video", { meta: { url: "https://evil.example/x", remote_url: "http://169.254.169.254/", host: "evil.example" } });
    const h0 = cdn.hits.length;
    const r = await call({ attachmentId: v.id });
    expect(r.ok.sizeBytes).toBe(777);
    const h = cdn.hits.slice(h0);
    expect(h.length).toBe(1);
    expect(h[0]!.host).toBe(`localhost:${cdn.server.port}`);
  }, T);

  test("expired link (403 / 404 / 410) -> expired with a Vietnamese hint; other HTTP errors -> network", async () => {
    if (skip()) return;
    for (const st of [403, 404, 410]) {
      const v = valid(crypto.randomBytes(300), "video", { status: st });
      const r = await call({ attachmentId: v.id });
      expect(String(r.err)).toContain("wa_media:expired");
      expect(String(r.err)).toContain("hết hạn");
      expect(localPathOf(v.id)).toBeNull();
    }
    const v5 = valid(crypto.randomBytes(300), "video", { status: 500 });
    expect(String((await call({ attachmentId: v5.id })).err)).toContain("wa_media:network");
  }, T);

  test("declared size above the 50 MiB limit -> too_large (no download); unsupported attachment type -> unsupported", async () => {
    if (skip()) return;
    const h0 = cdn.hits.length;
    const id = seed({ meta: { media_key: crypto.randomBytes(32).toString("base64"), direct_path: "/v/t62/big.enc" }, sizeBytes: 51 * 1024 * 1024 });
    expect(String((await call({ attachmentId: id })).err)).toContain("wa_media:too_large");
    const id2 = seed({ type: "location", meta: { media_key: crypto.randomBytes(32).toString("base64"), direct_path: "/v/t62/l.enc" } });
    expect(String((await call({ attachmentId: id2 })).err)).toContain("wa_media:unsupported");
    expect(cdn.hits.length).toBe(h0);
  }, T);

  test("20 MiB plaintext (> old 15 MiB cap) succeeds; a 51 MiB blob returns too_large without being buffered", async () => {
    if (skip()) return;
    const mid20 = crypto.randomBytes(20 * 1024 * 1024);
    const vMid = valid(mid20, "video");
    const rMid = await call({ attachmentId: vMid.id }, OP, 90000);
    expect(rMid.err).toBeUndefined();
    expect(rMid.ok.sizeBytes).toBe(mid20.length);
    expect(crypto.createHash("sha256").update(fs.readFileSync(rMid.ok.localPath)).digest("hex")).toBe(
      crypto.createHash("sha256").update(mid20).digest("hex"),
    );

    // 51 MiB body with size_bytes = NULL -> CDN Content-Length exceeds MW_ENC_CAP (50 MiB + 26 B) -> wa_media:too_large
    const dp = "/v/t62.7161-24/toobig.enc?oe=1";
    cdn.routes.set(dp, { status: 200, body: new Uint8Array(51 * 1024 * 1024 + 32) });
    const id = seed({ meta: { media_key: crypto.randomBytes(32).toString("base64"), direct_path: dp } });
    const r = await call({ attachmentId: id }, OP, 60000);
    expect(String(r.err)).toContain("wa_media:too_large");
    expect(localPathOf(id)).toBeNull();
    expect((await call({}, "ping")).ok).toBe("pong");
  }, 120000);

  test("NUL-prefixed file_sha256 / file_enc_sha256 in metadata_json is rejected as bad_metadata (never silently skipped)", async () => {
    if (skip()) return;
    const h0 = cdn.hits.length;
    const key = crypto.randomBytes(32).toString("base64");
    const badSha = seed({ meta: { media_key: key, direct_path: "/v/t62/nul1.enc", file_sha256: "\u0000AAAA" } });
    const badEnc = seed({ meta: { media_key: key, direct_path: "/v/t62/nul2.enc", file_enc_sha256: "\u0000BBBB" } });
    expect(String((await call({ attachmentId: badSha })).err)).toContain("wa_media:bad_metadata");
    expect(String((await call({ attachmentId: badEnc })).err)).toContain("wa_media:bad_metadata");
    expect(cdn.hits.length).toBe(h0);
  }, T);

  test("only WhatsApp attachments: Zalo attachment and unknown id -> not_found", async () => {
    if (skip()) return;
    const v = valid(crypto.randomBytes(100), "video");
    db.query("UPDATE messages SET conversation_id = ? WHERE id = (SELECT message_id FROM message_attachments WHERE id = ?)").run(zaloConvId, v.id);
    const h0 = cdn.hits.length;
    expect(String((await call({ attachmentId: v.id })).err)).toContain("wa_media:not_found");
    expect(String((await call({ attachmentId: 99999999 })).err)).toContain("wa_media:not_found");
    expect(cdn.hits.length).toBe(h0);
  }, T);

  test("bad arguments (missing, unknown field, string, 0, negative, float, array, duplicate alias) are rejected", async () => {
    if (skip()) return;
    const bads: unknown[] = [undefined, {}, { attachmentId: "1" }, { attachmentId: 0 }, { attachmentId: -3 }, { attachmentId: 1.5 }, { attachmentId: [1] }, { attachmentId: 1, extra: true }, { attachmentId: 1, attachment_id: 1 }, [1], "1"];
    for (const a of bads) {
      const r = await call(a);
      expect(r.ok).toBeUndefined();
      expect(r.err ?? r.error).toBeDefined();
    }
  }, T);
});

describe("RS #529 downloadWhatsappMedia: secrecy", () => {
  test("neither the media key (base64 / hex) nor the plaintext appears in any reply or in the worker's stderr", async () => {
    if (skip()) return;
    const marker = Buffer.from("PLAINTEXT-MARKER-RS529-" + crypto.randomBytes(8).toString("hex"));
    const plain = Buffer.concat([marker, crypto.randomBytes(500)]);
    const v = valid(plain, "video");
    const bad = valid(crypto.randomBytes(100), "video", { meta: { file_sha256: crypto.randomBytes(32).toString("base64") } });
    await call({ attachmentId: v.id });
    await call({ attachmentId: bad.id });
    const all = logs.join("\n") + "\n" + worker.rawStdout() + "\n" + worker.rawStderr();
    for (const k of [v.key, bad.key]) {
      expect(all.includes(k.toString("base64"))).toBe(false);
      expect(all.includes(k.toString("hex"))).toBe(false);
    }
    expect(all.includes(marker.toString())).toBe(false);
    expect(all.includes(marker.toString("base64"))).toBe(false);
  }, T);

  test("busy guard: the worker still answers ping and no .part file is left behind after all the above", async () => {
    if (skip()) return;
    expect((await call({}, "ping")).ok).toBe("pong");
    expect(spoolFiles().some((f) => f.endsWith(".part"))).toBe(false);
  }, T);

  test("Toro B1: returns wa_media:busy while wa_ws is accumulating an oversize Noise frame in big_ct() (WS_ACC/WS_BIGN) and keeps the live link intact", async () => {
    if (skip()) return;
    const subDir = path.join(tmp, "b1-live");
    const subData = path.join(subDir, "data");
    const subDbPath = initLegacyDb(subData);
    const subDb = openSqlite(subDbPath);
    const c = makeCert(subDir);
    const subCdn = startCdn(c.cert, c.key);
    const edge = await MockWaEdgeServer.start({
      autoRespondPing: true,
      autoRespondMediaConn: true,
      autoRespondPreKey: true,
      profilePicture: () => ({ error: 404 }),
    });
    const subWorker = spawnWaWorker(
      bin!,
      subData,
      edge.workerEnv({
        RUSTSALE_WA_CDN_BASE_URL: `https://localhost:${subCdn.server.port}`,
        RUSTSALE_WA_CA_CERT: c.cert,
        SSL_CERT_FILE: c.cert,
        RUSTSALE_WA_AVATAR_FETCH: "0",
        RUSTSALE_WA_GROUPS_SYNC: "0",
        RUSTSALE_WA_APPSTATE_SYNC: "0",
      }),
    );
    let subRid = 0;
    const subCall = async (args: unknown, op = OP, timeout = 30000): Promise<any> => {
      const id = `b1-${++subRid}`;
      subWorker.send({ id, op, args });
      return subWorker.waitFor((m: any) => m.id === id, timeout);
    };
    try {
      // Pair and establish the live Noise connection (conn1)
      const idAcctPriv = crypto.randomBytes(32);
      const attemptId = "att-b1-live";
      expect((await subCall({ attempt_id: attemptId }, "conversationNetwork.startWhatsappQr")).ok).toBeNull();
      const conn0 = await edge.waitForConnection(0, 10000);
      const iq = conn0.sendPairDevice(["REF-B1-1", "REF-B1-2", "REF-B1-3"], "pd-b1");
      await conn0.waitPairDeviceAck(iq, 8000);
      const qr1 = await subWorker.waitFor((m: any) => m.event === "whatsapp-qr-code" && m.data?.attemptId === attemptId, 10000);
      const qp = String(qr1.data.qrRaw).split(",");
      const idPub = Buffer.from(qp[2]!, "base64");
      const advSecret = Buffer.from(qp[3]!, "base64");
      const ps = conn0.sendPairSuccess({
        jid: "84901234588:12@s.whatsapp.net",
        lid: "9988776655:12@lid",
        idPub,
        advSecret,
        acctPriv: idAcctPriv,
        keyIndex: 5,
        bizName: "RustSale B1",
        platform: "android",
      });
      await conn0.waitPairDeviceSign(
        { verifyIdPub: idPub, verifyInnerDetails: ps.innerDetails, verifyAcctPub: ps.acctPub, isHosted: false },
        10000,
      );
      conn0.sendStreamError(515);
      const conn1 = await edge.waitForConnection(1, 10000);
      const loginOk = await subWorker.waitFor(
        (m: any) => m.event === "whatsapp-login-success" && m.data?.attemptId === attemptId,
        10000,
      );
      const accountId = Number(loginOk.data.accountId);

      // Seed a > 4 MiB WhatsApp video (5 MiB plaintext -> MB_PLAIN overlaps RX_BIG/big_ct() at 0xC00000..0xDFFFFF)
      const plain = crypto.randomBytes(5 * 1024 * 1024 + 13);
      const key = crypto.randomBytes(32);
      const enc = waEncrypt(plain, key, "video");
      const dp = "/v/t62.7161-24/b1big5m.enc?ccb=11-4&oh=01_B1&oe=6FFFFFFF";
      subCdn.routes.set(dp, { status: 200, body: enc.blob });
      const now = new Date().toISOString();
      const cid = Number(
        subDb
          .query(`INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (?, '84908887766@s.whatsapp.net', 'direct', ?, ?)`)
          .run(accountId, now, now).lastInsertRowid,
      );
      const mid = Number(
        subDb
          .query(`INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status) VALUES (?, 'inbound', 'video', '', ?, 'received')`)
          .run(cid, now).lastInsertRowid,
      );
      const attId = Number(
        subDb
          .query(`INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?, 'video', 'big5m.mp4', 'video/mp4', ?, NULL, ?, ?)`)
          .run(
            mid,
            plain.length,
            JSON.stringify({
              media_type: "video",
              mime_type: "video/mp4",
              direct_path: dp,
              media_key: key.toString("base64"),
              file_sha256: enc.sha256.toString("base64"),
              file_enc_sha256: enc.encSha256.toString("base64"),
            }),
            now,
          ).lastInsertRowid,
      );

      // Stream an oversize (> 256 KiB arena A_NF_CAP) Noise frame across 2 WS messages: chunk 0 (270 KiB > A_NF_CAP)
      // immediately switches wa_ws into W_ACC == 1 (accumulating into big_ct() at 0xC00000) while waiting for chunk 1.
      const oversizeNode = { tag: "ib", attrs: {}, content: [{ tag: "junk", attrs: {}, content: crypto.randomBytes(400 * 1024) }] };
      const splitDone = conn1.sendNodeSplit(oversizeNode, { mode: "msg", chunk: 270_000, gapMs: 800 });
      await new Promise((r) => setTimeout(r, 200));

      const hitsBefore = subCdn.hits.length;
      const busyReply = await subCall({ attachmentId: attId });
      expect(busyReply.ok).toBeUndefined();
      expect(String(busyReply.err)).toContain("wa_media:busy");
      expect(subCdn.hits.length).toBe(hitsBefore);

      // Finish the oversize frame and verify the live Noise connection survived intact (no WA_ERR_AUTH drop/reconnect)
      await splitDone;
      await new Promise((r) => setTimeout(r, 250));
      expect(edge.connections.length).toBe(2);

      // Verify the live Noise cipher counter is still synchronized by delivering a real encrypted 1:1 message on conn1
      const b = edge.latestClientPreKeyBundle()!;
      const peerSess = MockSignalSession.initAlice(edge.getOrCreatePeerKeys("84908887766@s.whatsapp.net"), {
        ...b,
        oneTimePreKeyId: undefined,
        oneTimePreKeyPub: undefined,
      });
      conn1.sendInboundSignal1to1({
        id: "MSG-B1-AFTER-OVERSIZE",
        from: "84908887766@s.whatsapp.net",
        notify: "B1 Peer",
        t: Math.floor(Date.now() / 1000),
        session: peerSess,
        protoBytes: encodeWaTextMessage("live-link-alive-after-b1"),
      });
      const deadline = Date.now() + 8000;
      let sawMsg = false;
      while (Date.now() < deadline) {
        const row = subDb.query("SELECT id FROM messages WHERE text_content = 'live-link-alive-after-b1'").get();
        if (row) { sawMsg = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(sawMsg).toBe(true);
      expect(edge.connections.length).toBe(2);

      // Once WS_ACC / WS_BIGN are clear, the > 4 MiB video downloads and decrypts cleanly
      const okReply = await subCall({ attachmentId: attId }, OP, 60000);
      expect(okReply.err).toBeUndefined();
      expect(okReply.ok.sizeBytes).toBe(plain.length);
      expect(crypto.createHash("sha256").update(fs.readFileSync(okReply.ok.localPath)).digest("hex")).toBe(
        crypto.createHash("sha256").update(plain).digest("hex"),
      );
      expect(edge.connections.length).toBe(2);
    } finally {
      await subWorker.close().catch(() => {});
      await edge.close();
      subCdn.server.stop(true);
      subDb.close();
    }
  }, 120000);
});
