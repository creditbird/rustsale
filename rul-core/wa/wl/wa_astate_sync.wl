// RS #479 phase 2 (A1): WhatsApp app-state sync engine (textually included into wa_domain_ops after wa_astate_ks.wl).
// Phase 1 (wa_astate.wl) has the keys and the MAC / LTHash primitives; this file runs the protocol (whatsmeow appstate/decode.go + hash.go,
// whatsapp-rust wacore appstate):
//   <iq id="as-N" type="set" xmlns="w:sync:app:state" to="s.whatsapp.net"><sync><collection name="<c>" version="<V>" return_snapshot="false"/></sync></iq>
//   (return_snapshot="true" when nothing is stored for the collection yet, like whatsmeow / Baileys)
//   answer <iq type="result"><sync><collection name version [type="error"] [has_more_patches="true"]><patches><patch>SyncdPatch</patch>...</patches>
//   [<snapshot>ExternalBlobReference</snapshot>]</collection></sync></iq>
// SyncdPatch = {1 version{1}, 2 mutations*, 3 externalMutations, 4 snapshotMac, 5 patchMac, 6 keyId{1}}; SyncdMutation = {1 operation, 2 record{1 index{1 blob},
// 2 value{1 blob}, 3 keyId}}. Every patch is verified in full BEFORE anything is applied, inside ONE rustsale.db transaction (wa_astdb.wl):
//   1. version == stored version + 1 (older = replay, skipped; newer = a gap, collection given up for this boot)
//   2. per mutation: value MAC (HMAC-SHA512 over op, key id, iv || ciphertext) == the last 32 B of the blob, AES-256-CBC decrypt, index MAC
//      (HMAC-SHA256 of the plaintext index) == record.index.blob, LTHash -= previous value MAC of that index, += this one (SET) / only -= (REMOVE)
//   3. snapshotMAC (over the new LTHash) and patchMAC (over snapshotMAC + every value MAC + version + name) == the patch fields
//   4. only then COMMIT: version, LTHash, index->valueMAC map AND the CRM changes (mute / pin / archive / contact) become visible together.
// Any failed check ROLLBACKs the whole patch (nothing applied), logs a counted line (never a key, a jid or a name) and gives the collection up.
// A2 (snapshots): a <snapshot> answer (ExternalBlobReference {1 mediaKey, 2 directPath, 5 fileSha256, 6 fileEncSha256}) is STAGED at AX_RF by ax_on_iq and
// downloaded by ax_tick through the history-sync download (hs_download + hs_open2 kind 1: sha256(enc), HKDF "WhatsApp App State Keys", MAC, AES, sha256(plain),
// no zlib) when the history sync is idle. ax_snap_apply verifies SyncdSnapshot {1 version, 2 records*, 3 mac, 4 keyId} in ONE transaction: every record's value MAC
// + index MAC + LTHash, then HMAC-SHA256(snapshotMAC key, LTHash || version || name) == snapshot.mac; only then the old MAC map is replaced and the
// CRM changes (mute / pin / contact, never archive) commit together with the version. Any failure ROLLBACKs. NOT handled (AS-E5): externalMutations, a record
// whose key id differs from the snapshot's, more than AX_SNAP_MAX records or more than AX_SNAP_MS ms of work.
// Same machinery as wa_grp.wl: only when the outbox is idle and the link is online, one IQ in flight, rate-limited, every failure swallowed here.
// Memory: state words + small buffers at AX_* (wa_layout.wl); the big buffers (head of the patch MAC, MAC scratch, decrypted action) overlay L_WC,
// the login / connect scratch, which is never used while a patch is processed (processing is synchronous inside the IQ handler).

data AX_S_ID str "as-";
data AX_S_NS str "w:sync:app:state";
data AX_S_SYNC str "sync";
data AX_S_COLL str "collection";
data AX_S_PATS str "patches";
data AX_S_PAT str "patch";
data AX_S_SNAP str "snapshot";
data AX_S_NAME str "name";
data AX_S_RSNAP str "return_snapshot";
data AX_S_FALSE str "false";
data AX_S_TRUE str "true";
const AX_SNAP_MAX = 60000;      // records of one snapshot
const AX_SNAP_MS = 40000;       // wall-clock budget of the verification of one snapshot
const AX_SNAP_RETRY = 3;        // transient download failures per boot
data AX_S_HAS str "has_more_patches";
data AX_S_SRVSYNC str "server_sync";
data AX_N0 str "critical_block";
data AX_N1 str "critical_unblock_low";
data AX_N2 str "regular_high";
data AX_N3 str "regular_low";
data AX_N4 str "regular";
data AX_J_MUTE str "mute";
data AX_J_PIN str "pin_v1";
data AX_J_ARC str "archive";
data AX_J_CON str "contact";
data AX_E_OFF str "RUSTSALE_WA_APPSTATE_SYNC";
data AX_E_WARM str "RUSTSALE_WA_APPSTATE_WARMUP_MS";
data AX_E_GAP str "RUSTSALE_WA_APPSTATE_GAP_MS";
data AX_E_RTRY str "RUSTSALE_WA_APPSTATE_RETRY_MS";
data AX_E_SNAPMS str "RUSTSALE_WA_APPSTATE_SNAP_MS";

func ax_env_int(d, dn, def, lh) {
  let lo = sp_off(lh); let hi = sp_len(lh);
  let n = env_get(d, dn, AX_VSTR, 16);
  if (n <= 0) { return def; }
  let v = js_int(AX_VSTR, n);
  if (v < 0) { return def; }
  if (v < lo) { return lo; }
  if (v > hi) { return hi; }
  return v;
}

