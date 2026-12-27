// RS #724: incoming <receipt type="retry"> responder (textually included into wa_domain_ops after wa_media_dl.wl).
// Handles retry receipts from both our own devices (DeviceSentMessage for 1:1, plain Message for groups) and contacts (plain Message).
// - Enqueues parsed retry receipts into RR_Q (64 slots) immediately after <ack>, never interfering with an in-flight outbox job.
// - Drains RR_Q when OB_ST == 0: reads the outbound message (and stored CDN media metadata) read-only from rustsale.db.
// - Security gates:
//   * Caps count to 1..5 AND caps total resends per (pmid, device) to 5 (256-slot ring).
//   * Scopes DB lookup to SUP_ACC, direction='outbound', non-removed.
//   * Verifies requester authorization: direct contact must match conversation thread (direct / sender_pn / recent mto cache / lid_pn_mappings);
//     group participant must be an own device, have a stored sender-key distribution marker, or appear in conversation_participants.
//   * Protects own devices from key/registration spoofing: rejects mismatched identity key or registration id without overwriting the session.
//   * Never fetches prekeys for an unknown own companion device (>0) without a session or <keys>; verifies fetched bundle registration id.
//   * Never re-uploads media to CDN; wipes all plaintext/keys/session scratch buffers after encryption.

data RR_PK_ID str "rt-pk-";
data RR_PNM str "pn";

// ======================= recent outbound 1:1 (pmid -> mto) cache =======================
func rr_record_mto(po, pl, mo, ml) {
  if (pl <= 0 || pl > 47 || ml <= 0 || ml > 63) { return 0; }
  let idx = ld64le(RR_MNXT) & 63;
  st64le(RR_MNXT, idx + 1);
  let e = RR_MTO + idx * 128;
  zero(e, 128);
  st64le(e, pl);
  st64le(e + 8, ml);
  cpy(e + 16, po, pl);
  cpy(e + 64, mo, ml);
  return 0;
}

func rr_lookup_mto(po, pl, dst) {
  let i = 0;
  while (i < RR_MTO_N) {
    let e = RR_MTO + i * 128;
    if (ld64le(e) == pl && ceq(e + 16, po, pl) != 0) {
      let ml = ld64le(e + 8);
      if (ml > 0 && ml <= 63) { cpy(dst, e + 64, ml); return ml; }
    }
    i += 1;
  }
  return 0;
}

// ======================= per-(pmid, device) resend cap (<= 5) =======================
func rr_cap_hash(io_, il, ro, rl) {
  let h = 0x14650FB0739D0383;
  let i = 0;
  while (i < il) { h = (h ^ mem[io_ + i]) * 0x100000001B3; i += 1; }
  h = (h ^ 255) * 0x100000001B3;
  i = 0;
  while (i < rl) { h = (h ^ mem[ro + i]) * 0x100000001B3; i += 1; }
  if (h == 0) { h = 1; }
  return h;
}

// 1 allowed (< 5 resends so far) / 0 capped
func rr_cap_ok(io_, il, ro, rl) {
  let h = rr_cap_hash(io_, il, ro, rl);
  let i = 0;
  while (i < RR_CAP_N) {
    let s = RR_CAP + i * 16;
    if (ld64le(s) == h) { return ld64le(s + 8) < 5 ? 1 : 0; }
    i += 1;
  }
  return 1;
}

func rr_cap_inc(io_, il, ro, rl) {
  let h = rr_cap_hash(io_, il, ro, rl);
  let i = 0;
  while (i < RR_CAP_N) {
    let s = RR_CAP + i * 16;
    if (ld64le(s) == h) { st64le(s + 8, ld64le(s + 8) + 1); return 0; }
    i += 1;
  }
  let idx = ld64le(RR_CNXT) & 255;
  st64le(RR_CNXT, idx + 1);
  let s2 = RR_CAP + idx * 16;
  st64le(s2, h);
  st64le(s2 + 8, 1);
  return 0;
}

// ======================= bundle parser (does not touch OB_BNDL / MD_PK_*) =======================
// Parses <registration> + [<keys>]<identity/><skey>..</skey>[<key>..</key>] from node `u` into 256 B `dst`. 0 ok / -1 malformed.
func rr_parse_bundle(u, dst) {
  zero(dst, 256);
  if (tp_child(u, O_ERROR.off, O_ERROR.len) >= 0) { return 0 - 1; }
  let kn = tp_child(u, X_KEYS.off, X_KEYS.len);
  if (kn < 0) { kn = u; }
  else if (tp_child(kn, O_ERROR.off, O_ERROR.len) >= 0) { return 0 - 1; }
  let reg = ob_leaf_u32(u, T_REGISTRATION.off, T_REGISTRATION.len, 4);
  if (reg < 0 && kn != u) { reg = ob_leaf_u32(kn, T_REGISTRATION.off, T_REGISTRATION.len, 4); }
  if (reg < 0) { return 0 - 1; }
  let idn = ob_leaf_key32(kn, T_IDENTITY.off, T_IDENTITY.len);
  if (idn < 0) { return 0 - 1; }
  let sk = tp_child(kn, T_SKEY.off, T_SKEY.len);
  if (sk < 0) { return 0 - 1; }
  let sid = ob_leaf_u32(sk, T_ID.off, T_ID.len, 3);
  let sv = ob_leaf_key32(sk, T_VALUE.off, T_VALUE.len);
  let sg = ob_leaf(sk, T_SIGNATURE.off, T_SIGNATURE.len, 64);
  if (sid < 0 || sv < 0 || sg < 0) { return 0 - 1; }
  st32le(dst, reg);
  cpy(dst + 16, sp_off(idn), 32);
  st32le(dst + 4, sid);
  cpy(dst + 48, sp_off(sv), 32);
  cpy(dst + 80, sp_off(sg), 64);
  let ky = tp_child(kn, T_KEY.off, T_KEY.len);
  if (ky >= 0) {
    let kid = ob_leaf_u32(ky, T_ID.off, T_ID.len, 3);
    let kv = ob_leaf_key32(ky, T_VALUE.off, T_VALUE.len);
    if (kid >= 0 && kv >= 0) {
      st32le(dst + 8, kid);
      cpy(dst + 144, sp_off(kv), 32);
      st32le(dst + 12, 1);
    }
  }
  return 0;
}

