import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-media-worker.sh");
const THUMB_NAME_RE = /^[0-9a-f]{64}_[0-9]{2,3}\.(jpg|png)$/u;

interface RpcReply {
  id: number | string | null;
  ok?: unknown;
  err?: { code: number; message: string };
}

interface ThumbOk {
  thumbPath: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  cached: boolean;
}

class MediaWorkerHarness {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private pending = new Map<string, (r: RpcReply) => void>();
  private nextId = 1;
  private closed = false;

  constructor(bin: string, args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([bin, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as RpcReply;
          const key = JSON.stringify(msg.id);
          const fn = this.pending.get(key);
          if (fn) {
            this.pending.delete(key);
            fn(msg);
          }
        }
      }
    } finally {
      this.closed = true;
      for (const fn of this.pending.values()) {
        fn({ id: null, err: { code: -999, message: "worker stdout closed" } });
      }
      this.pending.clear();
    }
  }

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<RpcReply> {
    if (this.closed) throw new Error("worker already closed");
    const id = this.nextId++;
    const key = JSON.stringify(id);
    const p = new Promise<RpcReply>((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(key);
        rej(new Error(`RPC timeout for ${op} (id=${id})`));
      }, timeoutMs);
      this.pending.set(key, (r) => {
        clearTimeout(t);
        res(r);
      });
    });
    const sink = this.proc.stdin as { write(data: string | Uint8Array): void; flush?(): void };
    sink.write(JSON.stringify({ id, op, args }) + "\n");
    if (typeof sink.flush === "function") sink.flush();
    return p;
  }

  async close(): Promise<number> {
    const sink = this.proc.stdin as { end(): void };
    try {
      sink.end();
    } catch {
      // ignore
    }
    return await this.proc.exited;
  }

  pid(): number {
    return (this.proc as { pid: number }).pid;
  }
}

function initDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE channel_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      provider_account_key TEXT NOT NULL,
      display_name TEXT,
      self_external_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      connection_status TEXT NOT NULL DEFAULT 'connected'
    );
    CREATE TABLE channel_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_account_id INTEGER NOT NULL,
      external_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'direct',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_message_at TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-18T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-18T00:00:00Z'
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      content_type TEXT NOT NULL,
      text_content TEXT,
      content_json TEXT NOT NULL DEFAULT '{}',
      ingested_at TEXT NOT NULL,
      sent_at TEXT,
      status TEXT NOT NULL DEFAULT 'delivered',
      reply_to_message_id INTEGER,
      error_message TEXT
    );
    CREATE TABLE message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      attachment_type TEXT NOT NULL,
      mime_type TEXT,
      file_name TEXT,
      size_bytes INTEGER,
      local_path TEXT,
      remote_url TEXT,
      thumbnail_url TEXT,
      created_at TEXT
    );
    CREATE TABLE conversation_staged_attachments (
      id TEXT PRIMARY KEY,
      conversation_id INTEGER NOT NULL,
      staged_attachment_id TEXT NOT NULL UNIQUE,
      media_type TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      local_path TEXT NOT NULL,
      thumbnail_path TEXT,
      width INTEGER,
      height INTEGER,
      duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'staged',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      claimed_at TEXT
    );
  `);
  return db;
}

function generateFixtures(dir: string): Record<string, string> {
  const py = `
import os, sys
from PIL import Image, ImageDraw
Image.MAX_IMAGE_PIXELS = None
d = sys.argv[1]

# 1. 2048x2048 JPEG
p_sq = os.path.join(d, "square_2048.jpg")
im = Image.new("RGB", (2048, 2048), (35, 95, 190))
ImageDraw.Draw(im).rectangle([200, 200, 1848, 1848], fill=(210, 140, 40))
im.save(p_sq, "JPEG", quality=88)

# 2. 2560x1920 raw pixels with EXIF Orientation=6 (90 CW -> 1920x2560 portrait -> 240x320 thumb)
p_exif_p = os.path.join(d, "portrait_exif6.jpg")
im2 = Image.new("RGB", (2560, 1920), (190, 50, 70))
ImageDraw.Draw(im2).rectangle([0, 0, 600, 1920], fill=(20, 200, 90))
ex = im2.getexif(); ex[274] = 6
im2.save(p_exif_p, "JPEG", quality=85, exif=ex.tobytes())

# 3. 1920x2560 raw pixels with EXIF Orientation=6 (90 CW -> 2560x1920 landscape -> 320x240 thumb)
p_exif_l = os.path.join(d, "landscape_exif6.jpg")
im3 = Image.new("RGB", (1920, 2560), (70, 50, 190))
ex3 = im3.getexif(); ex3[274] = 6
im3.save(p_exif_l, "JPEG", quality=85, exif=ex3.tobytes())

# 4. Transparent RGBA PNG (800x600)
p_png = os.path.join(d, "alpha_800x600.png")
im4 = Image.new("RGBA", (800, 600), (0, 0, 0, 0))
ImageDraw.Draw(im4).rectangle([120, 100, 680, 500], fill=(255, 20, 30, 255))
im4.save(p_png, "PNG")

# 5. RGB WebP (900x500) & RGBA WebP (900x500)
p_webp = os.path.join(d, "rgb_900x500.webp")
Image.new("RGB", (900, 500), (40, 180, 120)).save(p_webp, "WEBP")
p_webp_a = os.path.join(d, "rgba_900x500.webp")
im4.resize((900, 500)).save(p_webp_a, "WEBP")

# 6. Animated GIF (600x400, 2 frames)
p_gif = os.path.join(d, "anim_600x400.gif")
f1 = Image.new("RGB", (600, 400), (20, 160, 60))
f2 = Image.new("RGB", (600, 400), (60, 40, 200))
f1.save(p_gif, "GIF", save_all=True, append_images=[f2], duration=100, loop=0)

# 7. Small image 120x80 (must NOT upscale)
p_small = os.path.join(d, "small_120x80.jpg")
Image.new("RGB", (120, 80), (90, 110, 130)).save(p_small, "JPEG", quality=90)

# 8. Alternate image 640x480 for cache invalidation test
p_alt = os.path.join(d, "alt_640x480.jpg")
Image.new("RGB", (640, 480), (240, 200, 30)).save(p_alt, "JPEG", quality=90)

# 9. Decompression bomb: 20000x20000 1-bit PNG (~48 KB on disk, 400M pixels)
p_bomb = os.path.join(d, "bomb_20000x20000.png")
Image.new("1", (20000, 20000), 0).save(p_bomb, "PNG")

# 10. Header bombs for JPEG (20000x20000 + 10000x10000=100MP), GIF (LSD 20000x20000 + small-LSD/20000-frame), WebP (VP8X 20000x20000, VP8L 10000x10000, VP8 10000x10000)
import struct
def mk_jpg_bomb(w, h):
    jfif = bytes.fromhex("ffe00010") + b"JFIF" + bytes.fromhex("00010100000100010000")
    sof0 = bytes.fromhex("ffc0") + struct.pack(">HBHHB", 17, 8, h, w, 3) + bytes.fromhex("011100021100031100")
    sos  = bytes.fromhex("ffda000c03010002000300003f0000ffd9")
    return bytes.fromhex("ffd8") + jfif + sof0 + sos

with open(os.path.join(d, "bomb_20000x20000.jpg"), "wb") as f:
    f.write(mk_jpg_bomb(20000, 20000))
with open(os.path.join(d, "bomb_10000x10000.jpg"), "wb") as f:
    f.write(mk_jpg_bomb(10000, 10000))

with open(os.path.join(d, "bomb_20000x20000.gif"), "wb") as f:
    f.write(b"GIF89a" + struct.pack("<HHBBB", 20000, 20000, 0, 0, 0) + bytes([0x3b]))
with open(os.path.join(d, "bomb_gif_frame_20000.gif"), "wb") as f:
    f.write(b"GIF89a" + struct.pack("<HHBBB", 10, 10, 0, 0, 0) + bytes([0x2c]) + struct.pack("<HHHHB", 0, 0, 20000, 20000, 0) + bytes([0x02, 0x00, 0x3b]))

def u24le(n):
    return bytes([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff])
vp8x_payload = bytes(4) + u24le(20000 - 1) + u24le(20000 - 1)
vp8x_chunk = b"VP8X" + struct.pack("<I", len(vp8x_payload)) + vp8x_payload
with open(os.path.join(d, "bomb_20000x20000_vp8x.webp"), "wb") as f:
    f.write(b"RIFF" + struct.pack("<I", 4 + len(vp8x_chunk)) + b"WEBP" + vp8x_chunk)

vp8l_bits = ((10000 - 1) & 0x3fff) | (((10000 - 1) & 0x3fff) << 14)
vp8l_payload = bytes([0x2f]) + struct.pack("<I", vp8l_bits) + bytes([0x00])
vp8l_chunk = b"VP8L" + struct.pack("<I", len(vp8l_payload)) + vp8l_payload
with open(os.path.join(d, "bomb_10000x10000_vp8l.webp"), "wb") as f:
    f.write(b"RIFF" + struct.pack("<I", 4 + len(vp8l_chunk)) + b"WEBP" + vp8l_chunk)