func ax_cfg() {
  if (ld64le(AX_CFG_OK) != 0) { return 0; }
  st64le(AX_CFG_OK, 1);
  let off = env_get(AX_E_OFF.off, AX_E_OFF.len, AX_VSTR, 8);
  if (off == 1 && mem[AX_VSTR] == 48) { st64le(AX_C_OFF, 1); }
  st64le(AX_C_WARM, ax_env_int(AX_E_WARM.off, AX_E_WARM.len, 25000, sp_mk(0, 3600000)));
  st64le(AX_C_GAP, ax_env_int(AX_E_GAP.off, AX_E_GAP.len, 2000, sp_mk(0, 86400000)));
  st64le(AX_C_RTRY, ax_env_int(AX_E_RTRY.off, AX_E_RTRY.len, 120000, sp_mk(0, 3600000)));
  st64le(AX_C_SNAPMS, ax_env_int(AX_E_SNAPMS.off, AX_E_SNAPMS.len, AX_SNAP_MS, sp_mk(1, 600000)));
  return 0;
}

// collection `ci` (0..4) -> sp_mk(literal offset, length) of its name
func ax_nd(ci) {
  let d = AX_N0.off; let n = AX_N0.len;
  if (ci == 1) { d = AX_N1.off; n = AX_N1.len; }
  else if (ci == 2) { d = AX_N2.off; n = AX_N2.len; }
  else if (ci == 3) { d = AX_N3.off; n = AX_N3.len; }
  else if (ci == 4) { d = AX_N4.off; n = AX_N4.len; }
  return sp_mk(d, n);
}

// collection `ci` -> its name at AX_NAME (+ AX_NML). Returns the length. (Only called while no query is in flight.)
func ax_name(ci) {
  let nd = ax_nd(ci);
  ap_cd(AX_NAME, sp_off(nd), sp_len(nd));
  st64le(AX_NML, sp_len(nd));
  return sp_len(nd);
}

// a live event says collections changed (bit i = collection i); honoured after the minimum gap
func ax_hint(mask) { st64le(AX_WANT, ld64le(AX_WANT) | (mask & 31)); return 0; }

// connection lost / stopped: a query in flight is lost, the warm-up is re-armed for the next connect
func ax_reset() {
  if (ld64le(AX_ST) == 1) { dl_as_err(503, ld64le(AX_CI)); }
  st64le(AX_ST, 0);
  st64le(AX_WARM, 0);
  st64le(AX_SOWN, 0);
  if (ld64le(AX_SNP) != 0) { zero(AX_RF, 2048); st64le(AX_SNP, 0); }
  return 0;
}

// no answer within the deadline: logged, retried only after a new hint / reconnect
func ax_guard(now) {
  if (ld64le(AX_ST) != 1 || now <= ld64le(AX_DL)) { return 0; }
  st64le(AX_ST, 0);
  let ci = ld64le(AX_CI);
  st64le(AX_WANT, ld64le(AX_WANT) & (31 ^ (1 << ci)));
  dl_as_err(408, ci);
  return 0;
}

// <iq id type="set" xmlns="w:sync:app:state" to="s.whatsapp.net"><sync><collection name version return_snapshot="false"/></sync></iq>. 0 sent / -1
func ax_send(now, ci, ver) {
  let p = ap_cd(AX_IQID, AX_S_ID.off, AX_S_ID.len);
  st64le(AX_IQN, ld64le(AX_IQN) + 1);
  p = ap_i(p, ld64le(AX_IQN));
  st64le(AX_IQL, p - AX_IQID);
  let vp = ap_i(AX_VSTR, ver);
  let q = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(AX_IQID, ld64le(AX_IQL)));
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_SET.off, T_SET.len));
  q = tp_a_cc(q, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(AX_S_NS.off, AX_S_NS.len));
  q = tp_a_cc(q, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  q = tp_body_cnt(q, 1);
  q = tp_node(q, AX_S_SYNC.off, AX_S_SYNC.len, 3);
  q = tp_body_cnt(q, 1);
  q = tp_node(q, AX_S_COLL.off, AX_S_COLL.len, 3 << 8);
  q = tp_a_cm(q, sp_mk(AX_S_NAME.off, AX_S_NAME.len), sp_mk(AX_NAME, ld64le(AX_NML)));
  q = tp_a_cm(q, sp_mk(U_VERSION.off, U_VERSION.len), sp_mk(AX_VSTR, vp - AX_VSTR));
  if (ver == 0) { q = tp_a_cc(q, sp_mk(AX_S_RSNAP.off, AX_S_RSNAP.len), sp_mk(AX_S_TRUE.off, AX_S_TRUE.len)); }
  else { q = tp_a_cc(q, sp_mk(AX_S_RSNAP.off, AX_S_RSNAP.len), sp_mk(AX_S_FALSE.off, AX_S_FALSE.len)); }
  if (wa_ws::ws_send_node(sp_mk(L_WB, q - L_WB)) < 0) { return 0 - 1; }
  st64le(AX_CI, ci);
  st64le(AX_ST, 1);
  st64le(AX_DL, now + 30000);
  return 0;
}

