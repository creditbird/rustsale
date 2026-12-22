// RS #424: WhatsApp HistorySync (textually included into wa_domain_ops after wa_outbox / wa_msg).
//   phone --(category="peer" <message>, ProtocolMessage type 5 HISTORY_SYNC_NOTIFICATION)--> hs_stage / hs_accept
//   hs_tick (called from the supervisor loop): download (CDN, strict TLS) -> sha256(enc) -> HKDF("WhatsApp History Keys") -> HMAC-SHA256[0..10]
//   -> AES-256-CBC -> sha256(plain) -> zlib inflate -> HistorySync protobuf -> channel_identities / channel_conversations /
//   conversation_participants / messages / message_attachments (idempotent: ON CONFLICT(conversation_id, provider_message_id)).
// Logs / events never carry message content, JIDs, keys, URLs or tokens: only stage, numeric code and counters.
// Field numbers: waproto 0.7.0 whatsapp.proto (Conversation.name = 13, NOT 26 = wallpaper).

data HI_KEYS str "WhatsApp History Keys";
data HI_ASKEYS str "WhatsApp App State Keys";
data HE_HEAD str "{\"event\":\"whatsapp-history-sync\",\"data\":{\"stage\":\"";
data HE_ERR str "error\",\"code\":";
data HE_DONE str "done\",\"syncType\":";
data HE_CONV str ",\"conversations\":";
data HE_MSG str ",\"messages\":";
data HE_SKIP str ",\"skipped\":";
data HE_CHACC str ",\"channelAccountId\":";
data HE_END str "}}";
data HG_GET str "GET ";
data HG_CL str "content-length:";
data HG_TE str "transfer-encoding:";
data HG_PSB str "status@broadcast";
data HG_LID str "@lid";

const HS_FETCH_MS = 60000;

// ---------- events ----------
func hs_ev_err(code) {
  dl_hs_err(code);
  let p = ap_cd(L_RPL, HE_HEAD.off, HE_HEAD.len);
  p = ap_cd(p, HE_ERR.off, HE_ERR.len);
  p = ap_i(p, code);
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { acc = ld64le(ST_PIN_ACC); }
  if (acc > 0) { p = ap_cd(p, HE_CHACC.off, HE_CHACC.len); p = ap_i(p, acc); }
  p = ap_cd(p, HE_END.off, HE_END.len);
  return wa_db_bridge::emit_line(L_RPL, p - L_RPL);
}
func hs_ev_done() {
  dl_hs_done(ld64le(HS_ATYPE), ld64le(HS_NCONV), ld64le(HS_NMSG), ld64le(HS_NSKIP));
  let p = ap_cd(L_RPL, HE_HEAD.off, HE_HEAD.len);
  p = ap_cd(p, HE_DONE.off, HE_DONE.len);
  p = ap_i(p, ld64le(HS_ATYPE));
  p = ap_cd(p, HE_CONV.off, HE_CONV.len);
  p = ap_i(p, ld64le(HS_NCONV));
  p = ap_cd(p, HE_MSG.off, HE_MSG.len);
  p = ap_i(p, ld64le(HS_NMSG));
  p = ap_cd(p, HE_SKIP.off, HE_SKIP.len);
  p = ap_i(p, ld64le(HS_NSKIP));
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { acc = ld64le(ST_PIN_ACC); }
  if (acc > 0) { p = ap_cd(p, HE_CHACC.off, HE_CHACC.len); p = ap_i(p, acc); }
  p = ap_cd(p, HE_END.off, HE_END.len);
  return wa_db_bridge::emit_line(L_RPL, p - L_RPL);
}

func hs_wipe_keys() {
  zero(HS_SKEY, 32);
  zero(HS_AKEY, 32);
  zero(HS_DER, 128);
  zero(HS_MAC, 32);
  zero(HS_HASH, 32);
  return 0;
}
func hs_fail(code) {
  hs_wipe_keys();
  st64le(HS_ST, 0);
  hs_ev_err(code);
  return 0 - 1;
}

