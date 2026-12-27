// RS #385 (M4a): Self-contained Mock WhatsApp TLS/WSS Edge Server + Noise_XX + WABinary v3 +
// waproto 0.7.0 + Mock Media CDN + Loopback Client + `rsale-wa-worker` NDJSON E2E harness.
//
// Zero `.rs`, zero `.rls`, zero hardcoded local user paths, zero external binary dependencies.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { deflateSync, inflateSync } from "node:zlib";

export const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
export const LEGACY_SCHEMA_PATH = path.join(REPO_ROOT, "rul-core/db/legacy_schema.sql");
export const WA_BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/v4/build-rul-wa-worker.sh");

// Minimal valid 1x1 transparent PNG (67 bytes) and minimal JPEG SOI/EOI thumbnail for B2 tests.
export const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
export const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_B64, "base64");
export const SAMPLE_JPEG_BYTES = Buffer.from(
  "ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f007f00ffd9",
  "hex",
);

export const WA_PROLOGUE = Buffer.from([0x57, 0x41, 0x06, 0x03]); // "WA\x06\x03"
const NOISE_PATTERN = Buffer.from("Noise_XX_25519_AESGCM_SHA256\0\0\0\0", "latin1");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// ============================================================================
// 1. Pure-TS Crypto (X25519, XEdDSA, HKDF-SHA256, AES-256-GCM, SHA-256/512)
// ============================================================================

const CURVE_P = (1n << 255n) - 19n;
const CURVE_L = (1n << 252n) + 27742317777372353535851937790883648493n;

function modinv(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [((a % m) + m) % m, m, 1n, 0n];
  while (r1) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return ((s0 % m) + m) % m;
}

const CURVE_D = (CURVE_P - ((121665n * modinv(121666n, CURVE_P)) % CURVE_P)) % CURVE_P;
type EdPoint = [bigint, bigint];
const BASE_X = 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an;
const BASE_Y = (4n * modinv(5n, CURVE_P)) % CURVE_P;

function ptAdd(a: EdPoint, b: EdPoint): EdPoint {
  const [x1, y1] = a;
  const [x2, y2] = b;
  const dd = ((((CURVE_D * x1) % CURVE_P) * ((x2 * y1) % CURVE_P)) % CURVE_P) * y2 % CURVE_P;
  const x3 = (((x1 * y2 + x2 * y1) % CURVE_P) * modinv((1n + dd) % CURVE_P, CURVE_P)) % CURVE_P;
  const y3 =
    (((y1 * y2 + x1 * x2) % CURVE_P) * modinv(((1n - dd) % CURVE_P + CURVE_P) % CURVE_P, CURVE_P)) %
    CURVE_P;
  return [x3, y3];
}

function ptMul(k: bigint, p: EdPoint): EdPoint {
  let r: EdPoint = [0n, 1n];
  for (let i = 255; i >= 0; i--) {
    r = ptAdd(r, r);
    if ((k >> BigInt(i)) & 1n) r = ptAdd(r, p);
  }
  return r;
}

const leToBig = (b: Buffer): bigint => {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]!);
  return v;
};

const bigToLe = (v: bigint, n = 32): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    b[i] = Number(v & 255n);
    v >>= 8n;
  }
  return b;
};

const compressPt = (p: EdPoint): Buffer => {
  const b = bigToLe(p[1]);
  if (p[0] & 1n) b[31] |= 0x80;
  return b;
};

export const sha256 = (...a: Buffer[]): Buffer =>
  crypto.createHash("sha256").update(Buffer.concat(a)).digest();

export const sha512 = (...a: Buffer[]): Buffer =>
  crypto.createHash("sha512").update(Buffer.concat(a)).digest();

export const hmacSha256 = (key: Buffer, ...a: Buffer[]): Buffer =>
  crypto.createHmac("sha256", key).update(Buffer.concat(a)).digest();

function clampX25519(k: Buffer): Buffer {
  const c = Buffer.from(k);
  c[0] &= 248;
  c[31] &= 127;
  c[31] |= 64;
  return c;
}

export function xedSign(
  priv: Buffer,
  msg: Buffer,
  rnd: Buffer = crypto.randomBytes(64),
): Buffer {
  const key = clampX25519(priv);
  const a = leToBig(key) % CURVE_L;
  const A = compressPt(ptMul(a, [BASE_X, BASE_Y]));
  const sb = A[31]! & 0x80;
  const prefix = Buffer.alloc(32, 0xff);
  prefix[0] = 0xfe;
  const r = leToBig(sha512(prefix, key, msg, rnd)) % CURVE_L;
  const R = compressPt(ptMul(r, [BASE_X, BASE_Y]));
  const h = leToBig(sha512(R, A, msg)) % CURVE_L;
  const s = (h * a + r) % CURVE_L;
  const sig = Buffer.concat([R, bigToLe(s)]);
  sig[63] &= 0x7f;
  sig[63] |= sb;
  return sig;
}

function modpow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

function decompressPt(y: bigint, sign: number): EdPoint | null {
  const y2 = (y * y) % CURVE_P;
  const num = (y2 - 1n + CURVE_P) % CURVE_P;
  const den = (CURVE_D * y2 + 1n) % CURVE_P;
  const x2 = (num * modinv(den, CURVE_P)) % CURVE_P;
  let x = modpow(x2, (CURVE_P + 3n) / 8n, CURVE_P);
  if ((x * x) % CURVE_P !== x2) x = (x * modpow(2n, (CURVE_P - 1n) / 4n, CURVE_P)) % CURVE_P;
  if ((x * x) % CURVE_P !== x2) return null;
  if (Number(x & 1n) !== sign) x = (CURVE_P - x) % CURVE_P;
  if (x === 0n && sign === 1) return null;
  return [x, y];
}

export function xedVerify(pub: Buffer, msg: Buffer, sig: Buffer): boolean {
  if (pub.length !== 32 || sig.length !== 64) return false;
  const u = leToBig(pub) & ((1n << 255n) - 1n);
  const um = u % CURVE_P;
  if ((um + 1n) % CURVE_P === 0n) return false;
  const y = (((um - 1n + CURVE_P) % CURVE_P) * modinv((um + 1n) % CURVE_P, CURVE_P)) % CURVE_P;
  const A = decompressPt(y, (sig[63]! & 0x80) >> 7);
  if (!A) return false;
  const Ab = compressPt(A);
  const R = sig.subarray(0, 32);
  const s = Buffer.from(sig.subarray(32));
  s[31] &= 0x7f;
  if (s[31]! & 0xe0) return false;
  const h = leToBig(sha512(R, Ab, msg)) % CURVE_L;
  const mA: EdPoint = [(CURVE_P - A[0]) % CURVE_P, A[1]];
  const chk = ptAdd(ptMul(h, mA), ptMul(leToBig(s) % CURVE_L, [BASE_X, BASE_Y]));
  return compressPt(chk).equals(R);
}

export function x25519Pub(priv: Buffer): Buffer {
  const kp = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), priv]),
    format: "der",
    type: "pkcs8",
  });
  return crypto.createPublicKey(kp).export({ format: "der", type: "spki" }).subarray(12);
}

export function x25519Dh(priv: Buffer, pub: Buffer): Buffer {
  const pk = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), priv]),
    format: "der",
    type: "pkcs8",
  });
  const pb = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), pub]),
    format: "der",
    type: "spki",
  });
  return crypto.diffieHellman({ privateKey: pk, publicKey: pb });
}

export function hkdfSha256(ikm: Buffer, salt: Buffer | null, info: Buffer | string, len: number): Buffer {
  const s = salt && salt.length > 0 ? salt : Buffer.alloc(32, 0);
  const inf = typeof info === "string" ? Buffer.from(info, "utf8") : info;
  return Buffer.from(crypto.hkdfSync("sha256", ikm, s, inf, len));
}

export function hkdf64(ikm: Buffer, salt: Buffer): [Buffer, Buffer] {
  const out = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.alloc(0), 64));
  return [out.subarray(0, 32), out.subarray(32, 64)];
}

export function aesCbcEnc(key: Buffer, iv: Buffer, pt: Buffer): Buffer {
  const c = crypto.createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([c.update(pt), c.final()]);
}

export function aesCbcDec(key: Buffer, iv: Buffer, ct: Buffer): Buffer {
  const d = crypto.createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([d.update(ct), d.final()]);
}

export function aesGcmEnc(key: Buffer, ctr: number, aad: Buffer, pt: Buffer): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(ctr >>> 0, 8);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad.length) c.setAAD(aad);
  const ct = Buffer.concat([c.update(pt), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]);
}

export function aesGcmDec(key: Buffer, ctr: number, aad: Buffer, ctTag: Buffer): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(ctr >>> 0, 8);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  if (aad.length) d.setAAD(aad);
  d.setAuthTag(ctTag.subarray(ctTag.length - 16));
  return Buffer.concat([d.update(ctTag.subarray(0, ctTag.length - 16)), d.final()]);
}

// ============================================================================
// 2. Pure-TS Protobuf Wire Codec + waproto 0.7.0 Message Builders/Decoders
// ============================================================================

export function pbVarint(v: bigint | number): Buffer {
  let x = BigInt(v);
  const out: number[] = [];
  do {
    let b = Number(x & 127n);
    x >>= 7n;
    if (x > 0n) b |= 128;
    out.push(b);
  } while (x > 0n);
  return Buffer.from(out);
}

export function pbU(field: number, v: bigint | number): Buffer {
  return Buffer.concat([pbVarint((field << 3) | 0), pbVarint(v)]);
}

export function pbBool(field: number, v: boolean): Buffer {
  return pbU(field, v ? 1 : 0);
}

export function pbBytes(field: number, b: Buffer | string): Buffer {
  const buf = typeof b === "string" ? Buffer.from(b, "utf8") : b;
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(buf.length), buf]);
}

export interface PbField {
  field: number;
  wt: number;
  val?: bigint;
  bytes?: Buffer;
}

