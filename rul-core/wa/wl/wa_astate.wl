// RS #479 phase 1: WhatsApp app-state sync, building blocks only (textually included into wa_domain_ops after wa_off.wl, and into the
// harness wa_astate_harness.wl). NOTHING here touches the CRM database and nothing is applied: phase 1 only
//   (a) stores the AppStateSyncKeys the primary phone shares (ProtocolMessage type 6, APP_STATE_SYNC_KEY_SHARE) into the session DB
//       (table wa_app_state_keys, already created by wa_store), and
//   (b) provides the crypto of the app-state protocol, verified against known answers (whatsmeow appstate/hash.go + keys.go, whatsapp-rust
//       wacore appstate, WA Web oracle vectors): key expansion, LTHash, value / index / snapshot / patch MACs.
// Phase 2 (IQ w:sync:app:state, snapshot + patches) and phase 3 (apply contact / mute / pin / archive) call these functions.
//
// Algorithms (all big-endian lengths):
//   expand(keyData)     = HKDF-SHA256(ikm=keyData, salt=none, info="WhatsApp Mutation Keys", 160 B)
//                         -> index[0:32] valueEnc[32:64] valueMAC[64:96] snapshotMAC[96:128] patchMAC[128:160]   (block "kb")
//   valueMAC(op,kid,v)  = HMAC-SHA512(valueMAC key, [op+1] || keyID || v || BE64(len(keyID)+1))[0:32]   v = iv || ciphertext, op SET=0 REMOVE=1
//   indexMAC(idx)       = HMAC-SHA256(index key, idx)
//   snapshotMAC         = HMAC-SHA256(snapshotMAC key, ltHash(128) || BE64(version) || name)
//   patchMAC            = HMAC-SHA256(patchMAC key, snapshotMAC || valueMAC of every mutation || BE64(version) || name)
//   LTHash              = 64 little-endian uint16 words; each item is expanded with HKDF-SHA256(item, none, "WhatsApp Patch Integrity", 128 B)
//                         and added to / subtracted from the state, mod 2^16 per word.
// Key shares are accepted ONLY from an own device (peer or mine stanza of the account, see node_message): whatsmeow requires IsFromMe too,
// because whoever controls the keys controls what the CRM would apply in phase 3. Key bytes are never logged, only counts.
//
// Memory: the 16 KiB window 0x007EC000..0x007EFFFF (between HS_RSP and HS_INL), map in wa_layout.wl. Scratch for the MAC builders is passed in
// by the caller as a span, so phase 2 can use a large overlay; the default AS_SCR fits 8 KiB messages. The session-DB part (store + gate + log)
// is in wa_astate_ks.wl so that the harness (wa_astate_harness.wl) only needs wa_crypto + wa_proto.

data AS_S_MUT str "WhatsApp Mutation Keys";
data AS_S_INT str "WhatsApp Patch Integrity";

func as_cd(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = cd[o + i]; i += 1; } return dst + n; }
func as_be64(o, v) { st32be(o, (v >> 32) & 0xFFFFFFFF); st32be(o + 4, v & 0xFFFFFFFF); return o + 8; }

// first LEN field `fno` of the message span sp (using cursor cur), or 0
func as_pbf(sp, fno, cur) {
  pb_init(cur, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(cur, 0, 0, 0);
    if (r <= 0) { return 0; }
    if (ld64le(cur + 24) == fno && ld64le(cur + 32) == 2) { return sp_mk(ld64le(cur + 40), ld64le(cur + 48)); }
  }
  return 0;
}

// ---------- context ----------
// Functions take at most 4 arguments (wlc), so the mutation-key block and the scratch span of the current operation are context words:
// as_use(kb, sc) selects them (kb = 160 B block filled by as_expand_keys, sc = sp_mk(scratch offset, capacity)); 0 / 0 select the defaults
// (AS_KEYS and the 8 KiB window AS_SCR). Every MAC below leaves its result in the first bytes of the scratch span and returns its length (<0 = error).
func as_use(kb, sc) { st64le(AS_KBP, kb); st64le(AS_SCP, sc); return 0; }
func as_kb() { let k = ld64le(AS_KBP); if (k == 0) { return AS_KEYS; } return k; }
func as_sc() { let s = ld64le(AS_SCP); if (s == 0) { return sp_mk(AS_SCR, AS_SCR_CAP); } return s; }