// ---------- staging (called while the notification is decoded) ----------
// ProtocolMessage ps: field 6 HistorySyncNotification -> staging area. Sets HS_NEW when there is something to process.
func hs_stage(ps) {
  let hn = pb_find(ps, 6, M_CUR);
  if (hn == 0) { return 0; }
  st64le(HS_NEW, 0);
  st64le(HS_SLEN, 0);
  st64le(HS_SDPL, 0);
  st64le(HS_STYPE, 0);
  st64le(HS_SFLEN, 0);
  st64le(HS_SHAS, 0);
  zero(HS_SSHA, 32);
  zero(HS_SESHA, 32);
  zero(HS_SKEY, 32);
  let c = M_CUR + 64;
  pb_init(c, sp_off(hn), sp_len(hn), 0);
  let fl = 0;
  while (1) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    let f = ld64le(c + 24);
    let w = ld64le(c + 32);
    if (w == 2) {
      let o = ld64le(c + 40);
      let l = ld64le(c + 48);
      if (f == 1 && l == 32) { cpy(HS_SSHA, o, 32); fl |= 1; }
      else if (f == 4 && l == 32) { cpy(HS_SESHA, o, 32); fl |= 2; }
      else if (f == 3 && l == 32) { cpy(HS_SKEY, o, 32); fl |= 4; }
      else if (f == 5 && l > 0 && l <= 2000) { cpy(HS_SDP, o, l); st64le(HS_SDPL, l); }
      else if (f == 11 && l > 0 && l <= HS_INL_CAP) { cpy(HS_INL, o, l); st64le(HS_SLEN, l); }
    } else if (w == 0) {
      if (f == 2) { st64le(HS_SFLEN, ld64le(c + 16)); }
      else if (f == 6) { st64le(HS_STYPE, ld64le(c + 16)); }
    }
  }
  st64le(HS_SHAS, fl);
  if (ld64le(HS_SLEN) > 0 || (fl == 7 && ld64le(HS_SDPL) > 0)) { st64le(HS_NEW, 1); }
  return 0;
}

// after the stanza was acknowledged: promote the staged notification to the active one
func hs_accept() {
  if (ld64le(HS_NEW) == 0) { return 0; }
  st64le(HS_NEW, 0);
  // one blob at a time: the previous one is finished first (bounded: every state ends in idle)
  let guard = 0;
  while (ld64le(HS_ST) != 0 && guard < 1000000) {
    if (ld64le(HS_ST) == 1) { hs_fetch(); }
    else { hs_step(1000000000); }
    guard += 1;
  }
  cpy(HS_ASHA, HS_SSHA, 32);
  cpy(HS_AESHA, HS_SESHA, 32);
  cpy(HS_AKEY, HS_SKEY, 32);
  zero(HS_SKEY, 32);
  st64le(HS_AFL, ld64le(HS_SHAS));
  st64le(HS_ATYPE, ld64le(HS_STYPE));
  st64le(HS_AFLEN, ld64le(HS_SFLEN));
  let dl = ld64le(HS_SDPL);
  st64le(HS_DPL, dl);
  if (dl > 0) { cpy(HS_ADP, HS_SDP, dl); }
  st64le(HS_NCONV, 0);
  st64le(HS_NMSG, 0);
  st64le(HS_NSKIP, 0);
  let il = ld64le(HS_SLEN);
  dl_hs_chunk(ld64le(HS_ATYPE), il > 0);
  if (il > 0) {
    if (wa_crypto::ensure(HS_END_MEM) < 0) { zero(HS_INL, il); return hs_fail(1); }
    let n = wa_crypto::zlib_inflate(sp_mk(HS_INL, il), HS_RAW, HS_RAW_CAP, 0);
    zero(HS_INL, il);
    st64le(HS_SLEN, 0);
    if (n <= 0) { return hs_fail(14); }
    hs_begin(n);
    return 0;
  }
  st64le(HS_ST, 1);
  return 0;
}

func hs_begin(n) {
  st64le(HS_POS, HS_RAW);
  st64le(HS_END, HS_RAW + n);
  st64le(HS_ST, 2);
  return 0;
}

func hs_tick(now) {
  let st = ld64le(HS_ST);
  if (st == 1) { hs_fetch(); return 1; }
  if (st == 2) { hs_step(150); return 1; }
  return 0;
}