vp8_payload = bytes.fromhex("1000009d012a") + struct.pack("<HH", 10000, 10000)
vp8_chunk = b"VP8 " + struct.pack("<I", len(vp8_payload)) + vp8_payload
with open(os.path.join(d, "bomb_10000x10000_vp8.webp"), "wb") as f:
    f.write(b"RIFF" + struct.pack("<I", 4 + len(vp8_chunk)) + b"WEBP" + vp8_chunk)

# 11. Real 1200x900 JPEG with ~86 KB of APP1+APP2 metadata BEFORE SOF0 (must NOT be falsely rejected!)
import io as _io
_buf = _io.BytesIO()
im_le = Image.new("RGB", (1200, 900), (60, 140, 210))
ImageDraw.Draw(im_le).rectangle([100, 100, 1100, 800], fill=(230, 180, 50))
im_le.save(_buf, "JPEG", quality=85)
raw_jpg = _buf.getvalue()
assert raw_jpg[:2] == bytes.fromhex("ffd8")
app1_body = b"Exif" + bytes(2) + (b"A" * 60000)
app1_seg = bytes.fromhex("ffe1") + struct.pack(">H", len(app1_body) + 2) + app1_body
app2_body = b"ICC_PROFILE" + bytes([0, 1, 1]) + (b"B" * 26000)
app2_seg = bytes.fromhex("ffe2") + struct.pack(">H", len(app2_body) + 2) + app2_body
p_large_exif = os.path.join(d, "large_exif_86kb_1200x900.jpg")
with open(p_large_exif, "wb") as f:
    f.write(bytes.fromhex("ffd8") + app1_seg + app2_seg + raw_jpg[2:])
assert Image.open(p_large_exif).size == (1200, 900)

# 12. Valid progressive JPEG (SOF2 = 0xC2) and lossless WebP (VP8L)
p_prog = os.path.join(d, "progressive_640x480.jpg")
Image.new("RGB", (640, 480), (110, 70, 190)).save(p_prog, "JPEG", quality=85, progressive=True)
p_wloss = os.path.join(d, "lossless_900x500.webp")
Image.new("RGB", (900, 500), (70, 190, 130)).save(p_wloss, "WEBP", lossless=True)

# 13. B1b GIF suite: real LZW encoder for Frame-2 20000x20000 bomb, >64KB offset bomb, 257-frame bomb, >64MP pixel-sum bomb, out-of-LSD, truncated, 0-frame, and valid 5-frame animated GIF
def encode_solid_lzw_min2(num_pixels):
    out = bytearray()
    bit_buf = 0
    bit_cnt = 0
    def emit(code, width):
        nonlocal bit_buf, bit_cnt
        bit_buf |= (code << bit_cnt)
        bit_cnt += width
        while bit_cnt >= 8:
            out.append(bit_buf & 0xff)
            bit_buf >>= 8
            bit_cnt -= 8
    rem = num_pixels
    width = 3
    while rem > 0:
        width = 3
        next_code = 6
        emit(4, width) # CLEAR
        emit(0, width)
        rem -= 1
        run = 1
        while rem > 0 and next_code < 4095:
            if rem >= run + 1:
                c = next_code
                step = run + 1
            elif rem == 1:
                c = 0
                step = 1
            else:
                c = 4 + rem
                step = rem
            emit(c, width)
            rem -= step
            run = step
            next_code += 1
            if next_code == (1 << width) and width < 12:
                width += 1
    emit(5, width) # EOI
    if bit_cnt > 0:
        out.append(bit_buf & 0xff)
    subs = bytearray([2])
    for i in range(0, len(out), 255):
        chunk = out[i:i+255]
        subs.append(len(chunk))
        subs.extend(chunk)
    subs.append(0)
    return bytes(subs)

def make_custom_gif(lsd_w, lsd_h, frames, pre_ext=b"", trailer=True):
    g = bytearray()
    g.extend(b"GIF89a")
    g.extend(struct.pack("<HHBBB", lsd_w, lsd_h, 0x80, 0, 0))
    g.extend(bytes([10, 20, 30, 200, 210, 220]))
    if pre_ext:
        g.extend(pre_ext)
    for (x, y, w, h, lzw) in frames:
        g.extend(bytes([0x21, 0xf9, 4, 0, 10, 0, 0, 0]))
        g.extend(bytes([0x2c]) + struct.pack("<HHHHB", x, y, w, h, 0))
        g.extend(lzw)
    if trailer:
        g.append(0x3b)
    return bytes(g)

lzw_10x10 = encode_solid_lzw_min2(100)
lzw_20k = encode_solid_lzw_min2(20000 * 20000)
lzw_1kx1k = encode_solid_lzw_min2(1000 * 1000)

# 13a. Alice's exact B1b repro: LSD 10x10, Frame 1 10x10, Frame 2 20000x20000 real LZW (~271 KB)
with open(os.path.join(d, "bomb_gif_frame2_20000_lzw.gif"), "wb") as f:
    f.write(make_custom_gif(10, 10, [(0, 0, 10, 10, lzw_10x10), (0, 0, 20000, 20000, lzw_20k)]))

# 13b. Frame 2 20000x20000 pushed past 64 KiB by a 90 KB Comment Extension (0x21 0xFE)
cmt = bytearray([0x21, 0xfe])
for _ in range(360):
    cmt.append(250)
    cmt.extend(b"X" * 250)
cmt.append(0)
with open(os.path.join(d, "bomb_gif_frame2_deep_90kb.gif"), "wb") as f:
    f.write(make_custom_gif(10, 10, [(0, 0, 10, 10, lzw_10x10), (0, 0, 20000, 20000, lzw_20k)], pre_ext=bytes(cmt)))

# 13c. Multi-frame count bomb: 257 tiny 10x10 frames (> 256 limit)
with open(os.path.join(d, "bomb_gif_257_frames.gif"), "wb") as f:
    f.write(make_custom_gif(10, 10, [(0, 0, 10, 10, lzw_10x10)] * 257))

# 13d. Multi-frame cumulative pixel-sum bomb: 65 frames of 1000x1000 (= 65 MP > 64 MP, each frame <= 1 MP & <= LSD)
with open(os.path.join(d, "bomb_gif_65mp_sum.gif"), "wb") as f:
    f.write(make_custom_gif(1000, 1000, [(0, 0, 1000, 1000, lzw_1kx1k)] * 65))

# 13e. Frame 2 extending outside LSD (LSD 100x100, frame 2 at x=60,w=50 -> 110 > 100)
lzw_50x50 = encode_solid_lzw_min2(2500)
with open(os.path.join(d, "bomb_gif_out_of_lsd.gif"), "wb") as f:
    f.write(make_custom_gif(100, 100, [(0, 0, 10, 10, lzw_10x10), (60, 0, 50, 50, lzw_50x50)]))

# 13f. Valid 5-frame animated GIF (400x300, GCE 0x21 0xF9 on each frame, clean 0x3B trailer)
p_anim5 = os.path.join(d, "valid_anim_5frames_400x300.gif")
frames5 = [
    Image.new("RGB", (400, 300), (20 + i * 40, 180 - i * 20, 60 + i * 35))
    for i in range(5)
]
frames5[0].save(p_anim5, "GIF", save_all=True, append_images=frames5[1:], duration=80, loop=0)
anim5_raw = open(p_anim5, "rb").read()
assert anim5_raw.endswith(bytes([0x3b]))