// ======================= lifecycle / enqueue =======================
func rr_reset(hard) {
  let dpl = ld64le(RR_DPL);
  if (dpl > 0 && dpl <= 2048) { zero(RR_DP_B, dpl); }
  st64le(RR_DPL, 0);
  if (ld64le(OB_ST) == 0) { rr_wipe_work(); }
  zero(RR_ACTIVE, RR_QSZ);
  zero(RR_BNDL, 256);
  zero(RR_MK_B, 128);
  zero(RR_SH_B, 128);
  zero(RR_ES_B, 128);
  zero(RR_Q, RR_QCAP * RR_QSZ);
  st64le(RR_ST, 0);
  st64le(RR_DL, 0);
  st64le(RR_QH, 0);
  st64le(RR_QT, 0);
  st64le(RR_QN, 0);
  if (hard != 0) {
    zero(RR_CAP, RR_CAP_N * 16);
    zero(RR_MTO, RR_MTO_N * 128);
    st64le(RR_CNXT, 0);
    st64le(RR_MNXT, 0);
  }
  return 0;
}

// Called from node_receipt() right after send_ack() for <receipt type="retry">.
// Slot layout (1024 B): +0 count | +8 has_reg | +16 reg_id | +24 has_keys | +32 id_len | +40 from_len | +48 part_len
//   +56 recip_len | +64 spn_len | +72 ppn_len | +80 id[80] | +160 from[96] | +256 part[96] | +352 recip[96] | +448 spn[96] | +544 ppn[96] | +640 bndl[256]
func rr_on_receipt(n, idv, fr, part) {
  let idl = sp_len(idv);
  let frl = sp_len(fr);
  if (idl <= 0 || idl >= 80 || frl <= 0 || frl >= 96) { dl_ob_retry_rx(fr, 0, 0, 1); return 0; }
  let rn = tp_child(n, X_RETRY.off, X_RETRY.len);
  if (rn < 0) { dl_ob_retry_rx(fr, 0, 0, 2); return 0; }
  let cv = tp_attr(rn, X_RCOUNT.off, X_RCOUNT.len);
  let cnt = 0 - 1;
  if (cv >= 0 && sp_len(cv) > 0 && sp_len(cv) <= 4) { cnt = js_int(sp_off(cv), sp_len(cv)); }
  if (cnt < 1 || cnt > 5) { dl_ob_retry_rx(fr, cnt, 0, 3); return 0; }
  if (ld64le(RR_QN) >= RR_QCAP) { dl_ob_retry_rx(fr, cnt, 0, 4); return 0; }
  let sl = RR_Q + ld64le(RR_QT) * RR_QSZ;
  zero(sl, RR_QSZ);
  let has_keys = 0;
  let reg = ob_leaf_u32(n, T_REGISTRATION.off, T_REGISTRATION.len, 4);
  if (reg >= 0) { st64le(sl + 8, 1); st64le(sl + 16, reg); }
  if (tp_child(n, X_KEYS.off, X_KEYS.len) >= 0) {
    if (rr_parse_bundle(n, sl + 640) < 0) {
      zero(sl, RR_QSZ);
      dl_ob_retry_rx(fr, cnt, 1, 5);
      return 0;
    }
    has_keys = 1;
    st64le(sl + 24, 1);
    st64le(sl + 8, 1);
    st64le(sl + 16, ld32le(sl + 640));
  }
  st64le(sl, cnt);
  st64le(sl + 32, idl);
  cpy(sl + 80, sp_off(idv), idl);
  st64le(sl + 40, frl);
  cpy(sl + 160, sp_off(fr), frl);
  if (part >= 0 && sp_len(part) > 0 && sp_len(part) < 96) {
    st64le(sl + 48, sp_len(part));
    cpy(sl + 256, sp_off(part), sp_len(part));
  }
  let isg_r = jid_is(sp_off(fr), frl, X_GJ.off, X_GJ.len);
  let rcp = tp_attr(n, X_RECIP.off, X_RECIP.len);
  if (rcp >= 0 && sp_len(rcp) > 0 && sp_len(rcp) < 96) {
    st64le(sl + 56, sp_len(rcp));
    cpy(sl + 352, sp_off(rcp), sp_len(rcp));
  }
  // B1: sender_pn / participant_pn are ONLY meaningful when the corresponding JID is @lid
  if (isg_r == 0 && rr_is_lid(sp_off(fr), frl) != 0) {
    let spn = tp_attr(n, X_SPN.off, X_SPN.len);
    if (pn_attr_ok(spn) && sp_len(spn) < 96) {
      st64le(sl + 64, sp_len(spn));
      cpy(sl + 448, sp_off(spn), sp_len(spn));
    }
  }
  if (isg_r != 0 && part >= 0 && sp_len(part) > 0 && rr_is_lid(sp_off(part), sp_len(part)) != 0) {
    let ppn = tp_attr(n, X_PPN.off, X_PPN.len);
    if (pn_attr_ok(ppn) && sp_len(ppn) < 96) {
      st64le(sl + 72, sp_len(ppn));
      cpy(sl + 544, sp_off(ppn), sp_len(ppn));
    }
  }
  st64le(RR_QT, (ld64le(RR_QT) + 1) & 63);
  st64le(RR_QN, ld64le(RR_QN) + 1);
  dl_ob_retry_rx(fr, cnt, has_keys, 0);
  return 0;
}

