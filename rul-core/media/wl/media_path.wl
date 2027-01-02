module mpath;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #562 (Epic #561 P0): Pure-Rul streaming SHA-256 content-addressed dedup commit &
// backward-compatible relative/legacy spool path resolver for rsale-media-worker.
// 0 new regions (reuses msp.in, msp.out, msp.work, msp.meta, sqlitx.buf, mthumb.buf, oatt.str).
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/media/media_path.rul`.

region min   "msp.in"     0 u8  1048576  import;
region mout  "msp.out"    1 u8  2097152  import;
region mwrk  "msp.work"   2 u8  33554432 import;
region mmeta "msp.meta"   3 i64 256      import;
region sbuf  "sqlitx.buf" 4 u8  67108864 import;

// FFI aligned with media_spool.rul (all worker_safe=true)
ffi c_open   "libc.so.6" "open"   (nul, i, i)      -> i32;
ffi c_close  "libc.so.6" "close"  (i)              -> i32;
ffi c_read   "libc.so.6" "read"   (i, mut, i)      -> i64;
ffi c_lstat  "libc.so.6" "lstat"  (nul, mut)       -> i32;
ffi c_unlink "libc.so.6" "unlink" (nul)            -> i32;
ffi c_rename "libc.so.6" "rename" (nul, nul)       -> i32;

const O_RDONLY_NF = 655360;   // O_RDONLY | O_NOFOLLOW | O_CLOEXEC
const S_IFMT      = 61440;
const S_IFREG     = 32768;
const U32_MASK    = 4294967295;

// Scratch offsets in mwrk (used during streaming SHA-256 commit)
const W_CHUNK     = 0;        // 65536 B read buffer
const W_H         = 65536;    // 32 B: 8 x u32le state H[0..7]
const W_BLK       = 65600;    // 64 B: partial block buffer
const W_W         = 65664;    // 256 B: 64 x u32le message schedule W[0..63]
const W_HEX       = 66048;    // 64 B: 64 lowercase hex digest
const W_EXT       = 66128;    // 16 B: sanitized extension
const W_TMP       = 66160;    // 4096 B: scratch path copy for normalizers

// Standard SHA-256 round constants K[0..63] (big-endian u32, 256 bytes)
data SHA256_K hex "428a2f9871374491b5c0fbcfe9b5dba53956c25b59f111f1923f82a4ab1c5ed5d807aa9812835b01243185be550c7dc372be5d7480deb1fe9bdc06a7c19bf174e49b69c1efbe47860fc19dc6240ca1cc2de92c6f4a7484aa5cb0a9dc76f988da983e5152a831c66db00327c8bf597fc7c6e00bf3d5a7914706ca63511429296727b70a852e1b21384d2c6dfc53380d13650a7354766a0abb81c2c92e92722c85a2bfe8a1a81a664bc24b8b70c76c51a3d192e819d6990624f40e3585106aa07019a4c1161e376c082748774c34b0bcb5391c0cb34ed8aa4a5b9cca4f682e6ff3748f82ee78a5636f84c878148cc7020890befffaa4506cebbef9a3f7c67178f2";
data HEX_DIGITS str "0123456789abcdef";
data S_REL_PFX  str "attachments-spool/";
data S_SLASH_SP str "/attachments-spool/";
data S_LEG_V4   str "/rustsale-v4/attachments-spool/";
data S_LEG_RS   str "/rsale/attachments-spool/";
data S_LEG_CV4  str "/com.rustsale.crm.v4/attachments-spool/";
data S_BIN      str "bin";

// ---------------- 32-bit big/little endian helpers on mwrk ----------------

func w_st32(off, v) {
  mwrk[off]     = v & 255;
  mwrk[off + 1] = (v >> 8) & 255;
  mwrk[off + 2] = (v >> 16) & 255;
  mwrk[off + 3] = (v >> 24) & 255;
  return 0;
}

func w_ld32(off) {
  return mwrk[off] | (mwrk[off + 1] << 8) | (mwrk[off + 2] << 16) | (mwrk[off + 3] << 24);
}

func w_ld32be(off) {
  return (mwrk[off] << 24) | (mwrk[off + 1] << 16) | (mwrk[off + 2] << 8) | mwrk[off + 3];
}

func cd_ld32be(off) {
  return (cd[off] << 24) | (cd[off + 1] << 16) | (cd[off + 2] << 8) | cd[off + 3];
}

func rotr32(x, n) {
  let u = x & U32_MASK;
  return ((u >> n) | ((u << (32 - n)) & U32_MASK)) & U32_MASK;
}

// ---------------- Streaming FIPS 180-4 SHA-256 ----------------

func sha_init() {
  w_st32(W_H + 0,  0x6a09e667);
  w_st32(W_H + 4,  0xbb67ae85);
  w_st32(W_H + 8,  0x3c6ef372);
  w_st32(W_H + 12, 0xa54ff53a);
  w_st32(W_H + 16, 0x510e527f);
  w_st32(W_H + 20, 0x9b05688c);
  w_st32(W_H + 24, 0x1f83d9ab);
  w_st32(W_H + 28, 0x5be0cd19);
  return 0;
}

func sha_compress(blk_off) {
  let i = 0;
  while (i < 16) {
    w_st32(W_W + i * 4, w_ld32be(blk_off + i * 4));
    i += 1;
  }
  while (i < 64) {
    let w15 = w_ld32(W_W + (i - 15) * 4);
    let s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >> 3);
    let w2 = w_ld32(W_W + (i - 2) * 4);
    let s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >> 10);
    let sum = (w_ld32(W_W + (i - 16) * 4) + s0 + w_ld32(W_W + (i - 7) * 4) + s1) & U32_MASK;
    w_st32(W_W + i * 4, sum);
    i += 1;
  }
  let a = w_ld32(W_H + 0);
  let b = w_ld32(W_H + 4);
  let c = w_ld32(W_H + 8);
  let d = w_ld32(W_H + 12);
  let e = w_ld32(W_H + 16);
  let f = w_ld32(W_H + 20);
  let g = w_ld32(W_H + 24);
  let h = w_ld32(W_H + 28);

  i = 0;
  while (i < 64) {
    let S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    let ch = ((e & f) ^ ((e ^ U32_MASK) & g)) & U32_MASK;
    let ki = cd_ld32be(SHA256_K.off + i * 4);
    let t1 = (h + S1 + ch + ki + w_ld32(W_W + i * 4)) & U32_MASK;
    let S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    let maj = ((a & b) ^ (a & c) ^ (b & c)) & U32_MASK;
    let t2 = (S0 + maj) & U32_MASK;
    h = g; g = f; f = e;
    e = (d + t1) & U32_MASK;
    d = c; c = b; b = a;
    a = (t1 + t2) & U32_MASK;
    i += 1;
  }
  w_st32(W_H + 0,  (w_ld32(W_H + 0)  + a) & U32_MASK);
  w_st32(W_H + 4,  (w_ld32(W_H + 4)  + b) & U32_MASK);
  w_st32(W_H + 8,  (w_ld32(W_H + 8)  + c) & U32_MASK);
  w_st32(W_H + 12, (w_ld32(W_H + 12) + d) & U32_MASK);
  w_st32(W_H + 16, (w_ld32(W_H + 16) + e) & U32_MASK);
  w_st32(W_H + 20, (w_ld32(W_H + 20) + f) & U32_MASK);
  w_st32(W_H + 24, (w_ld32(W_H + 24) + g) & U32_MASK);
  w_st32(W_H + 28, (w_ld32(W_H + 28) + h) & U32_MASK);
  return 0;
}

// Hashes file at mout[8192..8192+tmp_len] (NUL-terminated) -> 64 lowercase hex chars at mwrk[W_HEX..W_HEX+64].
// Returns total file size (>= 0) on success, -1 on error.
func sha256_hash_mout_file(tmp_len) {
  if (region_len(mwrk) < 131072) { region_grow(mwrk, 131072); }
  mout[8192 + tmp_len] = 0;
  let fd = c_open(@mout(8192, tmp_len + 1), O_RDONLY_NF, 0);
  if (fd < 0) { return -1; }

  sha_init();
  let total = 0;
  let bfill = 0;
  while (1) {
    let nr = c_read(fd, @mwrk(W_CHUNK, 65536), 65536);
    if (nr < 0) { c_close(fd); return -1; }
    if (nr == 0) { break; }
    total += nr;
    let pos = 0;
    if (bfill > 0) {
      let need = 64 - bfill;
      let take = nr < need ? nr : need;
      let k = 0;
      while (k < take) { mwrk[W_BLK + bfill + k] = mwrk[W_CHUNK + k]; k += 1; }
      bfill += take;
      pos += take;
      if (bfill == 64) {
        sha_compress(W_BLK);
        bfill = 0;
      }
    }
    while (pos + 64 <= nr) {
      sha_compress(W_CHUNK + pos);
      pos += 64;
    }
    while (pos < nr) {
      mwrk[W_BLK + bfill] = mwrk[W_CHUNK + pos];
      bfill += 1;
      pos += 1;
    }
  }
  c_close(fd);

  // Final padding: 0x80, zeros, 64-bit big-endian bit length
  mwrk[W_BLK + bfill] = 128;
  bfill += 1;
  if (bfill > 56) {
    while (bfill < 64) { mwrk[W_BLK + bfill] = 0; bfill += 1; }
    sha_compress(W_BLK);
    bfill = 0;
  }
  while (bfill < 56) { mwrk[W_BLK + bfill] = 0; bfill += 1; }
  let bits = total * 8;
  mwrk[W_BLK + 56] = (bits >> 56) & 255;
  mwrk[W_BLK + 57] = (bits >> 48) & 255;
  mwrk[W_BLK + 58] = (bits >> 40) & 255;
  mwrk[W_BLK + 59] = (bits >> 32) & 255;
  mwrk[W_BLK + 60] = (bits >> 24) & 255;
  mwrk[W_BLK + 61] = (bits >> 16) & 255;
  mwrk[W_BLK + 62] = (bits >> 8) & 255;
  mwrk[W_BLK + 63] = bits & 255;
  sha_compress(W_BLK);

  // Encode 8 x u32 -> 64 lowercase hex
  let i = 0;
  while (i < 8) {
    let v = w_ld32(W_H + i * 4);
    let base = W_HEX + i * 8;
    mwrk[base + 0] = cd[HEX_DIGITS.off + ((v >> 28) & 15)];
    mwrk[base + 1] = cd[HEX_DIGITS.off + ((v >> 24) & 15)];
    mwrk[base + 2] = cd[HEX_DIGITS.off + ((v >> 20) & 15)];
    mwrk[base + 3] = cd[HEX_DIGITS.off + ((v >> 16) & 15)];
    mwrk[base + 4] = cd[HEX_DIGITS.off + ((v >> 12) & 15)];
    mwrk[base + 5] = cd[HEX_DIGITS.off + ((v >> 8) & 15)];
    mwrk[base + 6] = cd[HEX_DIGITS.off + ((v >> 4) & 15)];
    mwrk[base + 7] = cd[HEX_DIGITS.off + (v & 15)];
    i += 1;
  }
  return total;
}

// Sanitizes extension from min[20000..20000+raw_len) -> mwrk[W_EXT..]: lowercase [a-z0-9]{1,8}, fallback "bin".
func sanitize_ext_from_min(raw_len) {
  let s = 0;
  if (raw_len > 0 && min[20000] == 46) { s = 1; }
  let out_l = 0;
  let valid = 1;
  let i = s;
  while (i < raw_len) {
    let c = min[20000 + i];
    if (c >= 65 && c <= 90) { c += 32; }
    let ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (ok == 0 || out_l >= 8) { valid = 0; break; }
    mwrk[W_EXT + out_l] = c;
    out_l += 1;
    i += 1;
  }
  if (valid == 0 || out_l == 0) {
    mwrk[W_EXT + 0] = cd[S_BIN.off + 0];
    mwrk[W_EXT + 1] = cd[S_BIN.off + 1];
    mwrk[W_EXT + 2] = cd[S_BIN.off + 2];
    return 3;
  }
  return out_l;
}

func mout_ld32(off) {
  return mout[off] | (mout[off + 1] << 8) | (mout[off + 2] << 16) | (mout[off + 3] << 24);
}

// Commits downloaded temp file at mout[8192..8192+tmp_len] to <spool>/<sha256_64hex>.<ext> (dedup if regular file exists).
// Writes absolute path to min[12288..12288+abs_len] (NUL-terminated), relative path "attachments-spool/<sha256>.<ext>"
// to sbuf[0..rel_len] (NUL-terminated), stores rel_len in mmeta[60], and returns abs_len (>0) or -1 on error.
export func sha256_file_commit(spool_len, tmp_len, raw_ext_len) {
  if (spool_len <= 1 || spool_len > 3800 || tmp_len <= 1 || tmp_len > 3900) { return -1; }
  let hashed = sha256_hash_mout_file(tmp_len);
  if (hashed < 0) {
    c_unlink(@mout(8192, tmp_len + 1));
    return -1;
  }
  let ext_l = sanitize_ext_from_min(raw_ext_len);

  // Build absolute path in min[12288..]: <spool>/<sha256>.<ext>
  let p = 12288;
  let i = 0;
  while (i < spool_len) { min[p + i] = min[4096 + i]; i += 1; }
  p += spool_len;
  min[p] = 47; p += 1;
  i = 0;
  while (i < 64) { min[p + i] = mwrk[W_HEX + i]; i += 1; }
  p += 64;
  min[p] = 46; p += 1;
  i = 0;
  while (i < ext_l) { min[p + i] = mwrk[W_EXT + i]; i += 1; }
  p += ext_l;
  min[p] = 0;
  let abs_len = p - 12288;

  // Build relative DB path in sbuf[0..]: "attachments-spool/<sha256>.<ext>"
  let rp = 0;
  i = 0;
  while (i < S_REL_PFX.len) { sbuf[rp + i] = cd[S_REL_PFX.off + i]; i += 1; }
  rp += S_REL_PFX.len;
  i = 0;
  while (i < 64) { sbuf[rp + i] = mwrk[W_HEX + i]; i += 1; }
  rp += 64;
  sbuf[rp] = 46; rp += 1;
  i = 0;
  while (i < ext_l) { sbuf[rp + i] = mwrk[W_EXT + i]; i += 1; }
  rp += ext_l;
  sbuf[rp] = 0;
  mmeta[60] = rp;

  // Dedup & symlink check on destination via lstat (AT_SYMLINK_NOFOLLOW semantics)
  let lrc = c_lstat(@min(12288, abs_len + 1), @mout(0, 144));
  if (lrc == 0) {
    let mode = mout_ld32(24) & S_IFMT;
    if (mode == S_IFREG) {
      // Content-addressed dedup hit! Reuse existing regular file and drop temp file.
      c_unlink(@mout(8192, tmp_len + 1));
      return abs_len;
    }
    // Non-regular target (e.g. symlink) -> refuse & drop temp file!
    c_unlink(@mout(8192, tmp_len + 1));
    return -1;
  }

  // Atomic rename temp -> content-addressed final path
  let rrc = c_rename(@mout(8192, tmp_len + 1), @min(12288, abs_len + 1));
  if (rrc != 0) {
    // Race: another writer may have just created the same content-addressed regular file
    if (c_lstat(@min(12288, abs_len + 1), @mout(0, 144)) == 0 && (mout_ld32(24) & S_IFMT) == S_IFREG) {
      c_unlink(@mout(8192, tmp_len + 1));
      return abs_len;
    }
    c_unlink(@mout(8192, tmp_len + 1));
    return -1;
  }
  return abs_len;
}

// ---------------- Shared Relative / Legacy Path Normalizer ----------------

func w_eq_cd(off, len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) { if (mwrk[off + i] != cd[soff + i]) { return 0; } i += 1; }
  return 1;
}

func w_starts_cd(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) { if (mwrk[off + i] != cd[soff + i]) { return 0; } i += 1; }
  return 1;
}

func w_find_cd(off, len, soff, slen) {
  if (slen <= 0 || len < slen) { return -1; }
  let lim = len - slen;
  let i = 0;
  while (i <= lim) {
    let j = 0;
    let ok = 1;
    while (j < slen) { if (mwrk[off + i + j] != cd[soff + j]) { ok = 0; break; } j += 1; }
    if (ok == 1) { return i; }
    i += 1;
  }
  return -1;
}

func w_is_flat_name(off, len) {
  if (len <= 0 || len > 512) { return 0; }
  if (len == 1 && mwrk[off] == 46) { return 0; }
  if (len == 2 && mwrk[off] == 46 && mwrk[off + 1] == 46) { return 0; }
  let i = 0;
  while (i < len) {
    let c = mwrk[off + i];
    if (c == 0 || c == 47 || c == 92) { return 0; }
    i += 1;
  }
  return 1;
}

func w_has_bad_path(off, len) {
  if (len <= 0 || len > 3900) { return 1; }
  let i = 0;
  while (i < len) {
    if (mwrk[off + i] == 0) { return 1; }
    if (mwrk[off + i] == 46 && i + 1 < len && mwrk[off + i + 1] == 46) {
      let b = (i == 0 || mwrk[off + i - 1] == 47 || mwrk[off + i - 1] == 92);
      let a = (i + 2 >= len || mwrk[off + i + 2] == 47 || mwrk[off + i + 2] == 92);
      if (b && a) { return 1; }
    }
    i += 1;
  }
  return 0;
}

// Inspects candidate path in mwrk[W_TMP..W_TMP+plen].
// If it should be rewritten to <dataDir>/attachments-spool/<base>:
//   writes <base> length (> 0) and base start offset at mwrk[W_TMP+base_off] (returns packed (base_off<<16)|base_len).
// Returns 0 to keep candidate unchanged, -1 if path is invalid (NUL / ".." / bad relative).
func classify_spool_rewrite(plen) {
  if (w_has_bad_path(W_TMP, plen) == 1) { return -1; }
  // 1. Relative "attachments-spool/<name>"
  if (mwrk[W_TMP] != 47) {
    if (w_starts_cd(W_TMP, plen, S_REL_PFX.off, S_REL_PFX.len) == 0) { return 0; }
    let bo = S_REL_PFX.len;
    let bl = plen - bo;
    if (w_is_flat_name(W_TMP + bo, bl) == 0) { return -1; }
    return (bo << 16) | bl;
  }
  // 2. Absolute path: check if it matches legacy /rustsale-v4/attachments-spool/<name>, /rsale/attachments-spool/<name>, or /com.rustsale.crm.v4/attachments-spool/<name>
  let dd = mmeta[1];
  if (dd <= 1 || dd > 3500) { return 0; }
  // If path already starts with <dataDir>/attachments-spool/, keep as-is!
  let already = 0;
  if (plen > dd + S_SLASH_SP.len) {
    already = 1;
    let i = 0;
    while (i < dd) { if (mwrk[W_TMP + i] != min[i]) { already = 0; break; } i += 1; }
    if (already == 1) {
      let j = 0;
      while (j < S_SLASH_SP.len) { if (mwrk[W_TMP + dd + j] != cd[S_SLASH_SP.off + j]) { already = 0; break; } j += 1; }
    }
  }
  if (already == 1) { return 0; }

  let bo = -1;
  let pos = w_find_cd(W_TMP, plen, S_LEG_V4.off, S_LEG_V4.len);
  if (pos >= 0) { bo = pos + S_LEG_V4.len; }
  if (bo < 0) {
    pos = w_find_cd(W_TMP, plen, S_LEG_RS.off, S_LEG_RS.len);
    if (pos >= 0) { bo = pos + S_LEG_RS.len; }
  }
  if (bo < 0) {
    pos = w_find_cd(W_TMP, plen, S_LEG_CV4.off, S_LEG_CV4.len);
    if (pos >= 0) { bo = pos + S_LEG_CV4.len; }
  }
  if (bo < 0) { return 0; }
  let bl = plen - bo;
  if (w_is_flat_name(W_TMP + bo, bl) == 0) { return -1; }
  return (bo << 16) | bl;
}

// Normalizes path in min[path_off..path_off+plen] in-place. Returns new length (>0) or -1.
export func normalize_in_spool(path_off, plen) {
  if (plen <= 0 || plen > 3800) { return -1; }
  if (region_len(mwrk) < 73728) { region_grow(mwrk, 73728); }
  let i = 0;
  while (i < plen) { mwrk[W_TMP + i] = min[path_off + i]; i += 1; }
  let cls = classify_spool_rewrite(plen);
  if (cls < 0) { return -1; }
  if (cls == 0) { return plen; }
  let bo = cls >> 16;
  let bl = cls & 65535;
  let dd = mmeta[1];
  if (dd <= 1 || dd + S_SLASH_SP.len + bl > 3900) { return -1; }
  let p = path_off;
  i = 0;
  while (i < dd) { min[p + i] = min[i]; i += 1; }
  p += dd;
  i = 0;
  while (i < S_SLASH_SP.len) { min[p + i] = cd[S_SLASH_SP.off + i]; i += 1; }
  p += S_SLASH_SP.len;
  i = 0;
  while (i < bl) { min[p + i] = mwrk[W_TMP + bo + i]; i += 1; }
  p += bl;
  min[p] = 0;
  return p - path_off;
}