// Idle step (called by ob_tick when no outbox job is waiting). 1 = an IQ was sent this tick. Never fails the caller.
func ax_tick(now) {
  if (ld64le(AX_ST) != 0) { return 0; }
  ax_cfg();
  if (ld64le(AX_C_OFF) != 0) { return 0; }
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { return 0; }
  if (ld64le(AX_WARM) == 0) {
    st64le(AX_WARM, 1);
    st64le(AX_WANT, 31);
    st64le(AX_NEXT, now + ld64le(AX_C_WARM));
    return 0;
  }
  if (ld64le(AX_SOWN) == 0) {
    // N1 (PR #518): the state of this account id belongs to ONE phone number; another number (or no owner on record) = state + MAC map deleted
    let uo = ld64le(SUP_USER);
    if (uo <= 0) { return 0; }
    let orr = wa_db_bridge::db_ax_owner(acc, uo);
    wa_db_bridge::db_close();
    if (orr < 0) { st64le(AX_NEXT, now + 60000); return 0; }
    st64le(AX_SOWN, 1);
    if (orr == 1) { dl_as_owner(); }
  }
  if (ld64le(AX_SNP) != 0) { return ax_snap_run(now, acc); }
  let want = ld64le(AX_WANT) & (31 ^ ld64le(AX_FAIL));
  if (want == 0 || now < ld64le(AX_NEXT)) { return 0; }
  let ci = 0;
  while (((want >> ci) & 1) == 0) { ci += 1; }
  st64le(AX_ACC, acc);
  let nl = ax_name(ci);
  let ver = wa_db_bridge::db_ax_ver(acc, sp_mk(AX_NAME, nl));
  wa_db_bridge::db_close();
  st64le(AX_NEXT, now + ld64le(AX_C_GAP));
  if (ver < 0) {
    st64le(AX_WANT, ld64le(AX_WANT) & (31 ^ (1 << ci)));
    dl_as_err(0 - ver, ci);
    return 0;
  }
  if (ax_send(now, ci, ver) < 0) { return 0; }
  return 1;
}

// ---------- index JSON + action decode ----------
// ix = the plaintext index (a JSON array text such as ["mute","84901234567@s.whatsapp.net"]). Returns the action kind (1 mute, 2 pin, 3 archive,
// 4 contact, 0 = not an action the CRM applies) and stores the jid span at AX_ACT + 24. No escapes are accepted (a jid never has one).
func ax_parse_index(ix) {
  let o = sp_off(ix); let n = sp_len(ix);
  if (n < 8 || n > 400) { return 0; }
  if (mem[o] != 91 || mem[o + 1] != 34) { return 0; }
  let i = 2; let a0 = 2;
  while (i < n && mem[o + i] != 34) { if (mem[o + i] == 92) { return 0; } i += 1; }
  if (i >= n) { return 0; }
  let al = i - a0;
  let kind = 0;
  if (eq_mem_cd(o + a0, al, AX_J_MUTE.off, AX_J_MUTE.len)) { kind = 1; }
  else if (eq_mem_cd(o + a0, al, AX_J_PIN.off, AX_J_PIN.len)) { kind = 2; }
  else if (eq_mem_cd(o + a0, al, AX_J_ARC.off, AX_J_ARC.len)) { kind = 3; }
  else if (eq_mem_cd(o + a0, al, AX_J_CON.off, AX_J_CON.len)) { kind = 4; }
  if (kind == 0) { return 0; }
  i += 1;
  if (i + 2 >= n || mem[o + i] != 44 || mem[o + i + 1] != 34) { return 0; }
  i += 2;
  let j0 = i;
  while (i < n && mem[o + i] != 34) { if (mem[o + i] == 92) { return 0; } i += 1; }
  if (i >= n || i == j0) { return 0; }
  st64le(AX_ACT + 24, sp_mk(o + j0, i - j0));
  return kind;
}

// v = SyncActionValue. Fills AX_ACT (+0 kind +8 flag +16 time ms +32 name span); 1 when there is an action to apply, 0 otherwise.
//   mute 4{1 muted, 2 muteEndTimestamp (ms, <= 0 = no end)}  pin 5{1 pinned} (+ value.1 timestamp ms)  archive 17{1 archived}  contact 3{1 fullName, 2 firstName}
func ax_decode(kind, v) {
  st64le(AX_ACT, kind); st64le(AX_ACT + 8, 0); st64le(AX_ACT + 16, 0); st64le(AX_ACT + 32, 0);
  if (kind == 1) {
    let s = as_pbf(v, 4, AS_CUR1);
    if (s == 0) { return 0; }
    if (pb_getv(s, 1, AS_CUR2) > 0) { st64le(AX_ACT + 8, 1); }
    let e = pb_getv(s, 2, AS_CUR2);
    if (e > 0) { st64le(AX_ACT + 16, e); }
    return 1;
  }
  if (kind == 2) {
    let s = as_pbf(v, 5, AS_CUR1);
    if (s == 0) { return 0; }
    if (pb_getv(s, 1, AS_CUR2) > 0) { st64le(AX_ACT + 8, 1); }
    let t = pb_getv(v, 1, AS_CUR2);
    if (t > 0) { st64le(AX_ACT + 16, t); }
    return 1;
  }
  if (kind == 3) {
    let s = as_pbf(v, 17, AS_CUR1);
    if (s == 0) { return 0; }
    if (pb_getv(s, 1, AS_CUR2) > 0) { st64le(AX_ACT + 8, 1); }
    return 1;
  }
  let s = as_pbf(v, 3, AS_CUR1);
  if (s == 0) { return 0; }
  let nm = as_pbf(s, 1, AS_CUR2);
  if (nm == 0 || sp_len(nm) == 0) { nm = as_pbf(s, 2, AS_CUR2); }
  if (nm == 0 || sp_len(nm) == 0) { return 0; }
  st64le(AX_ACT + 32, nm);
  return 1;
}