// ---------- download ----------
// directPath is attacker-influenced (it comes from the phone's peer message): only URL-safe bytes may reach the request line
func hs_path_ok() {
  let n = ld64le(HS_DPL);
  if (n <= 1 || n > 2000 || mem[HS_ADP] != 47 || mem[HS_ADP + 1] == 47) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[HS_ADP + i];
    let ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 47 || c == 45 || c == 95 || c == 46 || c == 126 || c == 61 || c == 43 || c == 37 || c == 38 || c == 63 || c == 58 || c == 44;
    if (!ok) { return 0; }
    if (c == 46 && i + 1 < n && mem[HS_ADP + i + 1] == 46) { return 0; }   // RS #529: no ".." segment in the path
    i += 1;
  }
  return 1;
}

// one read of at most cap bytes into mem[off..]. >0 bytes, 0 nothing yet, -1 closed / error.
func hs_recv(fd, off, cap) {
  if (cap > 65536) { cap = 65536; }
  if (cap <= 0) { return 0 - 1; }
  if (ld64le(OB_UTLS) == 0) {
    let n = oc_recv(fd, @mem(off, cap), cap, 0);
    if (n > 0) { return n; }
    if (n == 0) { return 0 - 1; }
    let w = ob_wait(fd, 1, 1000);
    if (w < 0 || (w & 8) != 0) { return 0 - 1; }
    return 0;
  }
  let sess = ld64le(OB_USESS);
  let want = cap;
  if (want > 16384) { want = 16384; }
  let n2 = tls::read_plain(sess, 0, want);
  if (n2 > 0) {
    let k = 0;
    while (k < n2) { mem[off + k] = tls_plain[k]; k += 1; }
    ob_tls_drain(fd, sess, now_ms() + 5000);
    return n2;
  }
  if (n2 == 0) {
    if (ob_tls_wait_in(fd, sess, 1000) < 0) { return 0 - 1; }
    return 0;
  }
  return 0 - 1;
}

// index of the first "\r\n\r\n" in HS_RSP[0..rn) or -1
func hs_hdr_end(rn) {
  let i = 0;
  while (i + 3 < rn) {
    if (mem[HS_RSP + i] == 13 && mem[HS_RSP + i + 1] == 10 && mem[HS_RSP + i + 2] == 13 && mem[HS_RSP + i + 3] == 10) { return i; }
    i += 1;
  }
  return 0 - 1;
}
func hs_lc(c) { if (c >= 65 && c <= 90) { return c + 32; } return c; }
// case-insensitive header name at HS_RSP + p (length dn) == cd data d
func hs_hname(p, hl, d, dn) {
  if (p + dn > hl) { return 0; }
  let i = 0;
  while (i < dn) {
    if (hs_lc(mem[HS_RSP + p + i]) != cd[d + i]) { return 0; }
    i += 1;
  }
  return 1;
}
// Content-Length (digits) of the header block of hl bytes, -1 when absent / malformed, -2 when Transfer-Encoding is present
func hs_content_len(hl) {
  let p = 0;
  let cl = 0 - 1;
  while (p < hl) {
    if (p > 0 && hs_hname(p, hl, HG_TE.off, HG_TE.len)) { return 0 - 2; }
    if (p > 0 && hs_hname(p, hl, HG_CL.off, HG_CL.len)) {
      let q = p + HG_CL.len;
      while (q < hl && mem[HS_RSP + q] == 32) { q += 1; }
      let v = 0; let dg = 0;
      while (q < hl && mem[HS_RSP + q] >= 48 && mem[HS_RSP + q] <= 57 && dg < 12) {
        v = v * 10 + (mem[HS_RSP + q] - 48);
        dg += 1; q += 1;
      }
      if (dg == 0) { return 0 - 1; }
      cl = v;
    }
    while (p < hl && mem[HS_RSP + p] != 10) { p += 1; }
    p += 1;
  }
  return cl;
}

