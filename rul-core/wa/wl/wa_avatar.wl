// RS #403: WhatsApp profile-picture fetcher (textually included into wa_domain_ops, after wa_outbox).
// Asks the edge for the preview picture of contacts / groups whose avatar_url is empty:
//   <iq id="av-N" type="get" xmlns="w:profile:picture" to="<jid>"><picture type="preview" query="url"/></iq>
// and stores the https url in channel_identities / channel_conversations (see wa_avdb.wl).
// Safety rules: runs only when the outbox is idle and the link is online; one IQ in flight; rate-limited (warm-up after every
// connect, AV_C_GAP between IQs, AV_C_MAX per AV_C_CYC window); hidden / failed contacts get a DB cooldown, groups an in-memory one;
// no answer, error, DB failure or bad url is swallowed here and can never stop the inbound loop.

data AV_S_ID str "av-";
data AV_S_NS str "w:profile:picture";
data AV_S_PIC str "picture";
data AV_S_PREV str "preview";
data AV_S_QRY str "query";
data AV_S_URL str "url";
data AV_S_CODE str "code";
data AV_S_GUS str "@g.us";
data AV_S_USR str "@s.whatsapp.net";
data AV_E_OFF str "RUSTSALE_WA_AVATAR_FETCH";
data AV_E_WARM str "RUSTSALE_WA_AVATAR_WARMUP_MS";
data AV_E_GAP str "RUSTSALE_WA_AVATAR_GAP_MS";
data AV_E_CYC str "RUSTSALE_WA_AVATAR_CYCLE_MS";
data AV_E_MAX str "RUSTSALE_WA_AVATAR_MAX";
data AV_E_PASS str "RUSTSALE_WA_AVATAR_PASS_MS";

// env integer clamped to [lo, hi]; default when unset / malformed
func av_env_int(d, dn, def, lh) {
  let lo = sp_off(lh); let hi = sp_len(lh);
  let n = env_get(d, dn, AV_ENVB, 16);
  if (n <= 0) { return def; }
  let v = js_int(AV_ENVB, n);
  if (v < 0) { return def; }
  if (v < lo) { return lo; }
  if (v > hi) { return hi; }
  return v;
}

func av_cfg() {
  if (ld64le(AV_CFG_OK) != 0) { return 0; }
  st64le(AV_CFG_OK, 1);
  let off = env_get(AV_E_OFF.off, AV_E_OFF.len, AV_ENVB, 8);
  if (off == 1 && mem[AV_ENVB] == 48) { st64le(AV_C_OFF, 1); }
  st64le(AV_C_WARM, av_env_int(AV_E_WARM.off, AV_E_WARM.len, 30000, sp_mk(0, 3600000)));
  st64le(AV_C_GAP, av_env_int(AV_E_GAP.off, AV_E_GAP.len, 3000, sp_mk(0, 600000)));
  st64le(AV_C_CYC, av_env_int(AV_E_CYC.off, AV_E_CYC.len, 60000, sp_mk(100, 86400000)));
  st64le(AV_C_MAX, av_env_int(AV_E_MAX.off, AV_E_MAX.len, 5, sp_mk(1, 20)));
  st64le(AV_C_PASS, av_env_int(AV_E_PASS.off, AV_E_PASS.len, 1800000, sp_mk(100, 86400000)));
  return 0;
}

// connection lost / stopped: drop the IQ in flight and re-arm the warm-up for the next connect
func av_reset() {
  st64le(AV_ST, 0);
  st64le(AV_WARM, 0);
  st64le(AV_CURL, 0);
  return 0;
}

func av_isg(o, n) {
  if (n < 5) { return 0; }
  return eq_mem_cd(o + n - 5, 5, AV_S_GUS.off, AV_S_GUS.len);
}

// jid sanity: 8..100 bytes of [0-9a-z._-] plus exactly one '@', ending in @s.whatsapp.net or @g.us
func av_jid_ok(o, n) {
  if (n < 8 || n > 100) { return 0; }
  let i = 0; let at = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c == 64) { at += 1; }
    else if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c == 46 || c == 45 || c == 95)) { return 0; }
    i += 1;
  }
  if (at != 1) { return 0; }
  if (av_isg(o, n)) { return 1; }
  if (n > AV_S_USR.len && eq_mem_cd(o + n - AV_S_USR.len, AV_S_USR.len, AV_S_USR.off, AV_S_USR.len)) { return 1; }
  return 0;
}