// ---------- HMAC-SHA512 (wa_crypto has no hmac_sha512) ----------
// The message is already in mem at scr+128 (mlen bytes); scr..scr+127 is the pad block. key <= 128 B. out gets 64 B (out must not overlap scr).
// Capacity needed at scr: 128 + max(mlen, 64). Clears the pad block; the caller clears the message.
func as_hmac512p(key, mlen, out, scr) {
  let ko = sp_off(key); let kl = sp_len(key);
  if (kl < 0 || kl > 128 || mlen < 0) { return WA_ERR_ARG; }
  let i = 0;
  while (i < 128) { mem[scr + i] = 0x36; i += 1; }
  i = 0;
  while (i < kl) { mem[scr + i] = mem[ko + i] ^ 0x36; i += 1; }
  let r = wa_crypto::sha512(scr, 128 + mlen, out, 0);
  if (r < 0) { zero(scr, 128); return r; }
  i = 0;
  while (i < 128) { mem[scr + i] = 0x5C; i += 1; }
  i = 0;
  while (i < kl) { mem[scr + i] = mem[ko + i] ^ 0x5C; i += 1; }
  cpy(scr + 128, out, 64);
  r = wa_crypto::sha512(scr, 192, out, 0);
  zero(scr, 192);
  if (r < 0) { return r; }
  return 64;
}

// ---------- keys ----------
// kb (160 B) = expand(key data span). Returns 160 or <0.
func as_expand_keys(kd, kb) {
  let il = as_cd(AS_INFO, AS_S_MUT.off, AS_S_MUT.len) - AS_INFO;
  let r = wa_crypto::hkdf(kd, sp_mk(0, 0), sp_mk(AS_INFO, il), sp_mk(kb, 160));
  if (r < 0) { return r; }
  return 160;
}

// ---------- MACs (result at the start of the scratch span) ----------
// value MAC: first 32 B of HMAC-SHA512(valueMAC key kb+64, [op+1] || kid || data || BE64(len(kid)+1)); data = iv || ciphertext (without the trailing
// 32-byte MAC of the record blob); op SET = 0, REMOVE = 1. Scratch: 64 + 128 + 1 + kidLen + dataLen + 8 bytes. Returns 32.
func as_value_mac(op, kid, data, z) {
  let sc = as_sc(); let scr = sp_off(sc);
  let kl = sp_len(kid); let dl = sp_len(data);
  if (op < 0 || op > 1 || kl <= 0 || kl > 255 || dl < 0) { return WA_ERR_ARG; }
  if (64 + 128 + 1 + kl + dl + 8 > sp_len(sc)) { return WA_ERR_TOO_BIG; }
  let w = scr + 64;
  let p = w + 128;
  mem[p] = op + 1; p += 1;
  cpy(p, sp_off(kid), kl); p += kl;
  cpy(p, sp_off(data), dl); p += dl;
  as_be64(p, kl + 1); p += 8;
  let r = as_hmac512p(sp_mk(as_kb() + 64, 32), p - (w + 128), scr, w);
  zero(w + 128, p - (w + 128));
  zero(scr + 32, 32);
  if (r < 0) { return r; }
  return 32;
}

// index MAC = HMAC-SHA256(index key kb+0, idx); result 32 B at the start of the scratch span
func as_index_mac(idx) {
  let sc = as_sc();
  return wa_crypto::hmac_sha256(sp_mk(as_kb(), 32), idx, sp_off(sc), 0);
}

// snapshot MAC = HMAC-SHA256(kb+96, lthash(128 B at lth) || BE64(version) || name); scratch: 32 + 136 + name
func as_snapshot_mac(lth, version, name, z) {
  let sc = as_sc(); let scr = sp_off(sc); let nl = sp_len(name);
  if (nl < 0 || 32 + 136 + nl > sp_len(sc)) { return WA_ERR_TOO_BIG; }
  let w = scr + 32;
  cpy(w, lth, 128);
  as_be64(w + 128, version);
  cpy(w + 136, sp_off(name), nl);
  let r = wa_crypto::hmac_sha256(sp_mk(as_kb() + 96, 32), sp_mk(w, 136 + nl), scr, 0);
  zero(w, 136 + nl);
  return r;
}

// bytes of a record blob that the patch MAC takes as its "value MAC": WA Web slices the blob with slice(len - 32), so a blob shorter than
// 32 bytes contributes min(len, 32 - len) bytes (0 for an empty one) and a longer blob its last 32.
func as_mac_tail_len(blen) {
  if (blen >= 32) { return 32; }
  if (blen <= 0) { return 0; }
  let k = 32 - blen;
  if (blen < k) { return blen; }
  return k;
}