// ix = plaintext index span, v = SyncActionValue span or 0: applies the action inside the open patch transaction (never fails the patch)
func ax_apply(ix, v) {
  if (v == 0) { return 0; }
  let kind = ax_parse_index(ix);
  if (kind == 0) { return 0; }
  if (ax_decode(kind, v) == 0) { return 0; }
  // archive (kind 3) is decoded and MAC-checked like the rest, but its status is NOT written (PR #518 B1): only counted
  if (kind == 3) { st64le(AX_NARC, ld64le(AX_NARC) + 1); return 0; }
  let ch = wa_db_bridge::db_ax_apply(ld64le(AX_ACC));
  // N2: a statement the database cannot prepare (old schema) rolls the whole patch back, so the action is not lost after the migration
  if (ch < 0) { return 0 - 4; }
  if (ch > 0) { st64le(AX_CHG, ld64le(AX_CHG) + ch); }
  return 0;
}

// ---------- one mutation ----------
// mt = SyncdMutation span, kid = the patch key id span, k = position in the patch (its value-MAC tail goes to AX_HB + 32 + 32 k).
// 0 ok / -3 malformed or MAC mismatch / -4 database error. Never logs anything but the caller's counted line.
func ax_mut(mt, kid, k, z) {
  let op = pb_getv(mt, 1, AX_CUR4);
  if (op < 0) { op = 0; }
  if (op > 1) { return 0 - 3; }
  let rec = as_pbf(mt, 2, AX_CUR4);
  if (rec == 0) { return 0 - 3; }
  return ax_rec(rec, op, kid, k);
}

// one SyncdRecord (rec span) with operation `op` (0 SET, 1 REMOVE). k >= 0: record of a patch (its value-MAC tail goes to AX_HB + 32 + 32 k).
// k < 0 (A2): record of a snapshot = always a SET, no tail, and an index that is already in the (just cleared) MAC map is a duplicate (-3).
func ax_rec(rec, op, kid, k) {
  let acc = ld64le(AX_ACC);
  let name = sp_mk(AX_NAME, ld64le(AX_NML));
  let ib = as_pbf(rec, 1, AX_CUR4);
  let vb = as_pbf(rec, 2, AX_CUR4);
  if (ib == 0 || vb == 0) { return 0 - 3; }
  let idx = as_pbf(ib, 1, AX_CUR4);
  let val = as_pbf(vb, 1, AX_CUR4);
  if (idx == 0 || val == 0 || sp_len(idx) != 32) { return 0 - 3; }
  let vl = sp_len(val); let vo = sp_off(val);
  if (vl < 64 || vl > AX_BLOB_MAX || ((vl - 48) & 15) != 0) { return 0 - 3; }
  // value MAC over op, key id and iv || ciphertext == the trailing 32 bytes of the blob
  let r = as_value_mac(op, kid, sp_mk(vo, vl - 32), 0);
  if (r != 32) { return 0 - 3; }
  if (ceq(AX_SC, vo + vl - 32, 32) == 0) { zero(AX_SC, 32); return 0 - 3; }
  cpy(AX_VAL, AX_SC, 32);
  zero(AX_SC, 32);
  // AES-256-CBC (valueEnc key = kb + 32, iv = the first 16 bytes of the blob)
  let pl = wa_crypto::aes_cbc_decrypt(sp_mk(AS_KEYS + 32, vo), sp_mk(vo + 16, vl - 48), AX_PT, 0);
  if (pl <= 0 || pl > AX_BLOB_MAX) { return 0 - 3; }
  let pt = sp_mk(AX_PT, pl);
  let ix = as_pbf(pt, 1, AX_CUR4);
  if (ix == 0 || sp_len(ix) == 0) { zero(AX_PT, pl); return 0 - 3; }
  r = as_index_mac(ix);
  if (r != 32 || ceq(AX_SC, sp_off(idx), 32) == 0) { zero(AX_SC, 32); zero(AX_PT, pl); return 0 - 3; }
  cpy(AX_IDX, AX_SC, 32);
  zero(AX_SC, 32);
  // LTHash: the previous value MAC of this index leaves, a SET's own value MAC enters
  let pr = wa_db_bridge::db_ax_prev(acc, name, AX_IDX);
  if (pr < 0) { zero(AX_PT, pl); return 0 - 4; }
  if (pr == 1) {
    if (k < 0) { zero(AX_PT, pl); zero(AX_PREV, 32); return 0 - 3; }
    if (as_lth_op(AX_H, AX_PREV, 32, 1) < 0) { zero(AX_PT, pl); return 0 - 3; }
    zero(AX_PREV, 32);
  }
  if (op == 0) {
    if (as_lth_op(AX_H, AX_VAL, 32, 0) < 0) { zero(AX_PT, pl); return 0 - 3; }
    if (wa_db_bridge::db_ax_put(acc, name, AX_IDX, AX_VAL) < 0) { zero(AX_PT, pl); return 0 - 4; }
  } else {
    if (wa_db_bridge::db_ax_del(acc, name, AX_IDX) < 0) { zero(AX_PT, pl); return 0 - 4; }
  }
  if (k >= 0) { cpy(AX_HB + 32 + 32 * k, AX_VAL, 32); }
  if (op == 0) {
    if (ax_apply(ix, as_pbf(pt, 2, AX_CUR4)) < 0) { zero(AX_PT, pl); return 0 - 4; }
  }
  zero(AX_PT, pl);
  st64le(AX_NMUT, ld64le(AX_NMUT) + 1);
  return 0;
}