// https url only: 12..2000 printable ASCII bytes, no quotes / angle brackets / backslash / backtick, non-empty host without userinfo
func av_url_ok(o, n) {
  if (n < 12 || n > 2000) { return 0; }
  if ((mem[o] | 32) != 104 || (mem[o + 1] | 32) != 116 || (mem[o + 2] | 32) != 116 || (mem[o + 3] | 32) != 112 || (mem[o + 4] | 32) != 115) { return 0; }
  if (mem[o + 5] != 58 || mem[o + 6] != 47 || mem[o + 7] != 47) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 33 || c > 126 || c == 34 || c == 39 || c == 60 || c == 62 || c == 92 || c == 96) { return 0; }
    i += 1;
  }
  let j = o + 8; let e = o + n;
  while (j < e) {
    let c = mem[j];
    if (c == 47 || c == 63 || c == 35) { break; }
    if (c == 64) { return 0; }
    j += 1;
  }
  if (j == o + 8) { return 0; }
  return 1;
}

func av_hash(o, n) {
  let h = 2166136261; let i = 0;
  while (i < n) { h = ((h ^ mem[o + i]) * 16777619) & 4294967295; i += 1; }
  return h;
}

func av_ring_find(h) {
  let i = 0;
  while (i < AV_RING_N) {
    if (ld64le(AV_RING + i * 16) == h && ld64le(AV_RING + i * 16 + 8) != 0) { return i; }
    i += 1;
  }
  return -1;
}

// 1 while the jid is cooling down
func av_hot(o, n, now) {
  let i = av_ring_find(av_hash(o, n));
  if (i < 0) { return 0; }
  return ld64le(AV_RING + i * 16 + 8) > now ? 1 : 0;
}

func av_heat(o, n, until) {
  let h = av_hash(o, n);
  let i = av_ring_find(h);
  if (i < 0) {
    // reuse the slot that expires first (empty slots hold 0)
    let k = 0; let best = 0; let bv = ld64le(AV_RING + 8);
    while (k < AV_RING_N) {
      let v = ld64le(AV_RING + k * 16 + 8);
      if (v < bv) { bv = v; best = k; }
      k += 1;
    }
    i = best;
  }
  st64le(AV_RING + i * 16, h);
  st64le(AV_RING + i * 16 + 8, until);
  return 0;
}

// outcome of the query in AV_JID: kind 1 = hidden / no picture (24 h), 2 = transient (1 h). Contacts persist it, groups stay in memory.
func av_note(now, kind) {
  let jl = ld64le(AV_JL);
  if (av_isg(AV_JID, jl)) {
    av_heat(AV_JID, jl, now + (kind == 1 ? 86400000 : 3600000));
    return 0;
  }
  let acc = ld64le(SUP_ACC);
  if (acc > 0) { wa_db_bridge::db_av_mark(acc, sp_mk(AV_JID, jl), kind); wa_db_bridge::db_close(); }
  return 0;
}

// <iq id type="get" xmlns="w:profile:picture" to=jid><picture type="preview" query="url"/></iq>. 0 sent / -1
func av_send(now, jl) {
  let p = ap_cd(AV_IQID, AV_S_ID.off, AV_S_ID.len);
  st64le(AV_IQN, ld64le(AV_IQN) + 1);
  p = ap_i(p, ld64le(AV_IQN));
  st64le(AV_IQL, p - AV_IQID);
  let q = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(AV_IQID, ld64le(AV_IQL)));
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  q = tp_a_cc(q, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(AV_S_NS.off, AV_S_NS.len));
  q = tp_a_cm(q, sp_mk(T_TO.off, T_TO.len), sp_mk(AV_JID, jl));
  q = tp_body_cnt(q, 1);
  q = tp_node(q, AV_S_PIC.off, AV_S_PIC.len, (2 << 8) | 0);
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(AV_S_PREV.off, AV_S_PREV.len));
  q = tp_a_cc(q, sp_mk(AV_S_QRY.off, AV_S_QRY.len), sp_mk(AV_S_URL.off, AV_S_URL.len));
  if (wa_ws::ws_send_node(sp_mk(L_WB, q - L_WB)) < 0) { return -1; }
  st64le(AV_JL, jl);
  st64le(AV_ST, 1);
  st64le(AV_DL, now + 20000);
  return 0;
}