export function pbDecodeAll(buf: Buffer): PbField[] {
  const res: PbField[] = [];
  let p = 0;
  const rdVarint = (): bigint => {
    let v = 0n;
    let sh = 0n;
    while (p < buf.length) {
      const b = buf[p++]!;
      v |= BigInt(b & 127) << sh;
      if ((b & 128) === 0) return v;
      sh += 7n;
    }
    throw new Error("truncated varint");
  };
  while (p < buf.length) {
    const key = Number(rdVarint());
    const field = key >> 3;
    const wt = key & 7;
    if (wt === 0) res.push({ field, wt, val: rdVarint() });
    else if (wt === 2) {
      const len = Number(rdVarint());
      if (p + len > buf.length) throw new Error("truncated bytes");
      res.push({ field, wt, bytes: buf.subarray(p, p + len) });
      p += len;
    } else if (wt === 1) {
      res.push({ field, wt, val: buf.readBigUInt64LE(p) });
      p += 8;
    } else if (wt === 5) {
      res.push({ field, wt, val: BigInt(buf.readUInt32LE(p)) });
      p += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wt}`);
    }
  }
  return res;
}

export function pbMap(buf: Buffer): Map<number, PbField> {
  const m = new Map<number, PbField>();
  for (const f of pbDecodeAll(buf)) m.set(f.field, f);
  return m;
}

export function pbRepeatedBytes(buf: Buffer, field: number): Buffer[] {
  return pbDecodeAll(buf)
    .filter((f) => f.field === field && f.bytes)
    .map((f) => f.bytes!);
}

// ---- ClientPayload (Registration & Login) ----

export function buildRegistrationClientPayload(opts: {
  regId: number;
  skeyId: number;
  idPub: Buffer;
  skeyPub: Buffer;
  skeySig: Buffer;
  appVersion?: [number, number, number];
  deviceName?: string;
}): Buffer {
  const [v1, v2, v3] = opts.appVersion ?? [2, 3000, 1042742319];
  const buildHash = crypto.createHash("md5").update(`${v1}.${v2}.${v3}`).digest();
  const appVer = Buffer.concat([pbU(1, v1), pbU(2, v2), pbU(3, v3)]);
  const ua = Buffer.concat([
    pbU(1, 14), // WEB
    pbBytes(2, appVer),
    pbBytes(3, "000"),
    pbBytes(7, "Desktop"),
    pbU(10, 0), // RELEASE
  ]);
  const webInfo = pbU(4, 0); // WEB_BROWSER
  const regIdBuf = Buffer.alloc(4);
  regIdBuf.writeUInt32BE(opts.regId >>> 0);
  const skeyIdBuf = Buffer.from([(opts.skeyId >> 16) & 0xff, (opts.skeyId >> 8) & 0xff, opts.skeyId & 0xff]);
  const devProps = Buffer.concat([
    pbBytes(1, opts.deviceName ?? "RSale"),
    pbU(3, 7), // DESKTOP
    pbBool(4, false),
  ]);
  const regData = Buffer.concat([
    pbBytes(1, regIdBuf),
    pbBytes(2, Buffer.from([0x05])),
    pbBytes(3, opts.idPub),
    pbBytes(4, skeyIdBuf),
    pbBytes(5, opts.skeyPub),
    pbBytes(6, opts.skeySig),
    pbBytes(7, buildHash),
    pbBytes(8, devProps),
  ]);
  return Buffer.concat([
    pbBool(3, false),
    pbBytes(5, ua),
    pbBytes(6, webInfo),
    pbU(12, 1), // WIFI_UNKNOWN
    pbU(13, 1), // USER_ACTIVATED
    pbBytes(19, regData),
    pbBool(33, false),
  ]);
}

export function buildLoginClientPayload(opts: {
  username: bigint | number;
  device: number;
  passive?: boolean;
  lc?: number;
}): Buffer {
  return Buffer.concat([
    pbU(1, opts.username),
    pbBool(3, opts.passive ?? false),
    pbU(12, 1),
    pbU(13, 1),
    pbU(18, opts.device),
    pbU(24, opts.lc ?? 7),
    pbBool(33, true),
    pbBool(41, false),
  ]);
}

// ---- ADV Pair-Success & Noise CertChain ----

export function buildNoiseCertChain(rootPriv: Buffer, srvStaticPub: Buffer, nowSec: number): Buffer {
  const interPriv = crypto.randomBytes(32);
  const interPub = x25519Pub(interPriv);
  const interDetails = Buffer.concat([
    pbU(1, 77),
    pbU(2, 0),
    pbBytes(3, interPub),
    pbU(4, nowSec - 3600),
    pbU(5, nowSec + 86400),
  ]);
  const interSig = xedSign(rootPriv, interDetails);
  const leafDetails = Buffer.concat([
    pbU(1, 78),
    pbU(2, 77),
    pbBytes(3, srvStaticPub),
    pbU(4, nowSec - 3600),
    pbU(5, nowSec + 86400),
  ]);
  const leafSig = xedSign(interPriv, leafDetails);
  const leafCert = Buffer.concat([pbBytes(1, leafDetails), pbBytes(2, leafSig)]);
  const interCert = Buffer.concat([pbBytes(1, interDetails), pbBytes(2, interSig)]);
  return Buffer.concat([pbBytes(1, leafCert), pbBytes(2, interCert)]);
}

export function verifyNoiseCertChain(
  certChainBytes: Buffer,
  rootPub: Buffer,
  srvStaticPub: Buffer,
  nowSec: number,
): boolean {
  try {
    const chain = pbMap(certChainBytes);
    const leaf = pbMap(chain.get(1)!.bytes!);
    const inter = pbMap(chain.get(2)!.bytes!);
    const interDetBytes = inter.get(1)!.bytes!;
    const interSig = inter.get(2)!.bytes!;
    const leafDetBytes = leaf.get(1)!.bytes!;
    const leafSig = leaf.get(2)!.bytes!;

    if (!xedVerify(rootPub, interDetBytes, interSig)) return false;
    const interDet = pbMap(interDetBytes);
    const interPub = interDet.get(3)!.bytes!;
    const interSerial = interDet.get(1)!.val!;
    const interNotBefore = Number(interDet.get(4)?.val ?? 0n);
    const interNotAfter = Number(interDet.get(5)?.val ?? 0n);
    if (nowSec < interNotBefore || nowSec > interNotAfter) return false;

    if (!xedVerify(interPub, leafDetBytes, leafSig)) return false;
    const leafDet = pbMap(leafDetBytes);
    if (leafDet.get(2)?.val !== interSerial) return false;
    if (!leafDet.get(3)?.bytes?.equals(srvStaticPub)) return false;
    const leafNotBefore = Number(leafDet.get(4)?.val ?? 0n);
    const leafNotAfter = Number(leafDet.get(5)?.val ?? 0n);
    if (nowSec < leafNotBefore || nowSec > leafNotAfter) return false;
    return true;
  } catch {
    return false;
  }
}

export function buildPairSuccessPayload(opts: {
  idPub: Buffer;
  advSecret: Buffer;
  acctPriv: Buffer;
  keyIndex: number;
  isHosted?: boolean;
  tamperHmac?: boolean;
  tamperSig?: boolean;
}) {
  const acctPub = x25519Pub(opts.acctPriv);
  const acctType = opts.isHosted ? 1 : 0;
  const innerDetails = Buffer.concat([
    pbU(1, 123456),
    pbU(2, 1734000000),
    pbU(3, opts.keyIndex),
    pbU(4, acctType),
    pbU(5, acctType),
  ]);
  const acctPfx = opts.isHosted ? Buffer.from([6, 5]) : Buffer.from([6, 0]);
  const acctSig = xedSign(opts.acctPriv, Buffer.concat([acctPfx, innerDetails, opts.idPub]));
  if (opts.tamperSig) acctSig[0] ^= 0xff;
  const signedIdentity = Buffer.concat([
    pbBytes(1, innerDetails),
    pbBytes(2, acctPub),
    pbBytes(3, acctSig),
  ]);
  const macInput = opts.isHosted
    ? Buffer.concat([Buffer.from([6, 5]), signedIdentity])
    : signedIdentity;
  const hmac = hmacSha256(opts.advSecret, macInput);
  if (opts.tamperHmac) hmac[0] ^= 0xff;
  const hmacContainer = Buffer.concat([
    pbBytes(1, signedIdentity),
    pbBytes(2, hmac),
    pbU(3, acctType),
  ]);
  return { hmacContainer, innerDetails, acctPub, acctSig };
}

export function signPairDeviceResponse(opts: {
  hmacContainer: Buffer;
  idPriv: Buffer;
  advSecret: Buffer;
}): { responseBytes: Buffer; keyIndex: number; isHosted: boolean } {
  const top = pbMap(opts.hmacContainer);
  const signedIdentityBytes = top.get(1)!.bytes!;
  const mac = top.get(2)!.bytes!;
  const isHosted = Number(top.get(3)?.val ?? 0n) === 1;
  const macInput = isHosted
    ? Buffer.concat([Buffer.from([6, 5]), signedIdentityBytes])
    : signedIdentityBytes;
  const expectedMac = hmacSha256(opts.advSecret, macInput);
  if (!crypto.timingSafeEqual(mac, expectedMac)) {
    throw new Error("ADV HMAC verification failed");
  }
  const si = pbMap(signedIdentityBytes);
  const detailsBytes = si.get(1)!.bytes!;
  const acctPub = si.get(2)!.bytes!;
  const acctSig = si.get(3)!.bytes!;
  const idPub = x25519Pub(opts.idPriv);
  const acctPfx = isHosted ? Buffer.from([6, 5]) : Buffer.from([6, 0]);
  if (!xedVerify(acctPub, Buffer.concat([acctPfx, detailsBytes, idPub]), acctSig)) {
    throw new Error("ADV account signature verification failed");
  }
  const details = pbMap(detailsBytes);
  const keyIndex = Number(details.get(3)?.val ?? 0n);
  const devPfx = isHosted ? Buffer.from([6, 6]) : Buffer.from([6, 1]);
  const devSig = xedSign(opts.idPriv, Buffer.concat([devPfx, detailsBytes, idPub, acctPub]));
  // Omit field 2 (accountSignatureKey) per WhatsApp Multi-Device spec
  const responseBytes = Buffer.concat([
    pbBytes(1, detailsBytes),
    pbBytes(3, acctSig),
    pbBytes(4, devSig),
  ]);
  return { responseBytes, keyIndex, isHosted };
}

// ---- waproto 0.7.0 Message Encoders/Decoders (Text + 5 Media Types + Reaction + Revoke) ----

export interface WaContextInfoInput {
  stanzaId?: string;
  participant?: string;
  quotedText?: string;
  mentionedJids?: string[];
}

export function encodeWaContextInfo(ctx?: WaContextInfoInput): Buffer {
  if (!ctx) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  if (ctx.stanzaId) parts.push(pbBytes(1, ctx.stanzaId));
  if (ctx.participant) parts.push(pbBytes(2, ctx.participant));
  if (ctx.quotedText) parts.push(pbBytes(3, pbBytes(1, ctx.quotedText)));
  if (ctx.mentionedJids) {
    for (const jid of ctx.mentionedJids) parts.push(pbBytes(15, jid));
  }
  return Buffer.concat(parts);
}

export function encodeWaTextMessage(text: string): Buffer {
  return pbBytes(1, text);
}

export function encodeWaExtendedTextMessage(text: string, ctx?: WaContextInfoInput): Buffer {
  const parts: Buffer[] = [pbBytes(1, text)];
  const ctxBuf = encodeWaContextInfo(ctx);
  if (ctxBuf.length > 0) parts.push(pbBytes(17, ctxBuf));
  return pbBytes(6, Buffer.concat(parts));
}

export interface WaMediaFixtureInput {
  url?: string;
  mimetype?: string;
  caption?: string;
  fileSha256?: Buffer;
  fileEncSha256?: Buffer;
  mediaKey?: Buffer;
  directPath?: string;
  fileLength?: number;
  width?: number;
  height?: number;
  seconds?: number;
  ptt?: boolean;
  title?: string;
  fileName?: string;
  jpegThumbnail?: Buffer;
  pngThumbnail?: Buffer;
  contextInfo?: WaContextInfoInput;
}

export function encodeWaImageMessage(m: WaMediaFixtureInput): Buffer {
  const parts: Buffer[] = [];
  if (m.url) parts.push(pbBytes(1, m.url));
  if (m.mimetype) parts.push(pbBytes(2, m.mimetype));
  if (m.caption) parts.push(pbBytes(3, m.caption));
  if (m.fileSha256) parts.push(pbBytes(4, m.fileSha256));
  if (m.fileLength !== undefined) parts.push(pbU(5, m.fileLength));
  if (m.height !== undefined) parts.push(pbU(6, m.height));
  if (m.width !== undefined) parts.push(pbU(7, m.width));
  if (m.mediaKey) parts.push(pbBytes(8, m.mediaKey));
  if (m.fileEncSha256) parts.push(pbBytes(9, m.fileEncSha256));
  if (m.directPath) parts.push(pbBytes(11, m.directPath));
  if (m.jpegThumbnail) parts.push(pbBytes(16, m.jpegThumbnail));
  const ctxBuf = encodeWaContextInfo(m.contextInfo);
  if (ctxBuf.length) parts.push(pbBytes(17, ctxBuf));
  return pbBytes(3, Buffer.concat(parts));
}

export function encodeWaVideoMessage(m: WaMediaFixtureInput): Buffer {
  const parts: Buffer[] = [];
  if (m.url) parts.push(pbBytes(1, m.url));
  if (m.mimetype) parts.push(pbBytes(2, m.mimetype));
  if (m.fileSha256) parts.push(pbBytes(3, m.fileSha256));
  if (m.fileLength !== undefined) parts.push(pbU(4, m.fileLength));
  if (m.seconds !== undefined) parts.push(pbU(5, m.seconds));
  if (m.mediaKey) parts.push(pbBytes(6, m.mediaKey));
  if (m.caption) parts.push(pbBytes(7, m.caption));
  if (m.height !== undefined) parts.push(pbU(9, m.height));
  if (m.width !== undefined) parts.push(pbU(10, m.width));
  if (m.fileEncSha256) parts.push(pbBytes(11, m.fileEncSha256));
  if (m.directPath) parts.push(pbBytes(13, m.directPath));
  if (m.jpegThumbnail) parts.push(pbBytes(16, m.jpegThumbnail));
  const ctxBuf = encodeWaContextInfo(m.contextInfo);
  if (ctxBuf.length) parts.push(pbBytes(17, ctxBuf));
  return pbBytes(9, Buffer.concat(parts));
}

export function encodeWaAudioMessage(m: WaMediaFixtureInput): Buffer {
  const parts: Buffer[] = [];
  if (m.url) parts.push(pbBytes(1, m.url));
  if (m.mimetype) parts.push(pbBytes(2, m.mimetype));
  if (m.fileSha256) parts.push(pbBytes(3, m.fileSha256));
  if (m.fileLength !== undefined) parts.push(pbU(4, m.fileLength));
  if (m.seconds !== undefined) parts.push(pbU(5, m.seconds));
  if (m.ptt !== undefined) parts.push(pbBool(6, m.ptt));
  if (m.mediaKey) parts.push(pbBytes(7, m.mediaKey));
  if (m.fileEncSha256) parts.push(pbBytes(8, m.fileEncSha256));
  if (m.directPath) parts.push(pbBytes(9, m.directPath));
  const ctxBuf = encodeWaContextInfo(m.contextInfo);
  if (ctxBuf.length) parts.push(pbBytes(17, ctxBuf));
  return pbBytes(8, Buffer.concat(parts));
}

export function encodeWaDocumentMessage(m: WaMediaFixtureInput): Buffer {
  const parts: Buffer[] = [];
  if (m.url) parts.push(pbBytes(1, m.url));
  if (m.mimetype) parts.push(pbBytes(2, m.mimetype));
  if (m.title) parts.push(pbBytes(3, m.title));
  if (m.fileSha256) parts.push(pbBytes(4, m.fileSha256));
  if (m.fileLength !== undefined) parts.push(pbU(5, m.fileLength));
  if (m.mediaKey) parts.push(pbBytes(7, m.mediaKey));
  if (m.fileName) parts.push(pbBytes(8, m.fileName));
  if (m.fileEncSha256) parts.push(pbBytes(9, m.fileEncSha256));
  if (m.directPath) parts.push(pbBytes(10, m.directPath));
  if (m.jpegThumbnail) parts.push(pbBytes(16, m.jpegThumbnail));
  const ctxBuf = encodeWaContextInfo(m.contextInfo);
  if (ctxBuf.length) parts.push(pbBytes(17, ctxBuf));
  if (m.caption) parts.push(pbBytes(20, m.caption));
  return pbBytes(7, Buffer.concat(parts));
}

export function encodeWaStickerMessage(m: WaMediaFixtureInput): Buffer {
  const parts: Buffer[] = [];
  if (m.url) parts.push(pbBytes(1, m.url));
  if (m.fileSha256) parts.push(pbBytes(2, m.fileSha256));
  if (m.fileEncSha256) parts.push(pbBytes(3, m.fileEncSha256));
  if (m.mediaKey) parts.push(pbBytes(4, m.mediaKey));
  if (m.mimetype) parts.push(pbBytes(5, m.mimetype));
  if (m.height !== undefined) parts.push(pbU(6, m.height));
  if (m.width !== undefined) parts.push(pbU(7, m.width));
  if (m.directPath) parts.push(pbBytes(8, m.directPath));
  if (m.fileLength !== undefined) parts.push(pbU(9, m.fileLength));
  if (m.pngThumbnail) parts.push(pbBytes(16, m.pngThumbnail));
  const ctxBuf = encodeWaContextInfo(m.contextInfo);
  if (ctxBuf.length) parts.push(pbBytes(17, ctxBuf));
  return pbBytes(26, Buffer.concat(parts));
}

export function encodeWaReactionMessage(opts: {
  remoteJid: string;
  fromMe: boolean;
  targetId: string;
  participant?: string;
  emoji: string;
  senderTimestampMs?: number;
}): Buffer {
  const keyParts = [pbBytes(1, opts.remoteJid), pbBool(2, opts.fromMe), pbBytes(3, opts.targetId)];
  if (opts.participant) keyParts.push(pbBytes(4, opts.participant));
  const parts = [pbBytes(1, Buffer.concat(keyParts)), pbBytes(2, opts.emoji)];
  if (opts.senderTimestampMs !== undefined) parts.push(pbU(4, opts.senderTimestampMs));
  return pbBytes(46, Buffer.concat(parts));
}

export function encodeWaRevokeMessage(opts: {
  remoteJid: string;
  fromMe: boolean;
  targetId: string;
}): Buffer {
  const key = Buffer.concat([
    pbBytes(1, opts.remoteJid),
    pbBool(2, opts.fromMe),
    pbBytes(3, opts.targetId),
  ]);
  return pbBytes(12, Buffer.concat([pbBytes(1, key), pbU(2, 0)])); // Type::REVOKE = 0
}

export function encodeWaSenderKeyDistributionMessage(groupId: string, axolotlSkdm: Buffer): Buffer {
  return pbBytes(2, Buffer.concat([pbBytes(1, groupId), pbBytes(2, axolotlSkdm)]));
}

// ============================================================================
// 2b. Signal Protocol v3 (X3DH + Double Ratchet 1:1 + Group SenderKey + WA Padding)
//     Byte-exact parity with wa-rl M2 (`wa_signal.rul`)
// ============================================================================

export function waPad(plain: Buffer, padLen?: number): Buffer {
  const n = padLen ?? ((crypto.randomBytes(1)[0]! & 0x0f) + 1);
  if (n < 1 || n > 16) throw new Error(`invalid WA padLen ${n}`);
  return Buffer.concat([plain, Buffer.alloc(n, n)]);
}

export function waUnpad(padded: Buffer): Buffer {
  if (padded.length === 0) throw new Error("empty padded buffer");
  const n = padded[padded.length - 1]!;
  if (n < 1 || n > 16 || n > padded.length) throw new Error(`invalid WA padding byte ${n}`);
  for (let i = padded.length - n; i < padded.length; i++) {
    if (padded[i] !== n) throw new Error("corrupt WA padding bytes");
  }
  return padded.subarray(0, padded.length - n);
}

export interface SignalPreKeyBundle {
  registrationId: number;
  identityPub: Buffer; // 32 B raw X25519
  signedPreKeyId: number;
  signedPreKeyPub: Buffer; // 32 B
  signedPreKeySig: Buffer; // 64 B XEdDSA over [0x05 || signedPreKeyPub]
  oneTimePreKeyId?: number;
  oneTimePreKeyPub?: Buffer; // 32 B
}

export interface SignalPeerKeys {
  jid: string;
  registrationId: number;
  identityPriv: Buffer;
  identityPub: Buffer;
  signedPreKeyId: number;
  signedPreKeyPriv: Buffer;
  signedPreKeyPub: Buffer;
  signedPreKeySig: Buffer;
  oneTimePreKeyId: number;
  oneTimePreKeyPriv: Buffer;
  oneTimePreKeyPub: Buffer;
}

export function generateSignalPeerKeys(jid: string, regId?: number): SignalPeerKeys {
  const identityPriv = crypto.randomBytes(32);
  const identityPub = x25519Pub(identityPriv);
  const signedPreKeyPriv = crypto.randomBytes(32);
  const signedPreKeyPub = x25519Pub(signedPreKeyPriv);
  const signedPreKeySig = xedSign(identityPriv, Buffer.concat([Buffer.from([0x05]), signedPreKeyPub]));
  const oneTimePreKeyPriv = crypto.randomBytes(32);
  const oneTimePreKeyPub = x25519Pub(oneTimePreKeyPriv);
  return {
    jid,
    registrationId: regId ?? (crypto.randomBytes(2).readUInt16BE(0) & 0x3fff) + 1,
    identityPriv,
    identityPub,
    signedPreKeyId: 1,
    signedPreKeyPriv,
    signedPreKeyPub,
    signedPreKeySig,
    oneTimePreKeyId: 101,
    oneTimePreKeyPriv,
    oneTimePreKeyPub,
  };
}

export function peerKeysToBundle(k: SignalPeerKeys): SignalPreKeyBundle {
  return {
    registrationId: k.registrationId,
    identityPub: k.identityPub,
    signedPreKeyId: k.signedPreKeyId,
    signedPreKeyPub: k.signedPreKeyPub,
    signedPreKeySig: k.signedPreKeySig,
    oneTimePreKeyId: k.oneTimePreKeyId,
    oneTimePreKeyPub: k.oneTimePreKeyPub,
  };
}

export class MockSignalSession {
  readonly ourIdPriv: Buffer;
  readonly ourIdPub: Buffer;
  readonly theirIdPub: Buffer;
  readonly localRegId: number;
  readonly remoteRegId: number;
  private rootKey: Buffer;
  private sendRatchetPriv: Buffer;
  private sendRatchetPub: Buffer;
  private recvRatchetPub: Buffer;
  private sendChainKey: Buffer;
  private recvChainKey: Buffer | null;
  private sendCounter = 0;
  private recvCounter = 0;
  private prevCounter = 0;
  private pendingPreKey: {
    basePub: Buffer;
    signedPreKeyId: number;
    oneTimePreKeyId?: number;
  } | null = null;

  private constructor(opts: {
    ourIdPriv: Buffer;
    ourIdPub: Buffer;
    theirIdPub: Buffer;
    localRegId: number;
    remoteRegId: number;
    rootKey: Buffer;
    sendRatchetPriv: Buffer;
    sendRatchetPub: Buffer;
    recvRatchetPub: Buffer;
    sendChainKey: Buffer;
    recvChainKey: Buffer | null;
    pendingPreKey: MockSignalSession["pendingPreKey"];
  }) {
    this.ourIdPriv = opts.ourIdPriv;
    this.ourIdPub = opts.ourIdPub;
    this.theirIdPub = opts.theirIdPub;
    this.localRegId = opts.localRegId;
    this.remoteRegId = opts.remoteRegId;
    this.rootKey = opts.rootKey;
    this.sendRatchetPriv = opts.sendRatchetPriv;
    this.sendRatchetPub = opts.sendRatchetPub;
    this.recvRatchetPub = opts.recvRatchetPub;
    this.sendChainKey = opts.sendChainKey;
    this.recvChainKey = opts.recvChainKey;
    this.pendingPreKey = opts.pendingPreKey;
  }

  /** Initiator (Alice) X3DH session setup from recipient's PreKeyBundle. */
  static initAlice(ourKeys: Pick<SignalPeerKeys, "identityPriv" | "identityPub" | "registrationId">, theirBundle: SignalPreKeyBundle): MockSignalSession {
    if (
      !xedVerify(
        theirBundle.identityPub,
        Buffer.concat([Buffer.from([0x05]), theirBundle.signedPreKeyPub]),
        theirBundle.signedPreKeySig,
      )
    ) {
      throw new Error("WA_ERR_SIG_SIG: invalid signed prekey signature");
    }
    const basePriv = crypto.randomBytes(32);
    const basePub = x25519Pub(basePriv);
    const ratchPriv = crypto.randomBytes(32);
    const ratchPub = x25519Pub(ratchPriv);

    const dhParts = [
      Buffer.alloc(32, 0xff),
      x25519Dh(ourKeys.identityPriv, theirBundle.signedPreKeyPub),
      x25519Dh(basePriv, theirBundle.identityPub),
      x25519Dh(basePriv, theirBundle.signedPreKeyPub),
    ];
    if (theirBundle.oneTimePreKeyPub) {
      dhParts.push(x25519Dh(basePriv, theirBundle.oneTimePreKeyPub));
    }
    const wt = hkdfSha256(Buffer.concat(dhParts), null, "WhisperText", 96);
    const rk0 = wt.subarray(0, 32);
    const dhRatch = x25519Dh(ratchPriv, theirBundle.signedPreKeyPub);
    const wr = hkdfSha256(dhRatch, rk0, "WhisperRatchet", 64);

    return new MockSignalSession({
      ourIdPriv: ourKeys.identityPriv,
      ourIdPub: ourKeys.identityPub,
      theirIdPub: theirBundle.identityPub,
      localRegId: ourKeys.registrationId,
      remoteRegId: theirBundle.registrationId,
      rootKey: wr.subarray(0, 32),
      sendRatchetPriv: ratchPriv,
      sendRatchetPub: ratchPub,
      recvRatchetPub: theirBundle.signedPreKeyPub,
      sendChainKey: wr.subarray(32, 64),
      recvChainKey: null,
      pendingPreKey: {
        basePub,
        signedPreKeyId: theirBundle.signedPreKeyId,
        oneTimePreKeyId: theirBundle.oneTimePreKeyId,
      },
    });
  }

  /** Responder (Bob) X3DH session setup + decrypt first PreKeySignalMessage (`pkmsg`). */
  static initBobAndDecrypt(
    ourKeys: SignalPeerKeys,
    pkWire: Buffer,
  ): { session: MockSignalSession; plaintext: Buffer } {
    if (pkWire.length < 2 || pkWire[0] !== 0x33) {
      throw new Error("Invalid PreKeySignalMessage version byte");
    }
    const f = pbMap(pkWire.subarray(1));
    const hasOpk = f.has(1);
    const basePub33 = f.get(2)!.bytes!;
    const theirId33 = f.get(3)!.bytes!;
    const innerSm = f.get(4)!.bytes!;
    const remoteRegId = Number(f.get(5)?.val ?? 0n);
    const basePub = basePub33.length === 33 && basePub33[0] === 0x05 ? basePub33.subarray(1) : basePub33;
    const theirIdPub = theirId33.length === 33 && theirId33[0] === 0x05 ? theirId33.subarray(1) : theirId33;

    const dhParts = [
      Buffer.alloc(32, 0xff),
      x25519Dh(ourKeys.signedPreKeyPriv, theirIdPub),
      x25519Dh(ourKeys.identityPriv, basePub),
      x25519Dh(ourKeys.signedPreKeyPriv, basePub),
    ];
    if (hasOpk) {
      dhParts.push(x25519Dh(ourKeys.oneTimePreKeyPriv, basePub));
    }
    const wt = hkdfSha256(Buffer.concat(dhParts), null, "WhisperText", 96);
    const rk0 = wt.subarray(0, 32);

    const sess = new MockSignalSession({
      ourIdPriv: ourKeys.identityPriv,
      ourIdPub: ourKeys.identityPub,
      theirIdPub,
      localRegId: ourKeys.registrationId,
      remoteRegId,
      rootKey: rk0,
      sendRatchetPriv: ourKeys.signedPreKeyPriv,
      sendRatchetPub: ourKeys.signedPreKeyPub,
      recvRatchetPub: Buffer.alloc(32),
      sendChainKey: wt.subarray(32, 64),
      recvChainKey: null,
      pendingPreKey: null,
    });
    const plaintext = sess.decryptSignalMessage(innerSm);
    return { session: sess, plaintext };
  }

  encrypt(plaintext: Buffer): { type: "pkmsg" | "msg"; wire: Buffer } {
    const msgSeed = hmacSha256(this.sendChainKey, Buffer.from([0x01]));
    this.sendChainKey = hmacSha256(this.sendChainKey, Buffer.from([0x02]));
    const mk = hkdfSha256(msgSeed, null, "WhisperMessageKeys", 80);
    const cKey = mk.subarray(0, 32);
    const mKey = mk.subarray(32, 64);
    const iv = mk.subarray(64, 80);

    const ct = aesCbcEnc(cKey, iv, plaintext);
    const smProto = Buffer.concat([
      pbBytes(1, Buffer.concat([Buffer.from([0x05]), this.sendRatchetPub])),
      pbU(2, this.sendCounter),
      pbU(3, this.prevCounter),
      pbBytes(4, ct),
    ]);
    this.sendCounter++;
    const smBody = Buffer.concat([Buffer.from([0x33]), smProto]);
    const mac = hmacSha256(
      mKey,
      Buffer.from([0x05]),
      this.ourIdPub,
      Buffer.from([0x05]),
      this.theirIdPub,
      smBody,
    ).subarray(0, 8);
    const smWire = Buffer.concat([smBody, mac]);

    if (this.pendingPreKey) {
      const pkParts: Buffer[] = [];
      if (this.pendingPreKey.oneTimePreKeyId !== undefined) {
        pkParts.push(pbU(1, this.pendingPreKey.oneTimePreKeyId));
      }
      pkParts.push(
        pbBytes(2, Buffer.concat([Buffer.from([0x05]), this.pendingPreKey.basePub])),
        pbBytes(3, Buffer.concat([Buffer.from([0x05]), this.ourIdPub])),
        pbBytes(4, smWire),
        pbU(5, this.localRegId),
        pbU(6, this.pendingPreKey.signedPreKeyId),
      );
      return { type: "pkmsg", wire: Buffer.concat([Buffer.from([0x33]), ...pkParts]) };
    }
    return { type: "msg", wire: smWire };
  }

  decryptSignalMessage(smWire: Buffer): Buffer {
    if (smWire.length < 10 || smWire[0] !== 0x33) {
      throw new Error("Invalid SignalMessage version byte");
    }
    const smBody = smWire.subarray(0, smWire.length - 8);
    const smMac = smWire.subarray(smWire.length - 8);
    const f = pbMap(smBody.subarray(1));
    const rKey33 = f.get(1)!.bytes!;
    const theirRatchPub = rKey33.length === 33 && rKey33[0] === 0x05 ? rKey33.subarray(1) : rKey33;
    const counter = Number(f.get(2)?.val ?? 0n);
    const ct = f.get(4)!.bytes!;

    if (!this.recvChainKey || !theirRatchPub.equals(this.recvRatchetPub)) {
      // DH ratchet step on receive
      const dhRecv = x25519Dh(this.sendRatchetPriv, theirRatchPub);
      const wrRecv = hkdfSha256(dhRecv, this.rootKey, "WhisperRatchet", 64);
      this.rootKey = wrRecv.subarray(0, 32);
      this.recvChainKey = wrRecv.subarray(32, 64);
      this.recvRatchetPub = theirRatchPub;
      this.recvCounter = 0;

      // Advance send ratchet too so our next reply ratchets cleanly
      this.prevCounter = this.sendCounter;
      this.sendCounter = 0;
      this.sendRatchetPriv = crypto.randomBytes(32);
      this.sendRatchetPub = x25519Pub(this.sendRatchetPriv);
      const dhSend = x25519Dh(this.sendRatchetPriv, theirRatchPub);
      const wrSend = hkdfSha256(dhSend, this.rootKey, "WhisperRatchet", 64);
      this.rootKey = wrSend.subarray(0, 32);
      this.sendChainKey = wrSend.subarray(32, 64);
    }

    let ck = this.recvChainKey;
    let c = this.recvCounter;
    if (counter < c) throw new Error("WA_ERR_SIG_DUP: duplicate/old Signal counter");
    while (c < counter) {
      ck = hmacSha256(ck, Buffer.from([0x02]));
      c++;
    }
    const msgSeed = hmacSha256(ck, Buffer.from([0x01]));
    this.recvChainKey = hmacSha256(ck, Buffer.from([0x02]));
    this.recvCounter = counter + 1;
    this.pendingPreKey = null;

    const mk = hkdfSha256(msgSeed, null, "WhisperMessageKeys", 80);
    const cKey = mk.subarray(0, 32);
    const mKey = mk.subarray(32, 64);
    const iv = mk.subarray(64, 80);

    const expectedMac = hmacSha256(
      mKey,
      Buffer.from([0x05]),
      this.theirIdPub,
      Buffer.from([0x05]),
      this.ourIdPub,
      smBody,
    ).subarray(0, 8);
    if (!crypto.timingSafeEqual(smMac, expectedMac)) {
      throw new Error("WA_ERR_SIG_MAC: SignalMessage MAC mismatch");
    }
    return aesCbcDec(cKey, iv, ct);
  }
}

export class MockSenderKeyGroup {
  readonly groupId: string;
  readonly chainId: number;
  readonly signPriv: Buffer;
  readonly signPub: Buffer;
  private chainKey: Buffer;
  private iteration = 0;

  constructor(groupId: string, chainId = 0x12345678, signPriv = crypto.randomBytes(32)) {
    this.groupId = groupId;
    this.chainId = chainId >>> 0;
    this.signPriv = signPriv;
    this.signPub = x25519Pub(signPriv);
    this.chainKey = crypto.randomBytes(32);
  }

  /** Serializes SenderKeyDistributionMessage (`[0x33] || proto`) matching wa_signal.rul. */
  exportSkdm(): Buffer {
    const body = Buffer.concat([
      pbU(1, this.chainId),
      pbU(2, this.iteration),
      pbBytes(3, this.chainKey),
      pbBytes(4, Buffer.concat([Buffer.from([0x05]), this.signPub])),
    ]);
    return Buffer.concat([Buffer.from([0x33]), body]);
  }

  /** Encrypts plaintext into `SenderKeyMessage` (`skmsg`) with XEdDSA signature. */
  encrypt(plaintext: Buffer): Buffer {
    const msgSeed = hmacSha256(this.chainKey, Buffer.from([0x01]));
    const iter = this.iteration;
    this.chainKey = hmacSha256(this.chainKey, Buffer.from([0x02]));
    this.iteration++;
    const okm = hkdfSha256(msgSeed, null, "WhisperGroup", 48);
    const iv = okm.subarray(0, 16);
    const key = okm.subarray(16, 48);
    const ct = aesCbcEnc(key, iv, plaintext);
    const body = Buffer.concat([
      Buffer.from([0x33]),
      pbU(1, this.chainId),
      pbU(2, iter),
      pbBytes(3, ct),
    ]);
    const sig = xedSign(this.signPriv, body);
    return Buffer.concat([body, sig]);
  }

  /** Independent verifier/decryptor for `SenderKeyMessage` given a `SenderKeyDistributionMessage`. */
  static decryptWithSkdm(skdm: Buffer, skm: Buffer): Buffer {
    if (skdm[0] !== 0x33 || skm[0] !== 0x33 || skm.length < 66) {
      throw new Error("Invalid SenderKey version/length");
    }
    const sf = pbMap(skdm.subarray(1));
    const skdmChainId = Number(sf.get(1)!.val!);
    let iter = Number(sf.get(2)!.val!);
    let ck = sf.get(3)!.bytes!;
    const pub33 = sf.get(4)!.bytes!;
    const signPub = pub33.length === 33 && pub33[0] === 0x05 ? pub33.subarray(1) : pub33;

    const body = skm.subarray(0, skm.length - 64);
    const sig = skm.subarray(skm.length - 64);
    if (!xedVerify(signPub, body, sig)) {
      throw new Error("WA_ERR_SIG_SIG: invalid SenderKeyMessage XEdDSA signature");
    }
    const mf = pbMap(body.subarray(1));
    const msgChainId = Number(mf.get(1)!.val!);
    const msgIter = Number(mf.get(2)!.val!);
    const ct = mf.get(3)!.bytes!;
    if (msgChainId !== skdmChainId) throw new Error("SenderKey chainId mismatch");
    if (msgIter < iter) throw new Error("WA_ERR_SIG_DUP: SenderKey replay");
    while (iter < msgIter) {
      ck = hmacSha256(ck, Buffer.from([0x02]));
      iter++;
    }
    const msgSeed = hmacSha256(ck, Buffer.from([0x01]));
    const okm = hkdfSha256(msgSeed, null, "WhisperGroup", 48);
    return aesCbcDec(okm.subarray(16, 48), okm.subarray(0, 16), ct);
  }
}

export interface DecodedWaMessageSummary {
  kind: "text" | "image" | "video" | "audio" | "file" | "sticker" | "reaction" | "revoke" | "unknown";
  text?: string;
  mimeType?: string;
  fileName?: string;
  url?: string;
  directPath?: string;
  mediaKeyB64?: string;
  fileSha256B64?: string;
  fileEncSha256B64?: string;
  width?: number;
  height?: number;
  fileLength?: number;
  thumbnailDataUrl?: string;
  mentionedJids: string[];
  quoteStanzaId?: string;
}

export function decodeWaMessageSummary(protoBytes: Buffer): DecodedWaMessageSummary {
  const top = pbMap(protoBytes);
  const out: DecodedWaMessageSummary = { kind: "unknown", mentionedJids: [] };
  const parseCtx = (ctxBytes?: Buffer) => {
    if (!ctxBytes) return;
    const cm = pbMap(ctxBytes);
    out.quoteStanzaId = cm.get(1)?.bytes?.toString("utf8");
    out.mentionedJids = pbRepeatedBytes(ctxBytes, 15).map((b) => b.toString("utf8"));
  };
  if (top.has(1)) {
    out.kind = "text";
    out.text = top.get(1)!.bytes!.toString("utf8");
    return out;
  }
  if (top.has(6)) {
    const m = pbMap(top.get(6)!.bytes!);
    out.kind = "text";
    out.text = m.get(1)?.bytes?.toString("utf8");
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(3)) {
    const m = pbMap(top.get(3)!.bytes!);
    out.kind = "image";
    out.url = m.get(1)?.bytes?.toString("utf8");
    out.mimeType = m.get(2)?.bytes?.toString("utf8") ?? "image/jpeg";
    out.text = m.get(3)?.bytes?.toString("utf8");
    out.fileSha256B64 = m.get(4)?.bytes?.toString("base64");
    out.fileLength = m.has(5) ? Number(m.get(5)!.val!) : undefined;
    out.height = m.has(6) ? Number(m.get(6)!.val!) : undefined;
    out.width = m.has(7) ? Number(m.get(7)!.val!) : undefined;
    out.mediaKeyB64 = m.get(8)?.bytes?.toString("base64");
    out.fileEncSha256B64 = m.get(9)?.bytes?.toString("base64");
    out.directPath = m.get(11)?.bytes?.toString("utf8");
    if (m.get(16)?.bytes?.length) {
      out.thumbnailDataUrl = `data:image/jpeg;base64,${m.get(16)!.bytes!.toString("base64")}`;
    }
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(9)) {
    const m = pbMap(top.get(9)!.bytes!);
    out.kind = "video";
    out.url = m.get(1)?.bytes?.toString("utf8");
    out.mimeType = m.get(2)?.bytes?.toString("utf8") ?? "video/mp4";
    out.fileSha256B64 = m.get(3)?.bytes?.toString("base64");
    out.fileLength = m.has(4) ? Number(m.get(4)!.val!) : undefined;
    out.mediaKeyB64 = m.get(6)?.bytes?.toString("base64");
    out.text = m.get(7)?.bytes?.toString("utf8");
    out.height = m.has(9) ? Number(m.get(9)!.val!) : undefined;
    out.width = m.has(10) ? Number(m.get(10)!.val!) : undefined;
    out.fileEncSha256B64 = m.get(11)?.bytes?.toString("base64");
    out.directPath = m.get(13)?.bytes?.toString("utf8");
    if (m.get(16)?.bytes?.length) {
      out.thumbnailDataUrl = `data:image/jpeg;base64,${m.get(16)!.bytes!.toString("base64")}`;
    }
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(8)) {
    const m = pbMap(top.get(8)!.bytes!);
    out.kind = "audio";
    out.url = m.get(1)?.bytes?.toString("utf8");
    out.mimeType = m.get(2)?.bytes?.toString("utf8") ?? "audio/ogg";
    out.fileSha256B64 = m.get(3)?.bytes?.toString("base64");
    out.fileLength = m.has(4) ? Number(m.get(4)!.val!) : undefined;
    out.mediaKeyB64 = m.get(7)?.bytes?.toString("base64");
    out.fileEncSha256B64 = m.get(8)?.bytes?.toString("base64");
    out.directPath = m.get(9)?.bytes?.toString("utf8");
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(7)) {
    const m = pbMap(top.get(7)!.bytes!);
    out.kind = "file";
    out.url = m.get(1)?.bytes?.toString("utf8");
    out.mimeType = m.get(2)?.bytes?.toString("utf8") ?? "application/octet-stream";
    out.fileSha256B64 = m.get(4)?.bytes?.toString("base64");
    out.fileLength = m.has(5) ? Number(m.get(5)!.val!) : undefined;
    out.mediaKeyB64 = m.get(7)?.bytes?.toString("base64");
    out.fileName = m.get(8)?.bytes?.toString("utf8") ?? m.get(3)?.bytes?.toString("utf8");
    out.fileEncSha256B64 = m.get(9)?.bytes?.toString("base64");
    out.directPath = m.get(10)?.bytes?.toString("utf8");
    if (m.get(16)?.bytes?.length) {
      out.thumbnailDataUrl = `data:image/jpeg;base64,${m.get(16)!.bytes!.toString("base64")}`;
    }
    out.text = m.get(20)?.bytes?.toString("utf8");
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(26)) {
    const m = pbMap(top.get(26)!.bytes!);
    out.kind = "sticker";
    out.url = m.get(1)?.bytes?.toString("utf8");
    out.fileSha256B64 = m.get(2)?.bytes?.toString("base64");
    out.fileEncSha256B64 = m.get(3)?.bytes?.toString("base64");
    out.mediaKeyB64 = m.get(4)?.bytes?.toString("base64");
    out.mimeType = m.get(5)?.bytes?.toString("utf8") ?? "image/webp";
    out.height = m.has(6) ? Number(m.get(6)!.val!) : undefined;
    out.width = m.has(7) ? Number(m.get(7)!.val!) : undefined;
    out.directPath = m.get(8)?.bytes?.toString("utf8");
    out.fileLength = m.has(9) ? Number(m.get(9)!.val!) : undefined;
    if (m.get(16)?.bytes?.length) {
      out.thumbnailDataUrl = `data:image/png;base64,${m.get(16)!.bytes!.toString("base64")}`;
    }
    parseCtx(m.get(17)?.bytes);
    return out;
  }
  if (top.has(46)) {
    const m = pbMap(top.get(46)!.bytes!);
    out.kind = "reaction";
    out.text = m.get(2)?.bytes?.toString("utf8");
    return out;
  }
  if (top.has(12)) {
    const m = pbMap(top.get(12)!.bytes!);
    if (Number(m.get(2)?.val ?? -1n) === 0) out.kind = "revoke";
    return out;
  }
  return out;
}

// ============================================================================
// 3. Pure-TS WABinary v3 Codec (Full wacore-binary 0.7.0 Token Dictionary)
// ============================================================================

// Compressed JSON of wacore-binary 0.7.0 single_byte (236) + double_byte (4x256) token tables.
const WABINARY_TOKENS_ZLIB_B64 =
  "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" +
  "o=";

const TOK_DATA = JSON.parse(
  inflateSync(Buffer.from(WABINARY_TOKENS_ZLIB_B64, "base64")).toString("utf8"),
) as { single_byte: string[]; double_byte: string[][] };

const TOK_MAP = new Map<string, number>();
const ID_TOK: Buffer[] = [];
TOK_DATA.single_byte.forEach((t, i) => {
  ID_TOK[i] = Buffer.from(t, "utf8");
  if (t) TOK_MAP.set(t, i);
});
TOK_DATA.double_byte.forEach((dict, di) => {
  dict.forEach((t, i) => {
    const id = 236 + di * 256 + i;
    ID_TOK[id] = Buffer.from(t, "utf8");
    if (t) TOK_MAP.set(t, id);
  });
});

const WA_SERVERS = [
  "s.whatsapp.net",
  "lid",
  "g.us",
  "broadcast",
  "newsletter",
  "hosted",
  "hosted.lid",
  "msgr",
  "interop",
  "bot",
  "c.us",
  "call",
];
const srvIdx = (s: string) => WA_SERVERS.indexOf(s);
const utf8Ok = (b: Buffer) => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
};

export interface WaNode {
  tag: string;
  attrs: Record<string, string>;
  content?: string | Buffer | WaNode[];
}

function wbWriteBin(b: Buffer, o: number[]) {
  const n = b.length;
  if (n < 256) o.push(252, n);
  else if (n < 1 << 20) o.push(253, (n >> 16) & 15, (n >> 8) & 255, n & 255);
  else o.push(254, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  for (let i = 0; i < n; i++) o.push(b[i]!);
}

function wbWritePacked(s: string, tag: number, o: number[]) {
  o.push(tag, ((s.length + 1) >> 1) | (s.length & 1 ? 128 : 0));
  const packChar = (c: string) =>
    c === ""
      ? 15
      : tag === 255
        ? c === "-"
          ? 10
          : c === "."
            ? 11
            : +c
        : c <= "9"
          ? +c
          : c.charCodeAt(0) - 55;
  for (let i = 0; i < s.length; i += 2) {
    o.push((packChar(s[i]!) << 4) | packChar(s[i + 1] ?? ""));
  }
}

function parseU8(s: string): number {
  if (!/^\+?[0-9]+$/.test(s)) return -1;
  const v = Number(s.replace("+", ""));
  return v > 255 ? -1 : v;
}

function jidMeta(s: string) {
  const at = s.indexOf("@");
  if (at < 0) return null;
  const uc = s.slice(0, at);
  const server = s.slice(at + 1);
  const sk = srvIdx(server);
  if (sk < 0) return null;
  let dev = -1;
  let ua = uc;
  const ci = uc.indexOf(":");
  if (ci >= 0) {
    const p = parseU8(uc.slice(ci + 1));
    if (p >= 0) {
      dev = p;
      ua = uc.slice(0, ci);
    }
  }
  let ue = ua.length;
  const ui = ua.indexOf("_");
  if (ui >= 0 && parseU8(ua.slice(ui + 1)) >= 0) ue = ui;
  const ad = sk === 0 || sk === 1 || sk === 5 || sk === 6;
  return {
    ue,
    ss: at + 1,
    dom: sk === 1 ? 1 : sk === 5 ? 128 : sk === 6 ? 129 : 0,
    dev: ad ? dev : -1,
  };
}

function wbWriteStr(str: string, o: number[]) {
  const sb = Buffer.from(str, "utf8");
  const n = sb.length;
  if (n > 127) return wbWriteBin(sb, o);
  if (n === 0) {
    o.push(252, 0);
    return;
  }
  const id = TOK_MAP.get(str);
  if (id !== undefined && ID_TOK[id]!.equals(sb)) {
    if (id < 236) o.push(id);
    else o.push(236 + ((id - 236) >> 8), (id - 236) & 255);
    return;
  }
  const latin = sb.toString("latin1");
  if (/^[0-9.\-]+$/.test(latin)) return wbWritePacked(latin, 255, o);
  if (/^[0-9A-F]+$/.test(latin)) return wbWritePacked(latin, 251, o);
  if (n <= 48) {
    const m = jidMeta(latin);
    if (m) {
      const user = latin.slice(0, m.ue);
      if (m.dev >= 0) {
        o.push(247, m.dom, m.dev);
        return wbWriteStr(user, o);
      }
      o.push(250);
      if (m.ue === 0) o.push(0);
      else wbWriteStr(user, o);
      return wbWriteStr(latin.slice(m.ss), o);
    }
  }
  wbWriteBin(sb, o);
}

function wbWriteListStart(n: number, o: number[]) {
  if (n === 0) o.push(0);
  else if (n < 256) o.push(248, n);
  else if (n <= 65535) o.push(249, n >> 8, n & 255);
  else throw new Error("WABinary list overflow");
}

function wbEncodeNodeBody(node: WaNode, o: number[], depth: number) {
  if (depth >= 128) throw new Error("WABinary max depth exceeded");
  const entries = Object.entries(node.attrs);
  const hasContent = node.content !== undefined;
  wbWriteListStart(1 + 2 * entries.length + (hasContent ? 1 : 0), o);
  wbWriteStr(node.tag, o);
  for (const [k, v] of entries) {
    wbWriteStr(k, o);
    wbWriteStr(v, o);
  }
  if (!hasContent) return;
  if (typeof node.content === "string") {
    wbWriteStr(node.content, o);
  } else if (Buffer.isBuffer(node.content)) {
    wbWriteBin(node.content, o);
  } else {
    wbWriteListStart(node.content.length, o);
    for (const child of node.content) wbEncodeNodeBody(child, o, depth + 1);
  }
}

export function wbEncodePacket(node: WaNode, compress = false): Buffer {
  const body: number[] = [];
  wbEncodeNodeBody(node, body, 0);
  const raw = Buffer.from(body);
  if (compress) {
    return Buffer.concat([Buffer.from([0x02]), deflateSync(raw)]);
  }
  return Buffer.concat([Buffer.from([0x00]), raw]);
}

class WbReader {
  p = 0;
  constructor(public b: Buffer) {}
  u8() {
    if (this.p >= this.b.length) throw new Error("WABinary EOF");
    return this.b[this.p++]!;
  }
  u16() {
    return (this.u8() << 8) | this.u8();
  }
  u20() {
    const a = this.u8();
    const b = this.u8();
    const c = this.u8();
    return ((a & 15) << 16) | (b << 8) | c;
  }
  u32() {
    return this.u8() * 16777216 + (this.u8() << 16) + (this.u8() << 8) + this.u8();
  }
  take(n: number) {
    if (this.b.length - this.p < n) throw new Error("WABinary truncated");
    const r = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return r;
  }
}

const WB_NONE = Symbol("wb_none");

function wbReadStr(r: WbReader, t: number, nest: number): Buffer | typeof WB_NONE {
  if (t === 0) return WB_NONE;
  if (t >= 252 && t <= 254) {
    const n = t === 252 ? r.u8() : t === 253 ? r.u20() : r.u32();
    const b = r.take(n);
    if (!utf8Ok(b)) throw new Error("WABinary invalid utf8");
    return Buffer.from(b);
  }
  const sub = () => {
    if (nest >= 8) throw new Error("WABinary nested JID too deep");
    return wbReadStr(r, r.u8(), nest + 1);
  };
  const mkJid = (u: Buffer, dev: number, srv: string) =>
    u.length === 0
      ? Buffer.from(srv, "utf8")
      : Buffer.concat([
          u,
          dev > 0 ? Buffer.from(`:${dev}`, "utf8") : Buffer.alloc(0),
          Buffer.from(`@${srv}`, "utf8"),
        ]);
  if (t === 250) {
    let u = sub();
    const sv = sub();
    if (u === WB_NONE) u = Buffer.alloc(0);
    const svStr = (sv === WB_NONE ? Buffer.alloc(0) : sv).toString("utf8");
    return mkJid(u, 0, svStr);
  }
  if (t === 247) {
    const agent = r.u8();
    const dev = r.u8();
    const u = sub();
    if (u === WB_NONE) throw new Error("WABinary AD_JID null user");
    const sIdx =
      agent === 0
        ? 0
        : agent === 1
          ? 1
          : agent === 128
            ? 5
            : agent === 129
              ? 6
              : (agent & 128) && !(agent & 1)
                ? 5
                : -1;
    if (sIdx < 0) throw new Error(`WABinary bad AD agent ${agent}`);
    return mkJid(u, dev, WA_SERVERS[sIdx]!);
  }
  if (t === 245 || t === 246) {
    const u = sub();
    if (u === WB_NONE) throw new Error("WABinary interop/fb null user");
    const dev = r.u16();
    if (t === 245) r.u16();
    const sv = sub();
    const svStr = (sv === WB_NONE ? Buffer.alloc(0) : sv).toString("utf8");
    return mkJid(u, dev, svStr);
  }
  if (t === 251 || t === 255) {
    const lb = r.u8();
    const len = lb & 127;
    if (len === 0) return Buffer.alloc(0);
    const d = r.take(len);
    const ch: number[] = [];
    for (const x of d) {
      for (const nb of [x >> 4, x & 15]) {
        if (t === 251) ch.push("0123456789ABCDEF".charCodeAt(nb));
        else if (nb < 10) ch.push(48 + nb);
        else if (nb === 10) ch.push(45);
        else if (nb === 11) ch.push(46);
        else if (nb === 15) ch.push(0);
        else throw new Error(`WABinary invalid nibble ${nb}`);
      }
    }
    if (lb & 128) ch.pop();
    return Buffer.from(ch);
  }
  if (t >= 236 && t <= 239) {
    const i = r.u8();
    return ID_TOK[236 + (t - 236) * 256 + i]!;
  }
  if (t >= 1 && t <= 235) return ID_TOK[t]!;
  throw new Error(`WABinary invalid token ${t}`);
}

function wbReadNode(r: WbReader, depth: number): WaNode {
  if (depth >= 128) throw new Error("WABinary max depth");
  const t = r.u8();
  const ls = t === 0 ? 0 : t === 248 ? r.u8() : t === 249 ? r.u16() : -1;
  if (ls <= 0) throw new Error("WABinary empty/invalid node list");
  const tagBuf = wbReadStr(r, r.u8(), 0);
  if (tagBuf === WB_NONE) throw new Error("WABinary null tag");
  const tag = tagBuf.toString("utf8");
  const na = (ls - 1) >> 1;
  const hasContent = ls % 2 === 0;
  const attrs: Record<string, string> = {};
  for (let i = 0; i < na; i++) {
    const k = wbReadStr(r, r.u8(), 0);
    if (k === WB_NONE) throw new Error("WABinary null attr key");
    const v = wbReadStr(r, r.u8(), 0);
    attrs[k.toString("utf8")] = v === WB_NONE ? "" : v.toString("utf8");
  }
  let content: WaNode["content"];
  if (hasContent) {
    const c = r.u8();
    if (c === 0) content = undefined;
    else if (c === 248 || c === 249) {
      const cnt = c === 248 ? r.u8() : r.u16();
      const ch: WaNode[] = [];
      for (let i = 0; i < cnt; i++) ch.push(wbReadNode(r, depth + 1));
      content = ch;
    } else if (c >= 252 && c <= 254) {
      const n = c === 252 ? r.u8() : c === 253 ? r.u20() : r.u32();
      content = Buffer.from(r.take(n));
    } else {
      const s = wbReadStr(r, c, 0);
      content = s === WB_NONE ? undefined : s.toString("utf8");
    }
  }
  return { tag, attrs, content };
}

export function wbDecodePacket(pkt: Buffer): WaNode {
  if (pkt.length < 2) throw new Error("WABinary empty packet");
  const flags = pkt[0]!;
  const payload = (flags & 0x02) !== 0 ? inflateSync(pkt.subarray(1)) : pkt.subarray(1);
  const r = new WbReader(payload);
  const node = wbReadNode(r, 0);
  if (r.p !== payload.length) throw new Error("WABinary trailing bytes");
  return node;
}

// ============================================================================
// 4. RFC 6455 WebSocket Frame Helpers
// ============================================================================

export function wsEncodeFrame(opcode: number, payload: Buffer, mask = false): Buffer {
  const b0 = 0x80 | (opcode & 0x0f);
  const maskBit = mask ? 0x80 : 0;
  let hdr: Buffer;
  if (payload.length < 126) {
    hdr = Buffer.from([b0, maskBit | payload.length]);
  } else if (payload.length < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(payload.length, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  if (!mask) return Buffer.concat([hdr, payload]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= key[i & 3]!;
  return Buffer.concat([hdr, key, masked]);
}

export function wsTryDecodeFrame(
  buf: Buffer,
): { opcode: number; payload: Buffer; used: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let plen = buf[1]! & 0x7f;
  let off = 2;
  if (plen === 126) {
    if (buf.length < 4) return null;
    plen = buf.readUInt16BE(2);
    off = 4;
  } else if (plen === 127) {
    if (buf.length < 10) return null;
    plen = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const maskOff = off;
  if (masked) off += 4;
  if (buf.length < off + plen) return null;
  const pay = Buffer.from(buf.subarray(off, off + plen));
  if (masked) {
    for (let i = 0; i < plen; i++) pay[i] ^= buf[maskOff + (i & 3)]!;
  }
  return { opcode, payload: pay, used: off + plen };
}

function noiseFrame(payload: Buffer): Buffer {
  const hdr = Buffer.alloc(3);
  hdr[0] = (payload.length >> 16) & 0xff;
  hdr[1] = (payload.length >> 8) & 0xff;
  hdr[2] = payload.length & 0xff;
  return Buffer.concat([hdr, payload]);
}

// ============================================================================
// 5. Mock Local TLS/WSS WhatsApp Edge Server + Mock Media CDN
// ============================================================================

export interface InboundMessageOpts {
  id: string;
  from: string;
  participant?: string;
  notify?: string;
  t?: number;
  type?: "text" | "media";
  protoBytes: Buffer;
  encType?: "msg" | "pkmsg" | "skmsg" | "plaintext";
  encryptFn?: (plain: Buffer) => Buffer;
}

export interface RecordedOutboundMessage {
  node: WaNode;
  receivedAtMs: number;
}

export interface RecordedCdnUpload {
  path: string;
  method: string;
  bytes: Buffer;
  directPath: string;
  url: string;
}

export interface MockWaEdgeConn {
  index: number;
  socket: tls.TLSSocket;
  upgradeReq: string;
  clientPayload: Buffer;
  clientStaticPub: Buffer;
  isRegistration: boolean;
  sendNode: (node: WaNode, compress?: boolean) => void;
  sendNodesCoalesced: (nodes: WaNode[]) => void;
  /** RS #481: send one node as ONE Noise frame, but cut the bytes over several WS messages (`msg`) or WS fragments (`frag`). */
  sendNodeSplit: (node: WaNode, o: { mode: "msg" | "frag"; chunk: number; gapMs?: number }) => Promise<void>;
  /** RS #481: send an unrelated node of `bytes` random payload bytes as one Noise frame (one WS message). */
  sendJunk: (bytes: number) => void;
  sendWsPing: (data: Buffer) => void;
  nextNode: (timeoutMs?: number) => Promise<WaNode>;
  nextPong: (timeoutMs?: number) => Promise<Buffer>;
  closeWs: (code?: number) => void;
  // High-level WhatsApp edge protocol helpers
  sendPairDevice: (refs: string[], iqId?: string) => string;
  waitPairDeviceAck: (iqId?: string, timeoutMs?: number) => Promise<WaNode>;
  sendPairSuccess: (opts: {
    jid: string;
    lid: string;
    idPub: Buffer;
    advSecret: Buffer;
    acctPriv: Buffer;
    keyIndex?: number;
    bizName?: string;
    platform?: string;
    isHosted?: boolean;
    tamperHmac?: boolean;
    tamperSig?: boolean;
    iqId?: string;
  }) => { iqId: string; innerDetails: Buffer; acctPub: Buffer; acctSig: Buffer };
  waitPairDeviceSign: (
    opts?: {
      verifyIdPub?: Buffer;
      verifyInnerDetails?: Buffer;
      verifyAcctPub?: Buffer;
      isHosted?: boolean;
    },
    timeoutMs?: number,
  ) => Promise<{ node: WaNode; deviceSignature: Buffer; keyIndex: string }>;
  sendPairError: (iqId: string, code?: number, text?: string) => void;
  sendStreamError: (code: number | string, children?: WaNode[]) => void;
  sendLoggedOut: (reason?: "device_removed" | "401") => void;
  sendInboundMessage: (opts: InboundMessageOpts) => void;
  sendInboundSignal1to1: (opts: {
    id: string;
    from: string;
    notify?: string;
    t?: number;
    type?: "text" | "media";
    session: MockSignalSession;
    protoBytes: Buffer;
    padLen?: number;
    /** RS #424: stanza `category` attribute (e.g. "peer" for phone -> companion HistorySync notifications). */
    category?: string;
    /** RS #465: extra stanza attributes (sender_pn, recipient, recipient_pn, addressing_mode ...). */
    extraAttrs?: Record<string, string>;
  }) => { encType: "pkmsg" | "msg"; wire: Buffer };
  sendInboundGroupWithSkdm: (opts: {
    id: string;
    groupJid: string;
    participant: string;
    notify?: string;
    t?: number;
    type?: "text" | "media";
    peerSession?: MockSignalSession;
    group: MockSenderKeyGroup;
    protoBytes: Buffer;
    includeSkdm?: boolean;
    padLen?: number;
    /** RS #465: extra stanza attributes (participant_pn ...). */
    extraAttrs?: Record<string, string>;
  }) => { skmWire: Buffer; skdmEncWire?: Buffer };
  sendAck: (msgId: string, to?: string, errorCode?: string) => void;
  sendReceipt: (
    msgId: string,
    from: string,
    type?: "delivery" | "read" | "played" | "server-error",
    participant?: string,
  ) => void;
  sendPingResult: (iqId: string) => void;
  sendMediaConnResult: (iqId: string, cdnHost: string, auth?: string) => void;
  sendPreKeyUploadResult: (iqId: string) => void;
  sendPreKeyFetchResult: (iqId: string, jids: string[]) => void;
  /** RS #469: usync device-list answer: one <user jid><devices><device-list><device id/>..</user> per requested user. */
  sendUsyncResult: (iqId: string, users: Array<{ jid: string; devices: number[] }>) => void;
  /** RS #469: w:g2 group metadata answer. */
  sendGroupResult: (iqId: string, groupJid: string, participants: string[], addressingMode?: string) => void;
}

/** RS #403: one `w:profile:picture` IQ received from the worker. */
export interface RecordedProfilePicRequest {
  iqId: string;
  to: string;
  iqType: string;
  pictureType: string;
  query: string;
  atMs: number;
}

/** RS #403: scripted answer to a profile-picture IQ. */
export type MockProfilePicReply =
  | { url: string }
  | { error: number }
  | "nopic"
  | "ignore";

export interface MockWaEdgeOptions {
  /** RS #403: answers every `w:profile:picture` IQ (requests are recorded in `profilePicRequests` either way). */
  profilePicture?: (req: RecordedProfilePicRequest) => MockProfilePicReply;
  tamperCert?: boolean;
  nowSec?: number;
  autoRespondPing?: boolean;
  autoRespondMediaConn?: boolean;
  autoRespondPreKey?: boolean;
  /** RS #469: answer usync / w:g2 IQs (default true). */
  autoRespondUsync?: boolean;
  autoAckOutbound?: boolean;
  autoDeliveryReceiptOutbound?: boolean;
  /**
   * RS #483: like the real edge, a PASSIVE companion gets nothing: no live stanza and no backlog until it sends
   * `<iq xmlns="passive" type="set"><active/></iq>` (answered with a bare result). With this option the edge then announces the backlog
   * (`<ib><offline_preview count=N/></ib>`), sends only `primer` stanzas (default 5), and releases every further `batchSize` (default 200)
   * stanzas only when it receives `<ib><offline_batch count=../></ib>` ("without those requests the backlog is silently dropped after the
   * primer"). After the last backlog stanza it sends `<ib><offline count=N/></ib>` and then the `live` stanzas. Each entry is a sender that
   * emits ONE stanza on the connection (add `extraAttrs: { offline: "<n>" }` to backlog stanzas, like the edge does).
   */
  offlineSync?: {
    backlog: Array<(conn: MockWaEdgeConn) => void>;
    live?: Array<(conn: MockWaEdgeConn) => void>;
    primer?: number;
    batchSize?: number;
  };
  /** RS #483: answer to the active IQ: "ok" (default) | "error" (406) | "ignore". */
  activeIqReply?: "ok" | "error" | "ignore";
  onConn?: (conn: MockWaEdgeConn) => Promise<void>;
}

type AppStateHandler = (req: { iqId: string; collection: string; version: number; returnSnapshot: string }) =>
  | { patches?: Buffer[]; hasMore?: boolean; version?: number; snapshot?: boolean; snapshotRef?: Buffer; error?: number; ignore?: boolean }
  | undefined;

export class MockWaEdgeServer {
  readonly tmpDir: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly host = "127.0.0.1";
  readonly port: number;
  readonly cdnPort: number;
  readonly noiseRootPriv: Buffer;
  readonly noiseRootPub: Buffer;
  readonly noiseRootPubHex: string;
  readonly nowSec: number;
  readonly errors: Error[] = [];
  readonly connections: MockWaEdgeConn[] = [];
  readonly outboundMessages: RecordedOutboundMessage[] = [];
  readonly cdnUploads: RecordedCdnUpload[] = [];
  readonly uploadedPreKeys: SignalPreKeyBundle[] = [];
  /** RS #469: number of one-time keys in each PreKey upload IQ (same order as uploadedPreKeys). */
  readonly preKeyUploadKeyCounts: number[] = [];
  readonly peerBundles = new Map<string, SignalPeerKeys>();
  readonly preKeyFetchRequests: Array<{ iqId: string; jids: string[] }> = [];
  /** RS #469: usync device lists per bare user jid (users not listed answer [0]; the own user answers [12] = the paired device only). */
  readonly usyncDevices = new Map<string, number[]>();
  /** RS #469: w:g2 participants per group jid (default: empty -> error). */
  readonly groupParticipants = new Map<string, string[]>();
  groupAddressingMode: string | undefined;
  /** RS #469: jids asked in every usync IQ. */
  readonly usyncRequests: Array<{ iqId: string; jids: string[]; devicesVersion?: string }> = [];
  /** RS #469: answer every prekey fetch with an IQ error (406) */
  failPreKeyFetch = false;
  /** RS #469: jids left out of prekey fetch answers (device absent from the <list>) */
  readonly skipBundleFor = new Set<string>();
  /** RS #724: decides per prekey fetch: an IQ error code, "ignore" (no answer) or undefined (the normal answer). */
  preKeyReply: ((jids: string[]) => number | "ignore" | undefined) | null = null;
  readonly groupRequests: Array<{ iqId: string; groupJid: string }> = [];
  /** RS #479 A1: every `<iq xmlns="w:sync:app:state" type="set"><sync><collection name version return_snapshot/>` the worker sent (in order). */
  readonly appStateRequests: Array<{ iqId: string; collection: string; version: number; returnSnapshot: string; atMs: number }> = [];
  /** RS #479 A1: how the edge answers a collection request. Default: no patches (empty `<collection/>`). `ignore` = no answer, `error` = type="error" iq.
   *  A2: `snapshot: true` adds a `<snapshot>` child whose content is `snapshotRef` (an ExternalBlobReference protobuf; default the unusable byte 0x00).
   *  After `holdAppState()`, requests wait until a handler is assigned. */
  get appStateHandler(): AppStateHandler {
    return this.appStateReply;
  }
  set appStateHandler(handler: AppStateHandler) {
    this.appStateReply = handler;
    const held = this.appStateHeld;
    this.appStateHeld = null;
    for (const answer of held ?? []) answer();
  }
  private appStateReply: AppStateHandler = () => undefined;
  private appStateHeld: Array<() => void> | null = null;
  /** RS #595: the worker asks each collection once per connection, on its own timer (warm-up after login), and an empty answer is final.
   *  A test that assigns `appStateHandler` after the login holds the requests until then, so a slow machine cannot lose them to the default answer. */
  holdAppState() {
    this.appStateHeld = [];
  }
  /** RS #465: groups the account is in, answered to `<iq xmlns="w:g2" to="g.us"><participating/></iq>` (jid, subject, optional participants). */
  readonly participatingGroups: Array<{ jid: string; subject: string; participants?: string[] }> = [];
  /** RS #480: parent groups of communities, answered in a `<communities><community/></communities>` sibling of `<groups>` (like whatsapp-rust expects). */
  readonly participatingCommunities: Array<{ jid: string; subject: string }> = [];
  /** RS #480: leave the `<groups>` container out of the answer (an account that is only in communities). */
  participatingOmitGroups = false;
  /** RS #465: every `participating` IQ received (which optional children the worker asked for). */
  readonly participatingRequests: Array<{ iqId: string; to: string; participants: boolean; description: boolean; atMs: number }> = [];
  /** RS #465: how the edge answers `participating`: "ok" (default) | "error" (406) | "ignore" (no answer) | "drop" (close the socket, like an oversize frame). */
  participatingReply: "ok" | "error" | "ignore" | "drop" = "ok";
  /** RS #465: send the `participating` answer zlib-compressed (flag 0x02, like the edge does for big IQ results). */
  participatingCompress = false;
  /** RS #481: wait this long before answering `participating` (lets a test slip an unrelated frame in between). */
  participatingDelayMs = 0;
  /** RS #481: send an unrelated junk frame of this many bytes right after the `participating` request, before the (delayed) answer. */
  participatingPreJunkBytes = 0;
  /** RS #481: cut the answer over several WS messages / fragments. */
  participatingSplit: { mode: "msg" | "frag"; chunk: number; gapMs?: number } | null = null;
  /** RS #465: add the per-group fields whatsapp-rust 0.7.0 returns (s_o, addressing_mode, member_add_mode, membership_approval_mode/group_join, member_link_mode, description body). */
  participatingRich = false;
  /** RS #465: size of every `participating` answer put on the wire (Noise payload bytes after compression, before the 3-byte frame length). */
  readonly participatingSent: Array<{ groups: number; wireBytes: number; rawBytes: number; compressed: boolean }> = [];
  readonly profilePicRequests: RecordedProfilePicRequest[] = [];
  /** RS #483: every `<iq xmlns="passive">` received (child tag `active` / `passive`) and when. */
  readonly passiveIqs: Array<{ iqId: string; child: string; atMs: number; connIndex: number }> = [];
  /** RS #483: every `<ib>` received from the worker (unified_session, offline_batch ...). */
  readonly ibReceived: Array<{ child: string; attrs: Record<string, string>; atMs: number; connIndex: number; offlineSentBefore?: number }> = [];
  /** RS #483: stanzas released so far per connection index (backlog sent). */
  readonly offlineSent = new Map<number, number>();
  private readonly server: tls.Server;
  private readonly cdnServer: ReturnType<typeof Bun.serve>;
  private readonly connDone: Promise<void>[] = [];
  private readonly connWaiters: Array<{ fn: (c: MockWaEdgeConn) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private readonly outboundWaiters: Array<{ fn: (m: RecordedOutboundMessage) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private closed = false;

  private constructor(
    tmpDir: string,
    certPath: string,
    keyPath: string,
    server: tls.Server,
    port: number,
    cdnServer: ReturnType<typeof Bun.serve>,
    noiseRootPriv: Buffer,
    nowSec: number,
  ) {
    this.tmpDir = tmpDir;
    this.certPath = certPath;
    this.keyPath = keyPath;
    this.server = server;
    this.port = port;
    this.cdnServer = cdnServer;
    this.cdnPort = cdnServer.port!;
    this.noiseRootPriv = noiseRootPriv;
    this.noiseRootPub = x25519Pub(noiseRootPriv);
    this.noiseRootPubHex = this.noiseRootPub.toString("hex");
    this.nowSec = nowSec;
  }

  get wsUrl(): string {
    return `wss://${this.host}:${this.port}/ws/chat`;
  }

  get cdnBaseUrl(): string {
    return `http://${this.host}:${this.cdnPort}`;
  }

  workerEnv(extra: Record<string, string> = {}): Record<string, string> {
    return {
      // Toro wa_domain_ops.wl loopback env contract (RUSTSALE_WA_WS_*)
      RUSTSALE_WA_WS_HOST: this.host,
      RUSTSALE_WA_WS_PORT: String(this.port),
      RUSTSALE_WA_WS_CA: this.certPath,
      RUSTSALE_WA_WS_ROOT_KEY: this.noiseRootPubHex,
      RUSTSALE_WA_WS_INSECURE_LOOPBACK: "1",
      RUSTSALE_WA_QR_TTL_MS: "1000",
      // Dual-compatible edge env contract (RUSTSALE_WA_EDGE_* + SSL_CERT_FILE + CDN)
      RUSTSALE_WA_EDGE_HOST: this.host,
      RUSTSALE_WA_EDGE_PORT: String(this.port),
      RUSTSALE_WA_EDGE_URL: this.wsUrl,
      RUSTSALE_WA_CA_CERT: this.certPath,
      SSL_CERT_FILE: this.certPath,
      RUSTSALE_WA_NOISE_ROOT_PUB: this.noiseRootPubHex,
      RUSTSALE_WA_CDN_BASE_URL: this.cdnBaseUrl,
      ...extra,
    };
  }

  getOrCreatePeerKeys(jid: string): SignalPeerKeys {
    const clean = jid.trim();
    let existing = this.peerBundles.get(clean);
    if (!existing) {
      existing = generateSignalPeerKeys(clean);
      this.peerBundles.set(clean, existing);
    }
    return existing;
  }

  /** Returns the latest Signal PreKeyBundle captured from client Registration or encrypt IQ upload. */
  latestClientPreKeyBundle(): SignalPreKeyBundle | undefined {
    return this.uploadedPreKeys[this.uploadedPreKeys.length - 1];
  }

  waitForConnection(index = 0, timeoutMs = 10000): Promise<MockWaEdgeConn> {
    if (this.connections[index]) return Promise.resolve(this.connections[index]!);
    return new Promise((resolve, reject) => {
      const entry = {
        timer: setTimeout(() => {
          const i = this.connWaiters.indexOf(entry);
          if (i >= 0) this.connWaiters.splice(i, 1);
          reject(new Error(`Timeout waiting for mock WA edge connection #${index}`));
        }, timeoutMs),
        fn: (conn: MockWaEdgeConn) => {
          if (conn.index === index) {
            clearTimeout(entry.timer);
            resolve(conn);
          } else {
            this.connWaiters.push(entry);
          }
        },
      };
      this.connWaiters.push(entry);
    });
  }

  waitForOutboundMessage(minCount = 1, timeoutMs = 10000): Promise<RecordedOutboundMessage> {
    if (this.outboundMessages.length >= minCount) {
      return Promise.resolve(this.outboundMessages[minCount - 1]!);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        timer: setTimeout(() => {
          const i = this.outboundWaiters.indexOf(entry);
          if (i >= 0) this.outboundWaiters.splice(i, 1);
          reject(
            new Error(
              `Timeout waiting for outbound message #${minCount} (have ${this.outboundMessages.length})`,
            ),
          );
        }, timeoutMs),
        fn: () => {
          if (this.outboundMessages.length >= minCount) {
            clearTimeout(entry.timer);
            resolve(this.outboundMessages[minCount - 1]!);
          } else {
            this.outboundWaiters.push(entry);
          }
        },
      };
      this.outboundWaiters.push(entry);
    });
  }

  async waitHandlers(): Promise<void> {
    await Promise.all(this.connDone);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    while (this.connWaiters.length) {
      clearTimeout(this.connWaiters.shift()!.timer);
    }
    while (this.outboundWaiters.length) {
      clearTimeout(this.outboundWaiters.shift()!.timer);
    }
    for (const c of this.connections) {
      try {
        c.socket.destroy();
      } catch {}
    }
    await new Promise<void>((res) => this.server.close(() => res()));
    try {
      this.cdnServer.stop(true);
    } catch {}
    if (this.tmpDir && fs.existsSync(this.tmpDir)) {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    }
  }

  static async start(opts: MockWaEdgeOptions = {}): Promise<MockWaEdgeServer> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv4-mock-wa-edge-"));
    const certPath = path.join(tmpDir, "edge.crt");
    const keyPath = path.join(tmpDir, "edge.key");
    const oc = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,DNS:127.0.0.1,IP:127.0.0.1",
      ],
      { encoding: "utf8" },
    );
    if (oc.status !== 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`openssl self-signed cert failed: ${oc.stderr}`);
    }

    const noiseRootPriv = crypto.randomBytes(32);
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    const cdnStore = new Map<string, Buffer>();
    let instanceRef: MockWaEdgeServer | null = null;

    const cdnServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (req.method === "POST" || req.method === "PUT") {
          const bytes = Buffer.from(await req.arrayBuffer());
          const id = crypto.randomBytes(8).toString("hex");
          const directPath = `/mms/mock/${id}`;
          const url = `http://127.0.0.1:${cdnServer.port}${directPath}`;
          cdnStore.set(directPath, bytes);
          instanceRef?.cdnUploads.push({
            path: u.pathname,
            method: req.method,
            bytes,
            directPath,
            url,
          });
          return Response.json({ url, direct_path: directPath });
        }
        const hit = cdnStore.get(u.pathname);
        if (hit) {
          return new Response(hit, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    let connCounter = 0;
    const server = tls.createServer(
      { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
      (socket) => {
        socket.on("error", () => {});
        let rx = Buffer.alloc(0);
        let upgraded = false;
        let upgradeReq = "";
        let noisePhase = 0; // 0=ClientHello, 1=ClientFinish, 2=Transport
        let h = Buffer.from(NOISE_PATTERN);
        let salt = Buffer.from(h);
        let key = Buffer.from(h);
        let ctr = 0;
        const srvEphPriv = crypto.randomBytes(32);
        const srvEphPub = x25519Pub(srvEphPriv);
        const srvStaticPriv = crypto.randomBytes(32);
        const srvStaticPub = x25519Pub(srvStaticPriv);
        let cliEphPub = Buffer.alloc(0);
        let txReadKey = Buffer.alloc(0);
        let txWriteKey = Buffer.alloc(0);
        let txReadCtr = 0;
        let txWriteCtr = 0;
        let nfRx = Buffer.alloc(0);

        const auth = (d: Buffer) => {
          h = sha256(h, d);
        };
        const mixKey = (ikm: Buffer) => {
          [salt, key] = hkdf64(ikm, salt);
          ctr = 0;
        };
        const encHash = (pt: Buffer) => {
          const ct = aesGcmEnc(key, ctr++, h, pt);
          auth(ct);
          return ct;
        };
        const decHash = (ct: Buffer) => {
          const pt = aesGcmDec(key, ctr++, h, ct);
          auth(ct);
          return pt;
        };

        const nodeQueue: WaNode[] = [];
        const nodeWaiters: Array<{ resolve: (n: WaNode) => void; timer: ReturnType<typeof setTimeout> }> = [];
        const pongQueue: Buffer[] = [];
        const pongWaiters: Array<{ resolve: (b: Buffer) => void; timer: ReturnType<typeof setTimeout> }> = [];
        let activeConn: MockWaEdgeConn | null = null;

        socket.on("close", () => {
          while (nodeWaiters.length) clearTimeout(nodeWaiters.shift()!.timer);
          while (pongWaiters.length) clearTimeout(pongWaiters.shift()!.timer);
        });

        const offl = { activeSeen: false, sent: 0, ended: false };
        const offlineFlush = (upTo: number) => {
          const sc = opts.offlineSync;
          if (!sc || !activeConn) return;
          while (offl.sent < sc.backlog.length && offl.sent < upTo) {
            sc.backlog[offl.sent]!(activeConn);
            offl.sent += 1;
          }
          instanceRef?.offlineSent.set(activeConn.index, offl.sent);
          if (offl.sent >= sc.backlog.length && !offl.ended) {
            offl.ended = true;
            activeConn.sendNode({ tag: "ib", attrs: {}, content: [{ tag: "offline", attrs: { count: String(sc.backlog.length) } }] });
            for (const live of sc.live ?? []) live(activeConn);
          }
        };

        const pushNode = (n: WaNode) => {
          if (n.tag === "ib" && instanceRef) {
            const kid = Array.isArray(n.content) ? n.content[0] : undefined;
            // offlineSentBefore: backlog stanzas this edge had already released when the request arrived (before it releases the next batch).
            // It is the edge's own count, so tests can bound the worker's `proc` log field by it without depending on the worker's speed.
            instanceRef.ibReceived.push({
              child: kid?.tag ?? "",
              attrs: { ...(kid?.attrs ?? {}) },
              atMs: Date.now(),
              connIndex: activeConn?.index ?? -1,
              offlineSentBefore: kid?.tag === "offline_batch" ? offl.sent : undefined,
            });
            if (kid?.tag === "offline_batch" && offl.activeSeen && opts.offlineSync) {
              const want = Math.max(1, Number(kid.attrs.count ?? "0") || 0);
              offlineFlush(offl.sent + Math.min(want, opts.offlineSync.batchSize ?? 200));
            }
            return;
          }
          if (n.tag === "iq" && n.attrs.xmlns === "passive" && n.attrs.type === "set" && activeConn && instanceRef) {
            const kid = Array.isArray(n.content) ? n.content[0] : undefined;
            instanceRef.passiveIqs.push({ iqId: n.attrs.id ?? "", child: kid?.tag ?? "", atMs: Date.now(), connIndex: activeConn.index });
            const mode = opts.activeIqReply ?? "ok";
            if (mode === "ignore") return;
            if (mode === "error") {
              activeConn.sendNode({
                tag: "iq",
                attrs: { id: n.attrs.id ?? "", from: "s.whatsapp.net", type: "error" },
                content: [{ tag: "error", attrs: { code: "406", text: "not-acceptable" } }],
              });
              return;
            }
            activeConn.sendNode({ tag: "iq", attrs: { id: n.attrs.id ?? "", from: "s.whatsapp.net", type: "result" } });
            if (kid?.tag === "active" && !offl.activeSeen) {
              offl.activeSeen = true;
              const sc = opts.offlineSync;
              if (sc) {
                if (sc.backlog.length > 0) {
                  activeConn.sendNode({
                    tag: "ib",
                    attrs: {},
                    content: [{ tag: "offline_preview", attrs: { count: String(sc.backlog.length), message: String(sc.backlog.length), notification: "0", receipt: "0", call: "0", appdata: "0" } }],
                  });
                }
                offlineFlush(sc.primer ?? 5);
              }
            }
            return;
          }
          // Optional automatic handling for keepalive ping / media_conn / outbound ack+receipt
          if (
            opts.autoRespondPing &&
            n.tag === "iq" &&
            n.attrs.type === "get" &&
            n.attrs.xmlns === "w:p" &&
            activeConn
          ) {
            activeConn.sendPingResult(n.attrs.id ?? "ping");
            return;
          }
          if (
            opts.autoRespondMediaConn &&
            n.tag === "iq" &&
            n.attrs.xmlns === "w:m" &&
            activeConn
          ) {
            activeConn.sendMediaConnResult(
              n.attrs.id ?? "mc",
              `127.0.0.1:${cdnServer.port}`,
            );
            return;
          }
          if (n.tag === "iq" && n.attrs.xmlns === "w:profile:picture" && instanceRef) {
            const kids = Array.isArray(n.content) ? n.content : [];
            const pic = kids.find((c) => c.tag === "picture");
            const req: RecordedProfilePicRequest = {
              iqId: n.attrs.id ?? "",
              to: n.attrs.to ?? "",
              iqType: n.attrs.type ?? "",
              pictureType: pic?.attrs.type ?? "",
              query: pic?.attrs.query ?? "",
              atMs: Date.now(),
            };
            instanceRef.profilePicRequests.push(req);
            const reply = opts.profilePicture ? opts.profilePicture(req) : "ignore";
            if (activeConn && reply !== "ignore") {
              const base = { id: req.iqId, from: "s.whatsapp.net" };
              if (reply === "nopic") {
                activeConn.sendNode({ tag: "iq", attrs: { ...base, type: "result" } });
              } else if ("error" in reply) {
                activeConn.sendNode({
                  tag: "iq",
                  attrs: { ...base, type: "error" },
                  content: [
                    {
                      tag: "error",
                      attrs: {
                        code: String(reply.error),
                        text: reply.error === 404 ? "item-not-found" : "not-authorized",
                      },
                    },
                  ],
                });
              } else {
                activeConn.sendNode({
                  tag: "iq",
                  attrs: { ...base, type: "result" },
                  content: [
                    { tag: "picture", attrs: { url: reply.url, id: "1700000000", type: "preview" } },
                  ],
                });
              }
            }
            return;
          }
          if (n.tag === "iq" && n.attrs.xmlns === "usync" && n.attrs.type === "get" && activeConn && instanceRef) {
            const us = Array.isArray(n.content) ? n.content.find((c) => c.tag === "usync") : undefined;
            const q = Array.isArray(us?.content) ? us.content.find((c) => c.tag === "list") : undefined;
            const users = Array.isArray(q?.content) ? q.content.filter((c) => c.tag === "user" && c.attrs.jid) : [];
            const jids = users.map((u) => u.attrs.jid!);
            const qn = Array.isArray(us?.content) ? us.content.find((c) => c.tag === "query") : undefined;
            const dn = Array.isArray(qn?.content) ? qn.content.find((c) => c.tag === "devices") : undefined;
            instanceRef.usyncRequests.push({ iqId: n.attrs.id ?? "us", jids, devicesVersion: dn?.attrs.version });
            if (dn?.attrs.version !== "2") {
              // like the real server, a malformed device query is refused
              activeConn.sendNode({ tag: "iq", attrs: { id: n.attrs.id ?? "us", type: "error", from: "s.whatsapp.net" }, content: [{ tag: "error", attrs: { code: "400", text: "bad-request" } }] });
              return;
            }
            if (opts.autoRespondUsync !== false) {
              activeConn.sendUsyncResult(
                n.attrs.id ?? "us",
                jids.map((jid) => {
                  const bare = jid.replace(/:\d+@/, "@");
                  const own = bare.split("@")[0] === "84901234577" || bare.split("@")[0] === "9988776644";
                  return { jid, devices: instanceRef!.usyncDevices.get(bare) ?? (own ? [12] : [0]) };
                }),
              );
            }
            return;
          }
          if (n.tag === "iq" && n.attrs.xmlns === "w:sync:app:state" && n.attrs.type === "set" && activeConn && instanceRef) {
            const sy = Array.isArray(n.content) ? n.content.find((x) => x.tag === "sync") : undefined;
            const co = sy && Array.isArray(sy.content) ? sy.content.find((x) => x.tag === "collection") : undefined;
            if (co) {
              const iqId = n.attrs.id ?? "as";
              const req = { iqId, collection: co.attrs.name ?? "", version: Number(co.attrs.version ?? "0"), returnSnapshot: co.attrs.return_snapshot ?? "" };
              instanceRef.appStateRequests.push({ ...req, atMs: Date.now() });
              const edge = instanceRef;
              const conn = activeConn;
              const answer = () => {
                const rep = edge.appStateHandler(req);
                if (rep?.ignore) return;
                if (rep?.error) {
                  conn.sendNode({ tag: "iq", attrs: { id: iqId, from: "s.whatsapp.net", type: "error" }, content: [{ tag: "error", attrs: { code: String(rep.error), text: "err" } }] });
                  return;
                }
                const cattrs: Record<string, string> = { name: req.collection, version: String(rep?.version ?? req.version) };
                if (rep?.hasMore) cattrs.has_more_patches = "true";
                const kids: WaNode[] = [];
                if (rep?.snapshot || rep?.snapshotRef) kids.push({ tag: "snapshot", attrs: {}, content: rep.snapshotRef ?? Buffer.from("00", "hex") });
                if (rep?.patches && rep.patches.length > 0) kids.push({ tag: "patches", attrs: {}, content: rep.patches.map((b) => ({ tag: "patch", attrs: {}, content: b })) });
                conn.sendNode({
                  tag: "iq",
                  attrs: { id: iqId, from: "s.whatsapp.net", type: "result" },
                  content: [{ tag: "sync", attrs: {}, content: [{ tag: "collection", attrs: cattrs, content: kids.length > 0 ? kids : undefined }] }],
                });
              };
              if (edge.appStateHeld) edge.appStateHeld.push(answer);
              else answer();
              return;
            }
          }
          if (n.tag === "iq" && n.attrs.xmlns === "w:g2" && n.attrs.type === "get" && activeConn && instanceRef) {
            const pk = Array.isArray(n.content) ? n.content.find((x) => x.tag === "participating") : undefined;
            if (pk) {
              const pkids = Array.isArray(pk.content) ? pk.content : [];
              const iqId = n.attrs.id ?? "gp";
              instanceRef.participatingRequests.push({
                iqId,
                to: n.attrs.to ?? "",
                participants: pkids.some((x) => x.tag === "participants"),
                description: pkids.some((x) => x.tag === "description"),
                atMs: Date.now(),
              });
              const mode = instanceRef.participatingReply;
              if (instanceRef.participatingPreJunkBytes > 0) activeConn.sendJunk(instanceRef.participatingPreJunkBytes);
              if (mode === "error") {
                activeConn.sendNode({
                  tag: "iq",
                  attrs: { id: iqId, from: "g.us", type: "error" },
                  content: [{ tag: "error", attrs: { code: "406", text: "not-acceptable" } }],
                });
              } else if (mode === "drop") {
                activeConn.sendStreamError(503);
              } else if (mode === "ok") {
                const wantParts = pkids.some((x) => x.tag === "participants");
                const rich = instanceRef.participatingRich;
                const resNode: WaNode = {
                  tag: "iq",
                  attrs: { id: iqId, from: "g.us", type: "result" },
                  content: [
                    ...(instanceRef.participatingOmitGroups ? [] : [{
                      tag: "groups",
                      attrs: {},
                      content: instanceRef.participatingGroups.map((g, gi) => {
                        const kids: WaNode[] = [];
                        if (wantParts) for (const pj of g.participants ?? []) kids.push({ tag: "participant", attrs: { jid: pj } });
                        if (rich) {
                          kids.push({ tag: "membership_approval_mode", attrs: {}, content: [{ tag: "group_join", attrs: { state: "off" } }] });
                          kids.push({ tag: "member_add_mode", attrs: {}, content: "all_member_add" });
                          kids.push({ tag: "member_link_mode", attrs: {}, content: "admin_link" });
                          kids.push({
                            tag: "description",
                            attrs: { id: `D${gi}A1B2C3D4E5F60718`, participant: "84901234577@s.whatsapp.net", t: "1700000001" },
                            content: [{ tag: "body", attrs: {}, content: `Mo ta nhom ${gi}: ban hang si le, chot don trong ngay, khong spam, khong quang cao ngoai le, lien he quan tri vien khi can ho tro. Moi thanh vien tu gioi thieu truoc khi dang bai, tuan thu noi quy cua nhom.` }],
                          });
                        }
                        return {
                          tag: "group",
                          attrs: rich
                            ? {
                                id: g.jid.replace(/@g\.us$/, ""),
                                subject: g.subject,
                                s_o: "84901234577@s.whatsapp.net",
                                s_t: "1700000000",
                                creation: "1700000000",
                                creator: "84901234577@s.whatsapp.net",
                                addressing_mode: "pn",
                                size: "256",
                              }
                            : { id: g.jid.replace(/@g\.us$/, ""), subject: g.subject, s_t: "1700000000", creation: "1700000000", creator: "84901234577@s.whatsapp.net" },
                          content: kids.length > 0 ? kids : undefined,
                        };
                      }),
                    } as WaNode]),
                    ...(instanceRef.participatingCommunities.length > 0
                      ? [{
                          tag: "communities",
                          attrs: {},
                          content: instanceRef.participatingCommunities.map((c) => ({
                            tag: "community",
                            attrs: { id: c.jid.replace(/@g\.us$/, ""), subject: c.subject, s_t: "1700000000", creation: "1700000000", creator: "84901234577@s.whatsapp.net" },
                            content: [{ tag: "parent", attrs: { default_membership_approval_mode: "request_required" } }],
                          })),
                        } as WaNode]
                      : []),
                  ],
                };
                const rawLen = wbEncodePacket(resNode, false).length - 1;
                const wireLen = wbEncodePacket(resNode, instanceRef.participatingCompress).length + 16;
                instanceRef.participatingSent.push({ groups: instanceRef.participatingGroups.length, wireBytes: wireLen, rawBytes: rawLen, compressed: instanceRef.participatingCompress });
                const conn0 = activeConn;
                const inst = instanceRef;
                const deliver = () => {
                  if (inst.participatingSplit) void conn0.sendNodeSplit(resNode, inst.participatingSplit);
                  else conn0.sendNode(resNode, inst.participatingCompress);
                };
                if (inst.participatingDelayMs > 0) setTimeout(deliver, inst.participatingDelayMs);
                else deliver();
              }
              return;
            }
            const gj = n.attrs.to ?? "";
            instanceRef.groupRequests.push({ iqId: n.attrs.id ?? "gm", groupJid: gj });
            if (opts.autoRespondUsync !== false) {
              activeConn.sendGroupResult(n.attrs.id ?? "gm", gj, instanceRef.groupParticipants.get(gj) ?? [], instanceRef.groupAddressingMode);
            }
            return;
          }
          if (n.tag === "iq" && n.attrs.xmlns === "encrypt" && activeConn && instanceRef) {
            const kids = Array.isArray(n.content) ? n.content : [];
            if (n.attrs.type === "set") {
              // PreKey upload IQ (<registration>, <identity>, <skey>, <list><key>...)
              const regNode = kids.find((c) => c.tag === "registration");
              const idNode = kids.find((c) => c.tag === "identity");
              const skeyNode = kids.find((c) => c.tag === "skey");
              const listNode = kids.find((c) => c.tag === "list");
              if (Buffer.isBuffer(idNode?.content) && Array.isArray(skeyNode?.content)) {
                const sKids = skeyNode.content;
                const sIdBuf = sKids.find((c) => c.tag === "id")?.content;
                const sValBuf = sKids.find((c) => c.tag === "value")?.content;
                const sSigBuf = sKids.find((c) => c.tag === "signature")?.content;
                let opkId: number | undefined;
                let opkPub: Buffer | undefined;
                if (Array.isArray(listNode?.content)) {
                  const firstKey = listNode.content.find((c) => c.tag === "key");
                  if (Array.isArray(firstKey?.content)) {
                    const kId = firstKey.content.find((c) => c.tag === "id")?.content;
                    const kVal = firstKey.content.find((c) => c.tag === "value")?.content;
                    if (Buffer.isBuffer(kId) && Buffer.isBuffer(kVal)) {
                      opkId = kId.length >= 3 ? (kId[0]! << 16) | (kId[1]! << 8) | kId[2]! : kId[0]!;
                      opkPub = Buffer.from(kVal);
                    }
                  }
                }
                if (Array.isArray(listNode?.content)) instanceRef.preKeyUploadKeyCounts.push(listNode.content.filter((c) => c.tag === "key").length);
                if (Buffer.isBuffer(sIdBuf) && Buffer.isBuffer(sValBuf) && Buffer.isBuffer(sSigBuf)) {
                  const regId =
                    Buffer.isBuffer(regNode?.content) && regNode.content.length === 4
                      ? regNode.content.readUInt32BE(0)
                      : 1;
                  const spkId =
                    sIdBuf.length >= 3
                      ? (sIdBuf[0]! << 16) | (sIdBuf[1]! << 8) | sIdBuf[2]!
                      : sIdBuf[0]!;
                  instanceRef.uploadedPreKeys.push({
                    registrationId: regId,
                    identityPub: Buffer.from(idNode.content),
                    signedPreKeyId: spkId,
                    signedPreKeyPub: Buffer.from(sValBuf),
                    signedPreKeySig: Buffer.from(sSigBuf),
                    oneTimePreKeyId: opkId,
                    oneTimePreKeyPub: opkPub,
                  });
                }
              }
              if (opts.autoRespondPreKey !== false) {
                activeConn.sendPreKeyUploadResult(n.attrs.id ?? "pk-up");
                return;
              }
            } else if (n.attrs.type === "get") {
              // PreKey fetch IQ (<key><user jid="..."/></key>)
              const keyNode = kids.find((c) => c.tag === "key");
              const users = Array.isArray(keyNode?.content)
                ? keyNode.content.filter((c) => c.tag === "user" && c.attrs.jid)
                : [];
              const jids = users.map((u) => u.attrs.jid!);
              instanceRef.preKeyFetchRequests.push({ iqId: n.attrs.id ?? "pk-get", jids });
              const rule = instanceRef.preKeyReply?.(jids);
              if (rule === "ignore") return;
              if (typeof rule === "number") {
                activeConn.sendNode({ tag: "iq", attrs: { id: n.attrs.id ?? "pk-get", type: "error", from: "s.whatsapp.net" }, content: [{ tag: "error", attrs: { code: String(rule), text: "bad-request" } }] });
                return;
              }
              if (instanceRef.failPreKeyFetch) {
                activeConn.sendNode({ tag: "iq", attrs: { id: n.attrs.id ?? "pk-get", type: "error", from: "s.whatsapp.net" }, content: [{ tag: "error", attrs: { code: "406", text: "not-acceptable" } }] });
                return;
              }
              if (opts.autoRespondPreKey !== false) {
                activeConn.sendPreKeyFetchResult(n.attrs.id ?? "pk-get", jids.filter((j) => !instanceRef!.skipBundleFor.has(j)));
                return;
              }
            }
          }
          if (n.tag === "message" && instanceRef) {
            const rec: RecordedOutboundMessage = { node: n, receivedAtMs: Date.now() };
            instanceRef.outboundMessages.push(rec);
            const ow = instanceRef.outboundWaiters.shift();
            if (ow) ow.fn(rec);
            if (opts.autoAckOutbound && activeConn && n.attrs.id) {
              activeConn.sendAck(n.attrs.id, n.attrs.to ?? "s.whatsapp.net");
              if (opts.autoDeliveryReceiptOutbound && n.attrs.to) {
                activeConn.sendReceipt(n.attrs.id, n.attrs.to, "delivery");
              }
            }
          }
          const w = nodeWaiters.shift();
          if (w) {
            clearTimeout(w.timer);
            w.resolve(n);
          } else nodeQueue.push(n);
        };

        const pushPong = (b: Buffer) => {
          const w = pongWaiters.shift();
          if (w) {
            clearTimeout(w.timer);
            w.resolve(b);
          } else pongQueue.push(b);
        };

        const sendFramed = (payload: Buffer) => {
          socket.write(wsEncodeFrame(2, noiseFrame(payload), false));
        };

        const handleBin = (bin: Buffer) => {
          nfRx = Buffer.concat([nfRx, bin]);
          while (true) {
            if (noisePhase === 0) {
              if (nfRx.length < 7) return;
              const pro = nfRx.subarray(0, 4);
              if (!pro.equals(WA_PROLOGUE)) {
                throw new Error(`bad WA prologue: ${pro.toString("hex")}`);
              }
              const fl = (nfRx[4]! << 16) | (nfRx[5]! << 8) | nfRx[6]!;
              if (nfRx.length < 7 + fl) return;
              const hsBytes = nfRx.subarray(7, 7 + fl);
              nfRx = nfRx.subarray(7 + fl);

              const hs = pbMap(hsBytes);
              const ch = pbMap(hs.get(2)!.bytes!);
              cliEphPub = ch.get(1)!.bytes!;
              auth(pro);
              auth(cliEphPub);
              auth(srvEphPub);
              mixKey(x25519Dh(srvEphPriv, cliEphPub));
              const encStatic = encHash(srvStaticPub);
              mixKey(x25519Dh(srvStaticPriv, cliEphPub));
              const certChain = buildNoiseCertChain(noiseRootPriv, srvStaticPub, nowSec);
              if (opts.tamperCert) certChain[certChain.length - 1]! ^= 0xff;
              const encCert = encHash(certChain);
              const shMsg = pbBytes(
                3,
                Buffer.concat([pbBytes(1, srvEphPub), pbBytes(2, encStatic), pbBytes(3, encCert)]),
              );
              sendFramed(shMsg);
              noisePhase = 1;
              continue;
            }
            if (nfRx.length < 3) return;
            const fl = (nfRx[0]! << 16) | (nfRx[1]! << 8) | nfRx[2]!;
            if (nfRx.length < 3 + fl) return;
            const frame = nfRx.subarray(3, 3 + fl);
            nfRx = nfRx.subarray(3 + fl);

            if (noisePhase === 1) {
              const hs = pbMap(frame);
              const cf = pbMap(hs.get(4)!.bytes!);
              const cliStaticPub = decHash(cf.get(1)!.bytes!);
              mixKey(x25519Dh(srvEphPriv, cliStaticPub));
              const clientPayload = decHash(cf.get(2)!.bytes!);
              const [cliWrite, cliRead] = hkdf64(Buffer.alloc(0), salt);
              txReadKey = cliWrite;
              txWriteKey = cliRead;
              noisePhase = 2;
              // Assign connection index ONLY after WS upgrade + full Noise_XX handshake succeed,
              // avoiding TLS 1.3 rejected-probe drift (e.g. Bun 1.3.11 CI).
              const idx = connCounter++;

              const cpFields = pbMap(clientPayload);
              const isRegistration = cpFields.has(19);
              // Capture initial identity + signed prekey from Registration ClientPayload (DevicePairingData)
              if (isRegistration && instanceRef) {
                try {
                  const rd = pbMap(cpFields.get(19)!.bytes!);
                  const regBuf = rd.get(1)?.bytes;
                  const idPub = rd.get(3)?.bytes;
                  const skeyIdBuf = rd.get(4)?.bytes;
                  const skeyPub = rd.get(5)?.bytes;
                  const skeySig = rd.get(6)?.bytes;
                  if (idPub?.length === 32 && skeyPub?.length === 32 && skeySig?.length === 64) {
                    const regId = regBuf?.length === 4 ? regBuf.readUInt32BE(0) : 1;
                    const spkId =
                      skeyIdBuf && skeyIdBuf.length >= 3
                        ? (skeyIdBuf[0]! << 16) | (skeyIdBuf[1]! << 8) | skeyIdBuf[2]!
                        : 1;
                    instanceRef.uploadedPreKeys.push({
                      registrationId: regId,
                      identityPub: Buffer.from(idPub),
                      signedPreKeyId: spkId,
                      signedPreKeyPub: Buffer.from(skeyPub),
                      signedPreKeySig: Buffer.from(skeySig),
                    });
                  }
                } catch {}
              }

              const sendNode = (node: WaNode, compress = false) => {
                const wire = wbEncodePacket(node, compress);
                const ct = aesGcmEnc(txWriteKey, txWriteCtr++, Buffer.alloc(0), wire);
                sendFramed(ct);
              };

              const nextNode = (timeoutMs = 10000): Promise<WaNode> => {
                if (nodeQueue.length > 0) return Promise.resolve(nodeQueue.shift()!);
                return new Promise((resolve, reject) => {
                  const entry = {
                    resolve,
                    timer: setTimeout(() => {
                      const i = nodeWaiters.indexOf(entry);
                      if (i >= 0) nodeWaiters.splice(i, 1);
                      reject(new Error(`MockWaEdgeConn#${idx}: timeout waiting for client node`));
                    }, timeoutMs),
                  };
                  nodeWaiters.push(entry);
                });
              };

              const nextPong = (timeoutMs = 5000): Promise<Buffer> => {
                if (pongQueue.length > 0) return Promise.resolve(pongQueue.shift()!);
                return new Promise((resolve, reject) => {
                  const entry = {
                    resolve,
                    timer: setTimeout(() => {
                      const i = pongWaiters.indexOf(entry);
                      if (i >= 0) pongWaiters.splice(i, 1);
                      reject(new Error(`MockWaEdgeConn#${idx}: timeout waiting for WS pong`));
                    }, timeoutMs),
                  };
                  pongWaiters.push(entry);
                });
              };

              const conn: MockWaEdgeConn = {
                index: idx,
                socket,
                upgradeReq,
                clientPayload,
                clientStaticPub: cliStaticPub,
                isRegistration,
                sendNode,
                sendNodesCoalesced: (nodes) => {
                  const frames: Buffer[] = [];
                  for (const node of nodes) {
                    const wire = wbEncodePacket(node, false);
                    const ct = aesGcmEnc(txWriteKey, txWriteCtr++, Buffer.alloc(0), wire);
                    frames.push(noiseFrame(ct));
                  }
                  socket.write(wsEncodeFrame(2, Buffer.concat(frames), false));
                },
                sendNodeSplit: async (node, o) => {
                  const wire = wbEncodePacket(node, false);
                  const ct = aesGcmEnc(txWriteKey, txWriteCtr++, Buffer.alloc(0), wire);
                  const all = noiseFrame(ct);
                  const total = Math.ceil(all.length / o.chunk);
                  for (let i = 0; i < total; i++) {
                    const part = all.subarray(i * o.chunk, Math.min(all.length, (i + 1) * o.chunk));
                    if (o.mode === "msg") {
                      socket.write(wsEncodeFrame(2, part, false));
                    } else {
                      const op = i === 0 ? 2 : 0;
                      const fin = i === total - 1;
                      const fr = wsEncodeFrame(op, part, false);
                      if (!fin) fr[0] = fr[0]! & 0x7f; // clear FIN
                      socket.write(fr);
                    }
                    if (o.gapMs) await new Promise((r) => setTimeout(r, o.gapMs));
                  }
                },
                sendJunk: (bytes) => {
                  sendNode({ tag: "ib", attrs: {}, content: [{ tag: "junk", attrs: {}, content: crypto.randomBytes(bytes) }] });
                },
                sendWsPing: (data) => {
                  socket.write(wsEncodeFrame(9, data, false));
                },
                nextNode,
                nextPong,
                closeWs: (code = 1000) => {
                  const b = Buffer.alloc(2);
                  b.writeUInt16BE(code);
                  socket.write(wsEncodeFrame(8, b, false));
                  socket.end();
                },
                sendPairDevice: (refs, iqId = `pair-dev-${idx + 1}`) => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "set", from: "s.whatsapp.net" },
                    content: [
                      {
                        tag: "pair-device",
                        attrs: {},
                        content: refs.map((r) => ({
                          tag: "ref",
                          attrs: {},
                          content: Buffer.from(r, "utf8"),
                        })),
                      },
                    ],
                  });
                  return iqId;
                },
                waitPairDeviceAck: async (iqId, timeoutMs = 8000) => {
                  const ack = await nextNode(timeoutMs);
                  if (ack.tag !== "iq" || ack.attrs.type !== "result") {
                    throw new Error(`Expected pair-device result IQ, got ${JSON.stringify(ack)}`);
                  }
                  if (iqId && ack.attrs.id !== iqId) {
                    throw new Error(`Expected IQ id=${iqId}, got ${ack.attrs.id}`);
                  }
                  return ack;
                },
                sendPairSuccess: (p) => {
                  const iqId = p.iqId ?? `pair-suc-${idx + 1}`;
                  const adv = buildPairSuccessPayload({
                    idPub: p.idPub,
                    advSecret: p.advSecret,
                    acctPriv: p.acctPriv,
                    keyIndex: p.keyIndex ?? 5,
                    isHosted: p.isHosted ?? false,
                    tamperHmac: p.tamperHmac,
                    tamperSig: p.tamperSig,
                  });
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "set", from: "s.whatsapp.net" },
                    content: [
                      {
                        tag: "pair-success",
                        attrs: {},
                        content: [
                          { tag: "device", attrs: { jid: p.jid, lid: p.lid } },
                          { tag: "biz", attrs: { name: p.bizName ?? "RustSale Shop" } },
                          { tag: "platform", attrs: { name: p.platform ?? "android" } },
                          { tag: "device-identity", attrs: {}, content: adv.hmacContainer },
                        ],
                      },
                    ],
                  });
                  return {
                    iqId,
                    innerDetails: adv.innerDetails,
                    acctPub: adv.acctPub,
                    acctSig: adv.acctSig,
                  };
                },
                waitPairDeviceSign: async (verifyOpts, timeoutMs = 8000) => {
                  const signResp = await nextNode(timeoutMs);
                  if (signResp.tag !== "iq" || signResp.attrs.type !== "result") {
                    throw new Error(`Expected pair-device-sign IQ result, got ${JSON.stringify(signResp)}`);
                  }
                  const kids = signResp.content as WaNode[];
                  const pds = kids?.[0];
                  if (!pds || pds.tag !== "pair-device-sign") {
                    throw new Error(`Missing pair-device-sign child in ${JSON.stringify(signResp)}`);
                  }
                  const di = (pds.content as WaNode[])?.[0];
                  if (!di || di.tag !== "device-identity" || !Buffer.isBuffer(di.content)) {
                    throw new Error("Missing device-identity binary payload");
                  }
                  const advOut = pbMap(di.content);
                  if (advOut.has(2)) {
                    throw new Error("pair-device-sign MUST omit field 2 (accountSignatureKey)");
                  }
                  const devSig = advOut.get(4)?.bytes;
                  if (!devSig || devSig.length !== 64) {
                    throw new Error("Missing 64-byte deviceSignature in pair-device-sign");
                  }
                  if (
                    verifyOpts?.verifyIdPub &&
                    verifyOpts.verifyInnerDetails &&
                    verifyOpts.verifyAcctPub
                  ) {
                    const pfx = verifyOpts.isHosted ? Buffer.from([6, 6]) : Buffer.from([6, 1]);
                    const msg = Buffer.concat([
                      pfx,
                      verifyOpts.verifyInnerDetails,
                      verifyOpts.verifyIdPub,
                      verifyOpts.verifyAcctPub,
                    ]);
                    if (!xedVerify(verifyOpts.verifyIdPub, msg, devSig)) {
                      throw new Error("Client XEdDSA deviceSignature verification failed");
                    }
                  }
                  return {
                    node: signResp,
                    deviceSignature: devSig,
                    keyIndex: di.attrs["key-index"] ?? "",
                  };
                },
                sendPairError: (iqId, code = 408, text = "pair-timeout") => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "error", from: "s.whatsapp.net" },
                    content: [{ tag: "error", attrs: { code: String(code), text } }],
                  });
                },
                sendStreamError: (code, children) => {
                  sendNode({
                    tag: "stream:error",
                    attrs: { code: String(code) },
                    content: children,
                  });
                },
                sendLoggedOut: (reason = "device_removed") => {
                  sendNode({
                    tag: "stream:error",
                    attrs: { code: "401" },
                    content:
                      reason === "device_removed"
                        ? [{ tag: "conflict", attrs: { type: "device_removed" } }]
                        : undefined,
                  });
                  const closeBuf = Buffer.alloc(2);
                  closeBuf.writeUInt16BE(1000);
                  socket.write(wsEncodeFrame(8, closeBuf, false));
                  socket.end();
                },
                sendInboundMessage: (m) => {
                  const attrs: Record<string, string> = {
                    id: m.id,
                    from: m.from,
                    type: m.type ?? "text",
                    t: String(m.t ?? Math.floor(Date.now() / 1000)),
                  };
                  if (m.participant) attrs.participant = m.participant;
                  if (m.notify) attrs.notify = m.notify;
                  const body = m.encryptFn ? m.encryptFn(m.protoBytes) : m.protoBytes;
                  sendNode({
                    tag: "message",
                    attrs,
                    content: [
                      {
                        tag: "enc",
                        attrs: { v: "2", type: m.encType ?? "msg" },
                        content: body,
                      },
                    ],
                  });
                },
                sendInboundSignal1to1: (m) => {
                  const padded = waPad(m.protoBytes, m.padLen);
                  const enc = m.session.encrypt(padded);
                  const attrs: Record<string, string> = {
                    id: m.id,
                    from: m.from,
                    type: m.type ?? "text",
                    t: String(m.t ?? Math.floor(Date.now() / 1000)),
                  };
                  if (m.notify) attrs.notify = m.notify;
                  if (m.category) attrs.category = m.category;
                  if (m.extraAttrs) Object.assign(attrs, m.extraAttrs);
                  sendNode({
                    tag: "message",
                    attrs,
                    content: [
                      {
                        tag: "enc",
                        attrs: { v: "2", type: enc.type },
                        content: enc.wire,
                      },
                    ],
                  });
                  return { encType: enc.type, wire: enc.wire };
                },
                sendInboundGroupWithSkdm: (m) => {
                  const children: WaNode[] = [];
                  let skdmEncWire: Buffer | undefined;
                  if (m.includeSkdm !== false && m.peerSession) {
                    const skdmProto = encodeWaSenderKeyDistributionMessage(
                      m.groupJid,
                      m.group.exportSkdm(),
                    );
                    const skdmEnc = m.peerSession.encrypt(waPad(skdmProto, m.padLen));
                    skdmEncWire = skdmEnc.wire;
                    children.push({
                      tag: "enc",
                      attrs: { v: "2", type: skdmEnc.type },
                      content: skdmEnc.wire,
                    });
                  }
                  const skmWire = m.group.encrypt(waPad(m.protoBytes, m.padLen));
                  children.push({
                    tag: "enc",
                    attrs: { v: "2", type: "skmsg" },
                    content: skmWire,
                  });
                  const attrs: Record<string, string> = {
                    id: m.id,
                    from: m.groupJid,
                    participant: m.participant,
                    type: m.type ?? "text",
                    t: String(m.t ?? Math.floor(Date.now() / 1000)),
                  };
                  if (m.notify) attrs.notify = m.notify;
                  if (m.extraAttrs) Object.assign(attrs, m.extraAttrs);
                  sendNode({ tag: "message", attrs, content: children });
                  return { skmWire, skdmEncWire };
                },
                sendAck: (msgId, from = "s.whatsapp.net", errorCode) => {
                  const attrs: Record<string, string> = {
                    id: msgId,
                    class: "message",
                    from,
                    t: String(Math.floor(Date.now() / 1000)),
                  };
                  if (errorCode) attrs.error = errorCode;
                  sendNode({ tag: "ack", attrs });
                },
                sendReceipt: (msgId, from, type = "delivery", participant) => {
                  const attrs: Record<string, string> = {
                    id: msgId,
                    from,
                    type,
                    t: String(Math.floor(Date.now() / 1000)),
                  };
                  if (participant) attrs.participant = participant;
                  sendNode({ tag: "receipt", attrs });
                },
                sendPingResult: (iqId) => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: "s.whatsapp.net" },
                  });
                },
                sendMediaConnResult: (iqId, cdnHost, authToken = "mock-cdn-auth-token") => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: "s.whatsapp.net" },
                    content: [
                      {
                        tag: "media_conn",
                        attrs: { auth: authToken, ttl: "3600" },
                        content: [{ tag: "host", attrs: { hostname: cdnHost } }],
                      },
                    ],
                  });
                },
                sendPreKeyUploadResult: (iqId) => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: "s.whatsapp.net" },
                  });
                },
                sendUsyncResult: (iqId, users) => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: "s.whatsapp.net" },
                    content: [
                      {
                        tag: "usync",
                        attrs: {},
                        content: [
                          {
                            tag: "list",
                            attrs: {},
                            content: users.map((u) => ({
                              tag: "user",
                              attrs: { jid: u.jid },
                              content: [
                                {
                                  tag: "devices",
                                  attrs: {},
                                  content: [
                                    {
                                      tag: "device-list",
                                      attrs: {},
                                      content: u.devices.map((d) => ({ tag: "device", attrs: { id: String(d) } })),
                                    },
                                  ],
                                },
                              ],
                            })),
                          },
                        ],
                      },
                    ],
                  });
                },
                sendGroupResult: (iqId, groupJid, participants, addressingMode) => {
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: groupJid },
                    content: [
                      {
                        tag: "group",
                        attrs: addressingMode ? { id: groupJid.split("@")[0]!, addressing_mode: addressingMode } : { id: groupJid.split("@")[0]! },
                        content: participants.map((jid) => ({ tag: "participant", attrs: { jid } })),
                      },
                    ],
                  });
                },
                sendPreKeyFetchResult: (iqId, jids) => {
                  const userNodes: WaNode[] = jids.map((jid) => {
                    const peer = instanceRef!.getOrCreatePeerKeys(jid);
                    const regBuf = Buffer.alloc(4);
                    regBuf.writeUInt32BE(peer.registrationId >>> 0);
                    const spkIdBuf = Buffer.from([
                      (peer.signedPreKeyId >> 16) & 0xff,
                      (peer.signedPreKeyId >> 8) & 0xff,
                      peer.signedPreKeyId & 0xff,
                    ]);
                    const opkIdBuf = Buffer.from([
                      (peer.oneTimePreKeyId >> 16) & 0xff,
                      (peer.oneTimePreKeyId >> 8) & 0xff,
                      peer.oneTimePreKeyId & 0xff,
                    ]);
                    return {
                      tag: "user",
                      attrs: { jid },
                      content: [
                        { tag: "registration", attrs: {}, content: regBuf },
                        { tag: "type", attrs: {}, content: Buffer.from([0x05]) },
                        { tag: "identity", attrs: {}, content: peer.identityPub },
                        {
                          tag: "skey",
                          attrs: {},
                          content: [
                            { tag: "id", attrs: {}, content: spkIdBuf },
                            { tag: "value", attrs: {}, content: peer.signedPreKeyPub },
                            { tag: "signature", attrs: {}, content: peer.signedPreKeySig },
                          ],
                        },
                        {
                          tag: "key",
                          attrs: {},
                          content: [
                            { tag: "id", attrs: {}, content: opkIdBuf },
                            { tag: "value", attrs: {}, content: peer.oneTimePreKeyPub },
                          ],
                        },
                      ],
                    };
                  });
                  sendNode({
                    tag: "iq",
                    attrs: { id: iqId, type: "result", from: "s.whatsapp.net" },
                    content: [{ tag: "list", attrs: {}, content: userNodes }],
                  });
                },
              };

              activeConn = conn;
              if (instanceRef) {
                instanceRef.connections.push(conn);
                const cw = instanceRef.connWaiters.shift();
                if (cw) cw.fn(conn);
                if (opts.onConn) {
                  instanceRef.connDone.push(
                    opts.onConn(conn).catch((e) => {
                      instanceRef!.errors.push(e as Error);
                    }),
                  );
                }
              }
              continue;
            }

            if (noisePhase === 2) {
              const wire = aesGcmDec(txReadKey, txReadCtr++, Buffer.alloc(0), frame);
              pushNode(wbDecodePacket(wire));
            }
          }
        };

        socket.on("data", (chunk: Buffer) => {
          try {
            rx = Buffer.concat([rx, chunk]);
            if (!upgraded) {
              const eoh = rx.indexOf("\r\n\r\n");
              if (eoh < 0) return;
              upgradeReq = rx.subarray(0, eoh + 4).toString("utf8");
              rx = rx.subarray(eoh + 4);
              const m = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(upgradeReq);
              if (!m) throw new Error("missing Sec-WebSocket-Key");
              const acc = crypto
                .createHash("sha1")
                .update(m[1]!.trim() + WS_GUID)
                .digest("base64");
              socket.write(
                "HTTP/1.1 101 Switching Protocols\r\n" +
                  "Upgrade: websocket\r\n" +
                  "Connection: Upgrade\r\n" +
                  `Sec-WebSocket-Accept: ${acc}\r\n\r\n`,
              );
              upgraded = true;
            }
            while (rx.length > 0) {
              const fr = wsTryDecodeFrame(rx);
              if (!fr) break;
              rx = rx.subarray(fr.used);
              if (fr.opcode === 2) handleBin(fr.payload);
              else if (fr.opcode === 10) pushPong(fr.payload);
              else if (fr.opcode === 9) socket.write(wsEncodeFrame(10, fr.payload, false));
              else if (fr.opcode === 8) {
                socket.end();
                break;
              }
            }
          } catch (e) {
            instanceRef?.errors.push(e as Error);
            socket.destroy();
          }
        });
      },
    );

    server.on("tlsClientError", () => {});

    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        resolve(addr.port);
      });
    });

    instanceRef = new MockWaEdgeServer(
      tmpDir,
      certPath,
      keyPath,
      server,
      port,
      cdnServer,
      noiseRootPriv,
      nowSec,
    );
    return instanceRef;
  }
}