// ======================= active retry cleanup / abort =======================
func rr_wipe_work() {
  zero(OB_PAD, OB_BUF_CAP);
  zero(OB_PB, OB_BUF_CAP);
  zero(OB_PB2, OB_BUF_CAP);
  zero(OB_ENC, OB_BUF_CAP);
  zero(OB_KEYS, 256);
  zero(OB_BNDL, 256);
  zero(M_PRM, 352);
  let spl = ld64le(OB_SP) - OB_STR;
  if (spl > 0 && spl <= OB_STR_END - OB_STR) { zero(OB_STR, spl); }
  st64le(OB_SP, OB_STR);
  let dpl = ld64le(RR_DPL);
  if (dpl > 0 && dpl <= 2048) { zero(RR_DP_B, dpl); }
  st64le(RR_DPL, 0);
  let capl = ld64le(OB_CAPL);
  if (capl > 0 && capl <= 0x4000) { zero(OB_CAP_B, capl); }
  st64le(OB_CAPL, 0);
  zero(OB_FN_B, 256);
  st64le(OB_FNL, 0);
  zero(OB_MIME_B, 200);
  st64le(OB_MIML, 0);
  zero(RR_MK_B, 128);
  zero(RR_SH_B, 128);
  zero(RR_ES_B, 128);
  zero(RR_IDB, 32);
  return 0;
}

func rr_abort(why) {
  let frl = ld64le(RR_ACTIVE + 40);
  let cnt = ld64le(RR_ACTIVE);
  if (frl > 0) { dl_ob_retry_tx(sp_mk(RR_ACTIVE + 160, frl), cnt, 0, why); }
  rr_wipe_work();
  zero(RR_BNDL, 256);
  zero(RR_ACTIVE, RR_QSZ);
  st64le(RR_ST, 0);
  st64le(RR_DL, 0);
  return 0;
}

// ======================= prekey fetch for retry without session =======================
func rr_send_pk(now) {
  let p = ap_cd(RR_IQID, RR_PK_ID.off, RR_PK_ID.len);
  st64le(RR_IQN, ld64le(RR_IQN) + 1);
  p = ap_i(p, ld64le(RR_IQN));
  st64le(RR_IQL, p - RR_IQID);
  let q = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(RR_IQID, ld64le(RR_IQL)));
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  q = tp_a_cc(q, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(T_ENCRYPT.off, T_ENCRYPT.len));
  q = tp_a_cc(q, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  q = tp_body_cnt(q, 1);
  q = tp_node(q, T_KEY.off, T_KEY.len, 3);
  q = tp_body_cnt(q, 1);
  q = tp_node(q, O_USER.off, O_USER.len, (1 << 8) | 0);
  q = tp_a_cm(q, sp_mk(O_JID.off, O_JID.len), sp_mk(RR_SESS_ADDR, ld64le(RR_SESS_AL)));
  if (wa_ws::ws_send_node(sp_mk(L_WB, q - L_WB)) < 0) { rr_abort(21); return 0; }
  st64le(RR_ST, 1);
  st64le(RR_DL, now + RR_PK_MS);
  return 0;
}