// ---------- one patch ----------
// pc = SyncdPatch span. 0 committed / 1 replay (older than the stored version, skipped) / -1 version gap / -2 key not known (yet) /
// -3 malformed or a MAC / LTHash check failed / -4 database error / -5 not handled in A1 (externalMutations, too many or too big mutations).
// Nothing of a failed patch stays: the transaction is rolled back and the CRM change counter restored.
func ax_patch(pc) {
  let acc = ld64le(AX_ACC);
  let name = sp_mk(AX_NAME, ld64le(AX_NML));
  let pv = 0 - 1; let smac = 0; let pmac = 0; let kid = 0; let ext = 0; let nm = 0;
  pb_init(AX_CUR3, sp_off(pc), sp_len(pc), 0);
  while (1) {
    let r = pb_next(AX_CUR3, 0, 0, 0);
    if (r < 0) { return 0 - 3; }
    if (r == 0) { break; }
    if (ld64le(AX_CUR3 + 32) == 2) {
      let fno = ld64le(AX_CUR3 + 24);
      let sp = sp_mk(ld64le(AX_CUR3 + 40), ld64le(AX_CUR3 + 48));
      if (fno == 1) { pv = pb_getv(sp, 1, AX_CUR4); }
      else if (fno == 2) { nm += 1; }
      else if (fno == 3) { ext = 1; }
      else if (fno == 4) { smac = sp; }
      else if (fno == 5) { pmac = sp; }
      else if (fno == 6) { kid = as_pbf(sp, 1, AX_CUR4); }
    }
  }
  if (ext != 0 || nm > AX_MUT_MAX) { return 0 - 5; }
  if (pv < 1 || smac == 0 || sp_len(smac) != 32 || pmac == 0 || sp_len(pmac) != 32) { return 0 - 3; }
  if (kid == 0 || sp_len(kid) < 1 || sp_len(kid) > 255) { return 0 - 3; }
  // sqlitx has ONE connection: the key lives in the session db, so it is read (sess_open closes rustsale.db) before the patch transaction opens
  if (sess_open() < 0) { return 0 - 4; }
  let g = wa_store::store_app_state_key_get(kid, AX_KD, 32);
  wa_store::store_close();
  if (g != 32) { zero(AX_KD, 32); return 0 - 2; }
  let kr = as_expand_keys(sp_mk(AX_KD, 32), AS_KEYS);
  zero(AX_KD, 32);
  if (kr < 0) { zero(AS_KEYS, 160); return 0 - 3; }
  let sv = wa_db_bridge::db_ax_begin(acc, name);
  if (sv < 0) { zero(AS_KEYS, 160); return 0 - 4; }
  if (pv <= sv) { zero(AS_KEYS, 160); wa_db_bridge::db_ax_finish(acc, name, 0, 0); return 1; }
  if (pv != sv + 1) { zero(AS_KEYS, 160); wa_db_bridge::db_ax_finish(acc, name, 0, 0); return 0 - 1; }
  as_use(0, sp_mk(AX_SC, AX_SC_CAP));
  let chg0 = ld64le(AX_CHG);
  let arc0 = ld64le(AX_NARC);
  let rc = 0; let k = 0;
  pb_init(AX_CUR3, sp_off(pc), sp_len(pc), 0);
  while (rc == 0) {
    let r = pb_next(AX_CUR3, 0, 0, 0);
    if (r < 0) { rc = 0 - 3; break; }
    if (r == 0) { break; }
    if (ld64le(AX_CUR3 + 24) == 2 && ld64le(AX_CUR3 + 32) == 2) {
      rc = ax_mut(sp_mk(ld64le(AX_CUR3 + 40), ld64le(AX_CUR3 + 48)), kid, k, 0);
      k += 1;
    }
  }
  // snapshot MAC over the new LTHash, then the patch MAC over snapshotMAC || the value MACs
  if (rc == 0) {
    let r = as_snapshot_mac(AX_H, pv, name, 0);
    if (r != 32 || ceq(AX_SC, sp_off(smac), 32) == 0) { rc = 0 - 3; }
  }
  if (rc == 0) {
    cpy(AX_HB, AX_SC, 32);
    let r = as_patch_mac(sp_mk(AX_HB, 32 + 32 * k), pv, name, 0);
    if (r != 32 || ceq(AX_SC, sp_off(pmac), 32) == 0) { rc = 0 - 3; }
  }
  zero(AX_SC, 64);
  zero(AS_KEYS, 160);
  as_use(0, 0);
  if (rc == 0) {
    if (wa_db_bridge::db_ax_finish(acc, name, pv, 1) < 0) { rc = 0 - 4; }
  } else {
    wa_db_bridge::db_ax_finish(acc, name, 0, 0);
  }
  if (rc != 0) { st64le(AX_CHG, chg0); st64le(AX_NARC, arc0); return rc; }
  st64le(AX_NAPP, ld64le(AX_NAPP) + (ld64le(AX_CHG) - chg0));
  st64le(AX_NPAT, ld64le(AX_NPAT) + 1);
  return 0;
}