// GET directPath (HS_ADP / HS_DPL) into dst (<= cap bytes) within `ms` ms. Returns the body length or a negative error code (-2..-7, see
// hs_fetch; RS #529 adds -8 = the CDN answered 403 / 404 / 410 (link expired), -9 = body exceeds `cap` (too large)).
func hs_dl2(dst, cap, ms) {
  ap_cd(HS_FB, O_MMG.off, O_MMG.len);
  if (ob_cdn_target2(HS_FB, O_MMG.len) < 0) { return 0 - 2; }
  if (hs_path_ok() == 0) { return 0 - 3; }
  let p = ap_cd(HS_REQ, HG_GET.off, HG_GET.len);
  p = ap_mem(p, HS_ADP, ld64le(HS_DPL));
  p = ap_cd(p, O_HDR1.off, O_HDR1.len);
  p = ob_ap_host(p);
  p = ap_cd(p, O_ORIGIN.off, O_ORIGIN.len);
  p = ap_cd(p, O_HDR3.off, O_HDR3.len);
  let rl = p - HS_REQ;
  let dl = now_ms() + ms;
  ob_net_reset();
  let fd = ob_net_open(now_ms() + 15000);
  if (fd < 0) { zero(HS_REQ, rl); return 0 - 4; }
  st64le(OB_UFD, fd);
  if (ld64le(OB_UTLS) == 1) {
    if (ob_tls_open(fd, now_ms() + 20000) < 0) { zero(HS_REQ, rl); ob_net_close(); return 0 - 4; }
  }
  let sr = ob_io_send(fd, HS_REQ, rl);
  zero(HS_REQ, rl);
  if (sr < 0) { ob_net_close(); return 0 - 5; }
  // response head
  let rn = 0;
  let he = 0 - 1;
  while (he < 0) {
    if (now_ms() > dl || rn >= HS_RSP_CAP) { ob_net_close(); return 0 - 6; }
    let n = hs_recv(fd, HS_RSP + rn, HS_RSP_CAP - rn);
    if (n < 0) { ob_net_close(); return 0 - 6; }
    rn += n;
    he = hs_hdr_end(rn);
  }
  let hl = he + 4;
  if (rn < 12) { ob_net_close(); return 0 - 6; }
  if (mem[HS_RSP + 9] != 50 || mem[HS_RSP + 10] != 48 || mem[HS_RSP + 11] != 48) {
    let sc = (mem[HS_RSP + 9] - 48) * 100 + (mem[HS_RSP + 10] - 48) * 10 + (mem[HS_RSP + 11] - 48);
    ob_net_close();
    if (sc == 403 || sc == 404 || sc == 410) { return 0 - 8; }
    return 0 - 6;
  }
  let cl = hs_content_len(he);
  if (cl == 0 - 2) { ob_net_close(); return 0 - 7; }
  if (cl > cap) { ob_net_close(); return 0 - 9; }
  let tot = rn - hl;
  if (tot > cap) { ob_net_close(); return 0 - 9; }
  if (tot > 0) { cpy(dst, HS_RSP + hl, tot); }
  zero(HS_RSP, rn);
  let eof = 0;
  while (eof == 0 && (cl < 0 || tot < cl)) {
    if (now_ms() > dl) { ob_net_close(); return 0 - 7; }
    let room = cap - tot;
    if (cl >= 0) { room = cl - tot; }
    if (room <= 0) {
      let extra = hs_recv(fd, HS_RSP, 1);
      mem[HS_RSP] = 0;
      if (extra < 0) { eof = 1; }
      else { ob_net_close(); return 0 - 9; }
    } else {
      let n2 = hs_recv(fd, dst + tot, room);
      if (n2 < 0) { eof = 1; }
      else { tot += n2; }
    }
  }
  ob_net_close();
  if (cl >= 0 && tot < cl) { return 0 - 7; }
  if (cl >= 0 && tot > cl) { tot = cl; }
  if (tot <= 0) { return 0 - 7; }
  return tot;
}

// history / app-state download into HS_ENC: "link expired" (-8) and "too large" (-9) keep their legacy history-sync codes
func hs_download() {
  let r = hs_dl2(HS_ENC, HS_ENC_CAP, HS_FETCH_MS);
  if (r == 0 - 8) { return 0 - 6; }
  if (r == 0 - 9) { return 0 - 7; }
  return r;
}