// patch MAC = HMAC-SHA256(kb+128, snapshotMAC || value-MAC tails of every mutation || BE64(version) || name). head = span of
// (snapshotMAC (32 B) || the tails, concatenated), built by the caller. scratch: 32 + head + 8 + name
func as_patch_mac(head, version, name, z) {
  let sc = as_sc(); let scr = sp_off(sc); let hl = sp_len(head); let nl = sp_len(name);
  if (hl < 32 || nl < 0 || 32 + hl + 8 + nl > sp_len(sc)) { return WA_ERR_TOO_BIG; }
  let w = scr + 32;
  cpy(w, sp_off(head), hl);
  as_be64(w + hl, version);
  cpy(w + hl + 8, sp_off(name), nl);
  let r = wa_crypto::hmac_sha256(sp_mk(as_kb() + 128, 32), sp_mk(w, hl + 8 + nl), scr, 0);
  zero(w, hl + 8 + nl);
  return r;
}

// ---------- LTHash ----------
// state (128 B at hash) +=/-= expand(item). sub = 1 subtracts. 0 or <0.
func as_lth_op(hash, item, ilen, sub) {
  let il = as_cd(AS_INFO, AS_S_INT.off, AS_S_INT.len) - AS_INFO;
  let r = wa_crypto::hkdf(sp_mk(item, ilen), sp_mk(0, 0), sp_mk(AS_INFO, il), sp_mk(AS_LTHB, 128));
  if (r < 0) { return r; }
  let i = 0;
  while (i < 128) {
    let a = mem[hash + i] | (mem[hash + i + 1] << 8);
    let b = mem[AS_LTHB + i] | (mem[AS_LTHB + i + 1] << 8);
    let c = 0;
    if (sub != 0) { c = (a - b) & 0xFFFF; } else { c = (a + b) & 0xFFFF; }
    mem[hash + i] = c & 255;
    mem[hash + i + 1] = (c >> 8) & 255;
    i += 2;
  }
  zero(AS_LTHB, 128);
  return 0;
}

// subtract-then-add: rem / add are spans over arrays of 32-byte value MACs (len = 32 * count). 0 or <0.
func as_lth_apply(hash, rem, add, z) {
  let i = 0; let n = sp_len(rem) / 32;
  while (i < n) {
    let r = as_lth_op(hash, sp_off(rem) + i * 32, 32, 1);
    if (r < 0) { return r; }
    i += 1;
  }
  i = 0; n = sp_len(add) / 32;
  while (i < n) {
    let r = as_lth_op(hash, sp_off(add) + i * 32, 32, 0);
    if (r < 0) { return r; }
    i += 1;
  }
  return 0;
}

// ---------- key share (ProtocolMessage type 6) ----------
// ks = AppStateSyncKeyShare. Fills AS_KTAB with the well-formed keys (AppStateSyncKey: keyId{keyId bytes} = 1.1, keyData{keyData bytes} = 2.1,
// id 1..32 B, data exactly 32 B). Returns how many (0..AS_KMAX) or <0 on a broken protobuf. Malformed keys are skipped and counted in AS_NBAD.
func as_ks_parse(ks) {
  let n = 0;
  pb_init(AS_CUR0, sp_off(ks), sp_len(ks), 0);
  while (1) {
    let r = pb_next(AS_CUR0, 0, 0, 0);
    if (r < 0) { return WA_ERR_PROTO; }
    if (r == 0) { break; }
    if (ld64le(AS_CUR0 + 24) == 1 && ld64le(AS_CUR0 + 32) == 2) {
      let key = sp_mk(ld64le(AS_CUR0 + 40), ld64le(AS_CUR0 + 48));
      let kidm = as_pbf(key, 1, AS_CUR1);
      let kdm = as_pbf(key, 2, AS_CUR1);
      let kid = 0; let kd = 0;
      if (kidm != 0) { kid = as_pbf(kidm, 1, AS_CUR2); }
      if (kdm != 0) { kd = as_pbf(kdm, 1, AS_CUR2); }
      if (kid == 0 || kd == 0 || sp_len(kid) < 1 || sp_len(kid) > AS_KIDMAX || sp_len(kd) != AS_KDLEN) {
        st64le(AS_NBAD, ld64le(AS_NBAD) + 1);
      } else if (n < AS_KMAX) {
        let e = AS_KTAB + n * AS_KESZ;
        st64le(e, sp_len(kid));
        st64le(e + 8, sp_len(kd));
        cpy(e + 16, sp_off(kid), sp_len(kid));
        cpy(e + 64, sp_off(kd), sp_len(kd));
        n += 1;
      }
    }
  }
  return n;
}