// ---------- A2: snapshot ----------
// snp = the <snapshot> node: its content is an ExternalBlobReference {1 mediaKey, 2 directPath, 3 handle, 4 fileSizeBytes, 5 fileSha256, 6 fileEncSha256}.
// Stages mediaKey / sha256s / directPath at AX_RF (nothing is downloaded here). 0 staged / -1 unusable reference.
func ax_snap_stage(snp) {
  let ct = tp_content(snp);
  if (ct < 0) { return 0 - 1; }
  let mk = 0; let dp = 0; let fs = 0; let es = 0;
  pb_init(AX_CUR3, sp_off(ct), sp_len(ct), 0);
  while (1) {
    let r = pb_next(AX_CUR3, 0, 0, 0);
    if (r < 0) { return 0 - 1; }
    if (r == 0) { break; }
    if (ld64le(AX_CUR3 + 32) == 2) {
      let fno = ld64le(AX_CUR3 + 24);
      let sp = sp_mk(ld64le(AX_CUR3 + 40), ld64le(AX_CUR3 + 48));
      if (fno == 1) { mk = sp; }
      else if (fno == 2) { dp = sp; }
      else if (fno == 5) { fs = sp; }
      else if (fno == 6) { es = sp; }
    }
  }
  if (mk == 0 || fs == 0 || es == 0 || dp == 0) { return 0 - 1; }
  if (sp_len(mk) != 32 || sp_len(fs) != 32 || sp_len(es) != 32) { return 0 - 1; }
  let dl = sp_len(dp);
  if (dl < 2 || dl > 1900) { return 0 - 1; }
  zero(AX_RF, 2048);
  cpy(AX_RF, sp_off(mk), 32);
  cpy(AX_RF + 32, sp_off(fs), 32);
  cpy(AX_RF + 64, sp_off(es), 32);
  st64le(AX_RF + 96, dl);
  cpy(AX_RF_DP, sp_off(dp), dl);
  return 0;
}

// A snapshot record (plaintext SyncdSnapshot at `sp`): verified and applied inside ONE transaction. 0 committed / 1 replay (not newer than the stored
// version) / -2 key not known (yet) / -3 malformed, a MAC or the LTHash failed, a duplicate index / -4 database error / -5 too big or too slow.
// Nothing of a failed snapshot stays (ROLLBACK, CRM change counters restored).
func ax_snap_apply(sp) {
  let acc = ld64le(AX_ACC);
  let name = sp_mk(AX_NAME, ld64le(AX_NML));
  let pv = 0 - 1; let smac = 0; let kid = 0; let nr = 0;
  pb_init(AX_CUR3, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(AX_CUR3, 0, 0, 0);
    if (r < 0) { return 0 - 3; }
    if (r == 0) { break; }
    if (ld64le(AX_CUR3 + 32) == 2) {
      let fno = ld64le(AX_CUR3 + 24);
      let q = sp_mk(ld64le(AX_CUR3 + 40), ld64le(AX_CUR3 + 48));
      if (fno == 1) { pv = pb_getv(q, 1, AX_CUR4); }
      else if (fno == 2) { nr += 1; }
      else if (fno == 3) { smac = q; }
      else if (fno == 4) { kid = as_pbf(q, 1, AX_CUR4); }
    }
  }
  if (nr > AX_SNAP_MAX) { return 0 - 5; }
  if (pv < 1 || smac == 0 || sp_len(smac) != 32) { return 0 - 3; }
  if (kid == 0 || sp_len(kid) < 1 || sp_len(kid) > 255) { return 0 - 3; }
  // sqlitx has ONE connection: the key (session db) is read before the transaction on rustsale.db opens
  if (sess_open() < 0) { return 0 - 4; }
  let g = wa_store::store_app_state_key_get(kid, AX_KD, 32);
  wa_store::store_close();
  if (g != 32) { zero(AX_KD, 32); return 0 - 2; }
  let kr = as_expand_keys(sp_mk(AX_KD, 32), AS_KEYS);
  zero(AX_KD, 32);
  if (kr < 0) { zero(AS_KEYS, 160); return 0 - 3; }
  let sv = wa_db_bridge::db_ax_begin(acc, name);
  if (sv < 0) { zero(AS_KEYS, 160); return 0 - 4; }
  if (pv <= sv) { zero(AS_KEYS, 160); wa_db_bridge::db_ax_finish(acc, name, 0, 0); return 1; }
  // a snapshot is the whole state: the stored LTHash and MAC map of the collection are replaced
  zero(AX_H, 128);
  if (wa_db_bridge::db_ax_snap_clear(acc, name) < 0) { zero(AS_KEYS, 160); wa_db_bridge::db_ax_finish(acc, name, 0, 0); return 0 - 4; }
  as_use(0, sp_mk(AX_SC, AX_SC_CAP));
  let chg0 = ld64le(AX_CHG);
  let arc0 = ld64le(AX_NARC);
  let t0 = now_ms();
  let rc = 0; let k = 0;
  pb_init(AX_CUR3, sp_off(sp), sp_len(sp), 0);
  while (rc == 0) {
    let r = pb_next(AX_CUR3, 0, 0, 0);
    if (r < 0) { rc = 0 - 3; break; }
    if (r == 0) { break; }
    if (ld64le(AX_CUR3 + 24) == 2 && ld64le(AX_CUR3 + 32) == 2) {
      rc = ax_rec(sp_mk(ld64le(AX_CUR3 + 40), ld64le(AX_CUR3 + 48)), 0, kid, 0 - 1);
      k += 1;
      if (rc == 0 && (k & 63) == 0 && now_ms() - t0 > ld64le(AX_C_SNAPMS)) { rc = 0 - 5; }
    }
  }
  if (rc == 0) {
    let r = as_snapshot_mac(AX_H, pv, name, 0);
    if (r != 32 || ceq(AX_SC, sp_off(smac), 32) == 0) { rc = 0 - 3; }
  }
  zero(AX_SC, 64);
  zero(AS_KEYS, 160);
  as_use(0, 0);
  if (rc == 0) {
    if (wa_db_bridge::db_ax_finish(acc, name, pv, 1) < 0) { rc = 0 - 4; }
  } else {
    wa_db_bridge::db_ax_finish(acc, name, 0, 0);
  }
  if (rc != 0) { st64le(AX_CHG, chg0); st64le(AX_NARC, arc0); return rc; }
  st64le(AX_SREC, k);
  st64le(AX_NAPP, ld64le(AX_NAPP) + (ld64le(AX_CHG) - chg0));
  return 0;
}