// verify + decrypt (+ inflate) the blob of `tot` bytes at HS_ENC. Returns the plaintext length or a negative error code.
//   kind 0 (history sync): HKDF info "WhatsApp History Keys", the plaintext is inflated into HS_RAW (the inflated length is returned)
//   kind 1 (RS #479 A2, app-state snapshot): HKDF info "WhatsApp App State Keys" (same 112 B derivation), NO zlib: the verified plaintext stays at
//   HS_DEC (the caller applies it and zeroes it). HS_ENC is zeroed in both cases once the MAC / sha256 checks passed.
func hs_open2(tot, kind) {
  let cl = tot - 10;
  if (tot < 26 || (cl & 15) != 0) { return 0 - 9; }
  if (cl > HS_DEC_CAP) { return 0 - 9; }
  if (wa_crypto::sha256(HS_ENC, tot, HS_HASH, 0) < 0) { return 0 - 10; }
  if (!ceq(HS_HASH, HS_AESHA, 32)) { return 0 - 8; }
  let il = ap_cd(HS_INFO, HI_KEYS.off, HI_KEYS.len) - HS_INFO;
  if (kind == 1) { il = ap_cd(HS_INFO, HI_ASKEYS.off, HI_ASKEYS.len) - HS_INFO; }
  if (wa_crypto::hkdf(sp_mk(HS_AKEY, 32), sp_mk(HS_AKEY, 0), sp_mk(HS_INFO, il), sp_mk(HS_DER, 112)) < 0) { return 0 - 10; }
  cpy(HS_IVP, HS_DER, 16);
  if (wa_crypto::hmac_sha256(sp_mk(HS_DER + 48, 32), sp_mk(HS_IVP, 16 + cl), HS_MAC, 0) < 0) { return 0 - 10; }
  if (!ceq(HS_MAC, HS_ENC + cl, 10)) { return 0 - 11; }
  let pl = wa_crypto::aes_cbc_decrypt(sp_mk(HS_DER + 16, HS_DER), sp_mk(HS_ENC, cl), HS_DEC, 0);
  zero(HS_DER, 128);
  zero(HS_MAC, 32);
  if (pl <= 0) { return 0 - 12; }
  if (wa_crypto::sha256(HS_DEC, pl, HS_HASH, 0) < 0) { zero(HS_DEC, pl); return 0 - 10; }
  if (!ceq(HS_HASH, HS_ASHA, 32)) { zero(HS_DEC, pl); return 0 - 13; }
  zero(HS_ENC, tot);
  if (kind == 1) { return pl; }
  let n = wa_crypto::zlib_inflate(sp_mk(HS_DEC, pl), HS_RAW, HS_RAW_CAP, 0);
  zero(HS_DEC, pl);
  if (n <= 0) { return 0 - 14; }
  return n;
}
func hs_open(tot) { return hs_open2(tot, 0); }

// error codes (event "error"): 1 memory, 2 CDN target, 3 directPath, 4 connect/TLS, 5 send, 6 HTTP head/status, 7 body,
// 8 sha256(enc) mismatch, 9 blob shape, 10 crypto, 11 MAC mismatch, 12 decrypt, 13 sha256(plain) mismatch, 14 inflate, 15 protobuf
func hs_fetch() {
  if (wa_crypto::ensure(HS_END_MEM) < 0) { return hs_fail(1); }
  let tot = hs_download();
  if (tot < 0) { return hs_fail(0 - tot); }
  let n = hs_open(tot);
  if (n < 0) { zero(HS_ENC, tot); return hs_fail(0 - n); }
  hs_wipe_keys();
  hs_begin(n);
  return 0;
}

// ---------- decode + ingest ----------
func hs_finish(code) {
  wa_db_bridge::db_hist_commit();
  wa_db_bridge::db_close();
  let n = ld64le(HS_END) - HS_RAW;
  if (n > 0) { zero(HS_RAW, n); }
  if (code != 0) { hs_ev_err(code); }
  else {
    if (ld64le(HS_NMSG) > 0) { wa_db_bridge::db_hist_invalidate(); }
    hs_ev_done();
  }
  st64le(HS_NTOT, ld64le(HS_NTOT) + ld64le(HS_NMSG));
  st64le(HS_ST, 0);
  return 0;
}