// Handles <iq id="rt-pk-..."> answer. Returns 1 if consumed, 0 otherwise.
func rr_on_iq(n) {
  if (ld64le(RR_ST) != 1) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  let il = ld64le(RR_IQL);
  if (iv < 0 || sp_len(iv) != il || ceq(sp_off(iv), RR_IQID, il) == 0) { return 0; }
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), O_ERROR.off, O_ERROR.len)) {
    rr_abort(22);
    return 1;
  }
  let lst = tp_child(n, T_LIST.off, T_LIST.len);
  if (lst < 0) { rr_abort(23); return 1; }
  let c = tp_nchild(lst);
  let q = tp_child0(lst);
  let i = 0;
  let al = ld64le(RR_SESS_AL);
  let ok = 0;
  while (i < c) {
    if (tp_is_tag(q, O_USER.off, O_USER.len)) {
      let jv = tp_attr(q, O_JID.off, O_JID.len);
      if (jv >= 0) {
        let cl = md_jid_canon(sp_off(jv), sp_len(jv), RR_CAN);
        if (cl == al && ceq(RR_CAN, RR_SESS_ADDR, al) != 0) {
          if (rr_parse_bundle(q, RR_BNDL) == 0) { ok = 1; }
          break;
        }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  if (ok == 0) { rr_abort(24); return 1; }
  // If the receipt carried <registration>, the fetched bundle must match it
  if (ld64le(RR_ACTIVE + 8) != 0 && ld32le(RR_BNDL) != ld64le(RR_ACTIVE + 16)) {
    rr_abort(25);
    return 1;
  }
  st64le(RR_ST, 2);
  return 1;
}

// ======================= message load, auth & media prep =======================
// True when jid ends with @lid or .lid
func rr_is_lid(o, n) {
  if (jid_is(o, n, X_LIDS.off, X_LIDS.len)) { return 1; }
  if (n > 4 && eq_mem_cd(o + n - 4, 4, X_DOTLID.off, X_DOTLID.len)) { return 1; }
  return 0;
}

// Checks whether group member `RR_SESS_ADDR` (or bare `RR_CAN` / `ppn`) has a sender-key distribution marker in the open session store.
func rr_gmark_exists(th, bwl) {
  let al = ld64le(RR_SESS_AL);
  mem[RR_KEYB] = 100;
  mem[RR_KEYB + 1] = 58;
  cpy(RR_KEYB + 2, RR_SESS_ADDR, al);
  let sl = wa_store::store_sender_key_get(th, sp_mk(RR_KEYB, al + 2), M_SESS, 512);
  if (sl > 0) { zero(M_SESS, sl); return 1; }
  if (bwl > 0 && bwl != al) {
    cpy(RR_KEYB + 2, RR_CAN, bwl);
    sl = wa_store::store_sender_key_get(th, sp_mk(RR_KEYB, bwl + 2), M_SESS, 512);
    if (sl > 0) { zero(M_SESS, sl); return 1; }
  }
  let ppnl = ld64le(RR_ACTIVE + 72);
  if (rr_is_lid(RR_SESS_ADDR, al) != 0 && ppnl > 0) {
    let pl = md_jid_bare(RR_ACTIVE + 544, ppnl, RR_CAN2);
    if (pl > 0 && pl <= 58) {
      cpy(RR_KEYB + 2, RR_CAN2, pl);
      sl = wa_store::store_sender_key_get(th, sp_mk(RR_KEYB, pl + 2), M_SESS, 512);
      if (sl > 0) { zero(M_SESS, sl); return 1; }
    }
  }
  return 0;
}

// Loads the message from rustsale.db and checks authorization (fills OB_REC, RR_DSM/RR_DSML, RR_SESS_ADDR/AL).
// Returns 1 ok (OB_THREAD holds normalized conv_thread), or negative reject code.
func rr_load_and_auth() {
  let a = RR_ACTIVE;
  let frl = ld64le(a + 40);
  let partl = ld64le(a + 48);
  let isg = jid_is(a + 160, frl, X_GJ.off, X_GJ.len);
  if (isg != 0 && partl == 0) { return 0 - 30; }
  let who_o = isg != 0 ? (a + 256) : (a + 160);
  let who_l = isg != 0 ? partl : frl;
  let al = md_jid_canon(who_o, who_l, RR_SESS_ADDR);
  if (al <= 0 || al > 58) { return 0 - 31; }
  st64le(RR_SESS_AL, al);
  let bwl = md_jid_bare(who_o, who_l, RR_CAN);
  if (bwl <= 0) { return 0 - 31; }
  let own = is_own_jid(RR_SESS_ADDR, al);
  if (rr_cap_ok(a + 80, ld64le(a + 32), RR_SESS_ADDR, al) == 0) { return 0 - 32; }
  let from_q = 0;
  let part_q = 0;
  if (isg == 0 && own == 0 && rr_is_lid(RR_CAN, bwl) != 0) { from_q = sp_mk(RR_CAN, bwl); }
  if (isg != 0 && own == 0) { part_q = sp_mk(RR_CAN, bwl); }
  let lr = wa_db_bridge::db_rr_load(ld64le(SUP_ACC), sp_mk(a + 80, ld64le(a + 32)), from_q, part_q);
  wa_db_bridge::db_close();
  if (lr <= 0) { return 0 - 33; }
  let th = ob_norm_thread(ld64le(OB_THREAD));
  if (th == 0) { return 0 - 34; }
  if (jid_is(sp_off(th), sp_len(th), X_BC.off, X_BC.len) || jid_is(sp_off(th), sp_len(th), X_NL.off, X_NL.len)) { return 0 - 34; }
  if (md_is_group(th) != isg) { return 0 - 35; }
  st64le(OB_THREAD, th);
  let bl2 = md_jid_bare(sp_off(th), sp_len(th), RR_CAN2);
  if (bl2 <= 0) { return 0 - 34; }
  if (isg == 0) {
    if (own != 0) {
      let rl = ld64le(a + 56);
      if (rl > 0) {
        // B6: normalize recipient via md_jid_bare (@c.us -> @s.whatsapp.net), require numeric user on @s.whatsapp.net or @lid,
        // and require exact bare match whenever same namespace as conv_thread (both PN and @lid) or cached @lid mto.
        let rbl = md_jid_bare(a + 352, rl, L_TMP1);
        if (rbl <= 0 || rbl >= 96) { return 0 - 36; }
        let r_swa = jid_is(L_TMP1, rbl, X_SWAJ.off, X_SWAJ.len);
        let r_lid = jid_is(L_TMP1, rbl, X_LIDS.off, X_LIDS.len);
        if ((r_swa == 0 && r_lid == 0) || jid_user_num(L_TMP1, rbl) <= 0) { return 0 - 36; }
        let c_swa = jid_is(RR_CAN2, bl2, X_SWAJ.off, X_SWAJ.len);
        let c_lid = jid_is(RR_CAN2, bl2, X_LIDS.off, X_LIDS.len);
        if ((r_swa != 0 && c_swa != 0) || (r_lid != 0 && c_lid != 0)) {
          if (rbl != bl2 || ceq(L_TMP1, RR_CAN2, bl2) == 0) { return 0 - 36; }
        }
        if (r_lid != 0 && c_swa != 0) {
          let ml0 = rr_lookup_mto(a + 80, ld64le(a + 32), RR_DSM);
          if (ml0 > 0 && jid_is(RR_DSM, ml0, X_LIDS.off, X_LIDS.len) != 0) {
            if (rbl != ml0 || ceq(L_TMP1, RR_DSM, ml0) == 0) { return 0 - 36; }
          }
        }
        cpy(RR_DSM, L_TMP1, rbl);
        st64le(RR_DSML, rbl);
      } else {
        let ml = rr_lookup_mto(a + 80, ld64le(a + 32), RR_DSM);
        if (ml > 0) { st64le(RR_DSML, ml); }
        else { cpy(RR_DSM, sp_off(th), sp_len(th)); st64le(RR_DSML, sp_len(th)); }
      }
      return 1;
    }
    // Direct contact authorization: bare(from)==conv_thread OR (@lid sender_pn==conv_thread) OR recent mto==bare(from) OR whatsapp_lid_pn_mappings
    let auth = 0;
    if (bwl == bl2 && ceq(RR_CAN, RR_CAN2, bwl) != 0) { auth = 1; }
    if (auth == 0 && rr_is_lid(RR_CAN, bwl) != 0 && ld64le(a + 64) > 0) {
      let spnl = md_jid_bare(a + 448, ld64le(a + 64), L_TMP1);
      if (spnl == bl2 && ceq(L_TMP1, RR_CAN2, bl2) != 0) { auth = 1; }
    }
    if (auth == 0) {
      let ml = rr_lookup_mto(a + 80, ld64le(a + 32), L_TMP1);
      if (ml == bwl && ceq(L_TMP1, RR_CAN, bwl) != 0) { auth = 1; }
    }
    if (auth == 0 && ld64le(RR_LIDMAP) != 0) { auth = 1; }
    if (auth == 0) { return 0 - 37; }
    return 1;
  }
  // Group chat: from must match the group's bare JID
  let fbl = md_jid_bare(a + 160, frl, L_TMP1);
  if (fbl != bl2 || ceq(L_TMP1, RR_CAN2, bl2) == 0) { return 0 - 38; }
  return 1;
}

// Rehydrates OB_KEYS / OB_DPATH / OB_MBLEN / OB_MURL from the stored media reference loaded by db_rr_load. 0 ok / -1 incomplete.
func rr_prep_media() {
  let dpl = ld64le(RR_DPL);
  let mkl = ld64le(RR_MKL);
  let shl = ld64le(RR_SHL);
  let esl = ld64le(RR_ESL);
  if (dpl <= 0 || mkl <= 0 || shl <= 0 || esl <= 0) { return 0 - 1; }
  zero(OB_KEYS, 256);
  if (mw_b64d(RR_MK_B, mkl, OB_KEYS, 32) != 32) { return 0 - 1; }
  if (mw_b64d(RR_SH_B, shl, OB_KEYS + 144, 32) != 32) { return 0 - 1; }
  if (mw_b64d(RR_ES_B, esl, OB_KEYS + 176, 32) != 32) { return 0 - 1; }
  st64le(OB_DPATH, sp_mk(RR_DP_B, dpl));
  let flen = ld64le(RR_MFLEN);
  if (flen <= 0) { flen = ld64le(OB_ASIZE); }
  st64le(OB_MBLEN, flen);
  let murl = ld64le(OB_MURL);
  if (murl == 0 || sp_len(murl) == 0) {
    let sp = ld64le(OB_SP);
    let need = O_MMG.len + dpl;
    if (sp + need > OB_STR_END) { return 0 - 1; }
    let q = ap_cd(sp, O_MMG.off, O_MMG.len);
    cpy(q, RR_DP_B, dpl);
    st64le(OB_SP, q + dpl);
    st64le(OB_MURL, sp_mk(sp, need));
  }
  ob_prep();
  return 0;
}

// Encrypts the loaded message with session M_SESS[0..sl) (store already open), builds and sends the retry stanza, closes store, wipes buffers.
func rr_encrypt_and_send(sl, isg, own) {
  let a = RR_ACTIVE;
  let cnt = ld64le(a);
  let kind = ob_mkind();
  st64le(OB_MKIND, kind);
  if (kind >= 1 && kind <= 4) {
    if (rr_prep_media() < 0) { zero(M_SESS, sl); wa_store::store_close(); return rr_abort(41); }
  }
  if (ob_build() < 0) { zero(M_SESS, sl); wa_store::store_close(); return rr_abort(42); }
  let pbl = ld64le(OB_PBLEN);
  let src = OB_PAD;
  let pl = 0;
  if (isg == 0 && own != 0) {
    pl = sd_alt_dsm(sp_mk(RR_DSM, ld64le(RR_DSML)), pbl);
    src = OB_PB;
  } else {
    pl = wa_signal::sig_wa_pad(sp_mk(OB_PB, pbl), OB_PAD, OB_BUF_CAP, 0);
  }
  if (pl <= 0) { zero(M_SESS, sl); wa_store::store_close(); return rr_abort(43); }
  let addr_sp = sp_mk(RR_SESS_ADDR, ld64le(RR_SESS_AL));
  let er = sd_seal(addr_sp, sl, src, pl);
  if (er < 0) { wa_store::store_close(); return rr_abort(44); }
  let typ = (er >> 32) == 3 ? 1 : 0;
  let cl = er & 0xFFFFFFFF;
  // Group member retry: invalidate its SKDM distribution marker (keep 1-byte sentinel so membership proof survives for count 2..5)
  if (isg != 0 && own == 0) {
    let al = ld64le(RR_SESS_AL);
    mem[RR_KEYB] = 100;
    mem[RR_KEYB + 1] = 58;
    cpy(RR_KEYB + 2, RR_SESS_ADDR, al);
    mem[RR_KEYB + 62] = 0;
    wa_store::store_sender_key_put(ld64le(OB_THREAD), sp_mk(RR_KEYB, al + 2), sp_mk(RR_KEYB + 62, 1), now_s());
  }
  wa_store::store_close();
  // Build <message id to [participant] [recipient] [addressing_mode] type="text|media"><enc v="2" type count [mediatype]>[<device-identity>]
  let fr_sp = sp_mk(a + 160, ld64le(a + 40));
  let id_sp = sp_mk(a + 80, ld64le(a + 32));
  let partl = ld64le(a + 48);
  let recipl = ld64le(a + 56);
  let has_rcp = (isg == 0 && own != 0 && recipl > 0) ? 1 : 0;
  let na = 3;
  if (isg != 0) { na += 2; }   // participant + addressing_mode
  if (has_rcp != 0) { na += 1; }
  let nch = 1;
  let dil = 0;
  if (typ == 1) {
    dil = sup_device_identity(OB_PB2, OB_BUF_CAP);
    if (dil > 0) { nch = 2; }
  }
  let p = tp_node(L_WB, T_MESSAGE.off, T_MESSAGE.len, (na << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), id_sp);
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), fr_sp);
  if (kind == 0) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(O_T_TXT.off, O_T_TXT.len)); }
  else { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(O_MEDIA.off, O_MEDIA.len)); }
  if (isg != 0) {
    p = tp_a_cm(p, sp_mk(X_PART.off, X_PART.len), sp_mk(a + 256, partl));
    if (rr_is_lid(a + 256, partl) != 0) {
      p = tp_a_cc(p, sp_mk(U_ADDRM.off, U_ADDRM.len), sp_mk(U_LIDM.off, U_LIDM.len));
    } else {
      p = tp_a_cc(p, sp_mk(U_ADDRM.off, U_ADDRM.len), sp_mk(RR_PNM.off, RR_PNM.len));
    }
  }
  if (has_rcp != 0) {
    p = tp_a_cm(p, sp_mk(X_RECIP.off, X_RECIP.len), sp_mk(RR_DSM, ld64le(RR_DSML)));
  }
  p = tp_body_cnt(p, nch);
  // <enc v="2" type="msg|pkmsg" count="<cnt>" [mediatype="..."]>
  let ena = 3;
  if (kind >= 1 && kind <= 4) { ena = 4; }
  p = tp_node(p, X_ENC.off, X_ENC.len, (ena << 8) | 2);
  p = tp_a_cc(p, sp_mk(O_V.off, O_V.len), sp_mk(O_V2.off, O_V2.len));
  if (typ == 1) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_PKMSG.off, X_PKMSG.len)); }
  else { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_MSGT.off, X_MSGT.len)); }
  mem[OB_NUMB] = 48 + cnt;
  p = tp_a_cm(p, sp_mk(X_RCOUNT.off, X_RCOUNT.len), sp_mk(OB_NUMB, 1));
  if (ena == 4) {
    if (kind == 1) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_IMG.off, O_T_IMG.len)); }
    else if (kind == 2) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_VID.off, O_T_VID.len)); }
    else if (kind == 3) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_AUD.off, O_T_AUD.len)); }
    else { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_DOC.off, O_T_DOC.len)); }
  }
  p = tp_body_b(p, OB_ENC, cl);
  zero(OB_ENC, cl);
  if (nch == 2) {
    p = tp_node(p, X_DEVID.off, X_DEVID.len, 2);
    p = tp_body_b(p, OB_PB2, dil);
    zero(OB_PB2, dil);
  }
  if (p - L_WB > 0xF800) { return rr_abort(45); }
  let sr = wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
  if (sr < 0) { return rr_abort(46); }
  rr_cap_inc(a + 80, ld64le(a + 32), RR_SESS_ADDR, ld64le(RR_SESS_AL));
  dl_ob_retry_tx(fr_sp, cnt, typ, 0);
  rr_wipe_work();
  zero(RR_BNDL, 256);
  zero(RR_ACTIVE, RR_QSZ);
  st64le(RR_ST, 0);
  st64le(RR_DL, 0);
  return 0;
}

