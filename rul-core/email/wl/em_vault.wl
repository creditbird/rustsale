module em_vault;
cap FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: Encrypted Email Secret Vault (AES-256-GCM via libcrypto.so.3 + common/secret_vault.rul).
// - Master key (32 random bytes from getrandom) stored base64-encoded under secret name `email_vault_key`.
// - Account passwords stored as BASE64(12-byte random nonce || ciphertext || 16-byte GCM tag) under `email_acc_<id>`.
// - AAD = 8-byte little-endian `channel_account_id`.
// - Zero plaintext in DB/logs; immediately zeroizes key, nonce, sv.val, base64.in/out after every operation.

region sv_cfg "sv.cfg" 0 u8 16384 import;
region sv_name "sv.name" 1 u8 256 import;
region sv_val "sv.val" 2 u8 131072 import;
region sv_meta "sv.meta" 3 i64 64 import;
region b64_in "base64.in" 4 u8 67108864 import;
region b64_out "base64.out" 5 u8 67108864 import;
region mem "em.mem" 6 u8 33554432 export;
region io "em.io" 7 u8 50331648 export;
region aux "em.aux" 8 u8 65536 export;
region st "em.st" 9 i64 8192 export;

import sv::init(0) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::configure(3) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::zero(0) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::get(1) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::set(2) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::delete(1) @sv_cfg,sv_name,sv_val,sv_meta;
import base64::init(0) @b64_in,b64_out;
import base64::encode(3) @b64_in,b64_out;
import base64::decode(3) @b64_in,b64_out;

ffi c_getrandom "libc.so.6" "getrandom" (mut, i, i) -> i64;
ffi evp_new "libcrypto.so.3" "EVP_CIPHER_CTX_new" () -> i64;
ffi evp_free "libcrypto.so.3" "EVP_CIPHER_CTX_free" (i) -> void;
ffi evp_gcm "libcrypto.so.3" "EVP_aes_256_gcm" () -> i64;
ffi evp_enc_init "libcrypto.so.3" "EVP_EncryptInit_ex" (i, i, i, ro, ro) -> i32;
ffi evp_enc_upd "libcrypto.so.3" "EVP_EncryptUpdate" (i, mut, mut, ro, i) -> i32;
ffi evp_enc_fin "libcrypto.so.3" "EVP_EncryptFinal_ex" (i, mut, mut) -> i32;
ffi evp_dec_init "libcrypto.so.3" "EVP_DecryptInit_ex" (i, i, i, ro, ro) -> i32;
ffi evp_dec_upd "libcrypto.so.3" "EVP_DecryptUpdate" (i, mut, mut, ro, i) -> i32;
ffi evp_dec_fin "libcrypto.so.3" "EVP_DecryptFinal_ex" (i, mut, mut) -> i32;
ffi evp_ctrl "libcrypto.so.3" "EVP_CIPHER_CTX_ctrl" (i, i, i, mut) -> i32;

data K_MKEY_NAME str "email_vault_key";
data K_ACC_PFX str "email_acc_";
data K_PMKEY_NAME str "proxy_vault_key";
data K_PACC_PFX str "proxy_acc_";

include "em_layout.wl";

// Vault scratch layout inside M_VAULT_SCR (16 KiB in em.mem, read-only during EVP calls):
const VS_KEY = 0x01F000;     // 32 B master key
const VS_NONCE = 0x01F040;   // 12 B random nonce
const VS_AAD = 0x01F060;     // 8 B LE channel_account_id
const VS_CT_IN = 0x01F080;   // up to 8192 B ciphertext / plaintext input
// Output buffers in em.io (disjoint from em.mem and em.aux so 0 aliasing!):
const VIO_OUT = 0x038000;    // up to 8192 B ciphertext / plaintext output
// Output len & GCM tag in em.aux[AUX_CRYPTO..] (disjoint from em.io and em.mem!):
const VAX_OLEN = 0x0C00;     // 4 B outlen1
const VAX_OLEN2 = 0x0C04;    // 4 B outlen2
const VAX_TAG = 0x0C10;      // 16 B GCM tag
const VAX_RAND = 0x0C30;     // 32 B random bytes

func wipe_b64(n) {
  let l1 = region_len(b64_in);
  let l2 = region_len(b64_out);
  let m1 = n < l1 ? n : l1;
  let m2 = n < l2 ? n : l2;
  let i = 0;
  while (i < m1) { b64_in[i] = 0; i += 1; }
  i = 0;
  while (i < m2) { b64_out[i] = 0; i += 1; }
  return 0;
}