// Idle step (called by ob_tick when no outbox job is waiting). Never fails the caller.
func av_tick(now) {
  if (ld64le(AV_ST) != 0) { return 0; }
  av_cfg();
  if (ld64le(AV_C_OFF) != 0) { return 0; }
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { return 0; }
  if (ld64le(AV_WARM) == 0) {
    st64le(AV_WARM, 1);
    st64le(AV_NEXT, now + ld64le(AV_C_WARM));
    st64le(AV_CYC_T, now + ld64le(AV_C_WARM));
    st64le(AV_CNT, 0);
    st64le(AV_CURL, 0);
    return 0;
  }
  if (now < ld64le(AV_NEXT)) { return 0; }
  if (now >= ld64le(AV_CYC_T) + ld64le(AV_C_CYC)) { st64le(AV_CYC_T, now); st64le(AV_CNT, 0); }
  if (ld64le(AV_CNT) >= ld64le(AV_C_MAX)) { st64le(AV_NEXT, ld64le(AV_CYC_T) + ld64le(AV_C_CYC)); return 0; }
  // next candidate after the cursor, skipping groups still cooling down (bounded work per tick)
  let jl = 0; let skipped = 0; let tries = 0;
  while (tries < 8) {
    jl = wa_db_bridge::db_av_pick(acc, sp_mk(AV_CUR, ld64le(AV_CURL)), AV_JID);
    if (jl <= 0) { break; }
    cpy(AV_CUR, AV_JID, jl);
    st64le(AV_CURL, jl);
    if (av_isg(AV_JID, jl) && av_hot(AV_JID, jl, now)) { skipped = 1; tries += 1; continue; }
    skipped = 0;
    break;
  }
  wa_db_bridge::db_close();
  if (jl < 0) { st64le(AV_NEXT, now + 30000); return 0; }
  if (jl == 0) { st64le(AV_CURL, 0); st64le(AV_NEXT, now + ld64le(AV_C_PASS)); return 0; }
  if (skipped != 0) { st64le(AV_NEXT, now + 200); return 0; }
  st64le(AV_NEXT, now + ld64le(AV_C_GAP));
  if (av_jid_ok(AV_JID, jl) == 0) { return 0; }
  if (av_send(now, jl) < 0) { return 0; }
  st64le(AV_CNT, ld64le(AV_CNT) + 1);
  return 0;
}

// no answer within the deadline: transient cooldown
func av_guard(now) {
  if (ld64le(AV_ST) != 1 || now <= ld64le(AV_DL)) { return 0; }
  st64le(AV_ST, 0);
  av_note(now, 2);
  return 0;
}

// Handles the answer to our IQ. 1 = consumed (the outbox must not look at it), 0 = not ours.
func av_on_iq(n) {
  if (ld64le(AV_ST) != 1) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0) { return 0; }
  let il = ld64le(AV_IQL);
  if (sp_len(iv) != il || ceq(sp_off(iv), AV_IQID, il) == 0) { return 0; }
  st64le(AV_ST, 0);
  let now = now_ms();
  let kind = 2;
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), T_RESULT.off, T_RESULT.len)) {
    let pic = tp_child(n, AV_S_PIC.off, AV_S_PIC.len);
    kind = 1;
    if (pic >= 0) {
      let u = tp_attr(pic, AV_S_URL.off, AV_S_URL.len);
      if (u >= 0 && av_url_ok(sp_off(u), sp_len(u))) {
        let acc = ld64le(SUP_ACC);
        let r = 0 - 1;
        if (acc > 0) { r = wa_db_bridge::db_av_store(acc, sp_mk(AV_JID, ld64le(AV_JL)), u); wa_db_bridge::db_close(); }
        kind = r >= 0 ? 0 : 2;
      }
    }
  } else if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), O_ERROR.off, O_ERROR.len)) {
    let er = tp_child(n, O_ERROR.off, O_ERROR.len);
    let code = 0 - 1;
    if (er >= 0) {
      let c = tp_attr(er, AV_S_CODE.off, AV_S_CODE.len);
      if (c >= 0) { code = js_int(sp_off(c), sp_len(c)); }
    }
    if (code == 401 || code == 403 || code == 404 || code == 406) { kind = 1; }
    else if (code == 429 || code >= 500) { st64le(AV_NEXT, now + 60000); }
  }
  if (kind != 0) { av_note(now, kind); }
  return 1;
}