// resumable top-level decode: fields of HistorySync at HS_POS. Yields between top-level fields once `budget` ms are used.
func hs_step(budget) {
  let t0 = now_ms();
  let lim = ld64le(HS_END);
  while (1) {
    let pos = ld64le(HS_POS);
    if (pos >= lim) { return hs_finish(0); }
    pb_init(HS_C0, pos, lim - pos, 0);
    let r = pb_next(HS_C0, 0, 0, 0);
    if (r == 0) { return hs_finish(0); }
    if (r < 0) { return hs_finish(15); }
    st64le(HS_POS, ld64le(HS_C0));
    let f = ld64le(HS_C0 + 24);
    if (ld64le(HS_C0 + 32) == 2) {
      let sp = sp_mk(ld64le(HS_C0 + 40), ld64le(HS_C0 + 48));
      if (f == 2) { hs_conv(sp); }
      else if (f == 7) { hs_pushname(sp); }
    }
    if (now_ms() - t0 >= budget) {
      wa_db_bridge::db_hist_commit();
      wa_db_bridge::db_close();
      return 0;
    }
  }
  return 0;
}

// Pushname {1 id, 2 pushname}: fills the display name of a still unnamed contact
func hs_pushname(sp) {
  let id = pb_find(sp, 1, HS_C5);
  let nm = pb_find(sp, 2, HS_C5);
  if (id == 0 || nm == 0 || sp_len(id) == 0 || sp_len(nm) == 0 || sp_len(nm) > 200) { return 0; }
  rec_reset();
  st64le(G_HIST, 1);
  st64le(RC_ACC, ld64le(SUP_ACC));
  let jid = jid_norm(sp_off(id), sp_len(id));
  if (jid == 0) { st64le(G_HIST, 0); return 0; }
  st64le(RC_KIND, 5);
  st64le(RC_CHAT, jid);
  st64le(RC_SENDER, jid);
  st64le(RC_PHONE, jid_phone(jid));
  st64le(RC_NAME, str_keep(sp_off(nm), sp_len(nm)));
  st64le(RC_TS, now_s());
  st64le(RC_FME, 2);
  if (ld64le(G_ERR) == 0 && ld64le(RC_PHONE) != 0) { wa_db_bridge::db_ingest_msg(); }
  st64le(G_HIST, 0);
  return 0;
}

// Conversation {1 id, 2 messages[], 13 name, 38 displayName, 39 pnJid, 42 lidJid}
func hs_conv(cs) {
  wa_db_bridge::db_hist_commit();
  let id = 0; let nm = 0; let dn = 0; let pn = 0;
  pb_init(HS_C1, sp_off(cs), sp_len(cs), 0);
  while (1) {
    let r = pb_next(HS_C1, 0, 0, 0);
    if (r <= 0) { break; }
    if (ld64le(HS_C1 + 32) == 2) {
      let f = ld64le(HS_C1 + 24);
      let v = sp_mk(ld64le(HS_C1 + 40), ld64le(HS_C1 + 48));
      if (f == 1) { id = v; }
      else if (f == 13) { nm = v; }
      else if (f == 38) { dn = v; }
      else if (f == 39) { pn = v; }
    }
  }
  if (id == 0 || sp_len(id) == 0 || sp_len(id) > 200) { return 0; }
  let jo = sp_off(id); let jl = sp_len(id);
  if (jid_is(jo, jl, X_BC.off, X_BC.len)) { return 0; }
  // RS #478: isg 0 direct chat, 1 group, 2 newsletter / channel (stored with kind 'newsletter', only when it has a storable message)
  let isg = jid_is(jo, jl, X_GJ.off, X_GJ.len);
  if (jid_is(jo, jl, X_NL.off, X_NL.len)) { isg = 2; }
  // a LID chat with a known phone number is stored under the phone JID (same as the live path)
  let chat = id;
  if (isg == 0 && pn != 0 && sp_len(pn) > 0 && sp_len(pn) <= 200 && jid_is(jo, jl, HG_LID.off, HG_LID.len)) { chat = pn; }
  let title = nm;
  if (title == 0 || sp_len(title) == 0) { title = dn; }
  if (title != 0 && (sp_len(title) == 0 || sp_len(title) > 200)) { title = 0; }
  let wrote = 0;
  let failed = 0;
  pb_init(HS_C1, sp_off(cs), sp_len(cs), 0);
  while (failed == 0) {
    let r2 = pb_next(HS_C1, 0, 0, 0);
    if (r2 <= 0) { break; }
    if (ld64le(HS_C1 + 24) == 2 && ld64le(HS_C1 + 32) == 2) {
      let hm = sp_mk(ld64le(HS_C1 + 40), ld64le(HS_C1 + 48));
      let w = pb_find(hm, 1, HS_C2);
      if (w != 0) {
        let rc = hs_msg(w, chat, isg, title);
        if (rc == NLS_RC) { dl_nl_skip(); rc = 0; }
        if (rc < 0) { failed = 1; }
        if (rc > 0) { wrote += 1; }
      }
    }
  }
  if (failed != 0) { wa_db_bridge::db_hist_abort(); }
  else { wa_db_bridge::db_hist_commit(); }
  // RS #465: a GROUP with a name but no storable message (empty / only unsupported kinds) is still a group of the phone: store it by name
  // (record kind 6) so it is listed. Direct chats without messages are not created (no name source, would only add clutter).
  if (failed == 0 && wrote == 0 && isg == 1 && title != 0) { gs_put_group(jo, jl, title); wa_db_bridge::db_close(); }
  if (wrote > 0) {
    st64le(HS_NCONV, ld64le(HS_NCONV) + 1);
    st64le(HS_NMSG, ld64le(HS_NMSG) + wrote);
  }
  return 0;
}