# 13g. Truncated GIF (cut mid-sub-block) & missing Trailer 0x3B & 0-frame GIF
with open(os.path.join(d, "bomb_gif_trunc_subblock.gif"), "wb") as f:
    f.write(anim5_raw[:len(anim5_raw) // 2])
with open(os.path.join(d, "bomb_gif_no_trailer.gif"), "wb") as f:
    f.write(anim5_raw[:-1])
with open(os.path.join(d, "bomb_gif_0_frames.gif"), "wb") as f:
    f.write(make_custom_gif(100, 100, []))
`;
  const r = Bun.spawnSync(["python3", "-c", py, dir]);
  if (r.exitCode !== 0) {
    throw new Error(`fixture generation failed:\n${r.stderr.toString()}`);
  }
  return {
    square2048: join(dir, "square_2048.jpg"),
    portraitExif6: join(dir, "portrait_exif6.jpg"),
    landscapeExif6: join(dir, "landscape_exif6.jpg"),
    alphaPng: join(dir, "alpha_800x600.png"),
    rgbWebp: join(dir, "rgb_900x500.webp"),
    rgbaWebp: join(dir, "rgba_900x500.webp"),
    animGif: join(dir, "anim_600x400.gif"),
    small120: join(dir, "small_120x80.jpg"),
    alt640: join(dir, "alt_640x480.jpg"),
    bombPng: join(dir, "bomb_20000x20000.png"),
    bombJpg: join(dir, "bomb_20000x20000.jpg"),
    bombJpg100mp: join(dir, "bomb_10000x10000.jpg"),
    bombGif: join(dir, "bomb_20000x20000.gif"),
    bombGifFrame: join(dir, "bomb_gif_frame_20000.gif"),
    bombWebpVp8x: join(dir, "bomb_20000x20000_vp8x.webp"),
    bombWebpVp8l: join(dir, "bomb_10000x10000_vp8l.webp"),
    bombWebpVp8: join(dir, "bomb_10000x10000_vp8.webp"),
    largeExifJpg: join(dir, "large_exif_86kb_1200x900.jpg"),
    progJpg: join(dir, "progressive_640x480.jpg"),
    losslessWebp: join(dir, "lossless_900x500.webp"),
    bombGifFrame2Lzw: join(dir, "bomb_gif_frame2_20000_lzw.gif"),
    bombGifFrame2Deep: join(dir, "bomb_gif_frame2_deep_90kb.gif"),
    bombGif257Frames: join(dir, "bomb_gif_257_frames.gif"),
    bombGif65MpSum: join(dir, "bomb_gif_65mp_sum.gif"),
    bombGifOutOfLsd: join(dir, "bomb_gif_out_of_lsd.gif"),
    bombGifTruncSub: join(dir, "bomb_gif_trunc_subblock.gif"),
    bombGifNoTrailer: join(dir, "bomb_gif_no_trailer.gif"),
    bombGifZeroFrames: join(dir, "bomb_gif_0_frames.gif"),
    validAnimGif5: join(dir, "valid_anim_5frames_400x300.gif"),
  };
}

function inspectImage(path: string): { format: string; mode: string; width: number; height: number; corner: number | number[]; center: number | number[] } {
  const py = `
import json, sys
from PIL import Image
im = Image.open(sys.argv[1])
w, h = im.size
corner = im.getpixel((2, 2))
center = im.getpixel((w // 2, h // 2))
print(json.dumps({
  "format": im.format,
  "mode": im.mode,
  "width": w,
  "height": h,
  "corner": list(corner) if isinstance(corner, tuple) else corner,
  "center": list(center) if isinstance(center, tuple) else center,
}))
`;
  const r = Bun.spawnSync(["python3", "-c", py, path]);
  if (r.exitCode !== 0) throw new Error(`PIL inspect failed on ${path}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString().trim());
}

function smapsKb(pid: number): { rss: number; pss: number; dirty: number; thp: number } {
  const txt = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const pick = (k: string): number => {
    const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m").exec(txt);
    return m ? Number(m[1]) : 0;
  };
  return {
    rss: pick("Rss"),
    pss: pick("Pss"),
    dirty: pick("Private_Dirty"),
    thp: pick("AnonHugePages"),
  };
}

function fdCount(pid: number): number {
  return readdirSync(`/proc/${pid}/fd`).length;
}

describe("rsale-media-worker attachmentThumbnail (#454 Track 2)", () => {
  let workDir = "";
  let binPath = "";
  let fixturesDir = "";
  let fx!: Record<string, string>;
  let dataDir = "";
  let db!: Database;
  let worker!: MediaWorkerHarness;
  let mediaServer!: ReturnType<typeof Bun.serve>;
  let httpHits = new Map<string, number>();

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rsv4-thumb454-e2e-"));
    const prebuilt = process.env.RSALE_MEDIA_WORKER_BIN || process.env.RUSTSALE_MEDIA_WORKER_BIN;
    if (prebuilt && existsSync(prebuilt)) {
      binPath = prebuilt;
    } else {
      const buildOut = join(workDir, "bin");
      const proc = Bun.spawnSync(["bash", BUILD_SCRIPT, buildOut], {
        env: {
          ...process.env,
          RUL_BIN: process.env.RUL_BIN || Bun.which("rul") || "/home/arch/.cargo/bin/rul",
          RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || "/home/arch/Project/rul/stdlib",
        },
      });
      if (proc.exitCode !== 0) {
        throw new Error(`build-rul-media-worker.sh failed:\n${proc.stderr.toString()}`);
      }
      binPath = join(buildOut, "rsale-media-worker");
    }

    fixturesDir = join(workDir, "fixtures");
    mkdirSync(fixturesDir, { recursive: true });
    fx = generateFixtures(fixturesDir);

    const sqBytes = readFileSync(fx.square2048);
    const exifBytes = readFileSync(fx.portraitExif6);
    const pngBytes = readFileSync(fx.alphaPng);
    const webpBytes = readFileSync(fx.rgbWebp);
    const bombBytes = readFileSync(fx.bombPng);
    const bombJpgBytes = readFileSync(fx.bombJpg);
    const bombGifBytes = readFileSync(fx.bombGif);
    const bombGifFrame2Bytes = readFileSync(fx.bombGifFrame2Lzw);
    const bombGif65MpBytes = readFileSync(fx.bombGif65MpSum);
    const validAnimGif5Bytes = readFileSync(fx.validAnimGif5);
    const bombWebpBytes = readFileSync(fx.bombWebpVp8x);
    const largeExifBytes = readFileSync(fx.largeExifJpg);
    const hugeBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20 * 1024 * 1024 + 64, 0x11)]);

    mediaServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        const hits = (httpHits.get(u.pathname) ?? 0) + 1;
        httpHits.set(u.pathname, hits);
        if (u.pathname === "/zalo/photo.jpg" || u.pathname.startsWith("/leak/")) {
          return new Response(sqBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/whatsapp/portrait.jpg") {
          return new Response(exifBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/facebook/sticker.png") {
          return new Response(pngBytes, { headers: { "content-type": "image/png" } });
        }
        if (u.pathname === "/email/banner.webp") {
          return new Response(webpBytes, { headers: { "content-type": "image/webp" } });
        }
        if (u.pathname === "/good/large-exif.jpg") {
          return new Response(largeExifBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/bad/huge.jpg" || u.pathname === "/bad/huge-2x.jpg") {
          return new Response(hugeBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/bad/corrupt.jpg") {
          return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 0, 0]), {
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (u.pathname === "/bad/svg.svg") {
          return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>', {
            headers: { "content-type": "image/svg+xml" },
          });
        }
        if (u.pathname === "/bad/bomb.png" || u.pathname === "/bad/bomb-3x.png") {
          return new Response(bombBytes, { headers: { "content-type": "image/png" } });
        }
        if (u.pathname === "/bad/bomb-20k.jpg") {
          return new Response(bombJpgBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/bad/bomb-20k.gif") {
          return new Response(bombGifBytes, { headers: { "content-type": "image/gif" } });
        }
        if (u.pathname === "/bad/bomb-gif-frame2.gif") {
          return new Response(bombGifFrame2Bytes, { headers: { "content-type": "image/gif" } });
        }
        if (u.pathname === "/bad/bomb-gif-65mp.gif") {
          return new Response(bombGif65MpBytes, { headers: { "content-type": "image/gif" } });
        }
        if (u.pathname === "/good/anim-5frames.gif") {
          return new Response(validAnimGif5Bytes, { headers: { "content-type": "image/gif" } });
        }
        if (u.pathname === "/bad/bomb-20k.webp") {
          return new Response(bombWebpBytes, { headers: { "content-type": "image/webp" } });
        }
        if (u.pathname === "/bad/flaky-once.jpg") {
          if (hits === 1) return new Response("service unavailable", { status: 503 });
          return new Response(sqBytes, { headers: { "content-type": "image/jpeg" } });
        }
        if (u.pathname === "/bad/empty") {
          return new Response(new Uint8Array(0), { headers: { "content-type": "image/jpeg" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    dataDir = join(workDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    for (const sub of ["attachments-spool", "attachment-spool", "open-cache", "exports"]) {
      mkdirSync(join(dataDir, sub), { recursive: true, mode: 0o700 });
    }
    db = initDb(join(dataDir, "rustsale.db"));

    // Seed 4 channels (Zalo, WhatsApp, Facebook Messenger, Email) with real-DB-shape rows (thumbnail_url == remote_url)
    const base = `http://127.0.0.1:${mediaServer.port}`;
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (1, 'zalo', 'zl-1', 'Zalo OA')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (2, 'whatsapp', 'wa-1', 'WA Main')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (3, 'messenger', 'fb-1', 'FB Page')");
    db.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (4, 'email', 'em-1', 'Sales Mail')");

    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (10, 1, 'zl-t1', 'Zalo Group')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (20, 2, 'wa-t1', 'WA Chat')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (30, 3, 'fb-t1', 'FB Chat')");
    db.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (40, 4, 'em-t1', 'Email Thread')");

    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (101, 10, 'inbound', 'image', '2026-12-18T10:00:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (102, 20, 'inbound', 'image', '2026-12-18T10:01:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (103, 30, 'inbound', 'image', '2026-12-18T10:02:00Z')");
    db.run("INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at) VALUES (104, 40, 'inbound', 'image', '2026-12-18T10:03:00Z')");

    const uZalo = `${base}/zalo/photo.jpg`;
    const uWa = `${base}/whatsapp/portrait.jpg`;
    const uFb = `${base}/facebook/sticker.png`;
    const uEmail = `${base}/email/banner.webp`;

    // Real-DB-shape: thumbnail_url == remote_url, local_path = NULL
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (601, 101, 'image', 'image/jpeg', 'zalo.jpg', 100000, NULL, ?, ?)",
      [uZalo, uZalo],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (602, 102, 'image', 'image/jpeg', 'wa.jpg', 100000, NULL, ?, ?)",
      [uWa, uWa],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (603, 103, 'image', 'image/png', 'fb.png', 10000, NULL, ?, ?)",
      [uFb, uFb],
    );
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (604, 104, 'image', 'image/webp', 'em.webp', 10000, NULL, ?, ?)",
      [uEmail, uEmail],
    );
    // Row with stale local_path inside attachments-spool that falls back to remote_url
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (605, 101, 'image', 'image/jpeg', 'stale.jpg', 1000, ?, ?, ?)",
      [join(dataDir, "attachments-spool", "does-not-exist-anymore.jpg"), uZalo, uZalo],
    );
    // Row with live local_path
    const dbLocalFile = join(dataDir, "attachments-spool", "db-local-small.jpg");
    writeFileSync(dbLocalFile, readFileSync(fx.small120), { mode: 0o600 });
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (606, 101, 'image', 'image/jpeg', 'small.jpg', 1000, ?, NULL, NULL)",
      [dbLocalFile],
    );
    // Row with SSRF URL in DB
    db.run(
      "INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, thumbnail_url) VALUES (607, 101, 'image', 'image/jpeg', 'ssrf.jpg', 100, NULL, 'http://169.254.169.254/latest/meta-data', NULL)",
    );

    worker = new MediaWorkerHarness(
      binPath,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env", "--media-http-base-url", base],
      { RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: randomBytes(32).toString("base64") },
    );
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (mediaServer) mediaServer.stop(true);
    if (db) db.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("cross-distro ABI check: ldd has 0 not found, 0 GTK4/WebKit/X11, 0 direct DT_NEEDED libjpeg.so.8/62, links libgdk_pixbuf-2.0.so.0", () => {
    const ldd = Bun.spawnSync(["ldd", binPath]);
    expect(ldd.exitCode).toBe(0);
    const out = ldd.stdout.toString();
    expect(out).not.toMatch(/not found/i);
    expect(out).not.toMatch(/libgtk-4|libwebkit|libX11/i);
    expect(out).toContain("libgdk_pixbuf-2.0.so.0");
    expect(out).toContain("libgobject-2.0.so.0");
    expect(out).toContain("libglib-2.0.so.0");
    // Check direct DT_NEEDED (not transitive deps of libgdk_pixbuf on Ubuntu 24.04) for libjpeg ABI neutrality.
    const readelf = Bun.spawnSync(["readelf", "-d", binPath]);
    expect(readelf.exitCode).toBe(0);
    const needed = readelf.stdout
      .toString()
      .split("\n")
      .filter((line) => line.includes("(NEEDED)"))
      .join("\n");
    expect(needed).not.toMatch(/libjpeg\.so\.(8|62)/);
    expect(needed).toContain("libgdk_pixbuf-2.0.so.0");
  });

  test("Gate 1 (Cold-start & post-idle-reap on real binary): 0700/0600 modes, cache hit + utimensat touch, sweep_spools keeps thumbs/ and fresh <300s paste", async () => {
    const coldData = join(workDir, "cold-data");
    mkdirSync(join(coldData, "attachments-spool"), { recursive: true, mode: 0o700 });
    mkdirSync(join(coldData, "attachment-spool"), { recursive: true, mode: 0o700 });
    const coldDb = initDb(join(coldData, "rustsale.db"));
    coldDb.run("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name) VALUES (1, 'whatsapp', 'wa-1', 'WA')");
    coldDb.run("INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, title) VALUES (10, 1, 'wa-t', 'WA Lead')");

    const srcPhoto = join(coldData, "attachments-spool", "cold-2048.jpg");
    writeFileSync(srcPhoto, readFileSync(fx.square2048), { mode: 0o600 });

    // Pre-write fresh Ctrl+V paste (<300s) and stale orphan (>300s) BEFORE cold boot
    const freshPaste = join(coldData, "attachment-spool", "fresh-paste.png");
    writeFileSync(freshPaste, readFileSync(fx.alphaPng), { mode: 0o600 });
    const staleOrphan = join(coldData, "attachment-spool", "stale-orphan.bin");
    writeFileSync(staleOrphan, "old");
    const old600 = Date.now() / 1000 - 600;
    utimesSync(staleOrphan, old600, old600);

    // Cold-boot binary #1
    const w1 = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", coldData, "--secret-store", "env"]);
    let thumb1!: ThumbOk;
    try {
      const r1 = await w1.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r1.err).toBeUndefined();
      thumb1 = r1.ok as ThumbOk;
      expect(thumb1.cached).toBe(false);
      expect(thumb1.mimeType).toBe("image/jpeg");
      expect(thumb1.width).toBe(320);
      expect(thumb1.height).toBe(320);
      expect(thumb1.bytes).toBeGreaterThan(200);
      expect(thumb1.bytes).toBeLessThan(50000);
      expect(basename(thumb1.thumbPath)).toMatch(THUMB_NAME_RE);
      expect(statSync(join(coldData, "thumbs")).mode & 0o777).toBe(0o700);
      expect(statSync(thumb1.thumbPath).mode & 0o777).toBe(0o600);
      expect(statSync(thumb1.thumbPath).size).toBe(thumb1.bytes);

      // #451 invariant: fresh attachment-spool file kept, stale >300s file swept
      expect(existsSync(freshPaste)).toBe(true);
      expect(existsSync(staleOrphan)).toBe(false);

      // Second call hits cache and refreshes mtime via utimensat
      const past = Date.now() / 1000 - 7200;
      utimesSync(thumb1.thumbPath, past, past);
      const beforeTouchMs = statSync(thumb1.thumbPath).mtimeMs;
      const r2 = await w1.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r2.err).toBeUndefined();
      const thumb2 = r2.ok as ThumbOk;
      expect(thumb2.cached).toBe(true);
      expect(thumb2.thumbPath).toBe(thumb1.thumbPath);
      expect(thumb2.width).toBe(320);
      expect(thumb2.height).toBe(320);
      expect(thumb2.bytes).toBe(thumb1.bytes);
      const afterTouchMs = statSync(thumb1.thumbPath).mtimeMs;
      expect(afterTouchMs).toBeGreaterThan(beforeTouchMs + 3600 * 1000);
    } finally {
      await w1.close();
    }

    // Simulate idle-reap -> UI writes new paste BEFORE spawning fresh binary #2
    const postReapPaste = join(coldData, "attachment-spool", "post-reap-paste.png");
    writeFileSync(postReapPaste, readFileSync(fx.alphaPng), { mode: 0o600 });

    const w2 = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", coldData, "--secret-store", "env"]);
    try {
      // First op on fresh post-idle-reap binary gets disk cache hit
      const r3 = await w2.call("conversationNetwork.attachmentThumbnail", { localPath: srcPhoto });
      expect(r3.err).toBeUndefined();
      const thumb3 = r3.ok as ThumbOk;
      expect(thumb3.cached).toBe(true);
      expect(thumb3.thumbPath).toBe(thumb1.thumbPath);
      expect(existsSync(thumb1.thumbPath)).toBe(true);

      // Post-reap paste was NOT swept by boot sweep_spools and stages cleanly
      expect(existsSync(postReapPaste)).toBe(true);
      const st = await w2.call("conversationNetwork.stageAttachmentPaths", {
        conversationId: 10,
        paths: [postReapPaste],
        fileNames: ["post-reap-paste.png"],
      });
      expect(st.err).toBeUndefined();
      expect((st.ok as unknown[]).length).toBe(1);
    } finally {
      await w2.close();
      coldDb.close();
    }
  });

  test("Gate 3 (Formats, EXIF Orientation=6, transparency, no-upscale, maxEdge clamp & local change invalidation)", async () => {
    const spool = join(dataDir, "attachments-spool");
    const copy = (name: string, src: string) => {
      const p = join(spool, name);
      writeFileSync(p, readFileSync(src), { mode: 0o600 });
      return p;
    };

    // 1. 2048x2048 JPEG -> 320x320 JPEG
    const pSq = copy("f-sq.jpg", fx.square2048);
    const rSq = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq });
    expect(rSq.err).toBeUndefined();
    const okSq = rSq.ok as ThumbOk;
    expect(okSq.mimeType).toBe("image/jpeg");
    expect(okSq.width).toBe(320);
    expect(okSq.height).toBe(320);
    expect(inspectImage(okSq.thumbPath)).toMatchObject({ format: "JPEG", mode: "RGB", width: 320, height: 320 });

    // 2. 2560x1920 with EXIF Orientation=6 -> portrait 240x320 JPEG
    const pExP = copy("f-exif-p.jpg", fx.portraitExif6);
    const rExP = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pExP });
    expect(rExP.err).toBeUndefined();
    const okExP = rExP.ok as ThumbOk;
    expect(okExP.mimeType).toBe("image/jpeg");
    expect(okExP.width).toBe(240);
    expect(okExP.height).toBe(320);
    expect(inspectImage(okExP.thumbPath)).toMatchObject({ format: "JPEG", width: 240, height: 320 });

    // 3. 1920x2560 with EXIF Orientation=6 -> landscape 320x240 JPEG
    const pExL = copy("f-exif-l.jpg", fx.landscapeExif6);
    const rExL = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pExL });
    expect(rExL.err).toBeUndefined();
    expect(rExL.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 240 });

    // 4. Transparent RGBA PNG -> 320x240 PNG with alpha preserved (no black/grayscale bug!)
    const pPng = copy("f-alpha.png", fx.alphaPng);
    const rPng = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pPng });
    expect(rPng.err).toBeUndefined();
    const okPng = rPng.ok as ThumbOk;
    expect(okPng.mimeType).toBe("image/png");
    expect(okPng.width).toBe(320);
    expect(okPng.height).toBe(240);
    expect(basename(okPng.thumbPath)).toMatch(/^[0-9a-f]{64}_320\.png$/u);
    const pngInfo = inspectImage(okPng.thumbPath);
    expect(pngInfo.format).toBe("PNG");
    expect(pngInfo.mode).toBe("RGBA");
    expect((pngInfo.corner as number[])[3]).toBe(0); // transparent corner preserved
    expect((pngInfo.center as number[])[0]).toBeGreaterThan(240); // red center preserved
    expect((pngInfo.center as number[])[3]).toBe(255);

    // 5. RGB WebP -> 320x178 JPEG; RGBA WebP -> 320x178 PNG
    const pWebp = copy("f-rgb.webp", fx.rgbWebp);
    const rWebp = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pWebp });
    expect(rWebp.err).toBeUndefined();
    expect(rWebp.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 178 });

    const pWebpA = copy("f-rgba.webp", fx.rgbaWebp);
    const rWebpA = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pWebpA });
    expect(rWebpA.err).toBeUndefined();
    expect(rWebpA.ok as ThumbOk).toMatchObject({ mimeType: "image/png", width: 320, height: 178 });

    // 6. Animated GIF (600x400) -> 320x213
    const pGif = copy("f-anim.gif", fx.animGif);
    const rGif = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pGif });
    expect(rGif.err).toBeUndefined();
    const okGif = rGif.ok as ThumbOk;
    expect(okGif.width).toBe(320);
    expect(okGif.height).toBe(213);
    expect(basename(okGif.thumbPath)).toMatch(THUMB_NAME_RE);

    // 7. Small image 120x80 -> NEVER upscaled
    const pSmall = copy("f-small.jpg", fx.small120);
    const rSmall = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSmall, maxEdge: 320 });
    expect(rSmall.err).toBeUndefined();
    expect(rSmall.ok as ThumbOk).toMatchObject({ width: 120, height: 80, cached: false });

    // 8. maxEdge clamping [64, 512]
    const rLo = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: 16 });
    expect(rLo.err).toBeUndefined();
    expect(rLo.ok as ThumbOk).toMatchObject({ width: 64, height: 64 });
    expect(basename((rLo.ok as ThumbOk).thumbPath)).toMatch(/^[0-9a-f]{64}_64\.jpg$/u);

    for (const clampLo of [0, -10]) {
      const rCLo = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: clampLo });
      expect(rCLo.err).toBeUndefined();
      expect(rCLo.ok as ThumbOk).toMatchObject({ width: 64, height: 64, cached: true });
    }

    const rHi = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: 999 });
    expect(rHi.err).toBeUndefined();
    expect(rHi.ok as ThumbOk).toMatchObject({ width: 512, height: 512 });
    expect(basename((rHi.ok as ThumbOk).thumbPath)).toMatch(/^[0-9a-f]{64}_512\.jpg$/u);

    const rMid = await worker.call("conversationNetwork.attachmentThumbnail", { local_path: pSq, max_edge: 200 });
    expect(rMid.err).toBeUndefined();
    expect(rMid.ok as ThumbOk).toMatchObject({ width: 200, height: 200 });

    // Invalid maxEdge types -> -100
    for (const bad of ["320", 123.5, true, {}]) {
      const rb = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pSq, maxEdge: bad as number });
      expect(rb.err?.code).toBe(-100);
    }

    // 9. All 4 allowed local directories work (attachments-spool, attachment-spool, open-cache, exports)
    for (const sub of ["attachment-spool", "open-cache", "exports"]) {
      const p = join(dataDir, sub, `ok-${sub}.jpg`);
      writeFileSync(p, readFileSync(fx.small120), { mode: 0o600 });
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      expect(r.err).toBeUndefined();
      expect((r.ok as ThumbOk).width).toBe(120);
      expect((r.ok as ThumbOk).height).toBe(80);
    }

    // 10. Modifying local file invalidates cache key (size/mtime in canonical key)
    const pMut = join(dataDir, "exports", "mutable.jpg");
    writeFileSync(pMut, readFileSync(fx.small120), { mode: 0o600 });
    const rMut1 = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pMut });
    expect(rMut1.err).toBeUndefined();
    const okMut1 = rMut1.ok as ThumbOk;
    expect(okMut1).toMatchObject({ width: 120, height: 80, cached: false });

    writeFileSync(pMut, readFileSync(fx.alt640), { mode: 0o600 });
    const futureT = Date.now() / 1000 + 10;
    utimesSync(pMut, futureT, futureT);
    const rMut2 = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pMut });
    expect(rMut2.err).toBeUndefined();
    const okMut2 = rMut2.ok as ThumbOk;
    expect(okMut2).toMatchObject({ width: 320, height: 240, cached: false });
    expect(okMut2.thumbPath).not.toBe(okMut1.thumbPath);
  });

  test("Gate 3 (4-channel SQLite message_attachments lookup with thumbnail_url == remote_url: Zalo, WhatsApp, Facebook, Email)", async () => {
    httpHits.clear();
    const cases: Array<[string, number, string, string, number, number]> = [
      ["zalo", 601, "/zalo/photo.jpg", "image/jpeg", 320, 320],
      ["whatsapp", 602, "/whatsapp/portrait.jpg", "image/jpeg", 240, 320],
      ["facebook", 603, "/facebook/sticker.png", "image/png", 320, 240],
      ["email", 604, "/email/banner.webp", "image/jpeg", 320, 178],
    ];
    for (const [channel, attId, path, mime, w, h] of cases) {
      const r1 = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: attId });
      expect(r1.err).toBeUndefined();
      const ok1 = r1.ok as ThumbOk;
      expect(ok1.cached).toBe(false);
      expect(ok1.mimeType).toBe(mime);
      expect(ok1.width).toBe(w);
      expect(ok1.height).toBe(h);
      expect(statSync(ok1.thumbPath).mode & 0o777).toBe(0o600);
      expect(basename(ok1.thumbPath)).toMatch(THUMB_NAME_RE);
      expect(httpHits.get(path)).toBe(1);

      // Second lookup (also testing snake_case attachment_id) hits disk cache without re-fetching HTTP
      const r2 = await worker.call("conversationNetwork.attachmentThumbnail", { attachment_id: attId });
      expect(r2.err).toBeUndefined();
      const ok2 = r2.ok as ThumbOk;
      expect(ok2.cached).toBe(true);
      expect(ok2.thumbPath).toBe(ok1.thumbPath);
      expect(httpHits.get(path)).toBe(1);
    }

    // Stale local_path falls back to remote_url (hits same cached thumb as #601!)
    const rStale = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 605 });
    expect(rStale.err).toBeUndefined();
    expect((rStale.ok as ThumbOk).cached).toBe(true);

    // Explicit missing localPath inside allowed dir + valid url falls back to url;
    // whereas invalid traversal localPath + valid url MUST fail closed with -311!
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const rFallback = await worker.call("conversationNetwork.attachmentThumbnail", {
      localPath: join(dataDir, "attachments-spool", "evicted-missing.jpg"),
      url: `${base}/zalo/photo.jpg`,
    });
    expect(rFallback.err).toBeUndefined();
    expect((rFallback.ok as ThumbOk).cached).toBe(true);

    const rNoFallback = await worker.call("conversationNetwork.attachmentThumbnail", {
      localPath: join(dataDir, "attachments-spool", "..", "rustsale.db"),
      url: `${base}/zalo/photo.jpg`,
    });
    expect(rNoFallback.err?.code).toBe(-311);

    // RUSTSALE_MEDIA_HTTP_BASE_URL env var (not CLI flag) works identically
    const envWorker = new MediaWorkerHarness(
      binPath,
      ["--stdio", "--data-dir", dataDir, "--secret-store", "env"],
      { RUSTSALE_MEDIA_HTTP_BASE_URL: base },
    );
    try {
      const rEnv = await envWorker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/email/banner.webp` });
      expect(rEnv.err).toBeUndefined();
      expect((rEnv.ok as ThumbOk).cached).toBe(true);
    } finally {
      await envWorker.close();
    }

    // Live local_path row (#606) uses local file directly
    const rLoc = await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 606 });
    expect(rLoc.err).toBeUndefined();
    expect(rLoc.ok as ThumbOk).toMatchObject({ width: 120, height: 80, cached: false });

    // Unknown attachmentId -> -312; missing all sources -> -100; SSRF URL in DB -> -311
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 999999 })).err?.code).toBe(-312);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", {})).err?.code).toBe(-100);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { attachmentId: 607 })).err?.code).toBe(-311);

    // No temp files left behind
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  });

  test("Security & boundary: traversal, symlink escape (localPath & thumbs/), SSRF, >20 MiB, corrupt/0B/SVG/bomb", async () => {
    const outsideImg = join(workDir, "outside-secret.jpg");
    writeFileSync(outsideImg, readFileSync(fx.small120), { mode: 0o600 });

    // 1. Path traversal & outside allowed roots -> -311 (even if nonexistent!)
    for (const badPath of [
      join(dataDir, "attachments-spool", "..", "..", "outside-secret.jpg"),
      join(dataDir, "open-cache", "..", "rustsale.db"),
      outsideImg,
      "/etc/passwd",
      "relative/path.jpg",
      join(dataDir, "rustsale.db"),
      join(dataDir, "secret-subdir", "nonexistent.jpg"),
    ]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: badPath });
      expect(r.err?.code).toBe(-311);
    }

    // 2. Symlink inside allowed dir & intermediate directory symlink pointing outside -> -311
    const symIn = join(dataDir, "attachments-spool", "sym-escape.jpg");
    symlinkSync(outsideImg, symIn);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: symIn })).err?.code).toBe(-311);
    const symExp = join(dataDir, "exports", "sym-exp.jpg");
    symlinkSync(outsideImg, symExp);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: symExp })).err?.code).toBe(-311);
    const outsideDir = join(workDir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "nested.jpg"), readFileSync(fx.small120), { mode: 0o600 });
    symlinkSync(outsideDir, join(dataDir, "exports", "sym-subdir"));
    expect(
      (await worker.call("conversationNetwork.attachmentThumbnail", { localPath: join(dataDir, "exports", "sym-subdir", "nested.jpg") })).err
        ?.code,
    ).toBe(-311);

    // 3. Symlink planted at target thumb path inside <dataDir>/thumbs/ -> -311, target untouched
    const victimFile = join(workDir, "victim-keep.txt");
    writeFileSync(victimFile, "untouched-secret");
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const trapUrl = `${base}/zalo/photo.jpg?trap=1`;
    const trapHash = createHash("sha256").update(`u:${trapUrl}`).digest("hex");
    const trapThumbPath = join(dataDir, "thumbs", `${trapHash}_320.jpg`);
    symlinkSync(victimFile, trapThumbPath);
    const rTrap = await worker.call("conversationNetwork.attachmentThumbnail", { url: trapUrl });
    expect(rTrap.err?.code).toBe(-311);
    expect(readFileSync(victimFile, "utf8")).toBe("untouched-secret");
    rmSync(trapThumbPath);

    // 4. Symlink planted as <dataDir>/thumbs itself -> -311
    const symData = join(workDir, "sym-thumbs-data");
    mkdirSync(join(symData, "exports"), { recursive: true, mode: 0o700 });
    initDb(join(symData, "rustsale.db")).close();
    const evilDir = join(workDir, "evil-thumbs-target");
    mkdirSync(evilDir, { recursive: true });
    symlinkSync(evilDir, join(symData, "thumbs"));
    const symLocal = join(symData, "exports", "ok.jpg");
    writeFileSync(symLocal, readFileSync(fx.small120), { mode: 0o600 });
    const symWorker = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", symData, "--secret-store", "env"]);
    try {
      const rSymDir = await symWorker.call("conversationNetwork.attachmentThumbnail", { localPath: symLocal });
      expect(rSymDir.err?.code).toBe(-311);
      expect(readdirSync(evilDir)).toEqual([]);
    } finally {
      await symWorker.close();
    }

    // 5. SSRF & unsafe schemes -> -311
    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/secret.jpg",
      "https://[::1]/secret.jpg",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      "https://[::ffff:127.0.0.1]/secret.jpg",
      "file:///etc/passwd",
      "data:image/png;base64,iVBORw0KGgo=",
      "javascript:alert(1)",
      "http://example.com/a.jpg",
      `http://127.0.0.1:${mediaServer.port}9/evil.jpg`,
      "https://good.example@127.0.0.1/a.jpg",
      `${base}/zalo/photo.jpg\r\nX-Inject: 1`,
    ]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: badUrl });
      expect(r.err?.code).toBe(-311);
    }

    // 6. > 20 MiB local file & > 20 MiB remote URL -> -304
    const bigLocal = join(dataDir, "exports", "big-20m.jpg");
    writeFileSync(bigLocal, Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { mode: 0o600 });
    truncateSync(bigLocal, 20 * 1024 * 1024 + 1);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { localPath: bigLocal })).err?.code).toBe(-304);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/huge.jpg` })).err?.code).toBe(-304);

    // 7. 0-byte, corrupt, non-image, SVG, decompression bomb -> -305
    const zeroFile = join(dataDir, "exports", "zero.jpg");
    writeFileSync(zeroFile, Buffer.alloc(0), { mode: 0o600 });
    const corruptFile = join(dataDir, "exports", "corrupt.jpg");
    writeFileSync(corruptFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 0, 0]), { mode: 0o600 });
    const txtFile = join(dataDir, "exports", "text.jpg");
    writeFileSync(txtFile, "<html>not an image</html>", { mode: 0o600 });
    const svgFile = join(dataDir, "exports", "vector.svg");
    writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>', { mode: 0o600 });
    const bombFile = join(dataDir, "exports", "bomb.png");
    writeFileSync(bombFile, readFileSync(fx.bombPng), { mode: 0o600 });

    for (const p of [zeroFile, corruptFile, txtFile, svgFile, bombFile]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      expect(r.err?.code).toBe(-305);
    }
    for (const u of [`${base}/bad/corrupt.jpg`, `${base}/bad/svg.svg`, `${base}/bad/bomb.png`]) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: u });
      expect(r.err?.code).toBe(-305);
    }
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/empty` })).err?.code).toBe(-314);

    // Verify no leftover .tmp files in thumbs/
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  });

  test("Blocker B1 (#454): pure-Rul header parser blocks 48KB 20000x20000 PNG/JPEG/GIF/WebP bombs BEFORE gdk_pixbuf + negative cache + large-EXIF JPEG passes", async () => {
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const pid = worker.pid();

    // 1. Real 48 KB 20000x20000 1-bit PNG bomb (Alice's exact repro): 3 consecutive localPath calls
    const localBomb = join(dataDir, "exports", "b1-bomb-20k.png");
    writeFileSync(localBomb, readFileSync(fx.bombPng), { mode: 0o600 });
    const bombSize = statSync(localBomb).size;
    expect(bombSize).toBeGreaterThan(20_000);
    expect(bombSize).toBeLessThan(100_000);

    const localStats: Array<{ call: number; ms: number; rss: number; pss: number; dirty: number; thp: number }> = [];
    for (let i = 1; i <= 3; i++) {
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: localBomb });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      localStats.push({ call: i, ms, ...m });
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(i === 1 ? 100 : 20);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    console.log(
      `[B1 local 20000x20000 PNG (${bombSize}B)] ` +
        localStats.map((s) => `#${s.call}:${s.ms.toFixed(2)}ms/rss=${s.rss}KB/pss=${s.pss}KB/thp=${s.thp}KB`).join(" | "),
    );

    // 2. Remote URL 48 KB 20000x20000 PNG bomb: 3 consecutive calls -> httpHits MUST stay 1 (calls 2-3 hit negative cache!)
    httpHits.delete("/bad/bomb-3x.png");
    const remoteStats: Array<{ call: number; ms: number; rss: number; pss: number; dirty: number; thp: number }> = [];
    for (let i = 1; i <= 3; i++) {
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/bomb-3x.png` });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      remoteStats.push({ call: i, ms, ...m });
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(i === 1 ? 100 : 20);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    expect(httpHits.get("/bad/bomb-3x.png")).toBe(1);
    // Changing maxEdge on the same cached-negative URL STILL hits negative cache (0 extra HTTP fetch)
    const rDiffEdge = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/bomb-3x.png`, maxEdge: 128 });
    expect(rDiffEdge.err?.code).toBe(-305);
    expect(httpHits.get("/bad/bomb-3x.png")).toBe(1);
    console.log(
      `[B1 remote 20000x20000 PNG (${bombSize}B, httpHits=${httpHits.get("/bad/bomb-3x.png")})] ` +
        remoteStats.map((s) => `#${s.call}:${s.ms.toFixed(2)}ms/rss=${s.rss}KB/pss=${s.pss}KB/thp=${s.thp}KB`).join(" | "),
    );

    // 3. Overwriting local bomb file with a valid image changes size/mtime -> negative cache auto-invalidates!
    writeFileSync(localBomb, readFileSync(fx.alt640), { mode: 0o600 });
    const fut = Date.now() / 1000 + 20;
    utimesSync(localBomb, fut, fut);
    const rHealed = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: localBomb });
    expect(rHealed.err).toBeUndefined();
    expect(rHealed.ok as ThumbOk).toMatchObject({ width: 320, height: 240, cached: false });

    // 4. All 4 format pixel-bombs (JPEG 20000x20000, JPEG 10000x10000=100MP, GIF LSD 20000x20000, GIF small-LSD+20000-frame, WebP VP8X 20000x20000, VP8L 100MP, VP8 100MP)
    const bombFixtures: Array<[string, string]> = [
      ["b1-bomb-jpg-20k.jpg", fx.bombJpg],
      ["b1-bomb-jpg-100mp.jpg", fx.bombJpg100mp],
      ["b1-bomb-gif-20k.gif", fx.bombGif],
      ["b1-bomb-gif-frame-20k.gif", fx.bombGifFrame],
      ["b1-bomb-webp-vp8x-20k.webp", fx.bombWebpVp8x],
      ["b1-bomb-webp-vp8l-100mp.webp", fx.bombWebpVp8l],
      ["b1-bomb-webp-vp8-100mp.webp", fx.bombWebpVp8],
    ];
    for (const [name, src] of bombFixtures) {
      const p = join(dataDir, "exports", name);
      writeFileSync(p, readFileSync(src), { mode: 0o600 });
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(100);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    for (const uPath of ["/bad/bomb-20k.jpg", "/bad/bomb-20k.gif", "/bad/bomb-20k.webp"]) {
      httpHits.delete(uPath);
      const r1 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}${uPath}` });
      const r2 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}${uPath}` });
      expect(r1.err?.code).toBe(-305);
      expect(r2.err?.code).toBe(-305);
      expect(httpHits.get(uPath)).toBe(1);
    }

    // 5. Permanent >20 MiB remote URL (-304) IS negative-cached, while transient network 503 (-314) is NOT negative-cached!
    httpHits.delete("/bad/huge-2x.jpg");
    const rHuge1 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/huge-2x.jpg` });
    const tHuge2 = performance.now();
    const rHuge2 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/huge-2x.jpg` });
    const huge2Ms = performance.now() - tHuge2;
    expect(rHuge1.err?.code).toBe(-304);
    expect(rHuge2.err?.code).toBe(-304);
    expect(httpHits.get("/bad/huge-2x.jpg")).toBe(1);
    expect(huge2Ms).toBeLessThan(20);

    httpHits.delete("/bad/flaky-once.jpg");
    const rFlaky1 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/flaky-once.jpg` });
    expect(rFlaky1.err?.code).toBe(-314);
    expect(httpHits.get("/bad/flaky-once.jpg")).toBe(1);
    const rFlaky2 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/flaky-once.jpg` });
    expect(rFlaky2.err).toBeUndefined();
    expect(rFlaky2.ok as ThumbOk).toMatchObject({ width: 320, height: 320, cached: false });
    expect(httpHits.get("/bad/flaky-once.jpg")).toBe(2);

    // 6. Real 1200x900 JPEG with ~86 KB of APP1/APP2 metadata BEFORE SOF0 (>64 KiB!) succeeds on BOTH localPath & remote URL
    const pLargeExif = join(dataDir, "exports", "b1-large-exif-86kb.jpg");
    writeFileSync(pLargeExif, readFileSync(fx.largeExifJpg), { mode: 0o600 });
    expect(statSync(pLargeExif).size).toBeGreaterThan(85_000);
    const rLeLocal = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pLargeExif });
    expect(rLeLocal.err).toBeUndefined();
    const okLeLocal = rLeLocal.ok as ThumbOk;
    expect(okLeLocal).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 240, cached: false });
    expect(inspectImage(okLeLocal.thumbPath)).toMatchObject({ format: "JPEG", width: 320, height: 240 });

    const rLeRemote = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/good/large-exif.jpg` });
    expect(rLeRemote.err).toBeUndefined();
    expect(rLeRemote.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 240, cached: false });

    // 7. Progressive JPEG (SOF2) & lossless WebP (VP8L) succeed cleanly
    const pProg = join(dataDir, "exports", "b1-prog.jpg");
    writeFileSync(pProg, readFileSync(fx.progJpg), { mode: 0o600 });
    const rProg = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pProg });
    expect(rProg.err).toBeUndefined();
    expect(rProg.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 240, cached: false });

    const pWloss = join(dataDir, "exports", "b1-lossless.webp");
    writeFileSync(pWloss, readFileSync(fx.losslessWebp), { mode: 0o600 });
    const rWloss = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pWloss });
    expect(rWloss.err).toBeUndefined();
    expect(rWloss.ok as ThumbOk).toMatchObject({ mimeType: "image/jpeg", width: 320, height: 178, cached: false });

    // Verify no leftover .tmp files in thumbs/
    const tmps2 = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps2).toEqual([]);
  });

  test("Blocker B1b (#454): full fail-closed GIF walker blocks Frame-2 20000x20000 LZW bomb, multi-frame/pixel-sum bombs, truncated/0-frame GIFs & keeps valid animated GIFs", async () => {
    const base = `http://127.0.0.1:${mediaServer.port}`;
    const pid = worker.pid();

    // 1. Alice's exact B1b repro: Frame-2 20000x20000 real LZW GIF bomb (~271 KB) -> 3 consecutive localPath calls
    const pF2 = join(dataDir, "exports", "b1b-gif-frame2-20k-lzw.gif");
    writeFileSync(pF2, readFileSync(fx.bombGifFrame2Lzw), { mode: 0o600 });
    const f2Size = statSync(pF2).size;
    expect(f2Size).toBeGreaterThan(200_000);

    const locStats: Array<{ call: number; ms: number; rss: number; pss: number; thp: number }> = [];
    for (let i = 1; i <= 3; i++) {
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pF2 });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      locStats.push({ call: i, ms, rss: m.rss, pss: m.pss, thp: m.thp });
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(i === 1 ? 50 : 20);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    console.log(
      `[B1b local GIF frame-2 20000x20000 LZW (${f2Size}B)] ` +
        locStats.map((s) => `#${s.call}:${s.ms.toFixed(2)}ms/rss=${s.rss}KB/pss=${s.pss}KB/thp=${s.thp}KB`).join(" | "),
    );

    // 2. Remote URL Frame-2 20000x20000 real LZW GIF bomb -> 3 consecutive calls, negative cache hits (httpHits === 1)
    httpHits.delete("/bad/bomb-gif-frame2.gif");
    const remStats: Array<{ call: number; ms: number; rss: number; pss: number; thp: number }> = [];
    for (let i = 1; i <= 3; i++) {
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/bomb-gif-frame2.gif` });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      remStats.push({ call: i, ms, rss: m.rss, pss: m.pss, thp: m.thp });
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(i === 1 ? 50 : 20);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    expect(httpHits.get("/bad/bomb-gif-frame2.gif")).toBe(1);
    console.log(
      `[B1b remote GIF frame-2 20000x20000 LZW (${f2Size}B, httpHits=${httpHits.get("/bad/bomb-gif-frame2.gif")})] ` +
        remStats.map((s) => `#${s.call}:${s.ms.toFixed(2)}ms/rss=${s.rss}KB/pss=${s.pss}KB/thp=${s.thp}KB`).join(" | "),
    );

    // 3. Multi-frame & malformed GIF rejection cases (all fail-closed -305 in < 50ms, 0 RSS spike)
    const gifRejects: Array<[string, string]> = [
      ["b1b-gif-frame2-deep90kb.gif", fx.bombGifFrame2Deep],
      ["b1b-gif-257-frames.gif", fx.bombGif257Frames],
      ["b1b-gif-65mp-sum.gif", fx.bombGif65MpSum],
      ["b1b-gif-out-of-lsd.gif", fx.bombGifOutOfLsd],
      ["b1b-gif-trunc-subblock.gif", fx.bombGifTruncSub],
      ["b1b-gif-no-trailer.gif", fx.bombGifNoTrailer],
      ["b1b-gif-0-frames.gif", fx.bombGifZeroFrames],
    ];
    for (const [name, src] of gifRejects) {
      const p = join(dataDir, "exports", name);
      writeFileSync(p, readFileSync(src), { mode: 0o600 });
      const t0 = performance.now();
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: p });
      const ms = performance.now() - t0;
      const m = smapsKb(pid);
      expect(r.err?.code).toBe(-305);
      expect(ms).toBeLessThan(50);
      expect(m.rss).toBeLessThan(28 * 1024);
      expect(m.thp).toBe(0);
    }
    // Remote 65MP pixel-sum GIF bomb -> -305 + negative cache hit
    httpHits.delete("/bad/bomb-gif-65mp.gif");
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/bomb-gif-65mp.gif` })).err?.code).toBe(-305);
    expect((await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/bad/bomb-gif-65mp.gif` })).err?.code).toBe(-305);
    expect(httpHits.get("/bad/bomb-gif-65mp.gif")).toBe(1);

    // 4. Valid 5-frame animated GIF (400x300 with GCE 0x21 0xF9 + Trailer 0x3B) passes on BOTH localPath and remote URL
    const pAnim5 = join(dataDir, "exports", "b1b-valid-anim-5f.gif");
    writeFileSync(pAnim5, readFileSync(fx.validAnimGif5), { mode: 0o600 });
    const rLoc5 = await worker.call("conversationNetwork.attachmentThumbnail", { localPath: pAnim5 });
    expect(rLoc5.err).toBeUndefined();
    const okLoc5 = rLoc5.ok as ThumbOk;
    expect(okLoc5).toMatchObject({ width: 320, height: 240, cached: false });
    expect(inspectImage(okLoc5.thumbPath)).toMatchObject({ width: 320, height: 240 });

    const rRem5 = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/good/anim-5frames.gif` });
    expect(rRem5.err).toBeUndefined();
    expect(rRem5.ok as ThumbOk).toMatchObject({ width: 320, height: 240, cached: false });

    const tmps3 = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps3).toEqual([]);
  });

  test("LRU eviction: enforces <= 500 files AND <= 32 MiB byte ceiling, preserving utimensat-touched entries", async () => {
    // Part A: 500-file ceiling + utimensat recency protection
    const lruDir = join(workDir, "lru-files-data");
    mkdirSync(join(lruDir, "exports"), { recursive: true, mode: 0o700 });
    mkdirSync(join(lruDir, "thumbs"), { recursive: true, mode: 0o700 });
    initDb(join(lruDir, "rustsale.db")).close();

    const pKeep = join(lruDir, "exports", "keep-touched.jpg");
    const pNew = join(lruDir, "exports", "trigger-new.jpg");
    writeFileSync(pKeep, readFileSync(fx.small120), { mode: 0o600 });
    writeFileSync(pNew, readFileSync(fx.alt640), { mode: 0o600 });

    const wA = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", lruDir, "--secret-store", "env"]);
    try {
      // Create pKeep thumbnail, backdate it to oldest (t0 - 1000)
      const rKeep = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pKeep });
      expect(rKeep.err).toBeUndefined();
      const keepPath = (rKeep.ok as ThumbOk).thumbPath;
      const t0 = Math.floor(Date.now() / 1000) - 5000;
      utimesSync(keepPath, t0 - 1000, t0 - 1000);

      // Pre-seed 504 dummy thumbs with mtimes t0+0 .. t0+503
      const dummies: string[] = [];
      for (let i = 0; i < 504; i++) {
        const hex = createHash("sha256").update(`dummy-${i}`).digest("hex");
        const p = join(lruDir, "thumbs", `${hex}_320.jpg`);
        writeFileSync(p, "xx", { mode: 0o600 });
        utimesSync(p, t0 + i, t0 + i);
        dummies.push(p);
      }

      // Touch pKeep via cache hit -> utimensat jumps its mtime to NOW!
      const rHit = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pKeep });
      expect(rHit.err).toBeUndefined();
      expect((rHit.ok as ThumbOk).cached).toBe(true);

      // Generate pNew -> total becomes 506 -> must evict 6 oldest dummies (0..5), keeping pKeep + pNew!
      const rNew = await wA.call("conversationNetwork.attachmentThumbnail", { localPath: pNew });
      expect(rNew.err).toBeUndefined();
      const newPath = (rNew.ok as ThumbOk).thumbPath;

      const remaining = readdirSync(join(lruDir, "thumbs")).filter((n) => !n.startsWith("."));
      expect(remaining.length).toBeLessThanOrEqual(500);
      expect(remaining.length).toBe(500);
      expect(existsSync(keepPath)).toBe(true);
      expect(existsSync(newPath)).toBe(true);
      for (let i = 0; i < 6; i++) {
        expect(existsSync(dummies[i])).toBe(false);
      }
      expect(existsSync(dummies[503])).toBe(true);
    } finally {
      await wA.close();
    }

    // Part B: 32 MiB byte ceiling
    const lruBytesDir = join(workDir, "lru-bytes-data");
    mkdirSync(join(lruBytesDir, "exports"), { recursive: true, mode: 0o700 });
    mkdirSync(join(lruBytesDir, "thumbs"), { recursive: true, mode: 0o700 });
    initDb(join(lruBytesDir, "rustsale.db")).close();

    const pTrigger = join(lruBytesDir, "exports", "trigger.jpg");
    writeFileSync(pTrigger, readFileSync(fx.small120), { mode: 0o600 });

    const t0 = Math.floor(Date.now() / 1000) - 2000;
    const bigs: string[] = [];
    for (let i = 0; i < 36; i++) {
      const hex = createHash("sha256").update(`big-${i}`).digest("hex");
      const p = join(lruBytesDir, "thumbs", `${hex}_320.jpg`);
      writeFileSync(p, Buffer.alloc(0), { mode: 0o600 });
      truncateSync(p, 1024 * 1024); // 1 MiB each -> 36 MiB total
      utimesSync(p, t0 + i, t0 + i);
      bigs.push(p);
    }

    const wB = new MediaWorkerHarness(binPath, ["--stdio", "--data-dir", lruBytesDir, "--secret-store", "env"]);
    try {
      const rTrig = await wB.call("conversationNetwork.attachmentThumbnail", { localPath: pTrigger });
      expect(rTrig.err).toBeUndefined();
      const trigPath = (rTrig.ok as ThumbOk).thumbPath;

      const entries = readdirSync(join(lruBytesDir, "thumbs")).filter((n) => !n.startsWith("."));
      const totalBytes = entries.reduce((acc, n) => acc + statSync(join(lruBytesDir, "thumbs", n)).size, 0);
      expect(totalBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(existsSync(trigPath)).toBe(true);
      // Oldest 5 files (0..4) evicted; newest (35) survived
      for (let i = 0; i < 5; i++) {
        expect(existsSync(bigs[i])).toBe(false);
      }
      expect(existsSync(bigs[35])).toBe(true);
    } finally {
      await wB.close();
    }
  });

  test("Memory & FD leak stability + THP/scratch trim (#454): 100 consecutive 2048x2048 thumbnails stay lean with 0 THP", async () => {
    const base = `http://127.0.0.1:${mediaServer.port}`;
    // Warm up 5 thumbnails so one-time loader/allocator pages settle
    for (let i = 0; i < 5; i++) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/leak/warm-${i}.jpg` });
      expect(r.err).toBeUndefined();
    }
    const pid = worker.pid();
    const mBefore = smapsKb(pid);
    const fdsBefore = fdCount(pid);

    for (let i = 0; i < 100; i++) {
      const r = await worker.call("conversationNetwork.attachmentThumbnail", { url: `${base}/leak/run-${i}.jpg` });
      expect(r.err).toBeUndefined();
      const ok = r.ok as ThumbOk;
      expect(ok.cached).toBe(false);
      expect(ok.width).toBe(320);
      expect(ok.height).toBe(320);
    }

    const mAfter = smapsKb(pid);
    const fdsAfter = fdCount(pid);
    const deltaKb = mAfter.rss - mBefore.rss;
    console.log(
      `[media_thumb RAM 100x2048px] before(rss=${mBefore.rss} pss=${mBefore.pss} dirty=${mBefore.dirty} thp=${mBefore.thp}KB) after(rss=${mAfter.rss} pss=${mAfter.pss} dirty=${mAfter.dirty} thp=${mAfter.thp}KB) deltaRss=${deltaKb}KB fds=${fdsBefore}->${fdsAfter}`,
    );
    // THP disabled -> 0 KiB AnonHugePages; trim_scratch released the prior 20 MiB download buffers
    expect(mAfter.thp).toBe(0);
    expect(mAfter.rss).toBeLessThan(28 * 1024);
    expect(mAfter.pss).toBeLessThan(12 * 1024);
    expect(mAfter.dirty).toBeLessThan(8 * 1024);
    // 100 x 2048x2048 RGBA would leak >1,600,000 KB if unref/free leaked; steady-state delta must stay flat
    expect(deltaKb).toBeLessThan(2 * 1024);
    expect(Math.abs(fdsAfter - fdsBefore)).toBeLessThanOrEqual(2);
    const tmps = readdirSync(join(dataDir, "thumbs")).filter((n) => n.startsWith("."));
    expect(tmps).toEqual([]);
  }, 60000);
});