// the staged snapshot: download (history-sync CDN code), verify + decrypt, apply. Called from ax_tick; 1 = work was done this tick.
func ax_snap_run(now, acc) {
  if (ld64le(HS_ST) != 0 || ld64le(HS_NEW) != 0) { return 0; }
  if (now < ld64le(AX_NEXT)) { return 0; }
  let ci = ld64le(AX_CI);
  let bit = 1 << ci;
  st64le(AX_ACC, acc);
  ax_name(ci);
  cpy(HS_AKEY, AX_RF, 32);
  cpy(HS_ASHA, AX_RF + 32, 32);
  cpy(HS_AESHA, AX_RF + 64, 32);
  let dl = ld64le(AX_RF + 96);
  st64le(HS_DPL, dl);
  cpy(HS_ADP, AX_RF_DP, dl);
  zero(AX_RF, 2048);
  st64le(AX_SNP, 0);
  let rc = 0;
  let pl = 0;
  if (wa_crypto::ensure(HS_END_MEM) < 0) { rc = 0 - 1; }
  let tot = 0;
  if (rc == 0) {
    tot = hs_download();
    if (tot < 0) { rc = tot; }
  }
  if (rc == 0) {
    pl = hs_open2(tot, 1);
    if (pl < 0) { zero(HS_ENC, tot); rc = pl; }
  }
  hs_wipe_keys();
  zero(HS_ADP, dl);
  st64le(HS_DPL, 0);
  if (rc < 0) {
    // 4..7 = connect / send / HTTP / body: transient, asked again (bounded); the rest is final for this boot
    let hc = 0 - rc;
    let tr = ld64le(AX_SRETRY);
    if (hc >= 4 && hc <= 7 && tr < AX_SNAP_RETRY) {
      st64le(AX_SRETRY, tr + 1);
      st64le(AX_WANT, ld64le(AX_WANT) | bit);
      st64le(AX_NEXT, now + ld64le(AX_C_RTRY));
    } else {
      st64le(AX_FAIL, ld64le(AX_FAIL) | bit);
    }
    dl_as_err(100 + hc, ci);
    return 1;
  }
  let chg0 = ld64le(AX_CHG);
  let arc0 = ld64le(AX_NARC);
  let ar = ax_snap_apply(sp_mk(HS_DEC, pl));
  zero(HS_DEC, pl);
  wa_db_bridge::db_close();
  let ch = ld64le(AX_CHG) - chg0;
  if (ar == 0) {
    if (ch > 0) { wa_db_bridge::db_hist_invalidate(); }
    st64le(AX_ARCD, ld64le(AX_NARC) - arc0);
    st64le(AX_NSNAP, ld64le(AX_NSNAP) + 1);
    dl_as_snap(ci, ld64le(AX_SREC), ch);
    // patches newer than the snapshot are fetched from its version
    st64le(AX_WANT, ld64le(AX_WANT) | bit);
    st64le(AX_NEXT, now + ld64le(AX_C_GAP));
    return 1;
  }
  if (ar == 1) { return 1; }
  // a key that is not known yet is fetched again once the phone shares it; a database error is retried later; the rest is final for this boot
  if (ar != 0 - 2 && ar != 0 - 4) { st64le(AX_FAIL, ld64le(AX_FAIL) | bit); }
  dl_as_err(0 - ar, ci);
  return 1;
}

// first <collection> child of <sync> whose name is the one we asked for, or -1
func ax_find_coll(sy) {
  let c = tp_nchild(sy);
  let q = tp_child0(sy);
  let i = 0;
  let nl = ld64le(AX_NML);
  while (i < c) {
    if (tp_is_tag(q, AX_S_COLL.off, AX_S_COLL.len)) {
      let nv = tp_attr(q, AX_S_NAME.off, AX_S_NAME.len);
      if (nv >= 0 && sp_len(nv) == nl && ceq(sp_off(nv), AX_NAME, nl)) { return q; }
    }
    q = tp_skip(q);
    i += 1;
  }
  return 0 - 1;
}