// Builds <SUP_LID>[:dev]@lid from RR_SESS_ADDR[0..al) into RR_CAN2. Length / 0.
func rr_own_lid_addr(al) {
  if (ld64le(SUP_LID) <= 0) { return 0; }
  let d = md_jid_dev(RR_SESS_ADDR, al);
  let q = ap_i(RR_CAN2, ld64le(SUP_LID));
  if (d > 0) { mem[q] = 58; q = ap_i(q + 1, d); }
  q = ap_cd(q, X_LIDS.off, X_LIDS.len);
  return q - RR_CAN2;
}

// Builds <SUP_USER>[:dev]@s.whatsapp.net from RR_SESS_ADDR[0..al) into RR_CAN2. Length / 0.
func rr_own_pn_addr(al) {
  if (ld64le(SUP_USER) <= 0) { return 0; }
  let d = md_jid_dev(RR_SESS_ADDR, al);
  let q = ap_i(RR_CAN2, ld64le(SUP_USER));
  if (d > 0) { mem[q] = 58; q = ap_i(q + 1, d); }
  q = ap_cd(q, X_SWAJ.off, X_SWAJ.len);
  return q - RR_CAN2;
}

// B3: checks pinned identity of an own device under BOTH its current address and its alternate (LID <-> PN) address.
// Returns 1 if consistent (or no pinned identity yet), 0 if mismatched.
func rr_own_id_ok(addr_sp, al, key_off) {
  let idl = wa_store::store_identity_get(addr_sp, RR_IDB, 32);
  if (idl == 32 && ceq(key_off, RR_IDB, 32) == 0) { return 0; }
  let altl = 0;
  if (rr_is_lid(RR_SESS_ADDR, al) != 0) { altl = rr_own_pn_addr(al); }
  else { altl = rr_own_lid_addr(al); }
  if (altl > 0) {
    let idl2 = wa_store::store_identity_get(sp_mk(RR_CAN2, altl), RR_IDB, 32);
    if (idl2 == 32 && ceq(key_off, RR_IDB, 32) == 0) { return 0; }
  }
  return 1;
}