func wipe_vault_scratch() {
  m_zero(M_VAULT_SCR, 12288);
  let i = 0;
  while (i < 8192) { io[VIO_OUT + i] = 0; i += 1; }
  aux_zero(AUX_CRYPTO, 256);
  sv::zero();
  wipe_b64(12288);
  return 0;
}

func set_sv_name_cd(coff, clen) {
  let i = 0;
  while (i < clen) { sv_name[i] = cd[coff + i]; i += 1; }
  return clen;
}

func set_sv_pfx_name(pfx_off, pfx_len, acc_id) {
  let p = m_ap_cd(M_TMP3, pfx_off, pfx_len);
  p = m_ap_i(p, acc_id);
  let n = p - M_TMP3;
  let i = 0;
  while (i < n) { sv_name[i] = mem[M_TMP3 + i]; i += 1; }
  return n;
}

func set_sv_acc_name(acc_id) {
  return set_sv_pfx_name(K_ACC_PFX.off, K_ACC_PFX.len, acc_id);
}

func fill_random(aux_off, len) {
  let got = 0;
  while (got < len) {
    let r = c_getrandom(@aux(aux_off + got, len - got), len - got, 0);
    if (r <= 0) { return -1; }
    got += r;
  }
  return 0;
}

export func init() {
  if (region_len(mem) < 0x220000) { region_new(mem, 0x220000); }
  if (region_len(io) < 0x080000) { region_new(io, 0x080000); }
  if (region_len(aux) < EM_AUX_MAX) { region_new(aux, EM_AUX_MAX); }
  if (region_len(st) < EM_ST_MAX) { region_new(st, EM_ST_MAX); }
  sv::init();
  base64::init();
  st[ST_INIT] = 1;
  return 0;
}

// backend: 0=keyring, 1=env, 2=file; sdir at mem[sdir_off..sdir_off+sdir_len)
export func configure(backend, sdir_off, sdir_len) {
  let i = 0;
  while (i < sdir_len) { sv_cfg[i] = mem[sdir_off + i]; i += 1; }
  st[ST_SSTORE] = backend;
  return sv::configure(backend, sdir_len, 0);
}

// Loads 32-byte master key into mem[VS_KEY..VS_KEY+32). Creates & saves one if absent.
func load_or_create_mkey_cd(mkey_off, mkey_len) {
  let nlen = set_sv_name_cd(mkey_off, mkey_len);
  let gl = sv::get(nlen);
  if (gl > 0 && gl <= 128) {
    let i = 0;
    while (i < gl) { b64_in[i] = sv_val[i]; i += 1; }
    sv::zero();
    let dl = base64::decode(0, gl, 0);
    if (dl == 32) {
      i = 0;
      while (i < 32) { mem[VS_KEY + i] = b64_out[i]; i += 1; }
      wipe_b64(128);
      return 0;
    }
    wipe_b64(128);
    return -1;
  }
  sv::zero();
  // Create new 32-byte random master key (only if backend is writable, i.e. not env=1)
  if (st[ST_SSTORE] == 1) { return -2; }
  if (fill_random(VAX_RAND, 32) < 0) { return -3; }
  let i = 0;
  while (i < 32) {
    mem[VS_KEY + i] = aux[VAX_RAND + i];
    b64_in[i] = aux[VAX_RAND + i];
    aux[VAX_RAND + i] = 0;
    i += 1;
  }
  let el = base64::encode(0, 32, 0);
  if (el <= 0) { wipe_vault_scratch(); return -4; }
  i = 0;
  while (i < el) { sv_val[i] = b64_out[i]; i += 1; }
  wipe_b64(128);
  set_sv_name_cd(mkey_off, mkey_len);
  let sr = sv::set(mkey_len, el);
  sv::zero();
  if (sr < 0) { m_zero(VS_KEY, 32); return sr; }
  return 0;
}