// WebMessageInfo {1 key{1 remoteJid,2 fromMe,3 id,4 participant}, 2 message, 3 messageTimestamp, 5 participant, 19 pushName}
// 1 ingested, 0 skipped, -1 database error (the conversation batch is rolled back)
func hs_msg(wm, chat, isg, title) {
  let key = 0; let msg = 0; let ts = 0; let part = 0; let push = 0;
  let c = HS_C3;
  pb_init(c, sp_off(wm), sp_len(wm), 0);
  while (1) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    let f = ld64le(c + 24);
    let wt = ld64le(c + 32);
    if (wt == 2) {
      let v = sp_mk(ld64le(c + 40), ld64le(c + 48));
      if (f == 1) { key = v; }
      else if (f == 2) { msg = v; }
      else if (f == 5) { part = v; }
      else if (f == 19) { push = v; }
    } else if (wt == 0) {
      if (f == 3) { ts = ld64le(c + 16); }
    }
  }
  if (key == 0 || msg == 0 || ts <= 0) { st64le(HS_NSKIP, ld64le(HS_NSKIP) + 1); return 0; }
  let pid = pb_find(key, 3, HS_C4);
  let fme = pb_getv(key, 2, HS_C4);
  let kpart = pb_find(key, 4, HS_C4);
  if (pid == 0 || sp_len(pid) == 0 || sp_len(pid) > 120) { st64le(HS_NSKIP, ld64le(HS_NSKIP) + 1); return 0; }
  if (kpart != 0 && sp_len(kpart) > 0) { part = kpart; }
  let mine = 0;
  if (fme == 1) { mine = 1; }

  rec_reset();
  st64le(G_HIST, 1);
  st64le(G_GRP, 0); st64le(G_SND, 0); st64le(G_ADDR, 0);
  msg_unwrap(msg);
  rec_content();
  let kind = ld64le(RC_KIND);
  if (kind != 0 && kind != 1 && kind != 2) { st64le(G_HIST, 0); st64le(HS_NSKIP, ld64le(HS_NSKIP) + 1); return 0; }

  st64le(RC_ACC, ld64le(SUP_ACC));
  st64le(RC_GRP, isg);
  let cj = jid_norm(sp_off(chat), sp_len(chat));
  st64le(RC_CHAT, cj);
  let snd = 0;
  if (isg == 1) {
    if (mine == 0 && part != 0 && sp_len(part) > 0 && sp_len(part) <= 200) { snd = jid_norm(sp_off(part), sp_len(part)); }
    if (mine == 0 && snd == 0) { st64le(G_HIST, 0); st64le(HS_NSKIP, ld64le(HS_NSKIP) + 1); return 0; }
    if (title != 0) { st64le(RC_GNAME, str_keep(sp_off(title), sp_len(title))); }
  } else if (isg == 2) {
    // a channel: the sender is the channel itself (no identity is stored), its name is the conversation title
    snd = cj;
    if (title != 0) { st64le(RC_GNAME, str_keep(sp_off(title), sp_len(title))); }
  } else {
    snd = cj;
  }
  st64le(RC_SENDER, snd);
  if (snd != 0) { st64le(RC_PHONE, jid_phone(snd)); }
  st64le(RC_TS, ts);
  st64le(RC_PMID, str_keep(sp_off(pid), sp_len(pid)));
  st64le(RC_FME, mine | 2);
  if (isg == 2) {
    // no push name for a channel
  } else if (mine == 0) {
    if (isg == 0 && title != 0) { st64le(RC_NAME, str_keep(sp_off(title), sp_len(title))); }
    else if (push != 0 && sp_len(push) > 0 && sp_len(push) <= 200) { st64le(RC_NAME, str_keep(sp_off(push), sp_len(push))); }
  } else if (isg == 0 && title != 0) {
    st64le(RC_NAME, str_keep(sp_off(title), sp_len(title)));
  }
  if (ld64le(G_ERR) != 0) { st64le(G_HIST, 0); st64le(HS_NSKIP, ld64le(HS_NSKIP) + 1); return 0; }
  let rc = wa_db_bridge::db_ingest_msg();
  st64le(G_HIST, 0);
  if (rc == NLS_RC) { return NLS_RC; }
  if (rc < 0) { return 0 - 1; }
  if (kind == 0 || kind == 1) {
    // WebMessageInfo.reactions (field 32): reactions already attached to this (target) message
    if (hs_react32(wm, chat, isg, pid) < 0) { return 0 - 1; }
  }
  return 1;
}