// ============================================================================
// 6. Loopback TLS + WS + Noise_XX + WABinary Client (Self-Test Client)
// ============================================================================

export class MockWaEdgeClient {
  private socket: tls.TLSSocket;
  private txWriteKey = Buffer.alloc(0);
  private txReadKey = Buffer.alloc(0);
  private txWriteCtr = 0;
  private txReadCtr = 0;
  private rx = Buffer.alloc(0);
  private nfRx = Buffer.alloc(0);
  private readonly nodeQueue: WaNode[] = [];
  private readonly nodeWaiters: Array<{ resolve: (n: WaNode) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private readonly closeWaiters: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  closed = false;

  private clearAllWaiters(): void {
    while (this.nodeWaiters.length) {
      clearTimeout(this.nodeWaiters.shift()!.timer);
    }
    while (this.closeWaiters.length) {
      const cw = this.closeWaiters.shift()!;
      clearTimeout(cw.timer);
      cw.resolve();
    }
  }

  private constructor(socket: tls.TLSSocket) {
    this.socket = socket;
  }

  static async connect(opts: {
    host: string;
    port: number;
    caCertPath?: string;
    noiseRootPub: Buffer;
    nowSec: number;
    clientStaticPriv: Buffer;
    clientPayload: Buffer;
  }): Promise<MockWaEdgeClient> {
    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect(
        {
          host: opts.host,
          port: opts.port,
          servername: "localhost",
          ca: opts.caCertPath ? fs.readFileSync(opts.caCertPath) : undefined,
          rejectUnauthorized: true,
        },
        () => resolve(s),
      );
      s.once("error", reject);
    });