// Processes RR_ACTIVE: either answers immediately (with existing session or <keys>) or starts a prekey IQ (RR_ST = 1).
// When from_pk != 0, builds the new session from RR_BNDL (answered by rt-pk IQ).
func rr_run_active(now, from_pk) {
  let lr = rr_load_and_auth();
  if (lr <= 0) { return rr_abort(0 - lr); }
  let a = RR_ACTIVE;
  let isg = jid_is(a + 160, ld64le(a + 40), X_GJ.off, X_GJ.len);
  let al = ld64le(RR_SESS_AL);
  let own = is_own_jid(RR_SESS_ADDR, al);
  let bwl = md_jid_bare(RR_SESS_ADDR, al, RR_CAN);
  if (sess_open() < 0) { return rr_abort(50); }
  // Group contact membership check (needs session store for SKDM distribution markers)
  if (isg != 0 && own == 0) {
    let gok = ld64le(RR_GPART);
    if (gok == 0) { gok = rr_gmark_exists(ld64le(OB_THREAD), bwl); }
    if (gok == 0) { wa_store::store_close(); return rr_abort(39); }
  }
  let addr_sp = sp_mk(RR_SESS_ADDR, al);
  let has_reg = ld64le(a + 8);
  let reg_id = ld64le(a + 16);
  let has_keys = ld64le(a + 24);
  if (from_pk != 0) {
    if (own != 0 && rr_is_lid(RR_SESS_ADDR, al) == 0) {
      let ll0 = rr_own_lid_addr(al);
      if (ll0 > 0) { cpy(RR_SESS_ADDR, RR_CAN2, ll0); st64le(RR_SESS_AL, ll0); al = ll0; addr_sp = sp_mk(RR_SESS_ADDR, al); }
    }
    // B4: enforce resend cap on the resolved Signal session address
    if (rr_cap_ok(a + 80, ld64le(a + 32), RR_SESS_ADDR, al) == 0) {
      wa_store::store_close();
      return rr_abort(32);
    }
    // B3: verify own identity consistency across both LID and PN before creating session from fetched prekey bundle
    if (own != 0 && rr_own_id_ok(addr_sp, al, RR_BNDL + 16) == 0) {
      wa_store::store_close();
      return rr_abort(51);
    }
    cpy(OB_BNDL, RR_BNDL, 256);
    let slp = ob_session_new(addr_sp);
    zero(OB_BNDL, 256);
    if (slp <= 0) { wa_store::store_close(); return rr_abort(52); }
    return rr_encrypt_and_send(slp, isg, own);
  }
  let sl = wa_store::store_session_get(addr_sp, M_SESS, M_SESS_CAP);
  if (sl < 0 && sl != 0 - 42) { wa_store::store_close(); return rr_abort(53); }
  // RS #724 (B3/B4): if an own device asked under PN and has no PN session, always canonicalize to <SUP_LID>[:dev]@lid
  if (own != 0 && sl == 0 - 42 && rr_is_lid(RR_SESS_ADDR, al) == 0) {
    let ll = rr_own_lid_addr(al);
    if (ll > 0) {
      let sll = wa_store::store_session_get(sp_mk(RR_CAN2, ll), M_SESS, M_SESS_CAP);
      if (sll < 0 && sll != 0 - 42) { wa_store::store_close(); return rr_abort(53); }
      cpy(RR_SESS_ADDR, RR_CAN2, ll);
      st64le(RR_SESS_AL, ll);
      al = ll;
      addr_sp = sp_mk(RR_SESS_ADDR, al);
      sl = sll;
    }
  }
  // B4: enforce resend cap on the final resolved Signal session address (shares one <=5 cap across PN & @lid)
  if (rr_cap_ok(a + 80, ld64le(a + 32), RR_SESS_ADDR, al) == 0) {
    if (sl > 0) { zero(M_SESS, sl); }
    wa_store::store_close();
    return rr_abort(32);
  }
  // Own device protection: refuse foreign identity key or changed registration id without touching the stored session
  if (own != 0) {
    if (sl > 0) {
      let sreg = ld32le(M_SESS + 0x0C);
      cpy(RR_IDB, M_SESS + 0x40, 32);
      if (has_reg != 0 && reg_id != sreg) { zero(M_SESS, sl); wa_store::store_close(); return rr_abort(54); }
      if (has_keys != 0) {
        if (ceq(a + 640 + 16, RR_IDB, 32) == 0 || ld32le(a + 640) != sreg) {
          zero(M_SESS, sl);
          wa_store::store_close();
          return rr_abort(55);
        }
      }
    }
    if (has_keys != 0 && rr_own_id_ok(addr_sp, al, a + 640 + 16) == 0) {
      if (sl > 0) { zero(M_SESS, sl); }
      wa_store::store_close();
      return rr_abort(56);
    }
  }
  // Subcase 1: receipt carried <keys> -> initialize a fresh X3DH session from those keys (no prekey IQ)
  if (has_keys != 0) {
    if (sl > 0) { zero(M_SESS, sl); }
    cpy(OB_BNDL, a + 640, 256);
    let slk = ob_session_new(addr_sp);
    zero(OB_BNDL, 256);
    if (slk <= 0) { wa_store::store_close(); return rr_abort(57); }
    return rr_encrypt_and_send(slk, isg, own);
  }
  // Subcase 2: existing session available
  if (sl > 0) {
    // For a contact whose registration id changed (reinstall), fall through to prekey fetch
    if (own == 0 && has_reg != 0 && reg_id != ld32le(M_SESS + 0x0C)) {
      zero(M_SESS, sl);
      sl = 0 - 42;
    } else {
      return rr_encrypt_and_send(sl, isg, own);
    }
  }
  // Subcase 3: no session and no <keys> -> fetch prekeys only for primary device (:0), ignore unknown own companion (>0)
  wa_store::store_close();
  // N1: wipe plaintext/media buffers before waiting up to 10s for rt-pk IQ (reloaded fresh on answer)
  rr_wipe_work();
  let dev = md_jid_dev(RR_SESS_ADDR, al);
  if (dev > 0) { return rr_abort(58); }
  return rr_send_pk(now);
}

// Driven by ob_tick(now) whenever OB_ST == 0. Returns 1 if retry responder is busy or did work, 0 if idle.
func rr_step(now) {
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { return 0; }
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0 && acc != pin) { return 0; }
  let st = ld64le(RR_ST);
  if (st == 1) {
    if (now > ld64le(RR_DL)) { rr_abort(20); return 0; }
    return 1;
  }
  if (st == 2) {
    rr_run_active(now, 1);
    return 1;
  }
  if (ld64le(RR_QN) == 0) { return 0; }
  let k = 0;
  while (k < 4 && ld64le(RR_ST) == 0 && ld64le(RR_QN) > 0) {
    let h = ld64le(RR_QH);
    let sl = RR_Q + h * RR_QSZ;
    cpy(RR_ACTIVE, sl, RR_QSZ);
    zero(sl, RR_QSZ);
    st64le(RR_QH, (h + 1) & 63);
    st64le(RR_QN, ld64le(RR_QN) - 1);
    rr_run_active(now, 0);
    k += 1;
  }
  return 1;
}