// Encrypts plaintext at mem[pt_off..pt_off+pt_len) with AES-256-GCM (12B nonce || ct || 16B tag,
// AAD = 8B LE acc_id) and stores under <pfx><acc_id> using master key <mkey>.
// Always wipes plaintext input and all intermediate buffers before returning!
func store_secret_with_keys(mkey_sp, pfx_sp, acc_id, pt_sp) {
  let mkey_off = sp_off(mkey_sp); let mkey_len = sp_len(mkey_sp);
  let pfx_off = sp_off(pfx_sp); let pfx_len = sp_len(pfx_sp);
  let pt_off = sp_off(pt_sp); let pt_len = sp_len(pt_sp);
  if (acc_id <= 0 || pt_len <= 0 || pt_len > 8192) {
    if (pt_len > 0 && pt_len <= 8192) { m_zero(pt_off, pt_len); }
    return -1;
  }
  if (load_or_create_mkey_cd(mkey_off, mkey_len) < 0) {
    m_zero(pt_off, pt_len);
    wipe_vault_scratch();
    return -2;
  }
  if (fill_random(VAX_RAND, 12) < 0) {
    m_zero(pt_off, pt_len);
    wipe_vault_scratch();
    return -3;
  }
  let i = 0;
  while (i < 12) { mem[VS_NONCE + i] = aux[VAX_RAND + i]; aux[VAX_RAND + i] = 0; i += 1; }
  m_st64le(VS_AAD, acc_id);
  m_cpy(VS_CT_IN, pt_off, pt_len);
  // Immediately wipe caller's plaintext buffer
  m_zero(pt_off, pt_len);

  let ctx = evp_new();
  if (ctx == 0) { wipe_vault_scratch(); return -4; }
  let ok = 0;
  let out1 = 0;
  let out2 = 0;
  let ciph = evp_gcm();
  if (evp_enc_init(ctx, ciph, 0, @mem(VS_KEY, 32), @mem(VS_NONCE, 12)) == 1) {
    if (evp_enc_upd(ctx, @null, @aux(VAX_OLEN, 4), @mem(VS_AAD, 8), 8) == 1) {
      if (evp_enc_upd(ctx, @io(VIO_OUT, 8192), @aux(VAX_OLEN, 4), @mem(VS_CT_IN, pt_len), pt_len) == 1) {
        out1 = aux_ld32le(VAX_OLEN);
        if (evp_enc_fin(ctx, @io(VIO_OUT + out1, 8192 - out1), @aux(VAX_OLEN2, 4)) == 1) {
          out2 = aux_ld32le(VAX_OLEN2);
          if (evp_ctrl(ctx, 16, 16, @aux(VAX_TAG, 16)) == 1) {
            ok = 1;
          }
        }
      }
    }
  }
  evp_free(ctx);
  if (ok == 0) { wipe_vault_scratch(); return -5; }

  let tot_ct = out1 + out2;
  // Assemble raw = nonce(12) || ct(tot_ct) || tag(16) in b64_in
  i = 0;
  while (i < 12) { b64_in[i] = mem[VS_NONCE + i]; i += 1; }
  i = 0;
  while (i < tot_ct) { b64_in[12 + i] = io[VIO_OUT + i]; i += 1; }
  i = 0;
  while (i < 16) { b64_in[12 + tot_ct + i] = aux[VAX_TAG + i]; i += 1; }
  let raw_len = 12 + tot_ct + 16;
  let b64_len = base64::encode(0, raw_len, 0);
  if (b64_len <= 0 || b64_len > 12288) { wipe_vault_scratch(); return -6; }

  i = 0;
  while (i < b64_len) { sv_val[i] = b64_out[i]; i += 1; }
  let nlen = set_sv_pfx_name(pfx_off, pfx_len, acc_id);
  let sr = sv::set(nlen, b64_len);
  wipe_vault_scratch();
  if (sr < 0) { return sr; }
  return 0;
}

// Encrypts plaintext at mem[pt_off..pt_off+pt_len) and stores in secret_vault under email_acc_<acc_id>.
export func store_secret(acc_id, pt_off, pt_len) {
  return store_secret_with_keys(sp_mk(K_MKEY_NAME.off, K_MKEY_NAME.len), sp_mk(K_ACC_PFX.off, K_ACC_PFX.len), acc_id, sp_mk(pt_off, pt_len));
}

// Wave 4 (B2): Encrypts proxy user:pass and stores under proxy_acc_<acc_id> using proxy_vault_key (0600, byte-compatible with daemon_w4.wl).
export func store_proxy_secret(acc_id, pt_off, pt_len) {
  return store_secret_with_keys(sp_mk(K_PMKEY_NAME.off, K_PMKEY_NAME.len), sp_mk(K_PACC_PFX.off, K_PACC_PFX.len), acc_id, sp_mk(pt_off, pt_len));
}

