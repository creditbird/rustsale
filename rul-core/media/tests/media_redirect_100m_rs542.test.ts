/**
 * RS #542 E2E tests for rsale-media-worker:
 *   1) HTTP 301/302/303/307/308 redirects (up to 5 hops), case-insensitive Location,
 *      absolute + protocol-relative + root-relative + query-relative + path-relative resolution.
 *   2) Fail-closed SSRF validation on EVERY redirect hop (loopback/10.x/169.254.x/IPv6/file:///@userinfo).
 *   3) Redirect loop / > 5 hops rejected cleanly with zero temp file leak.
 *   4) 100 MiB streaming download cap: >25 MiB (26 MiB) succeeds byte-exact with low RSS;
 *      >100 MiB (Content-Length AND chunked) rejected with -304 and zero temp file leak.
 *   5) detect_mime & file extensions for .mp4, .mov, .webm, .jpg, .png, .webp.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");

function ensureBinary(): string {
  const envBin = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const outDir = join(tmpdir(), `rsale-mw-rs542-${process.pid}`);
  const r = spawnSync("bash", [BUILD_SCRIPT, outDir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`build failed: ${r.stderr}\n${r.stdout}`);
  return r.stdout.trim().split(/\r?\n/).pop()!;
}

class WorkerClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private pending = new Map<string, (v: any) => void>();
  private seq = 0;

  constructor(bin: string, args: string[]) {
    this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.pending.get(String(msg.id));
        if (cb) {
          this.pending.delete(String(msg.id));
          cb(msg);
        }
      }
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  call(op: string, args: Record<string, unknown> = {}, timeoutMs = 60000): Promise<any> {
    const id = `rs542-${++this.seq}`;
    return new Promise((resolveP, rejectP) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rejectP(new Error(`timeout on ${op} (${id})`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(t);
        resolveP(msg);
      });
      this.proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
    });
  }

  close(): void {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

function readRssKb(pid: number): number {
  const txt = readFileSync(`/proc/${pid}/status`, "utf8");
  const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : 0;
}

const MP4_HDR = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
const MOV_HDR = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x20, 0x05, 0x03, 0x00]);
const WEBM_HDR = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81]);
const JPG_HDR = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_HDR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_HDR = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

describe("RS #542 rsale-media-worker: HTTP redirects, per-hop SSRF, 100 MiB streaming, MIME/ext", () => {
  let tmpDir: string;
  let dataDir: string;
  let db: Database;
  let server: http.Server;
  let port = 0;
  let worker: WorkerClient;
  let big26Buf: Buffer;
  let big26Sha: string;
  let attSeq = 1000;

  function insertAtt(url: string, fileName: string, type = "video"): number {
    const id = ++attSeq;
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url) VALUES (?, 1, ?, 'application/octet-stream', ?, NULL, NULL, ?)",
      [id, type, fileName, url],
    );
    return id;
  }

  function spoolTmpFiles(): string[] {
    const d = join(dataDir, "attachments-spool");
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => f.includes(".dl-tmp-") || f.endsWith(".tmp"));
  }

  beforeAll(async () => {
    const bin = ensureBinary();
    tmpDir = mkdtempSync(join(tmpdir(), "rs542-media-"));
    dataDir = join(tmpDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    // Prepare 26 MiB MP4-headed buffer (> old 25 MiB cap)
    const body26 = randomBytes(26 * 1024 * 1024 - MP4_HDR.length);
    big26Buf = Buffer.concat([MP4_HDR, body26]);
    big26Sha = createHash("sha256").update(big26Buf).digest("hex");

    server = http.createServer((req, res) => {
      const u = req.url || "/";
      const base = `http://127.0.0.1:${port}`;
      // 2-hop Zalo-style chain: 301 -> 302 -> 200
      if (u === "/zalo-301") {
        res.writeHead(301, { location: `${base}/zalo-302` });
        res.end();
        return;
      }
      if (u === "/zalo-302") {
        res.writeHead(302, { LOCATION: `/dir/zalo-final.mp4` });
        res.end();
        return;
      }
      if (u === "/dir/zalo-final.mp4") {
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(MP4_HDR.length) });
        res.end(MP4_HDR);
        return;
      }

      // 5-hop exact chain using 301 -> 302 -> 303 -> 307 -> 308 -> 200 (mix of absolute, protocol-rel, root-rel, path-rel, query-rel)
      if (u === "/hop0") {
        res.writeHead(301, { Location: `//127.0.0.1:${port}/sub/hop1` });
        res.end();
        return;
      }
      if (u === "/sub/hop1") {
        res.writeHead(302, { location: `hop2` });
        res.end();
        return;
      }
      if (u === "/sub/hop2") {
        res.writeHead(303, { Location: `?q=hop3` });
        res.end();
        return;
      }
      if (u === "/sub/hop2?q=hop3") {
        res.writeHead(307, { Location: `/hop4#ignored-fragment` });
        res.end();
        return;
      }
      if (u === "/hop4") {
        res.writeHead(308, { Location: `${base}/hop5-ok` });
        res.end();
        return;
      }
      if (u === "/hop5-ok") {
        res.writeHead(200, { "Content-Length": String(WEBM_HDR.length) });
        res.end(WEBM_HDR);
        return;
      }

      // 6-hop chain (> 5 redirects) -> must fail
      if (u.startsWith("/loop/")) {
        const n = Number(u.slice("/loop/".length));
        res.writeHead(302, { Location: `/loop/${n + 1}` });
        res.end();
        return;
      }

      // Redirect SSRF traps
      if (u === "/ssrf-127-other-port") {
        res.writeHead(302, { Location: "http://127.0.0.1:9/secret" });
        res.end();
        return;
      }
      if (u === "/ssrf-10") {
        res.writeHead(302, { Location: "http://10.0.0.1/internal" });
        res.end();
        return;
      }
      if (u === "/ssrf-meta") {
        res.writeHead(301, { Location: "http://169.254.169.254/latest/meta-data" });
        res.end();
        return;
      }
      if (u === "/ssrf-https-127") {
        res.writeHead(302, { Location: "https://127.0.0.1/loopback" });
        res.end();
        return;
      }
      if (u === "/ssrf-https-10") {
        res.writeHead(302, { Location: "https://10.0.0.1/private" });
        res.end();
        return;
      }
      if (u === "/ssrf-https-v6") {
        res.writeHead(302, { Location: "https://[::1]/loop" });
        res.end();
        return;
      }
      if (u === "/ssrf-https-v4mapped") {
        res.writeHead(302, { Location: "https://[::ffff:127.0.0.1]/secret" });
        res.end();
        return;
      }
      if (u === "/ssrf-file") {
        res.writeHead(302, { Location: "file:///etc/passwd" });
        res.end();
        return;
      }
      if (u === "/ssrf-userinfo") {
        res.writeHead(302, { Location: "https://good.example.com@127.0.0.1/secret" });
        res.end();
        return;
      }
      if (u === "/ssrf-hop2") {
        res.writeHead(301, { Location: "/ssrf-https-10" });
        res.end();
        return;
      }

      // 26 MiB video via redirect (Content-Length)
      if (u === "/big-26m-redir") {
        res.writeHead(302, { Location: "/big-26m-data" });
        res.end();
        return;
      }
      if (u === "/big-26m-data") {
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(big26Buf.length) });
        res.end(big26Buf);
        return;
      }

      // Chunked transfer encoding (multi-chunk)
      if (u === "/chunked-mov") {
        res.writeHead(200, { "Transfer-Encoding": "chunked" });
        res.write(MOV_HDR.subarray(0, 7));
        res.write(MOV_HDR.subarray(7));
        res.end();
        return;
      }

      // > 100 MiB declared Content-Length -> immediate reject without body
      if (u === "/over-100m-cl") {
        res.writeHead(200, { "Content-Length": String(104857600 + 1) });
        res.end();
        return;
      }

      // > 100 MiB chunked stream (no Content-Length) -> rejected mid-stream
      if (u === "/over-100m-chunked") {
        res.writeHead(200, { "Transfer-Encoding": "chunked" });
        const chunk = Buffer.alloc(1024 * 1024, 0x41);
        let sent = 0;
        const pump = () => {
          while (sent <= 102) {
            sent++;
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
          res.end();
        };
        res.on("error", () => {});
        pump();
        return;
      }

      // MIME / ext probes
      const map: Record<string, Buffer> = {
        "/m/mp4": MP4_HDR,
        "/m/mov": MOV_HDR,
        "/m/webm": WEBM_HDR,
        "/m/jpg": JPG_HDR,
        "/m/png": PNG_HDR,
        "/m/webp": WEBP_HDR,
        "/m/raw": Buffer.from("0123456789abcdef"),
      };
      if (map[u]) {
        res.writeHead(200, { "Content-Length": String(map[u].length) });
        res.end(map[u]);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;

    db = new Database(join(dataDir, "rustsale.db"));
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE message_attachments (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL,
        attachment_type TEXT NOT NULL,
        mime_type TEXT,
        file_name TEXT,
        size_bytes INTEGER,
        local_path TEXT,
        remote_url TEXT,
        thumbnail_url TEXT
      );
    `);

    worker = new WorkerClient(bin, [
      "--stdio",
      "--data-dir",
      dataDir,
      "--media-http-base-url",
      `http://127.0.0.1:${port}`,
    ]);
    const ping = await worker.call("ping");
    expect(ping.ok).toBe("pong");
  });

  afterAll(() => {
    worker?.close();
    server?.close();
    db?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("301 -> 302 -> 200 redirect chain (Zalo/Messenger style) downloads byte-exact .mp4", async () => {
    const id = insertAtt(`http://127.0.0.1:${port}/zalo-301`, "zalo_video.mp4");
    const r = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id });
    expect(r.err).toBeUndefined();
    expect(r.ok.mimeType).toBe("video/mp4");
    expect(r.ok.sizeBytes).toBe(MP4_HDR.length);
    expect(r.ok.localPath.endsWith(".mp4")).toBe(true);
    expect(statSync(r.ok.localPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(r.ok.localPath).equals(MP4_HDR)).toBe(true);
    expect(spoolTmpFiles()).toEqual([]);
  });

  test("5-hop redirect chain (301/302/303/307/308, absolute & relative Location) succeeds; >5 hops fails cleanly", async () => {
    const id5 = insertAtt(`http://127.0.0.1:${port}/hop0`, "clip.webm");
    const r5 = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id5 });
    expect(r5.err).toBeUndefined();
    expect(r5.ok.mimeType).toBe("video/webm");
    expect(r5.ok.localPath.endsWith(".webm")).toBe(true);
    expect(readFileSync(r5.ok.localPath).equals(WEBM_HDR)).toBe(true);

    const id6 = insertAtt(`http://127.0.0.1:${port}/loop/0`, "loop.mp4");
    const r6 = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id6 });
    expect(r6.err).toBeDefined();
    expect(r6.err.code).toBe(-314);
    expect(spoolTmpFiles()).toEqual([]);
  });

  test("SSRF is enforced on EVERY redirect hop (127.0.0.1/10.x/169.254.x/::1/::ffff:127.0.0.1/file:///@userinfo -> -311)", async () => {
    const traps = [
      "/ssrf-127-other-port",
      "/ssrf-10",
      "/ssrf-meta",
      "/ssrf-https-127",
      "/ssrf-https-10",
      "/ssrf-https-v6",
      "/ssrf-https-v4mapped",
      "/ssrf-file",
      "/ssrf-userinfo",
      "/ssrf-hop2",
    ];
    for (const p of traps) {
      const id = insertAtt(`http://127.0.0.1:${port}${p}`, "trap.mp4");
      const r = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id });
      expect(r.err, `trap ${p} must be blocked`).toBeDefined();
      expect(r.err.code, `trap ${p} error code`).toBe(-311);
    }
    expect(spoolTmpFiles()).toEqual([]);
  });

  test("26 MiB (>25 MiB) video downloads via redirect with low RSS; >100 MiB (Content-Length & chunked) rejected (-304)", async () => {
    const rssBefore = readRssKb(worker.pid!);
    const id26 = insertAtt(`http://127.0.0.1:${port}/big-26m-redir`, "large.mp4");
    const r26 = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id26 }, 60000);
    expect(r26.err).toBeUndefined();
    expect(r26.ok.sizeBytes).toBe(big26Buf.length);
    expect(r26.ok.mimeType).toBe("video/mp4");
    expect(r26.ok.localPath.endsWith(".mp4")).toBe(true);
    expect(statSync(r26.ok.localPath).mode & 0o777).toBe(0o600);
    const gotSha = createHash("sha256").update(readFileSync(r26.ok.localPath)).digest("hex");
    expect(gotSha).toBe(big26Sha);
    const rssAfter = readRssKb(worker.pid!);
    // Streaming to 0600 temp file must not buffer the 26 MiB file in memory
    expect(rssAfter - rssBefore).toBeLessThan(8192);

    // > 100 MiB via Content-Length
    const idOverCl = insertAtt(`http://127.0.0.1:${port}/over-100m-cl`, "huge.mp4");
    const rOverCl = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: idOverCl });
    expect(rOverCl.err).toBeDefined();
    expect(rOverCl.err.code).toBe(-304);

    // > 100 MiB via chunked stream
    const idOverCh = insertAtt(`http://127.0.0.1:${port}/over-100m-chunked`, "huge-chunked.mp4");
    const rOverCh = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: idOverCh }, 60000);
    expect(rOverCh.err).toBeDefined();
    expect(rOverCh.err.code).toBe(-304);

    expect(spoolTmpFiles()).toEqual([]);
  }, 90000);

  test("detect_mime and file extension handle .mp4, .mov, .webm, .jpg, .png, .webp (magic + ext fallback + chunked)", async () => {
    const cases: Array<[string, string, string, string]> = [
      ["/m/mp4", "a.bin", "video/mp4", ".mp4"],
      ["/m/mov", "b.bin", "video/quicktime", ".mov"],
      ["/chunked-mov", "c.bin", "video/quicktime", ".mov"],
      ["/m/webm", "d.bin", "video/webm", ".webm"],
      ["/m/jpg", "e.bin", "image/jpeg", ".jpg"],
      ["/m/png", "f.bin", "image/png", ".png"],
      ["/m/webp", "g.bin", "image/webp", ".webp"],
      // Extension fallbacks on opaque payload
      ["/m/raw", "clip.MP4", "video/mp4", ".mp4"],
      ["/m/raw", "clip.MOV", "video/quicktime", ".mov"],
      ["/m/raw", "clip.WEBM", "video/webm", ".webm"],
      ["/m/raw", "pic.JPG", "image/jpeg", ".jpg"],
      ["/m/raw", "pic.JPEG", "image/jpeg", ".jpg"],
      ["/m/raw", "pic.PNG", "image/png", ".png"],
      ["/m/raw", "pic.WEBP", "image/webp", ".webp"],
    ];
    for (const [pathUrl, fname, wantMime, wantExt] of cases) {
      const id = insertAtt(`http://127.0.0.1:${port}${pathUrl}`, fname);
      const r = await worker.call("conversationNetwork.downloadAttachment", { attachmentId: id });
      expect(r.err, `${pathUrl} (${fname})`).toBeUndefined();
      expect(r.ok.mimeType, `${pathUrl} (${fname}) mime`).toBe(wantMime);
      expect(r.ok.localPath.endsWith(wantExt), `${pathUrl} (${fname}) ext -> ${r.ok.localPath}`).toBe(true);
    }
  });
});