// One WebMessageInfo.Reaction {1 key{1 remoteJid, 2 fromMe, 3 id, 4 participant} of the reaction, 2 text, 4 senderTimestampMs} of the target pid.
// 1 ingested, 0 skipped, -1 database error
func hs_react_one(rs, chat, isg, pid) {
  let key = pb_find(rs, 1, HS_C4);
  let em = pb_find(rs, 2, HS_C4);
  let tsm = pb_getv(rs, 4, HS_C4);
  if (key == 0) { return 0; }
  let fme = pb_getv(key, 2, HS_C4);
  let kpart = pb_find(key, 4, HS_C4);
  rec_reset();
  st64le(G_HIST, 1);
  st64le(G_GRP, 0); st64le(G_SND, 0); st64le(G_ADDR, 0);
  st64le(RC_KIND, 2);
  st64le(RC_ACC, ld64le(SUP_ACC));
  st64le(RC_GRP, isg);
  let cj = jid_norm(sp_off(chat), sp_len(chat));
  st64le(RC_CHAT, cj);
  let snd = 0;
  if (fme != 1) {
    if (isg == 1) {
      if (kpart == 0 || sp_len(kpart) == 0 || sp_len(kpart) > 200) { st64le(G_HIST, 0); return 0; }
      snd = jid_norm(sp_off(kpart), sp_len(kpart));
    } else {
      snd = cj;
    }
    if (snd == 0) { st64le(G_HIST, 0); return 0; }
  }
  st64le(RC_SENDER, snd);
  if (snd != 0) { st64le(RC_PHONE, jid_phone(snd)); }
  let ts = tsm / 1000;
  if (ts <= 0) { ts = now_s(); }
  st64le(RC_TS, ts);
  st64le(RC_TGT, str_keep(sp_off(pid), sp_len(pid)));
  if (em != 0 && sp_len(em) > 0 && sp_len(em) <= 64) { st64le(RC_EMOJI, str_keep(sp_off(em), sp_len(em))); }
  let mine = 0;
  if (fme == 1) { mine = 1; }
  st64le(RC_FME, mine | 2);
  if (ld64le(G_ERR) != 0) { st64le(G_HIST, 0); return 0; }
  let rc = wa_db_bridge::db_ingest_msg();
  st64le(G_HIST, 0);
  if (rc == NLS_RC) { return 0; }
  if (rc < 0) { return 0 - 1; }
  return 1;
}

// every field-32 Reaction of the WebMessageInfo wm. 0 / -1 database error
func hs_react32(wm, chat, isg, pid) {
  let c = HS_C3;
  pb_init(c, sp_off(wm), sp_len(wm), 0);
  while (1) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    if (ld64le(c + 24) == 32 && ld64le(c + 32) == 2) {
      let rs = sp_mk(ld64le(c + 40), ld64le(c + 48));
      if (hs_react_one(rs, chat, isg, pid) < 0) { return 0 - 1; }
    }
  }
  return 0;
}