func load_secret_with_keys(mkey_sp, pfx_sp, acc_id, dst_sp) {
  let mkey_off = sp_off(mkey_sp); let mkey_len = sp_len(mkey_sp);
  let pfx_off = sp_off(pfx_sp); let pfx_len = sp_len(pfx_sp);
  let dst_off = sp_off(dst_sp); let dst_cap = sp_len(dst_sp);
  if (acc_id <= 0 || dst_cap <= 0) { return -1; }
  // Load master key (do NOT create a new one on read!)
  let nlen = set_sv_name_cd(mkey_off, mkey_len);
  let mgl = sv::get(nlen);
  if (mgl <= 0 || mgl > 128) { wipe_vault_scratch(); return -2; }
  let i = 0;
  while (i < mgl) { b64_in[i] = sv_val[i]; i += 1; }
  sv::zero();
  let mdl = base64::decode(0, mgl, 0);
  if (mdl != 32) { wipe_vault_scratch(); return -3; }
  i = 0;
  while (i < 32) { mem[VS_KEY + i] = b64_out[i]; i += 1; }
  wipe_b64(128);

  // Load ciphertext
  let anlen = set_sv_pfx_name(pfx_off, pfx_len, acc_id);
  let cgl = sv::get(anlen);
  if (cgl <= 0 || cgl > 12288) { wipe_vault_scratch(); return -4; }
  i = 0;
  while (i < cgl) { b64_in[i] = sv_val[i]; i += 1; }
  sv::zero();
  let raw_len = base64::decode(0, cgl, 0);
  if (raw_len < 29 || raw_len > 8224) { wipe_vault_scratch(); return -5; }
  let ct_len = raw_len - 28;
  if (ct_len > dst_cap) { wipe_vault_scratch(); return -6; }

  // Split raw -> nonce(12) in mem[VS_NONCE], ct in mem[VS_CT_IN], tag(16) in aux[VAX_TAG]
  i = 0;
  while (i < 12) { mem[VS_NONCE + i] = b64_out[i]; i += 1; }
  i = 0;
  while (i < ct_len) { mem[VS_CT_IN + i] = b64_out[12 + i]; i += 1; }
  i = 0;
  while (i < 16) { aux[VAX_TAG + i] = b64_out[12 + ct_len + i]; i += 1; }
  wipe_b64(raw_len + 64);
  m_st64le(VS_AAD, acc_id);

  let ctx = evp_new();
  if (ctx == 0) { wipe_vault_scratch(); return -7; }
  let ok = 0;
  let out1 = 0;
  let out2 = 0;
  let ciph = evp_gcm();
  if (evp_dec_init(ctx, ciph, 0, @mem(VS_KEY, 32), @mem(VS_NONCE, 12)) == 1) {
    if (evp_dec_upd(ctx, @null, @aux(VAX_OLEN, 4), @mem(VS_AAD, 8), 8) == 1) {
      if (evp_dec_upd(ctx, @io(VIO_OUT, 8192), @aux(VAX_OLEN, 4), @mem(VS_CT_IN, ct_len), ct_len) == 1) {
        out1 = aux_ld32le(VAX_OLEN);
        if (evp_ctrl(ctx, 17, 16, @aux(VAX_TAG, 16)) == 1) {
          if (evp_dec_fin(ctx, @io(VIO_OUT + out1, 8192 - out1), @aux(VAX_OLEN2, 4)) == 1) {
            out2 = aux_ld32le(VAX_OLEN2);
            ok = 1;
          }
        }
      }
    }
  }
  evp_free(ctx);
  if (ok == 0) { wipe_vault_scratch(); return -8; }

  let pt_len = out1 + out2;
  if (pt_len <= 0 || pt_len > dst_cap) { wipe_vault_scratch(); return -9; }
  i = 0;
  while (i < pt_len) { mem[dst_off + i] = io[VIO_OUT + i]; i += 1; }
  wipe_vault_scratch();
  return pt_len;
}

// Decrypts email_acc_<acc_id> into mem[dst_off..dst_off+len). Returns plaintext len (>0) or <0.
export func load_secret(acc_id, dst_off, dst_cap) {
  return load_secret_with_keys(sp_mk(K_MKEY_NAME.off, K_MKEY_NAME.len), sp_mk(K_ACC_PFX.off, K_ACC_PFX.len), acc_id, sp_mk(dst_off, dst_cap));
}

// Wave 4: Decrypts proxy_acc_<acc_id> using master key proxy_vault_key (AES-256-GCM).
export func load_proxy_secret(acc_id, dst_off, dst_cap) {
  return load_secret_with_keys(sp_mk(K_PMKEY_NAME.off, K_PMKEY_NAME.len), sp_mk(K_PACC_PFX.off, K_PACC_PFX.len), acc_id, sp_mk(dst_off, dst_cap));
}

export func has_secret(acc_id) {
  if (acc_id <= 0) { return 0; }
  let nlen = set_sv_acc_name(acc_id);
  let gl = sv::get(nlen);
  sv::zero();
  return gl > 0 ? 1 : 0;
}

export func delete_secret(acc_id) {
  if (acc_id <= 0) { return 0; }
  let nlen = set_sv_acc_name(acc_id);
  let r = sv::delete(nlen);
  sv::zero();
  return r;
}