    const client = new MockWaEdgeClient(socket);
    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto
      .createHash("sha1")
      .update(wsKey + WS_GUID)
      .digest("base64");

    // 1. RFC 6455 HTTP Upgrade
    socket.write(
      "GET /ws/chat HTTP/1.1\r\n" +
        `Host: ${opts.host}:${opts.port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        "Sec-WebSocket-Version: 13\r\n" +
        "Origin: https://web.whatsapp.com\r\n\r\n",
    );

    const readUntil = (pred: () => boolean, timeoutMs = 5000): Promise<void> =>
      new Promise((resolve, reject) => {
        if (pred()) return resolve();
        const timer = setTimeout(() => reject(new Error("MockWaEdgeClient read timeout")), timeoutMs);
        const onData = (chunk: Buffer) => {
          client.rx = Buffer.concat([client.rx, chunk]);
          if (pred()) {
            clearTimeout(timer);
            socket.off("data", onData);
            socket.off("error", onErr);
            resolve();
          }
        };
        const onErr = (e: Error) => {
          clearTimeout(timer);
          socket.off("data", onData);
          reject(e);
        };
        socket.on("data", onData);
        socket.once("error", onErr);
      });

    await readUntil(() => client.rx.indexOf("\r\n\r\n") >= 0);
    const eoh = client.rx.indexOf("\r\n\r\n");
    const respHdr = client.rx.subarray(0, eoh + 4).toString("utf8");
    client.rx = client.rx.subarray(eoh + 4);
    if (!respHdr.includes("101 Switching Protocols") || !respHdr.includes(expectedAccept)) {
      socket.destroy();
      throw new Error(`Invalid WS upgrade response: ${respHdr}`);
    }

    // 2. Noise_XX_25519_AESGCM_SHA256 Handshake
    let h = Buffer.from(NOISE_PATTERN);
    let salt = Buffer.from(h);
    let key = Buffer.from(h);
    let ctr = 0;
    const auth = (d: Buffer) => {
      h = sha256(h, d);
    };
    const mixKey = (ikm: Buffer) => {
      [salt, key] = hkdf64(ikm, salt);
      ctr = 0;
    };
    const encHash = (pt: Buffer) => {
      const ct = aesGcmEnc(key, ctr++, h, pt);
      auth(ct);
      return ct;
    };
    const decHash = (ct: Buffer) => {
      const pt = aesGcmDec(key, ctr++, h, ct);
      auth(ct);
      return pt;
    };

    const cliEphPriv = crypto.randomBytes(32);
    const cliEphPub = x25519Pub(cliEphPriv);
    const cliStaticPub = x25519Pub(opts.clientStaticPriv);

    auth(WA_PROLOGUE);
    auth(cliEphPub);
    const chMsg = pbBytes(2, pbBytes(1, cliEphPub));
    socket.write(wsEncodeFrame(2, Buffer.concat([WA_PROLOGUE, noiseFrame(chMsg)]), true));

    // Read ServerHello WS frame
    let shPayload: Buffer | null = null;
    await readUntil(() => {
      const fr = wsTryDecodeFrame(client.rx);
      if (!fr) return false;
      client.rx = client.rx.subarray(fr.used);
      if (fr.opcode === 2 && fr.payload.length >= 3) {
        const fl = (fr.payload[0]! << 16) | (fr.payload[1]! << 8) | fr.payload[2]!;
        shPayload = fr.payload.subarray(3, 3 + fl);
        return true;
      }
      return false;
    });

    const sh = pbMap(pbMap(shPayload!).get(3)!.bytes!);
    const srvEphPub = sh.get(1)!.bytes!;
    const encSrvStatic = sh.get(2)!.bytes!;
    const encCert = sh.get(3)!.bytes!;

    auth(srvEphPub);
    mixKey(x25519Dh(cliEphPriv, srvEphPub));
    const srvStaticPub = decHash(encSrvStatic);
    mixKey(x25519Dh(cliEphPriv, srvStaticPub));
    const certChain = decHash(encCert);
    if (!verifyNoiseCertChain(certChain, opts.noiseRootPub, srvStaticPub, opts.nowSec)) {
      socket.destroy();
      throw new Error("WA_ERR_CERT: Noise certificate chain verification failed");
    }

    const encCliStatic = encHash(cliStaticPub);
    mixKey(x25519Dh(opts.clientStaticPriv, srvEphPub));
    const encPayload = encHash(opts.clientPayload);
    const cfMsg = pbBytes(4, Buffer.concat([pbBytes(1, encCliStatic), pbBytes(2, encPayload)]));
    socket.write(wsEncodeFrame(2, noiseFrame(cfMsg), true));

    const [cliWrite, cliRead] = hkdf64(Buffer.alloc(0), salt);
    client.txWriteKey = cliWrite;
    client.txReadKey = cliRead;

    // 3. Transport receive pump
    const processChunk = (chunk: Buffer) => {
      client.rx = Buffer.concat([client.rx, chunk]);
      while (client.rx.length > 0) {
        const fr = wsTryDecodeFrame(client.rx);
        if (!fr) break;
        client.rx = client.rx.subarray(fr.used);
        if (fr.opcode === 2) {
          client.nfRx = Buffer.concat([client.nfRx, fr.payload]);
          while (client.nfRx.length >= 3) {
            const fl = (client.nfRx[0]! << 16) | (client.nfRx[1]! << 8) | client.nfRx[2]!;
            if (client.nfRx.length < 3 + fl) break;
            const frame = client.nfRx.subarray(3, 3 + fl);
            client.nfRx = client.nfRx.subarray(3 + fl);
            const wire = aesGcmDec(client.txReadKey, client.txReadCtr++, Buffer.alloc(0), frame);
            const node = wbDecodePacket(wire);
            const w = client.nodeWaiters.shift();
            if (w) {
              clearTimeout(w.timer);
              w.resolve(node);
            } else client.nodeQueue.push(node);
          }
        } else if (fr.opcode === 9) {
          socket.write(wsEncodeFrame(10, fr.payload, true));
        } else if (fr.opcode === 8) {
          client.closed = true;
          socket.end();
        }
      }
    };

    if (client.rx.length > 0) {
      const rem = client.rx;
      client.rx = Buffer.alloc(0);
      processChunk(rem);
    }
    socket.on("data", processChunk);
    socket.on("close", () => {
      client.closed = true;
      client.clearAllWaiters();
    });

    return client;
  }

  sendNode(node: WaNode, compress = false): void {
    const wire = wbEncodePacket(node, compress);
    const ct = aesGcmEnc(this.txWriteKey, this.txWriteCtr++, Buffer.alloc(0), wire);
    this.socket.write(wsEncodeFrame(2, noiseFrame(ct), true));
  }

  nextNode(timeoutMs = 5000): Promise<WaNode> {
    if (this.nodeQueue.length > 0) return Promise.resolve(this.nodeQueue.shift()!);
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const i = this.nodeWaiters.indexOf(entry);
          if (i >= 0) this.nodeWaiters.splice(i, 1);
          reject(new Error("MockWaEdgeClient: timeout waiting for server node"));
        }, timeoutMs),
      };
      this.nodeWaiters.push(entry);
    });
  }

  waitClose(timeoutMs = 3000): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const i = this.closeWaiters.indexOf(entry);
          if (i >= 0) this.closeWaiters.splice(i, 1);
          reject(new Error("MockWaEdgeClient: waitClose timeout"));
        }, timeoutMs),
      };
      this.closeWaiters.push(entry);
    });
  }

  close(): void {
    this.closed = true;
    this.clearAllWaiters();
    try {
      this.socket.write(wsEncodeFrame(8, Buffer.from([0x03, 0xe8]), true));
      this.socket.end();
    } catch {}
  }
}

// ============================================================================
// 7. `rsale-wa-worker` Binary Resolver, NDJSON Spawner & SQLite DB Helpers
// ============================================================================

export function resolveWaWorkerBin(buildOutDir?: string): string | null {
  const fromEnv = process.env.RUSTSALE_WA_WORKER_BIN?.trim();
  if (fromEnv) {
    if (fs.existsSync(fromEnv)) return fromEnv;
    throw new Error(`RUSTSALE_WA_WORKER_BIN points to missing file: ${fromEnv}`);
  }
  if (fs.existsSync(WA_BUILD_SCRIPT) && process.env.RUSTSALE_WA_AUTO_BUILD !== "0") {
    const outDir =
      buildOutDir ??
      path.join(
        process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
        "rustsale-v4",
        "wa-worker-test",
      );
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const r = spawnSync("bash", [WA_BUILD_SCRIPT, outDir], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 180000,
    });
    if (r.status !== 0) {
      throw new Error(`build-rul-wa-worker.sh failed (rc=${r.status}): ${r.stderr || r.stdout}`);
    }
    const builtPath = (r.stdout || "").trim().split("\n").pop()?.trim() ?? "";
    if (builtPath && fs.existsSync(builtPath)) return builtPath;
  }
  return null;
}

export interface WaWorkerProc {
  proc: ReturnType<typeof Bun.spawn>;
  send: (obj: unknown) => void;
  sendRaw: (line: string) => void;
  nextLine: (timeoutMs?: number) => Promise<any>;
  waitFor: (pred: (obj: any) => boolean, timeoutMs?: number) => Promise<any>;
  allLines: () => any[];
  eventsByName: (name: string) => any[];
  rawStdout: () => string;
  rawStderr: () => string;
  close: () => Promise<number>;
}

export function spawnWaWorker(
  binPath: string,
  dataDir: string,
  envExtra: Record<string, string> = {},
  extraArgs: string[] = [],
): WaWorkerProc {
  const proc = Bun.spawn([binPath, "--data-dir", dataDir, ...extraArgs], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envExtra },
  });

  const queue: any[] = [];
  const all: any[] = [];
  const waiters: Array<{ resolve: (obj: any) => void; timer: ReturnType<typeof setTimeout> }> = [];
  let stdoutRaw = "";
  let stderrRaw = "";

  const pushObj = (obj: any) => {
    all.push(obj);
    if (waiters.length > 0) {
      const w = waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve(obj);
    } else {
      queue.push(obj);
    }
  };

  (async () => {
    const dec = new TextDecoder();
    let carry = "";
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value, { stream: true });
        stdoutRaw += chunk;
        carry += chunk;
        let nl = carry.indexOf("\n");
        while (nl !== -1) {
          const line = carry.slice(0, nl).trim();
          carry = carry.slice(nl + 1);
          if (line.length > 0) {
            try {
              pushObj(JSON.parse(line));
            } catch {
              pushObj({ _raw: line });
            }
          }
          nl = carry.indexOf("\n");
        }
      }
    } catch {}
  })();

  (async () => {
    const dec = new TextDecoder();
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrRaw += dec.decode(value, { stream: true });
      }
    } catch {}
  })();

  const nextLine = (timeoutMs = 10000): Promise<any> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i >= 0) waiters.splice(i, 1);
          reject(
            new Error(
              `Timeout waiting for wa-worker NDJSON line. Received=${JSON.stringify(all)} stderr=${stderrRaw}`,
            ),
          );
        }, timeoutMs),
      };
      waiters.push(entry);
    });
  };

  const waitFor = async (pred: (obj: any) => boolean, timeoutMs = 10000): Promise<any> => {
    // Check already-received lines first? No, consume stream cleanly in order; callers can also inspect allLines()
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(
          `Timeout waiting for matching wa-worker line. All=${JSON.stringify(all)} stderr=${stderrRaw}`,
        );
      }
      const msg = await nextLine(rem);
      if (pred(msg)) return msg;
    }
  };

  const sink = proc.stdin as { write(d: string | Uint8Array): void; flush?(): void; end(): void };
  return {
    proc,
    send: (obj) => {
      sink.write(JSON.stringify(obj) + "\n");
      sink.flush?.();
    },
    sendRaw: (line) => {
      sink.write(line);
      sink.flush?.();
    },
    nextLine,
    waitFor,
    allLines: () => all,
    eventsByName: (name) => all.filter((m) => m?.event === name),
    rawStdout: () => stdoutRaw,
    rawStderr: () => stderrRaw,
    close: async () => {
      while (waiters.length) clearTimeout(waiters.shift()!.timer);
      try {
        sink.end();
      } catch {}
      return await proc.exited;
    },
  };
}

/** Opens SQLite with `PRAGMA busy_timeout = 30000;` applied immediately (both read & write). RS #583: the Rul worker writes the same WAL file concurrently; a 0 ms default timeout surfaced `SQLITE_BUSY` on loaded CI runners. */
export function openSqlite(dbPath: string, opts?: { readonly?: boolean }): Database {
  const db = opts ? new Database(dbPath, opts) : new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 30000;");
  return db;
}

/** Initializes `rustsale.db` from `rul-core/db/legacy_schema.sql` (exact Rul worker schema). */
export function initLegacyDb(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const dbPath = path.join(dataDir, "rustsale.db");
  const schemaSql = fs.readFileSync(LEGACY_SCHEMA_PATH, "utf8");
  const stmts = schemaSql
    .split(/--\s*@@/)
    .map((s) => s.trim())
    .filter(Boolean);
  const db = openSqlite(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  for (const s of stmts) {
    db.exec(s);
  }
  db.close();
  fs.chmodSync(dbPath, 0o600);
  return dbPath;
}

/** Reference `merge_non_null_json` matching `crates/rustsale-core/.../normalizer.rs:167-202`. */
export function mergeNonNullJson(target: unknown, patch: unknown): unknown {
  if (patch === null || patch === undefined) return target;
  if (Array.isArray(patch)) {
    if (Array.isArray(target)) {
      const out = [...target];
      for (let i = 0; i < patch.length; i++) {
        if (i < out.length) out[i] = mergeNonNullJson(out[i], patch[i]);
        else if (patch[i] !== null && patch[i] !== undefined) out.push(patch[i]);
      }
      return out;
    }
    return patch;
  }
  if (typeof patch === "object") {
    const base: Record<string, unknown> =
      target && typeof target === "object" && !Array.isArray(target)
        ? { ...(target as Record<string, unknown>) }
        : {};
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (k in base) base[k] = mergeNonNullJson(base[k], v);
      else base[k] = v;
    }
    return base;
  }
  return patch;
}

/** Reference nested Spintax + `[var]` renderer matching `spintax.rs:11-84`. */
export function renderSpintaxTemplate(
  template: string,
  leadVars: Record<string, string>,
  pickIdx: (len: number) => number = (len) => Math.floor(Math.random() * len),
): string {
  const normVars = new Map<string, string>();
  for (const [k, v] of Object.entries(leadVars)) normVars.set(k.trim().toLowerCase(), v);

  let rendered = "";
  let i = 0;
  while (i < template.length) {
    if (template[i] === "[") {
      let close = -1;
      for (let j = i + 1; j < template.length; j++) {
        if (template[j] === "]") {
          close = j;
          break;
        }
        if (template[j] === "[" || template[j] === "\n") break;
      }
      if (close > i) {
        const key = template.slice(i + 1, close).trim().toLowerCase();
        if (normVars.has(key)) {
          rendered += normVars.get(key)!;
          i = close + 1;
          continue;
        }
      }
    }
    rendered += template[i]!;
    i++;
  }

  let text = rendered;
  let startSearch = 0;
  while (true) {
    const closeRel = text.indexOf("}", startSearch);
    if (closeRel < 0) break;
    const openRel = text.lastIndexOf("{", closeRel);
    if (openRel >= 0) {
      const inner = text.slice(openRel + 1, closeRel);
      const choices = inner.split("|");
      const chosen = choices.length > 0 ? choices[pickIdx(choices.length) % choices.length]! : "";
      text = text.slice(0, openRel) + chosen + text.slice(closeRel + 1);
      startSearch = openRel;
    } else {
      startSearch = closeRel + 1;
    }
  }
  return text;
}