// Handles the answer to our IQ. 1 = consumed (the outbox must not look at it), 0 = not ours.
func ax_on_iq(n) {
  if (ld64le(AX_ST) != 1) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0) { return 0; }
  let il = ld64le(AX_IQL);
  if (sp_len(iv) != il || ceq(sp_off(iv), AX_IQID, il) == 0) { return 0; }
  st64le(AX_ST, 0);
  let now = now_ms();
  let ci = ld64le(AX_CI);
  let bit = 1 << ci;
  st64le(AX_WANT, ld64le(AX_WANT) & (31 ^ bit));
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty < 0 || eq_mem_cd(sp_off(ty), sp_len(ty), T_RESULT.off, T_RESULT.len) == 0) {
    let code = 0;
    let er = tp_child(n, O_ERROR.off, O_ERROR.len);
    if (er >= 0) {
      let cv = tp_attr(er, AV_S_CODE.off, AV_S_CODE.len);
      if (cv >= 0) { code = js_int(sp_off(cv), sp_len(cv)); }
    }
    if (code < 0) { code = 0; }
    dl_as_err(code, ci);
    if (ld64le(AX_NEXT) < now + 60000) { st64le(AX_NEXT, now + 60000); }
    return 1;
  }
  let sy = tp_child(n, AX_S_SYNC.off, AX_S_SYNC.len);
  let co = 0 - 1;
  if (sy >= 0) { co = ax_find_coll(sy); }
  if (co < 0) { dl_as_err(0, ci); return 1; }
  let cty = tp_attr(co, T_TYPE.off, T_TYPE.len);
  if (cty >= 0 && eq_mem_cd(sp_off(cty), sp_len(cty), O_ERROR.off, O_ERROR.len)) {
    let code = 0;
    let er = tp_child(co, O_ERROR.off, O_ERROR.len);
    if (er >= 0) {
      let cv = tp_attr(er, AV_S_CODE.off, AV_S_CODE.len);
      if (cv >= 0) { code = js_int(sp_off(cv), sp_len(cv)); }
    }
    if (code < 0) { code = 0; }
    st64le(AX_FAIL, ld64le(AX_FAIL) | bit);
    dl_as_err(code, ci);
    return 1;
  }
  // a snapshot answer (a fresh account, or too far behind): only the reference is staged here; ax_tick downloads and applies it (A2). Patches that
  // travel in the same answer are ignored: the collection is fetched again from the snapshot's version once the snapshot is applied.
  let snp = tp_child(co, AX_S_SNAP.off, AX_S_SNAP.len);
  if (snp >= 0) {
    if (ax_snap_stage(snp) < 0) {
      st64le(AX_FAIL, ld64le(AX_FAIL) | bit);
      dl_as_err(115, ci);
      return 1;
    }
    st64le(AX_SNP, 1);
    st64le(AX_NEXT, now);
    return 1;
  }
  let pats = tp_child(co, AX_S_PATS.off, AX_S_PATS.len);
  let ok = 0; let skipped = 0; let rc = 0;
  let chg0 = ld64le(AX_CHG);
  let arc0 = ld64le(AX_NARC);
  let mut0 = ld64le(AX_NMUT);
  if (pats >= 0) {
    let c = tp_nchild(pats);
    let q = tp_child0(pats);
    let i = 0;
    while (i < c && rc >= 0) {
      if (tp_is_tag(q, AX_S_PAT.off, AX_S_PAT.len)) {
        let ct = tp_content(q);
        if (ct < 0) { rc = 0 - 3; }
        else {
          rc = ax_patch(ct);
          if (rc == 0) { ok += 1; }
          else if (rc > 0) { skipped += 1; rc = 0; }
        }
      }
      q = tp_skip(q);
      i += 1;
    }
  }
  wa_db_bridge::db_close();
  let ch = ld64le(AX_CHG) - chg0;
  if (ch > 0) { wa_db_bridge::db_hist_invalidate(); }
  if (ok > 0 || skipped > 0) { st64le(AX_ARCD, ld64le(AX_NARC) - arc0); dl_as_sync(ci, ok, ld64le(AX_NMUT) - mut0, ch); }
  if (rc < 0) {
    // a key that is not known yet is fetched again once the phone shares it; a database error is retried later; the rest is final for this boot
    if (rc != 0 - 2 && rc != 0 - 4) { st64le(AX_FAIL, ld64le(AX_FAIL) | bit); }
    dl_as_err(0 - rc, ci);
    return 1;
  }
  // more patches waiting on the server: ask again right away (only while progress is made)
  let hv = tp_attr(co, AX_S_HAS.off, AX_S_HAS.len);
  if (hv >= 0 && ok > 0 && eq_mem_cd(sp_off(hv), sp_len(hv), U_TRUE.off, U_TRUE.len)) {
    st64le(AX_WANT, ld64le(AX_WANT) | bit);
    st64le(AX_NEXT, now + ld64le(AX_C_GAP));
  }
  return 1;
}

// <notification type="server_sync"><collection name="regular_high" .../></notification> (called by node_notification after the ack): the named
// collections (all of them when none is named) are fetched again.
func ax_notif(n) {
  let c = tp_nchild(n);
  let q = tp_child0(n);
  let i = 0; let mask = 0;
  while (i < c) {
    if (tp_is_tag(q, AX_S_COLL.off, AX_S_COLL.len)) {
      let nv = tp_attr(q, AX_S_NAME.off, AX_S_NAME.len);
      if (nv >= 0) {
        let j = 0;
        while (j < 5) {
          let nd = ax_nd(j);
          if (eq_mem_cd(sp_off(nv), sp_len(nv), sp_off(nd), sp_len(nd))) { mask |= 1 << j; }
          j += 1;
        }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  if (mask == 0) { mask = 31; }
  ax_hint(mask);
  return 0;
}
