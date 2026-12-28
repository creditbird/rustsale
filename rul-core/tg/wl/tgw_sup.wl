// RS #499 M4: Telegram background supervisor, DB sync (dialogs/catch-up/realtime updates),
// outbox dispatcher (text, photo, video, audio, file via tg_api upload), media download,
// exponential reconnect backoff, keepalive, and FLOOD_WAIT handling (textually included into tgw_ops.wl).

data OB_E_EMPTY str "empty message";
data OB_E_PEER str "recipient not found";
data OB_E_FPATH str "attachment path missing or invalid";
data OB_E_FOPEN str "cannot read attachment file";
data OB_E_FBIG str "attachment too large";
data OB_E_FEMPTY str "attachment is empty";
data OB_E_UP str "media upload failed";
data OB_E_SEND str "telegram send failed";
data OB_E_FLOOD str "FLOOD_WAIT";
data OB_E_AUTH str "telegram session invalid or revoked";
data OB_C_PROV str "provider_failure";
data OB_C_AUTH str "provider_auth";
data OB_C_INV str "invalid_request";

data CT_TEXT str "text";
data CT_IMAGE str "image";
data CT_VIDEO str "video";
data CT_AUDIO str "audio";
data CT_STICKER str "sticker";
data CT_FILE str "file";
data MT_IMG str "image/jpeg";
data MT_VID str "video/mp4";
data MT_AUD str "audio/ogg";
data MT_STK str "image/webp";
data MT_BIN str "application/octet-stream";

data MJ_1 str "{\"tg_locator\":\"";
data MJ_THUMB str "\",\"tg_thumb_locator\":\"";
data MJ_2 str "\",\"width\":";
data MJ_3 str ",\"height\":";
data MJ_4 str ",\"duration\":";
data MJ_5 str ",\"media_kind\":";
data MJ_6 str "}";
data HEX_L str "0123456789abcdef";
data S_ME str "me";
data S_SELF str "self";
data S_DL_PFX str "/tg_att_";
data S_TH_PFX str "/tg_thumb_";
data S_TH_DIR str "/thumbs";
data S_REL_SP str "attachments-spool/";
data S_LEG_V4 str "/rustsale-v4/attachments-spool/";
data S_LEG_RS str "/rsale/attachments-spool/";
data S_LEG_CV4 str "/com.rustsale.crm.v4/attachments-spool/";
data S_DL_TMP_PFX str "/.tg-tmp-";
data S_TH_TMP_PFX str "/.tg_thumb_";
data S_ENV_THMAX str "RSALE_GC_THUMBS_MAX_FILES";
data S_ENV_THMAX_L str "RUSTSALE_GC_THUMBS_MAX_FILES";
data S_SHA256_K hex "428a2f9871374491b5c0fbcfe9b5dba53956c25b59f111f1923f82a4ab1c5ed5d807aa9812835b01243185be550c7dc372be5d7480deb1fe9bdc06a7c19bf174e49b69c1efbe47860fc19dc6240ca1cc2de92c6f4a7484aa5cb0a9dc76f988da983e5152a831c66db00327c8bf597fc7c6e00bf3d5a7914706ca63511429296727b70a852e1b21384d2c6dfc53380d13650a7354766a0abb81c2c92e92722c85a2bfe8a1a81a664bc24b8b70c76c51a3d192e819d6990624f40e3585106aa07019a4c1161e376c082748774c34b0bcb5391c0cb34ed8aa4a5b9cca4f682e6ff3748f82ee78a5636f84c878148cc7020890befffaa4506cebbef9a3f7c67178f2";
data S_DL_TMP str ".tmp";
data S_EXT_JPG str ".jpg";
data S_EXT_PNG str ".png";
data S_EXT_WEBP str ".webp";
data S_EXT_GIF str ".gif";
data S_EXT_MP4 str ".mp4";
data S_EXT_WEBM str ".webm";
data S_EXT_TGS str ".tgs";
data S_EXT_OGG str ".ogg";
data S_EXT_PDF str ".pdf";
data S_EXT_BIN str ".bin";
data S_M_PNG str "image/png";
data S_M_WEBP str "image/webp";
data S_M_GIF str "image/gif";
data S_M_WEBM str "video/webm";
data S_M_TGS str "application/x-tgsticker";
data S_M_PDF str "application/pdf";
data S_INV_ERR str "session_invalid";

// RS #569: PII-safe diagnostic log (0 message text, 0 phone/token/password; only stage words + acc + numeric codes).
data TDL_ENV_MAX_RS str "RSALE_TG_LOG_MAX";
data TDL_ENV_MAX str "RUSTSALE_TG_LOG_MAX";
data TDL_SUF str "/logs/tg-worker.log";
data TDL_PFX str "/logs/tg-";
data TDL_EXT str ".log";
data TDL_ROT1 str ".1";
data TDL_T str "t=";
data TDL_EVK str " ev=";
data TDL_ACC str " acc=";
data TDL_RC str " rc=";
data TDL_E_ONLINE str "online";
data TDL_E_BACKOFF str "backoff";
data TDL_E_OBOK str "outbox_ok";
data TDL_E_OBERR str "outbox_err";
data TDL_E_AUTH str "auth_fatal";

const TDL_DEF_MAX = 2097152;
const TDL_MIN_MAX = 4096;
const TDL_CEIL_MAX = 8388608;

func tdl_open(trunc) {
  let fl = 0xA0441;
  if (trunc != 0) { fl = 0xA0641; }
  let fd = i32s(c_open(@mem(L_DLP, ld64le(DL_PL) + 1), fl, 0x180));
  if (fd < 0) { st64le(DL_FD, -1); return -1; }
  let sz = c_lseek(fd, 0, 2);
  if (sz < 0) { sz = 0; }
  st64le(DL_SIZE, sz);
  st64le(DL_FD, fd);
  return fd;
}
func tdl_init() {
  st64le(DL_INIT, 2);
  let dd = ld64le(ST_DDLEN);
  if (dd <= 0 || dd > 900) { return 0; }
  cpy(L_DLP, L_DATA_DIR, dd);
  let pin = ld64le(ST_PIN_ACC);
  let q = L_DLP + dd;
  if (pin > 0) {
    q = ap_cd(q, TDL_PFX.off, TDL_PFX.len);
    q = ap_i(q, pin);
    q = ap_cd(q, TDL_EXT.off, TDL_EXT.len);
  } else {
    q = ap_cd(q, TDL_SUF.off, TDL_SUF.len);
  }
  mem[q] = 0;
  let pl = q - L_DLP;
  st64le(DL_PL, pl);
  cpy(L_DLP1, L_DLP, pl);
  let r = ap_cd(L_DLP1 + pl, TDL_ROT1.off, TDL_ROT1.len);
  mem[r] = 0;
  let mx = TDL_DEF_MAX;
  let en = env_get(TDL_ENV_MAX_RS.off, TDL_ENV_MAX_RS.len, C_TXT, 16);
  if (en <= 0) { en = env_get(TDL_ENV_MAX.off, TDL_ENV_MAX.len, C_TXT, 16); }
  if (en > 0) {
    let v = js_int(C_TXT, en);
    if (v >= 0) { mx = v; }
  }
  if (mx < TDL_MIN_MAX) { mx = TDL_MIN_MAX; }
  if (mx > TDL_CEIL_MAX) { mx = TDL_CEIL_MAX; }
  st64le(DL_MAX, mx);
  if (tdl_open(0) < 0) { return 0; }
  st64le(DL_INIT, 1);
  return 1;
}
func tdl_log(ev_o, ev_n, rc_val) {
  if (ld64le(ST_LOGIN_ONLY) != 0) { return 0; }
  let st = ld64le(DL_INIT);
  if (st == 0) { tdl_init(); st = ld64le(DL_INIT); }
  if (st != 1) { return 0; }
  let p = ap_cd(L_DLG, TDL_T.off, TDL_T.len);
  p = ap_i(p, sys_clock(0) / 1000000);
  p = ap_cd(p, TDL_EVK.off, TDL_EVK.len);
  p = ap_cd(p, ev_o, ev_n);
  let acc = ld64le(ST_PIN_ACC);
  if (acc <= 0) { acc = ld64le(SUP_ACC); }
  if (acc > 0) {
    p = ap_cd(p, TDL_ACC.off, TDL_ACC.len);
    p = ap_i(p, acc);
  }
  p = ap_cd(p, TDL_RC.off, TDL_RC.len);
  p = ap_i(p, rc_val);
  mem[p] = 10;
  let len = p - L_DLG + 1;
  if (ld64le(DL_SIZE) + len > ld64le(DL_MAX)) {
    let fd0 = ld64le(DL_FD);
    if (fd0 >= 0) { c_close(fd0); }
    c_rename(@mem(L_DLP, ld64le(DL_PL) + 1), @mem(L_DLP1, ld64le(DL_PL) + 3));
    tdl_open(1);
  }
  let fd = ld64le(DL_FD);
  if (fd < 0) { fd = tdl_open(0); }
  if (fd < 0) { return 0; }
  let w = c_write_f(fd, @mem(L_DLG, len), len);
  if (w > 0) { st64le(DL_SIZE, ld64le(DL_SIZE) + w); }
  return 1;
}
func sup_jitter_ms() {
  let a = ld64le(ST_PIN_ACC);
  if (a <= 0) { a = ld64le(SUP_ACC); }
  if (a <= 0) { return 200; }
  return 100 + (((a * 73 + ld64le(ST_PID)) & 0x7FFFFFFF) % 201);
}

const SUP_BO_MIN    = 1000;
const SUP_BO_MAX    = 60000;
const SUP_CHUNK        = 524288;     // 512 KiB download chunk (matches tg_api::ap_file_chunk max)
const SUP_UP_CHUNK     = 65536;      // 64 KiB upload chunk for <= 10 MiB (saveFilePart, fits L_FBUF)
const SUP_UP_BIG_CHUNK = 524288;     // 512 KiB upload chunk for > 10 MiB (saveBigFilePart, fits L_UPBUF)
const SUP_UP_BIG_THR   = 10485760;   // 10 MiB threshold: saveBigFilePart + photo->document fallback
const SUP_UP_MAX_SZ    = 2097152000; // 2,000 MiB outbound upload cap (4,000 x 512 KiB MTProto standard cap; matches J_TG_CAPS)
const SUP_MAX_SZ    = 524288000; // 500 MiB inbound download cap (streaming directly to disk keeps RSS < 20 MiB)
const SUP_ERR_CFG   = -2001;
const SUP_ERR_SESS  = -2002;
const SUP_ERR_FATAL = -2003;

// ---- helpers ----
func sup_in_reset() {
  zero(L_IN_REC, 0x130);
  st64le(IN_SP, L_IN_STR);
  st64le(IN_ACC, ld64le(SUP_ACC));
  return 0;
}
func sup_in_alloc(n) {
  let p = ld64le(IN_SP);
  if (n <= 0 || p + n > L_IN_STR_END) { return 0; }
  st64le(IN_SP, p + n);
  return p;
}
// RS #667: callers cap by bytes; drop a trailing UTF-8 character the cap left incomplete (complete input is unchanged).
func sup_utf8_len(src, len) {
  let i = len - 1;
  while (i > 0 && i > len - 4 && (mem[src + i] & 192) == 128) { i = i - 1; }
  let lead = mem[src + i];
  let need = lead >= 240 ? 4 : (lead >= 224 ? 3 : (lead >= 192 ? 2 : 1));
  if (i + need > len) { return i; }
  return len;
}
// Copy keeping only whole UTF-8 sequences. A vendored cap can break a character in the middle of a
// string (first name cut at 140 bytes, then the last name appended), so trimming the tail is not enough.
func sup_utf8_copy(dst, src, len) {
  let i = 0;
  let n = 0;
  while (i < len) {
    let b = mem[src + i];
    let need = b >= 240 ? 4 : (b >= 224 ? 3 : (b >= 192 ? 2 : (b >= 128 ? 0 : 1)));
    let k = 1;
    while (k < need && i + k < len && (mem[src + i + k] & 192) == 128) { k = k + 1; }
    if (k == need) { cpy(dst + n, src + i, need); n = n + need; }
    i = i + k;
  }
  return n;
}
func sup_in_copy(src, len) {
  if (src == 0 || len <= 0) { return 0; }
  len = sup_utf8_len(src, len);
  if (len <= 0) { return 0; }
  let d = sup_in_alloc(len + 1);
  if (d == 0) { return 0; }
  let n = sup_utf8_copy(d, src, len);
  if (n <= 0) { return 0; }
  mem[d + n] = 0;
  return sp_mk(d, n);
}
func sup_in_cd(o, n) {
  let d = sup_in_alloc(n + 1);
  if (d == 0) { return 0; }
  ap_cd(d, o, n);
  mem[d + n] = 0;
  return sp_mk(d, n);
}
func sup_in_i64(v) {
  let d = sup_in_alloc(32);
  if (d == 0) { return 0; }
  let e = ap_i(d, v);
  mem[e] = 0;
  return sp_mk(d, e - d);
}

func sup_did_ckind(did) {
  if (did > 0) { return 0; }
  if (did > -1000000000000) { return 1; }
  if (ap_peer_get(did, L_WC + 4096, 0, 0) == 1) {
    if (ld64le(L_WC + 4096 + 16) == 5) { return 2; }
  }
  return 1;
}

func ap_hex(dst, src, len) {
  let i = 0;
  while (i < len) {
    let b = mem[src + i];
    mem[dst + i * 2] = cd[HEX_L.off + ((b >> 4) & 15)];
    mem[dst + i * 2 + 1] = cd[HEX_L.off + (b & 15)];
    i += 1;
  }
  return dst + len * 2;
}

func sup_parse_i64(o, n) {
  if (n <= 0 || n > 20) { return 0; }
  let neg = 0; let i = 0;
  if (mem[o] == 45) { neg = 1; i = 1; }
  if (i >= n) { return 0; }
  let v = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { return 0; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  return neg ? (0 - v) : v;
}

func sup_is_signed_int(o, n) {
  if (n <= 0 || n > 20) { return 0; }
  let i = 0;
  if (mem[o] == 45) { i = 1; }
  if (i >= n) { return 0; }
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { return 0; }
    i += 1;
  }
  return 1;
}

func sup_path_has_dotdot(o, n) {
  let i = 0;
  while (i + 1 < n) {
    if (mem[o + i] == 46 && mem[o + i + 1] == 46) {
      let bef = i == 0 || mem[o + i - 1] == 47;
      let aft = i + 2 >= n || mem[o + i + 2] == 47;
      if (bef && aft) { return 1; }
    }
    i += 1;
  }
  return 0;
}

// ---- record processing (tg_api wire records -> rustsale.db) ----
func sup_rec_peer(r) {
  let did = ld64le(r + 16);
  let hash = ld64le(r + 24);
  let pkind = ld64le(r + 32);
  if (did == 0) { return 0; }
  if (hash != 0 || pkind != 0) {
    tgw_db_bridge::db_peer_put(ld64le(SUP_ACC), did, hash, pkind);
  }
  sup_in_reset();
  st64le(IN_DID, did);
  st64le(IN_HASH, hash);
  st64le(IN_PKIND, pkind);
  let ckind = 0;
  if (pkind == 5) { ckind = 2; }
  else if (pkind == 3 || pkind == 4 || did < 0) { ckind = 1; }
  st64le(IN_KIND, ckind);
  let did_s = sup_in_i64(did);
  st64le(IN_CHAT, did_s);
  if (ckind == 0) { st64le(IN_SENDER, did_s); }
  let toff = ld64le(r + 48); let tlen = ld64le(r + 56);
  if (toff > 0 && tlen > 0) {
    let ts = sup_in_copy(r + toff, tlen > 256 ? 256 : tlen);
    st64le(IN_NAME, ts);
    st64le(IN_TITLE, ts);
  }
  let uoff = ld64le(r + 64); let ulen = ld64le(r + 72);
  if (uoff > 0 && ulen > 0) { st64le(IN_USER, sup_in_copy(r + uoff, ulen > 128 ? 128 : ulen)); }
  let poff = ld64le(r + 80); let plen = ld64le(r + 88);
  if (poff > 0 && plen > 0) { st64le(IN_PHONE, sup_in_copy(r + poff, plen > 32 ? 32 : plen)); }
  tgw_db_bridge::db_ingest_peer();
  return 1;
}

func sup_rec_dialog(r) {
  let did = ld64le(r + 16);
  if (did == 0) { return 0; }
  let dfl = ld64le(r + 64);
  let mu = ld64le(r + 72);
  let folder_id = ld64le(r + 88);
  sup_in_reset();
  st64le(IN_DID, did);
  st64le(IN_KIND, sup_did_ckind(did));
  st64le(IN_CHAT, sup_in_i64(did));
  let fl = 0;
  // Pinning is local to RSale CRM (never mirror Telegram's pinned flag); folder_id=1 maps to status='archived'.
  if ((dfl & 4) != 0) { fl = fl | 8; }
  if (folder_id == 1) { fl = fl | 16; }
  st64le(IN_FLAGS, fl);
  st64le(IN_MUTE, mu);
  tgw_db_bridge::db_ingest_dialog();
  return 1;
}

func sup_rec_msg(r, emit_ev) {
  let did = ld64le(r + 16);
  let mid = ld64le(r + 24);
  let from_id = ld64le(r + 32);
  let date = ld64le(r + 40);
  let mfl = ld64le(r + 48);
  let rto = ld64le(r + 56);
  let edate = ld64le(r + 72);
  let mkind = ld64le(r + 88);
  if (did == 0 || mid <= 0) { return 0; }
  if ((mfl & 256) != 0) { return 0; }   // skip service action notifications
  let is_out = (mfl & 1) != 0 ? 1 : 0;
  if (from_id == 0 && is_out == 0 && did > 0) { from_id = did; }

  sup_in_reset();
  st64le(IN_DID, did);
  st64le(IN_KIND, sup_did_ckind(did));
  st64le(IN_MID, mid);
  st64le(IN_FROM, from_id);
  st64le(IN_DATE, date);
  st64le(IN_FLAGS, is_out | ((mfl & 4) != 0 ? 2 : 0));
  st64le(IN_RTO, rto);
  st64le(IN_EDATE, edate);
  st64le(IN_MKIND, mkind);
  st64le(IN_CHAT, sup_in_i64(did));
  st64le(IN_PMID, sup_in_i64(mid));
  if (from_id != 0) { st64le(IN_SENDER, sup_in_i64(from_id)); }
  if (rto > 0) { st64le(IN_QID, sup_in_i64(rto)); }

  let txo = ld64le(r + 96); let txl = ld64le(r + 104);
  if (txo > 0 && txl > 0) { st64le(IN_TEXT, sup_in_copy(r + txo, txl > 32000 ? 32000 : txl)); }

  // content_type / attachment_type / default mime
  let ctype = sup_in_cd(CT_TEXT.off, CT_TEXT.len);
  let atype = 0;
  let dmime = 0;
  if (mkind == 1) { ctype = sup_in_cd(CT_IMAGE.off, CT_IMAGE.len); atype = ctype; dmime = sup_in_cd(MT_IMG.off, MT_IMG.len); }
  else if (mkind == 2 || mkind == 6 || mkind == 8) { ctype = sup_in_cd(CT_VIDEO.off, CT_VIDEO.len); atype = ctype; dmime = sup_in_cd(MT_VID.off, MT_VID.len); }
  else if (mkind == 3 || mkind == 4) { ctype = sup_in_cd(CT_AUDIO.off, CT_AUDIO.len); atype = ctype; dmime = sup_in_cd(MT_AUD.off, MT_AUD.len); }
  else if (mkind == 5) { ctype = sup_in_cd(CT_STICKER.off, CT_STICKER.len); atype = ctype; dmime = sup_in_cd(MT_STK.off, MT_STK.len); }
  else if (mkind == 7) { ctype = sup_in_cd(CT_FILE.off, CT_FILE.len); atype = ctype; dmime = sup_in_cd(MT_BIN.off, MT_BIN.len); }
  st64le(IN_CTYPE, ctype);
  st64le(IN_ATYPE, atype);

  if (atype != 0) {
    let fsize = ld64le(r + 128);
    let mw = ld64le(r + 136);
    let mh = ld64le(r + 144);
    let dur = ld64le(r + 152);
    st64le(IN_SIZE, fsize); st64le(IN_W, mw); st64le(IN_H, mh); st64le(IN_DUR, dur);
    let mo = ld64le(r + 160); let ml = ld64le(r + 168);
    if (mo > 0 && ml > 0) { st64le(IN_MIME, sup_in_copy(r + mo, ml > 128 ? 128 : ml)); }
    else { st64le(IN_MIME, dmime); }
    let fo = ld64le(r + 176); let fl = ld64le(r + 184);
    if (fo > 0 && fl > 0) { st64le(IN_FNAME, sup_in_copy(r + fo, fl > 255 ? 255 : fl)); }
    // Build metadata_json with tg_locator (+ optional tg_thumb_locator from AP_LOC2) hex for on-demand media download
    let lo = ld64le(r + 112); let ll = ld64le(r + 120);
    let tlo = ld64le(r + 192); let tll = ld64le(r + 200);
    if (lo > 0 && ll >= 24 && ll <= 280) {
      let mp = L_WC + 16384;
      let p = ap_cd(mp, MJ_1.off, MJ_1.len);
      p = ap_hex(p, r + lo, ll);
      if (tlo > 0 && tll >= 24 && tll <= 280) {
        p = ap_cd(p, MJ_THUMB.off, MJ_THUMB.len);
        p = ap_hex(p, r + tlo, tll);
      }
      p = ap_cd(p, MJ_2.off, MJ_2.len); p = ap_i(p, mw);
      p = ap_cd(p, MJ_3.off, MJ_3.len); p = ap_i(p, mh);
      p = ap_cd(p, MJ_4.off, MJ_4.len); p = ap_i(p, dur);
      p = ap_cd(p, MJ_5.off, MJ_5.len); p = ap_i(p, mkind);
      p = ap_cd(p, MJ_6.off, MJ_6.len);
      st64le(IN_META, sup_in_copy(mp, p - mp));
    }
  }
  tgw_db_bridge::db_ingest_msg(emit_ev);
  return 1;
}

func sup_rec_del(r) {
  let did = ld64le(r + 16);
  let cnt = ld64le(r + 32);
  if (cnt <= 0) { return 0; }
  if (cnt > 200) { cnt = 200; }
  let i = 0;
  while (i < cnt) {
    let mid = ld64le(r + 40 + i * 8);
    if (mid > 0) {
      sup_in_reset();
      if (did != 0) { st64le(IN_CHAT, sup_in_i64(did)); }
      st64le(IN_PMID, sup_in_i64(mid));
      tgw_db_bridge::db_ingest_del();
    }
    i += 1;
  }
  return cnt;
}

func sup_rec_read_out(r) {
  let did = ld64le(r + 16);
  let max_id = ld64le(r + 24);
  if (did == 0 || max_id <= 0) { return 0; }
  sup_in_reset();
  st64le(IN_CHAT, sup_in_i64(did));
  st64le(IN_PMID, sup_in_i64(max_id));
  tgw_db_bridge::db_ingest_read_out();
  return 1;
}

func sup_proc_rec(r, emit_ev) {
  let kind = ld64le(r + 8);
  if (kind == 20) { return sup_rec_peer(r); }
  if (kind == 21) { return sup_rec_dialog(r); }
  if (kind == 1 || kind == 2) { return sup_rec_msg(r, emit_ev); }
  if (kind == 3) { return sup_rec_del(r); }
  if (kind == 5) { return sup_rec_read_out(r); }
  if (kind == 30) { st64le(SUP_RESYNC, 1); return 0; }
  return 0;
}

func sup_proc_ob_list(emit_ev) {
  let ob = ap_ob(0, 0, 0, 0);
  let nrec = ld64le(ob);
  let p = ob + 16;
  let i = 0; let done = 0;
  while (i < nrec) {
    let rlen = ld64le(p);
    if (rlen < 16 || rlen > 1048576) { break; }
    done += sup_proc_rec(p, emit_ev);
    p += rlen;
    i += 1;
  }
  return done;
}

func sup_drain_events(emit_ev) {
  let done = 0; let guard = 0;
  while (guard < 512) {
    let n = ap_ev_pop(L_REC, 65536, 0, 0);
    if (n <= 0) { break; }
    done += sup_proc_rec(L_REC, emit_ev);
    guard += 1;
  }
  return done;
}

// ---- connection / reconnect / sync ----
func sup_sess_path() {
  let sd = ld64le(ST_SDLEN);
  let fl = ld64le(SUP_FNLEN);
  if (sd <= 0 || fl <= 0 || sd + 1 + fl > 4000) { return 0; }
  if (!sess_fname_ok(SUP_FN, fl)) { return 0; }
  cpy(L_SPATH, L_SESS_DIR, sd);
  mem[L_SPATH + sd] = 47;
  cpy(L_SPATH + sd + 1, SUP_FN, fl);
  mem[L_SPATH + sd + 1 + fl] = 0;
  st64le(ST_SPLEN, sd + 1 + fl);
  return sd + 1 + fl;
}

func sup_close_conn() {
  if (ld64le(ST_SOPEN) == 1) { cl_session_close(0, 0, 0, 0); st64le(ST_SOPEN, 0); }
  net_close();
  st64le(ST_CONN, 0);
  st64le(SUP_APINIT, 0);
  return 0;
}

func sup_stop() {
  stm_reset_sessions();
  sup_close_conn();
  st64le(SUP_PH, 0);
  st64le(SUP_ACC, 0);
  st64le(SUP_UID, 0);
  st64le(SUP_FNLEN, 0);
  st64le(SUP_FLOOD, 0);
  st64le(SUP_RESYNC, 0);
  return 0;
}

func sup_sched_reconnect(now) {
  sup_close_conn();
  let bo = ld64le(SUP_BO);
  if (bo < SUP_BO_MIN) { bo = SUP_BO_MIN; }
  st64le(SUP_PH, 2);
  st64le(SUP_NEXT, now + bo);
  let next_bo = bo * 2;
  if (next_bo > SUP_BO_MAX) { next_bo = SUP_BO_MAX; }
  st64le(SUP_BO, next_bo);
  tdl_log(TDL_E_BACKOFF.off, TDL_E_BACKOFF.len, bo);
  sup_trim_mem();
  return 0;
}

func sup_check_rpc_fatal(r, now) {
  if (r == -24 || r == -25) {
    let acc = ld64le(SUP_ACC);
    let eo = L_WC + 2048;
    let el = ap_cd(eo, S_INV_ERR.off, S_INV_ERR.len) - eo;
    tdl_log(TDL_E_AUTH.off, TDL_E_AUTH.len, r);
    // Never delete the session file on AUTH_KEY_DUPLICATED / fatal auth error
    sup_stop();
    if (acc > 0) {
      tgw_db_bridge::db_set_acct_status(acc, 2, sp_mk(eo, el));
      tgw_db_bridge::db_cb_trip(acc, 2, 3600);
    }
    return -1;
  }
  if (r != E_RPC) { return 0; }
  cl_rpc_info(L_WC, 0, 0, 0);
  let code = ld64le(L_WC); let arg = ld64le(L_WC + 8);
  if (code == 420 || msg_pfx(X_FLOOD.off, X_FLOOD.len)) {
    let secs = arg < 1 ? 1 : (arg > 86400 ? 86400 : arg);
    st64le(SUP_FLOOD, now + secs * 1000);
    let facc = ld64le(SUP_ACC);
    if (facc > 0) { tgw_db_bridge::db_cb_trip(facc, 1, secs); }
    return secs;
  }
  if (msg_is(X_DUP.off, X_DUP.len) || msg_is(X_UNREG.off, X_UNREG.len) || msg_is(X_REVOKED.off, X_REVOKED.len)) {
    let acc = ld64le(SUP_ACC);
    let eo = L_WC + 2048;
    let el = ap_cd(eo, S_INV_ERR.off, S_INV_ERR.len) - eo;
    // Never delete the session file on AUTH_KEY_DUPLICATED / revocation
    sup_stop();
    if (acc > 0) {
      tgw_db_bridge::db_set_acct_status(acc, 2, sp_mk(eo, el));
      tgw_db_bridge::db_cb_trip(acc, 2, 3600);
    }
    return -1;
  }
  return 0;
}

func sup_sync_dialogs(emit_ev) {
  let r = ap_get_dialogs(100, 0, 0, 0);
  if (r < 0) { return r; }
  let n = sup_proc_ob_list(emit_ev);
  if (emit_ev == 0 && n > 0) { tgw_db_bridge::db_emit_hist_inv(); }
  return n;
}

func sup_catch_up(emit_ev) {
  let r = ap_catch_up(0, 0, 0, 0);
  if (r < 0) { return r; }
  return sup_drain_events(emit_ev);
}

// Release unused zeroed/transient scratch pages back to the kernel (MADV_DONTNEED = 4)
// so active RSS stays comfortably under 20 MiB while all virtual mappings remain valid.
func sup_trim_mem() {
  let ml = region_len(mem);
  if (ml >= 0x00100000) { c_madvise(@mem(0x00010000, 0x000F0000), 0x000F0000, 4); }
  if (ml >= WS + 0x008B0000) {
    // rx tail (after first 64 KiB) + tx + req + wrap + gz + tape.
    // MUST NOT trim CL_SSW (WS+0x00800000..+0x00810000): tg_session keeps W_PATH/W_KEYP/W_TMP/W_LOCK there for cl_save()!
    c_madvise(@mem(WS + 0x00010000, 0x007F0000), 0x007F0000, 4);
    // lgw (idle login scratch, WS+0x00810000..+0x008B0000)
    c_madvise(@mem(WS + 0x00810000, 0x000A0000), 0x000A0000, 4);
  }
  if (ld64le(SUP_APINIT) == 1 && ml >= WS_API + 0x00500000) {
    // tg_api OB_SZ (3 MiB transient output buffer)
    c_madvise(@mem(WS_API, 0x00300000), 0x00300000, 4);
    // tg_api EQ_SZ (2 MiB event queue) only when empty
    if (ap_ev_count(0, 0, 0, 0) == 0) {
      c_madvise(@mem(WS_API + 0x00300000, 0x00200000), 0x00200000, 4);
    }
  }
  if (ml >= UP_MEM_END) {
    // RS #727: release transient 512 KiB big-file upload buffer back to OS
    c_madvise(@mem(L_UPBUF, 0x00080000), 0x00080000, 4);
  }
  return 0;
}

func sup_connect_and_sync(now) {
  if (cfg_load() < 0) { return SUP_ERR_CFG; }
  if (edge_load() < 0) { return SUP_ERR_CFG; }
  let sp_len_n = sup_sess_path();
  if (sp_len_n <= 0 || tgw_db_bridge::fs_exists(L_SPATH, sp_len_n) != 1) { return SUP_ERR_SESS; }
  let r = cl_init(WS, 0, 0, 0);
  if (r < 0) { return r; }
  cfg_apply();
  cl_opt(0, 0, 0, 0);
  r = cl_session_open(sp_mk(L_SPATH, sp_len_n), 0, 0, 0);
  if (r < 0) { return r; }
  st64le(ST_SOPEN, 1);
  if (ld64le(ST_EDGE) == 1) {
    let q = 1;
    while (q <= 5) { cl_key_set(q, C_EKEY, 0, 0); q += 1; }
    cl_host_override(sp_mk(C_EHOST, ld64le(ST_EHLEN)), ld64le(ST_EPORT), 0, 0);
  }
  let dc = cl_home(-1, 0, 0, 0);
  if (dc < 1 || dc > 5) { dc = 2; cl_home(2, 0, 0, 0); }
  r = cl_connect(dc, 0, 0, 0);
  if (r < 0) { sup_close_conn(); return r; }
  st64le(ST_CONN, 1);
  r = ap_init(WS_API, 0, 0, 0);
  if (r < 0) { sup_close_conn(); return r; }
  st64le(SUP_APINIT, 1);
  tgw_db_bridge::db_ob_recover();
  let sr = sup_sync_dialogs(0);
  if (sr < 0) {
    let fc = sup_check_rpc_fatal(sr, now_ms());
    if (fc < 0) { return SUP_ERR_FATAL; }
    if (fc == 0 && sr != E_RPC) { sup_close_conn(); return sr; }
  }
  let cr = sup_catch_up(1);
  if (cr < 0) {
    let fc2 = sup_check_rpc_fatal(cr, now_ms());
    if (fc2 < 0) { return SUP_ERR_FATAL; }
    if (fc2 == 0 && cr != E_RPC) { sup_close_conn(); return cr; }
  }
  // Reset backoff and enter online phase ONLY after initial sync/catch-up succeeds.
  let ok_now = now_ms();
  st64le(SUP_PH, 1);
  st64le(SUP_BO, SUP_BO_MIN);
  st64le(SUP_PING, ok_now + 30000);
  st64le(SUP_OBNEXT, ok_now + sup_jitter_ms());
  tdl_log(TDL_E_ONLINE.off, TDL_E_ONLINE.len, 0);
  sup_trim_mem();
  return 0;
}

func sup_boot(now) {
  st64le(SUP_WANT, 0);
  let dn = ld64le(ST_DBLEN);
  if (dn <= 0 || tgw_db_bridge::fs_exists(L_DB_PATH, dn) != 1) { return 0; }
  if (tgw_db_bridge::db_pick_account() != 1) { return 0; }
  st64le(SUP_BO, SUP_BO_MIN);
  let r = sup_connect_and_sync(now);
  if (r < 0 && r != SUP_ERR_CFG && r != SUP_ERR_SESS && r != SUP_ERR_FATAL && ld64le(SUP_ACC) > 0) {
    sup_sched_reconnect(now_ms());
  }
  return 0;
}

// ---- outbox send (text, photo, video, audio, file) ----
func sup_resolve_dialog(thr_sp) {
  let o = sp_off(thr_sp); let n = sp_len(thr_sp);
  if (n <= 0) { return 0; }
  if (eq_cd(o, n, S_ME.off, S_ME.len) || eq_cd(o, n, S_SELF.off, S_SELF.len)) {
    return ld64le(SUP_UID);
  }
  if (sup_is_signed_int(o, n)) {
    let did = sup_parse_i64(o, n);
    if (did != 0 && did != ld64le(SUP_UID) && ap_peer_get(did, L_WC + 4096, 0, 0) == 0) {
      if (tgw_db_bridge::db_peer_get(ld64le(SUP_ACC), did, L_WC + 4096) == 1) {
        ap_peer_put(did, ld64le(L_WC + 4096), ld64le(L_WC + 4096 + 8), 0);
      }
    }
    return did;
  }
  // @username resolution via contacts.resolveUsername
  let uo = o; let ul = n;
  if (mem[uo] == 64) { uo += 1; ul -= 1; }
  if (ul < 1 || ul > 64) { return 0; }
  let r = ap_resolve(sp_mk(uo, ul), 0, 0, 0);
  if (r < 0) { return 0; }
  let ob = ap_ob(0, 0, 0, 0);
  let nrec = ld64le(ob);
  if (nrec > 0) {
    let p = ob + 16;
    if (ld64le(p + 8) == 20) {
      let did2 = ld64le(p + 16);
      sup_rec_peer(p);
      return did2;
    }
  }
  return 0;
}

func sup_media_kind(atype_sp) {
  let o = sp_off(atype_sp); let n = sp_len(atype_sp);
  if (eq_cd(o, n, CT_IMAGE.off, CT_IMAGE.len)) { return 1; }
  if (eq_cd(o, n, CT_VIDEO.off, CT_VIDEO.len)) { return 5; }
  if (eq_cd(o, n, CT_AUDIO.off, CT_AUDIO.len)) { return 4; }
  if (eq_cd(o, n, CT_STICKER.off, CT_STICKER.len)) { return 7; }
  return 2;   // file / document
}

// realpath(mem[src..src+n)) -> mem[dst..). Resolved length, or -1. (glibc realpath writes <= 4096 B into aux.)
func sup_realpath(src, n, dst) {
  if (n <= 0 || n > 3900) { return -1; }
  mem[src + n] = 0;
  zaux(0, 4096);
  let rp = c_realpath(@mem(src, n + 1), @aux(0, 4096));
  if (rp == 0) { zaux(0, 4096); return -1; }
  let k = 0;
  while (k < 4095 && aux[k] != 0) { k += 1; }
  if (k <= 0 || k >= 4095) { zaux(0, 4096); return -1; }
  aux2mem(dst, 0, k);
  mem[dst + k] = 0;
  zaux(0, 4096);
  return k;
}

func sup_plain_base_ok(po, pl) {
  if (pl <= 0 || pl > 255) { return 0; }
  if (pl == 1 && mem[po] == 46) { return 0; }
  if (pl == 2 && mem[po] == 46 && mem[po + 1] == 46) { return 0; }
  let i = 0;
  while (i < pl) {
    let c = mem[po + i];
    if (c == 0 || c == 47 || c == 92) { return 0; }
    i += 1;
  }
  return 1;
}

func sup_find_cd(po, pl, d, dn) {
  if (dn <= 0 || pl < dn) { return -1; }
  let i = 0;
  while (i + dn <= pl) {
    let j = 0; let ok = 1;
    while (j < dn) { if (mem[po + i + j] != cd[d + j]) { ok = 0; break; } j += 1; }
    if (ok) { return i; }
    i += 1;
  }
  return -1;
}

// Rewrites relative attachments-spool/<base> (only_rel=1) or legacy absolute spool path (only_rel=0)
// from (po, pl) into out_dst as <L_MEDIA_DIR>/<base>\0. Returns new len, 0 if not matching pattern, or -1 if invalid.
func sup_rebase_spool(po, pl, out_dst, only_rel) {
  let mdl = ld64le(ST_MDLEN);
  if (mdl <= 1 || mdl > 3500) { return -1; }
  let bo = -1; let bl = 0;
  if (only_rel) {
    if (pl <= S_REL_SP.len || !eq_cd(po, S_REL_SP.len, S_REL_SP.off, S_REL_SP.len)) { return 0; }
    bo = S_REL_SP.len; bl = pl - bo;
  } else {
    let pos = sup_find_cd(po, pl, S_LEG_V4.off, S_LEG_V4.len);
    if (pos >= 0) { bo = pos + S_LEG_V4.len; bl = pl - bo; }
    if (bo < 0) {
      pos = sup_find_cd(po, pl, S_LEG_RS.off, S_LEG_RS.len);
      if (pos >= 0) { bo = pos + S_LEG_RS.len; bl = pl - bo; }
    }
    if (bo < 0) {
      pos = sup_find_cd(po, pl, S_LEG_CV4.off, S_LEG_CV4.len);
      if (pos >= 0) { bo = pos + S_LEG_CV4.len; bl = pl - bo; }
    }
    if (bo < 0) { return 0; }
  }
  if (!sup_plain_base_ok(po + bo, bl)) { return -1; }
  if (mdl + 1 + bl > 3800) { return -1; }
  let scratch = L_WC + 28672;
  cpy(scratch, po + bo, bl);
  cpy(out_dst, L_MEDIA_DIR, mdl);
  mem[out_dst + mdl] = 47;
  cpy(out_dst + mdl + 1, scratch, bl);
  let nl = mdl + 1 + bl;
  mem[out_dst + nl] = 0;
  return nl;
}

// Containment check (mirrors wa_outbox.wl ob_spool_check): accepts relative attachments-spool/<name>,
// current absolute <dataDir>/attachments-spool/<name>, or legacy /rustsale-v4|/rsale|/com.rustsale.crm.v4/attachments-spool/<name>.
// No NUL / ".." segment, and realpath strictly inside realpath(<dataDir>/attachments-spool). Writes canonical path to rpt_dst.
func sup_spool_check(po, pl, rpt_dst) {
  if (po == 0 || pl <= 1 || pl > 3800) { return -1; }
  let i = 0;
  while (i < pl) {
    if (mem[po + i] == 0) { return -1; }
    i += 1;
  }
  if (sup_path_has_dotdot(po, pl)) { return -1; }
  let mdl = ld64le(ST_MDLEN);
  if (mdl <= 1 || mdl > 3800) { return -1; }
  let rps = L_WC + 32768;
  let sl = sup_realpath(L_MEDIA_DIR, mdl, rps);
  if (sl <= 1) { return -1; }
  let nl = pl;
  if (mem[po] != 47) {
    nl = sup_rebase_spool(po, pl, L_TMP1, 1);
    if (nl <= 0) { return -1; }
  } else {
    cpy(L_TMP1, po, pl); mem[L_TMP1 + pl] = 0;
  }
  let tl = sup_realpath(L_TMP1, nl, rpt_dst);
  if (tl > sl + 1 && mem[rpt_dst + sl] == 47 && ceq(rpt_dst, rps, sl)) {
    return tl;
  }
  let nl2 = sup_rebase_spool(po, pl, L_TMP1, 0);
  if (nl2 <= 0) { return -1; }
  tl = sup_realpath(L_TMP1, nl2, rpt_dst);
  if (tl <= sl + 1) { return -1; }
  if (mem[rpt_dst + sl] != 47) { return -1; }
  if (!ceq(rpt_dst, rps, sl)) { return -1; }
  return tl;
}

func sup_thumbs_dir(dst) {
  let mdl = ld64le(ST_MDLEN);
  let dd = mdl - 18;
  if (dd <= 0 || dd > 3500) { return -1; }
  cpy(dst, L_DATA_DIR, dd);
  let p = ap_cd(dst + dd, S_TH_DIR.off, S_TH_DIR.len);
  let n = p - dst;
  mem[dst + n] = 0;
  c_mkdir(@mem(dst, n + 1), 0x1C0);
  return n;
}

func sup_thumbs_check(po, pl, rpt_dst) {
  if (po == 0 || pl <= 1 || pl > 3800 || mem[po] != 47) { return -1; }
  let i = 0;
  while (i < pl) { if (mem[po + i] == 0) { return -1; } i += 1; }
  if (sup_path_has_dotdot(po, pl)) { return -1; }
  let tdir = L_WC + 24576;
  let tdl = sup_thumbs_dir(tdir);
  if (tdl <= 1) { return -1; }
  let rps = L_WC + 32768;
  let sl = sup_realpath(tdir, tdl, rps);
  if (sl <= 1) { return -1; }
  cpy(L_TMP2, po, pl); mem[L_TMP2 + pl] = 0;
  let tl = sup_realpath(L_TMP2, pl, rpt_dst);
  if (tl <= sl + 1) { return -1; }
  if (mem[rpt_dst + sl] != 47) { return -1; }
  if (!ceq(rpt_dst, rps, sl)) { return -1; }
  return tl;
}

func sup_send_media_job(did, rto) {
  let path_sp = ld64le(OB_APATH);
  let po = sp_off(path_sp); let pl = sp_len(path_sp);
  let rpt = L_WC + 36864;
  let tl = sup_spool_check(po, pl, rpt);
  if (tl < 0) { return -1001; }
  // O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK (rejects symlink race & avoids blocking on FIFO)
  let fd = i32s(c_open(@mem(rpt, tl + 1), 0xA0800, 0));
  if (fd < 0) { return -1002; }
  zaux(0, 160);
  if (i32s(c_fstat(fd, @aux(0, 160))) != 0) { zaux(0, 160); c_close(fd); return -1002; }
  let stbuf = L_WC + 40960;
  aux2mem(stbuf, 0, 160);
  zaux(0, 160);
  let mode = ld32le(stbuf + 24);
  if ((mode & 0xF000) != 0x8000) { c_close(fd); return -1001; }
  let fsize = ld64le(stbuf + 48);
  if (fsize <= 0) { c_close(fd); return -1003; }
  if (fsize > SUP_UP_MAX_SZ) { c_close(fd); return -1004; }

  // Random 64-bit file_id
  rand(L_WC + 512, 8, 0, 0);
  let fid = ld64le(L_WC + 512) & 0x7FFFFFFFFFFFFFFF;
  if (fid == 0) { fid = 1; }
  // RS #727: <= 10 MiB uses 64 KiB saveFilePart (L_FBUF); > 10 MiB uses 512 KiB saveBigFilePart (L_UPBUF, up to 4,000 parts = 2,000 MiB).
  let big = fsize > SUP_UP_BIG_THR ? 1 : 0;
  let chunk_sz = big == 1 ? SUP_UP_BIG_CHUNK : SUP_UP_CHUNK;
  let buf_off = big == 1 ? L_UPBUF : L_FBUF;
  if (big == 1) {
    if (ensure_mem(UP_MEM_END) < 0) { c_close(fd); return -1002; }
  }
  let parts = (fsize + chunk_sz - 1) / chunk_sz;
  if (parts > 4000) { c_close(fd); return -1004; }
  let total_big = (parts << 1) | big;

  // Stream file directly from disk to MTProto in chunk_sz chunks (0 bytes through JS)
  let part_no = 0;
  let rem = fsize;
  let ur = 0;
  while (rem > 0) {
    let want = rem > chunk_sz ? chunk_sz : rem;
    let got = 0;
    while (got < want) {
      let nr = c_read(fd, @mem(buf_off + got, want - got), want - got);
      if (nr <= 0) { break; }
      got += nr;
    }
    if (got != want) { ur = -1002; break; }
    ur = ap_up_part(fid, part_no, total_big, sp_mk(buf_off, got));
    if (ur < 0) { break; }
    part_no += 1;
    rem -= got;
  }
  c_close(fd);
  if (big == 1) {
    c_madvise(@mem(L_UPBUF, 0x00080000), 0x00080000, 4);
  }
  if (ur < 0) { return ur; }

  // Descriptor (14 i64 words at L_REC)
  let d = L_REC;
  zero(d, 112);
  st64le(d + 0, fid);
  st64le(d + 8, part_no);
  st64le(d + 16, big);
  // RS #727: Telegram rejects photos > 10 MiB (PHOTO_INVALID_DIMENSIONS / photo size cap) -> auto-demote to document (kind=2).
  let mkind = sup_media_kind(ld64le(OB_ATYPE));
  if (mkind == 1 && fsize > SUP_UP_BIG_THR) { mkind = 2; }
  st64le(d + 24, mkind);
  // filename: OB_AFNAME or basename(local_path)
  let fn_sp = ld64le(OB_AFNAME);
  let fno = sp_off(fn_sp); let fnl = sp_len(fn_sp);
  if (fno == 0 || fnl <= 0) {
    let k = pl;
    while (k > 0 && mem[po + k - 1] != 47) { k -= 1; }
    fno = po + k; fnl = pl - k;
  }
  st64le(d + 64, fno); st64le(d + 72, fnl);
  let mi_sp = ld64le(OB_AMIME);
  st64le(d + 80, sp_off(mi_sp)); st64le(d + 88, sp_len(mi_sp));
  let tx_sp = ld64le(OB_TEXT);
  st64le(d + 96, sp_off(tx_sp)); st64le(d + 104, sp_len(tx_sp));
  return ap_send_media(did, d, rto, 0);
}

func sup_cd_sp(dst, o, n) { ap_cd(dst, o, n); return sp_mk(dst, n); }

func sup_ob_step(now) {
  let acc = ld64le(SUP_ACC);
  if (acc <= 0 || now < ld64le(SUP_FLOOD)) { return 0; }
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0 && acc != pin) { return 0; }
  if (tgw_db_bridge::db_ob_peek(acc) != 1) { return 0; }
  if (tgw_db_bridge::db_ob_claim(acc) != 1) { return 0; }

  let did = sup_resolve_dialog(ld64le(OB_THREAD));
  if (did == 0) {
    let cs = sup_cd_sp(L_WC + 1024, OB_C_INV.off, OB_C_INV.len);
    let es = sup_cd_sp(L_WC + 1280, OB_E_PEER.off, OB_E_PEER.len);
    tgw_db_bridge::db_ob_fail(cs, es);
    return 1;
  }
  let rto = ld64le(OB_RTO_ID);
  let res = 0;
  if (ld64le(OB_HASATT) == 1) {
    res = sup_send_media_job(did, rto);
  } else {
    let tx_sp = ld64le(OB_TEXT);
    if (sp_len(tx_sp) <= 0) {
      let cs = sup_cd_sp(L_WC + 1024, OB_C_INV.off, OB_C_INV.len);
      let es = sup_cd_sp(L_WC + 1280, OB_E_EMPTY.off, OB_E_EMPTY.len);
      tgw_db_bridge::db_ob_fail(cs, es);
      return 1;
    }
    res = ap_send_text(did, tx_sp, rto, 0);
  }

  if (res >= 0) {
    let p = ap_i(L_WC + 1024, res);
    tgw_db_bridge::db_ob_complete(sp_mk(L_WC + 1024, p - (L_WC + 1024)));
    tdl_log(TDL_E_OBOK.off, TDL_E_OBOK.len, 0);
    // Drain any update events produced during send
    sup_drain_events(1);
    sup_trim_mem();
    return 1;
  }
  tdl_log(TDL_E_OBERR.off, TDL_E_OBERR.len, res);

  // Handle send errors
  if (res == E_RPC) {
    let fc = sup_check_rpc_fatal(res, now);
    if (fc > 0) {
      let es = sup_cd_sp(L_WC + 1280, OB_E_FLOOD.off, OB_E_FLOOD.len);
      tgw_db_bridge::db_ob_retry(es, fc);
      return 1;
    }
    if (fc < 0) {
      let cs = sup_cd_sp(L_WC + 1024, OB_C_AUTH.off, OB_C_AUTH.len);
      let es = sup_cd_sp(L_WC + 1280, OB_E_AUTH.off, OB_E_AUTH.len);
      tgw_db_bridge::db_ob_fail(cs, es);
      return 1;
    }
  }
  if (res == -10 || res == E_TIMEOUT) {
    let att = ld64le(OB_ATTEMPT);
    if (att < 5) {
      let es = sup_cd_sp(L_WC + 1280, OB_E_SEND.off, OB_E_SEND.len);
      tgw_db_bridge::db_ob_retry(es, att * 3);
    } else {
      let cs = sup_cd_sp(L_WC + 1024, OB_C_PROV.off, OB_C_PROV.len);
      let es = sup_cd_sp(L_WC + 1280, OB_E_SEND.off, OB_E_SEND.len);
      tgw_db_bridge::db_ob_fail(cs, es);
    }
    sup_sched_reconnect(now);
    return 1;
  }
  // Permanent / local file / RPC rejection failure
  let cs = sup_cd_sp(L_WC + 1024, OB_C_PROV.off, OB_C_PROV.len);
  let es = sup_cd_sp(L_WC + 1280, OB_E_SEND.off, OB_E_SEND.len);
  if (res == -1001) { es = sup_cd_sp(L_WC + 1280, OB_E_FPATH.off, OB_E_FPATH.len); }
  else if (res == -1002) { es = sup_cd_sp(L_WC + 1280, OB_E_FOPEN.off, OB_E_FOPEN.len); }
  else if (res == -1003) { es = sup_cd_sp(L_WC + 1280, OB_E_FEMPTY.off, OB_E_FEMPTY.len); }
  else if (res == -1004) { es = sup_cd_sp(L_WC + 1280, OB_E_FBIG.off, OB_E_FBIG.len); }
  tgw_db_bridge::db_ob_fail(cs, es);
  return 1;
}

// ---- media download (telegram.downloadMedia) ----
func sup_ext_for_mime(mo, ml, dst) {
  if (eq_cd(mo, ml, MT_IMG.off, MT_IMG.len)) { return ap_cd(dst, S_EXT_JPG.off, S_EXT_JPG.len); }
  if (eq_cd(mo, ml, S_M_PNG.off, S_M_PNG.len)) { return ap_cd(dst, S_EXT_PNG.off, S_EXT_PNG.len); }
  if (eq_cd(mo, ml, S_M_WEBP.off, S_M_WEBP.len)) { return ap_cd(dst, S_EXT_WEBP.off, S_EXT_WEBP.len); }
  if (eq_cd(mo, ml, S_M_GIF.off, S_M_GIF.len)) { return ap_cd(dst, S_EXT_GIF.off, S_EXT_GIF.len); }
  if (eq_cd(mo, ml, MT_VID.off, MT_VID.len)) { return ap_cd(dst, S_EXT_MP4.off, S_EXT_MP4.len); }
  if (eq_cd(mo, ml, S_M_WEBM.off, S_M_WEBM.len)) { return ap_cd(dst, S_EXT_WEBM.off, S_EXT_WEBM.len); }
  if (eq_cd(mo, ml, S_M_TGS.off, S_M_TGS.len)) { return ap_cd(dst, S_EXT_TGS.off, S_EXT_TGS.len); }
  if (eq_cd(mo, ml, MT_AUD.off, MT_AUD.len)) { return ap_cd(dst, S_EXT_OGG.off, S_EXT_OGG.len); }
  if (eq_cd(mo, ml, S_M_PDF.off, S_M_PDF.len)) { return ap_cd(dst, S_EXT_PDF.off, S_EXT_PDF.len); }
  return ap_cd(dst, S_EXT_BIN.off, S_EXT_BIN.len);
}

func sup_is_symlink(po, pl) {
  if (po <= 0 || pl <= 0 || pl > 3800) { return 0; }
  mem[po + pl] = 0;
  zaux(0, 64);
  let r = c_readlink(@mem(po, pl + 1), @aux(0, 64), 64);
  zaux(0, 64);
  return r >= 0 ? 1 : 0;
}

// Verifies a cached file path is <= 3800 B, not a symlink, regular file, and strictly inside attachments-spool.
// Accepts relative attachments-spool/<name>, current absolute spool path, or legacy /rustsale-v4|/rsale|/com.rustsale.crm.v4 spool paths.
// On hit (>= 0), writes canonical resolved path into L_TMP1 and its length to L_WC + 36856.
// Returns file size (>= 0) on safe hit, -1 when absent (cache miss), or -2 when unsafe.
func sup_safe_cached_file(po, pl) {
  if (po <= 0 || pl <= 1 || pl > 3800) { return -2; }
  let i = 0;
  while (i < pl) { if (mem[po + i] == 0) { return -2; } i += 1; }
  if (sup_path_has_dotdot(po, pl)) { return -2; }
  let nl = pl;
  let mdl = ld64le(ST_MDLEN);
  if (mem[po] != 47) {
    nl = sup_rebase_spool(po, pl, L_TMP1, 1);
    if (nl <= 0) { return -2; }
  } else if (mdl > 1 && pl > mdl + 1 && ceq(po, L_MEDIA_DIR, mdl) && mem[po + mdl] == 47) {
    cpy(L_TMP1, po, pl); mem[L_TMP1 + pl] = 0;
  } else {
    let rl = sup_rebase_spool(po, pl, L_TMP1, 0);
    if (rl < 0) { return -2; }
    if (rl > 0) {
      nl = rl;
    } else {
      cpy(L_TMP1, po, pl); mem[L_TMP1 + pl] = 0;
    }
  }
  if (sup_is_symlink(L_TMP1, nl) == 1) { return -2; }
  let fd = i32s(c_open(@mem(L_TMP1, nl + 1), 0xA0800, 0));   // O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK
  if (fd < 0) {
    if (tgw_db_bridge::fs_exists(L_TMP1, nl) == 1) { return -2; }
    return -1;
  }
  zaux(0, 160);
  let rc = i32s(c_fstat(fd, @aux(0, 160)));
  let mode = 0; let sz = -1;
  if (rc == 0) {
    aux2mem(L_WC + 40960, 0, 160);
    mode = ld32le(L_WC + 40960 + 24);
    sz = ld64le(L_WC + 40960 + 48);
  }
  zaux(0, 160);
  c_close(fd);
  if (rc != 0 || (mode & 0xF000) != 0x8000) { return -2; }
  let tl = sup_spool_check(L_TMP1, nl, L_WC + 36864);
  if (tl < 0) { return -2; }
  cpy(L_TMP1, L_WC + 36864, tl);
  mem[L_TMP1 + tl] = 0;
  st64le(L_WC + 36856, tl);
  return sz;
}

func sup_safe_cached_thumb(po, pl) {
  if (po <= 0 || pl <= 1 || pl > 3800) { return -2; }
  if (sup_is_symlink(po, pl) == 1) { return -2; }
  mem[po + pl] = 0;
  let fd = i32s(c_open(@mem(po, pl + 1), 0xA0800, 0));
  if (fd < 0) {
    if (tgw_db_bridge::fs_exists(po, pl) == 1) { return -2; }
    return -1;
  }
  zaux(0, 160);
  let rc = i32s(c_fstat(fd, @aux(0, 160)));
  let mode = 0; let sz = -1;
  if (rc == 0) {
    aux2mem(L_WC + 40960, 0, 160);
    mode = ld32le(L_WC + 40960 + 24);
    sz = ld64le(L_WC + 40960 + 48);
  }
  zaux(0, 160);
  c_close(fd);
  if (rc != 0 || (mode & 0xF000) != 0x8000) { return -2; }
  if (sup_thumbs_check(po, pl, L_WC + 36864) < 0) { return -2; }
  return sz;
}

// ---- pure-Rul streaming FIPS 180-4 SHA-256 over temp file (handles up to 500 MiB in 64 KiB chunks) ----
const TG_SH_ST  = 0x00135800; // 32 B: H0..H7 (8 x u32)
const TG_SH_W   = 0x00135840; // 256 B: W[0..63] (64 x u32)
const TG_SH_BLK = 0x00135940; // 64 B: partial block

func tg_rotr32(x, n) {
  let u = x & 0xFFFFFFFF;
  return ((u >> n) | (u << (32 - n))) & 0xFFFFFFFF;
}
func tg_ld32be(o) {
  return ((mem[o] & 255) << 24) | ((mem[o + 1] & 255) << 16) | ((mem[o + 2] & 255) << 8) | (mem[o + 3] & 255);
}
func tg_cd32be(o) {
  return ((cd[o] & 255) << 24) | ((cd[o + 1] & 255) << 16) | ((cd[o + 2] & 255) << 8) | (cd[o + 3] & 255);
}
func tg_sha_init() {
  st32le(TG_SH_ST + 0, 0x6a09e667); st32le(TG_SH_ST + 4, 0xbb67ae85);
  st32le(TG_SH_ST + 8, 0x3c6ef372); st32le(TG_SH_ST + 12, 0xa54ff53a);
  st32le(TG_SH_ST + 16, 0x510e527f); st32le(TG_SH_ST + 20, 0x9b05688c);
  st32le(TG_SH_ST + 24, 0x1f83d9ab); st32le(TG_SH_ST + 28, 0x5be0cd19);
  return 0;
}
func tg_sha_block(bo) {
  let i = 0;
  while (i < 16) { st32le(TG_SH_W + i * 4, tg_ld32be(bo + i * 4)); i += 1; }
  while (i < 64) {
    let w15 = ld32le(TG_SH_W + (i - 15) * 4) & 0xFFFFFFFF;
    let w2 = ld32le(TG_SH_W + (i - 2) * 4) & 0xFFFFFFFF;
    let s0 = tg_rotr32(w15, 7) ^ tg_rotr32(w15, 18) ^ (w15 >> 3);
    let s1 = tg_rotr32(w2, 17) ^ tg_rotr32(w2, 19) ^ (w2 >> 10);
    let wv = (ld32le(TG_SH_W + (i - 16) * 4) + s0 + ld32le(TG_SH_W + (i - 7) * 4) + s1) & 0xFFFFFFFF;
    st32le(TG_SH_W + i * 4, wv);
    i += 1;
  }
  let a = ld32le(TG_SH_ST + 0) & 0xFFFFFFFF; let b = ld32le(TG_SH_ST + 4) & 0xFFFFFFFF;
  let c = ld32le(TG_SH_ST + 8) & 0xFFFFFFFF; let d = ld32le(TG_SH_ST + 12) & 0xFFFFFFFF;
  let e = ld32le(TG_SH_ST + 16) & 0xFFFFFFFF; let f = ld32le(TG_SH_ST + 20) & 0xFFFFFFFF;
  let g = ld32le(TG_SH_ST + 24) & 0xFFFFFFFF; let h = ld32le(TG_SH_ST + 28) & 0xFFFFFFFF;
  i = 0;
  while (i < 64) {
    let S1 = tg_rotr32(e, 6) ^ tg_rotr32(e, 11) ^ tg_rotr32(e, 25);
    let ch = (e & f) ^ ((e ^ 0xFFFFFFFF) & g);
    let t1 = (h + S1 + ch + tg_cd32be(S_SHA256_K.off + i * 4) + (ld32le(TG_SH_W + i * 4) & 0xFFFFFFFF)) & 0xFFFFFFFF;
    let S0 = tg_rotr32(a, 2) ^ tg_rotr32(a, 13) ^ tg_rotr32(a, 22);
    let maj = (a & b) ^ (a & c) ^ (b & c);
    let t2 = (S0 + maj) & 0xFFFFFFFF;
    h = g; g = f; f = e; e = (d + t1) & 0xFFFFFFFF;
    d = c; c = b; b = a; a = (t1 + t2) & 0xFFFFFFFF;
    i += 1;
  }
  st32le(TG_SH_ST + 0, (ld32le(TG_SH_ST + 0) + a) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 4, (ld32le(TG_SH_ST + 4) + b) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 8, (ld32le(TG_SH_ST + 8) + c) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 12, (ld32le(TG_SH_ST + 12) + d) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 16, (ld32le(TG_SH_ST + 16) + e) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 20, (ld32le(TG_SH_ST + 20) + f) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 24, (ld32le(TG_SH_ST + 24) + g) & 0xFFFFFFFF);
  st32le(TG_SH_ST + 28, (ld32le(TG_SH_ST + 28) + h) & 0xFFFFFFFF);
  return 0;
}
// Computes SHA-256 of regular file at mem[po..po+pl), writing 64 lowercase hex chars to mem[hex_dst..). 0 ok, -1 err.
func sup_sha256_file(po, pl, hex_dst) {
  mem[po + pl] = 0;
  let fd = i32s(c_open(@mem(po, pl + 1), 0xA0000, 0));
  if (fd < 0) { return -1; }
  tg_sha_init();
  let total = 0; let blen = 0;
  while (1) {
    let r = c_read(fd, @mem(L_FBUF, 65536), 65536);
    if (r < 0) { c_close(fd); return -1; }
    if (r == 0) { break; }
    total += r;
    let p = 0;
    if (blen > 0) {
      let need = 64 - blen;
      if (r < need) { cpy(TG_SH_BLK + blen, L_FBUF, r); blen += r; p = r; }
      else { cpy(TG_SH_BLK + blen, L_FBUF, need); tg_sha_block(TG_SH_BLK); blen = 0; p = need; }
    }
    while (p + 64 <= r) { tg_sha_block(L_FBUF + p); p += 64; }
    if (p < r) { blen = r - p; cpy(TG_SH_BLK, L_FBUF + p, blen); }
  }
  c_close(fd);
  mem[TG_SH_BLK + blen] = 0x80; blen += 1;
  if (blen > 56) {
    while (blen < 64) { mem[TG_SH_BLK + blen] = 0; blen += 1; }
    tg_sha_block(TG_SH_BLK);
    blen = 0;
  }
  while (blen < 56) { mem[TG_SH_BLK + blen] = 0; blen += 1; }
  let bits = total * 8;
  let k = 0;
  while (k < 8) { mem[TG_SH_BLK + 56 + k] = (bits >> ((7 - k) * 8)) & 255; k += 1; }
  tg_sha_block(TG_SH_BLK);
  let i = 0;
  while (i < 8) {
    let w = ld32le(TG_SH_ST + i * 4) & 0xFFFFFFFF;
    let j = 0;
    while (j < 8) {
      let nib = (w >> ((7 - j) * 4)) & 15;
      mem[hex_dst + i * 8 + j] = cd[HEX_L.off + nib];
      j += 1;
    }
    i += 1;
  }
  return 0;
}

func sup_thumbs_max_files() {
  ap_cd(L_ENV, S_ENV_THMAX.off, S_ENV_THMAX.len);
  mem[L_ENV + S_ENV_THMAX.len] = 0;
  let ptr = c_getenv(@mem(L_ENV, S_ENV_THMAX.len + 1));
  if (ptr == 0) {
    ap_cd(L_ENV, S_ENV_THMAX_L.off, S_ENV_THMAX_L.len);
    mem[L_ENV + S_ENV_THMAX_L.len] = 0;
    ptr = c_getenv(@mem(L_ENV, S_ENV_THMAX_L.len + 1));
  }
  if (ptr == 0) { return 500; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > 16) { return 500; }
  c_memcpy(@mem(L_ENV, n), ptr, n);
  let v = sup_parse_i64(L_ENV, n);
  if (v < 1 || v > 50000) { return 500; }
  return v;
}

// Enforces hard LRU file cap (default 500) in <dataDir>/thumbs/ using AT_SYMLINK_NOFOLLOW statx + unlinkat.
func sup_evict_thumbs_lru() {
  let maxf = sup_thumbs_max_files();
  let tdir = L_WC + 24576;
  let tdl = sup_thumbs_dir(tdir);
  if (tdl <= 1) { return 0; }
  // O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC = 0xB0000
  let dfd = i32s(c_open(@mem(tdir, tdl + 1), 0xB0000, 0));
  if (dfd < 0) { return 0; }
  let pass = 0;
  while (pass < 16) {
    let dirp = c_opendir(@mem(tdir, tdl + 1));
    if (dirp == 0) { break; }
    let total = 0;
    let kept = 0;
    // L_FBUF stores up to 64 oldest candidates, 264 B each: +0 mtime(i64), +8 name(<=255 B, NUL-term)
    while (1) {
      let ent = c_readdir(dirp);
      if (ent == 0) { break; }
      let nlen = c_strlen(ent + 19);
      if (nlen <= 0 || nlen > 250) { continue; }
      c_memcpy(@mem(L_TMP2, nlen), ent + 19, nlen);
      mem[L_TMP2 + nlen] = 0;
      if (nlen == 1 && mem[L_TMP2] == 46) { continue; }
      if (nlen == 2 && mem[L_TMP2] == 46 && mem[L_TMP2 + 1] == 46) { continue; }
      zaux(0, 256);
      // AT_SYMLINK_NOFOLLOW=256, STATX_TYPE|STATX_SIZE|STATX_ATIME|STATX_MTIME=609
      if (i32s(c_statx(dfd, @mem(L_TMP2, nlen + 1), 256, 609, @aux(0, 256))) != 0) { continue; }
      let mode = (aux[28] & 255) | ((aux[29] & 255) << 8);
      if ((mode & 0xF000) != 0x8000) { continue; }
      aux2mem(L_WC + 40960, 112, 8);
      let mtime = ld64le(L_WC + 40960);
      total += 1;
      if (kept < 64) {
        let slot = L_FBUF + kept * 264;
        st64le(slot, mtime);
        cpy(slot + 8, L_TMP2, nlen + 1);
        kept += 1;
      } else {
        // Replace newest entry in buffer if this file is older
        let max_i = 0; let max_mt = ld64le(L_FBUF);
        let k = 1;
        while (k < 64) {
          let mt = ld64le(L_FBUF + k * 264);
          if (mt > max_mt) { max_mt = mt; max_i = k; }
          k += 1;
        }
        if (mtime < max_mt) {
          let slot = L_FBUF + max_i * 264;
          st64le(slot, mtime);
          cpy(slot + 8, L_TMP2, nlen + 1);
        }
      }
    }
    c_closedir(dirp);
    if (total <= maxf) { break; }
    let need = total - maxf;
    if (need > kept) { need = kept; }
    // Selection-unlink `need` oldest entries from L_FBUF
    let u = 0;
    while (u < need) {
      let min_i = -1; let min_mt = 0x7FFFFFFFFFFFFFFF;
      let k = 0;
      while (k < kept) {
        let slot = L_FBUF + k * 264;
        if (mem[slot + 8] != 0) {
          let mt = ld64le(slot);
          if (min_i < 0 || mt < min_mt) { min_mt = mt; min_i = k; }
        }
        k += 1;
      }
      if (min_i < 0) { break; }
      let slot = L_FBUF + min_i * 264;
      let nl = 0;
      while (nl < 255 && mem[slot + 8 + nl] != 0) { nl += 1; }
      if (nl > 0) { c_unlinkat(dfd, @mem(slot + 8, nl + 1), 0); }
      mem[slot + 8] = 0;
      u += 1;
    }
    if (total - need <= maxf) { break; }
    pass += 1;
  }
  c_close(dfd);
  return 0;
}

// Creates temp file safely with O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW (0xA00C1, mode 0600).
// Rejects symlinks/non-regular files without following or unlinking them; recovers only stale regular .tmp files.
func sup_open_tmp_safe(po, pl) {
  if (po <= 0 || pl <= 1 || pl > 3800) { return -1; }
  if (sup_is_symlink(po, pl) == 1) { return -1; }
  mem[po + pl] = 0;
  let fd = i32s(c_open(@mem(po, pl + 1), 0xA00C1, 0x180));
  if (fd >= 0) { return fd; }
  if (sup_is_symlink(po, pl) == 1) { return -1; }
  let rfd = i32s(c_open(@mem(po, pl + 1), 0xA0800, 0));
  if (rfd < 0) { return -1; }
  zaux(0, 160);
  let rc = i32s(c_fstat(rfd, @aux(0, 160)));
  let mode = 0;
  if (rc == 0) {
    aux2mem(L_WC + 40960, 0, 160);
    mode = ld32le(L_WC + 40960 + 24);
  }
  zaux(0, 160);
  c_close(rfd);
  if (rc != 0 || (mode & 0xF000) != 0x8000) { return -1; }
  if (tgw_db_bridge::fs_unlink(po, pl) != 0) { return -1; }
  return i32s(c_open(@mem(po, pl + 1), 0xA00C1, 0x180));
}

func sup_set_dl_meta(sz, mime_sp, fn_sp) {
  st64le(OB_DL_SZ, sz < 0 ? 0 : sz);
  let mime_o = sp_off(mime_sp); let mime_l = sp_len(mime_sp);
  if (mime_l > 128) { mime_l = sup_utf8_len(mime_o, 128); }
  if (mime_o > 0 && mime_l > 0) {
    cpy(L_WC + 12288, mime_o, mime_l);
    st64le(OB_DL_MIME, sp_mk(L_WC + 12288, mime_l));
  } else {
    ap_cd(L_WC + 12288, MT_BIN.off, MT_BIN.len);
    st64le(OB_DL_MIME, sp_mk(L_WC + 12288, MT_BIN.len));
  }
  let fn_o = sp_off(fn_sp); let fn_l = sp_len(fn_sp);
  if (fn_l > 255) { fn_l = sup_utf8_len(fn_o, 255); }
  if (fn_o > 0 && fn_l > 0) {
    cpy(L_WC + 12544, fn_o, fn_l);
    st64le(OB_DL_FNAME, sp_mk(L_WC + 12544, fn_l));
  } else {
    st64le(OB_DL_FNAME, 0);
  }
  return 0;
}

func sup_basename_off(po, pl) {
  let k = pl;
  while (k > 0 && mem[po + k - 1] != 47) { k -= 1; }
  return sp_mk(po + k, pl - k);
}

func sup_decode_loc(loc_sp, dst) {
  let lh = sp_off(loc_sp); let lhl = sp_len(loc_sp);
  if (lh == 0 || lhl < 48 || lhl > 560 || (lhl & 1) != 0) { return -1; }
  let loc_len = lhl / 2;
  let i = 0;
  while (i < loc_len) {
    let a = hexv(mem[lh + i * 2]); let b = hexv(mem[lh + i * 2 + 1]);
    if (a < 0 || b < 0) { return -1; }
    mem[dst + i] = (a << 4) | b;
    i += 1;
  }
  return loc_len;
}

func sup_is_fref_rpc() {
  cl_rpc_info(L_WC, 0, 0, 0);
  return ld64le(L_WC) == 400 && msg_pfx(X_FREF.off, X_FREF.len);
}

// Re-fetches the parent Telegram message via messages/channels.getMessages to refresh expired tg_locator / missing tg_thumb_locator.
func sup_refresh_att_loc(att_id) {
  let did_sp = ld64le(OB_ATT_DID);
  let mid_sp = ld64le(OB_ATT_PMID);
  if (did_sp == 0 || mid_sp == 0) { return -1; }
  let did = sup_parse_i64(sp_off(did_sp), sp_len(did_sp));
  let mid = sup_parse_i64(sp_off(mid_sp), sp_len(mid_sp));
  if (did == 0 || mid <= 0) { return -1; }
  if (did != ld64le(SUP_UID) && ap_peer_get(did, L_WC + 4096, 0, 0) == 0) {
    if (tgw_db_bridge::db_peer_get(ld64le(SUP_ACC), did, L_WC + 4096) == 1) {
      ap_peer_put(did, ld64le(L_WC + 4096), ld64le(L_WC + 4096 + 8), 0);
    }
  }
  st32le(L_WC + 512, mid);
  let gr = ap_get_messages(did, L_WC + 512, 1, 0);
  if (gr < 0) { return gr; }
  sup_proc_ob_list(0);
  return tgw_db_bridge::db_att_get(att_id);
}

func sup_build_thumb_path(att_id, is_webp) {
  let tdl = sup_thumbs_dir(L_TMP1);
  if (tdl <= 1) { return 0; }
  let p = ap_cd(L_TMP1 + tdl, S_TH_PFX.off, S_TH_PFX.len);
  p = ap_i(p, att_id);
  if (is_webp) { p = ap_cd(p, S_EXT_WEBP.off, S_EXT_WEBP.len); }
  else { p = ap_cd(p, S_EXT_JPG.off, S_EXT_JPG.len); }
  let n = p - L_TMP1;
  mem[L_TMP1 + n] = 0;
  return n;
}

// Downloads attachment `att_id` (is_thumb: 0 = full media, 1 = thumbnail via tg_thumb_locator).
// Writes final path at L_TMP1 and populates OB_DL_SZ / OB_DL_MIME / OB_DL_FNAME. Returns path len > 0 or < 0 on error.
func sup_download_media(att_id, is_thumb) {
  if (ld64le(SUP_PH) != 1 || ld64le(SUP_APINIT) != 1) { return -1011; }
  st64le(OB_DL_DC, 0); st64le(OB_DL_SZ, 0); st64le(OB_DL_MIME, 0); st64le(OB_DL_FNAME, 0);
  if (tgw_db_bridge::db_att_get(att_id) != 1) { return -1012; }
  let mdl = ld64le(ST_MDLEN);
  if (mdl <= 0 || mdl > 3600) { return -1014; }

  // Cache hit check (rejects symlinks, non-regular files, >3800 B paths, and anything outside spool/thumbs)
  if (is_thumb == 0) {
    let cur_p = ld64le(OB_APATH);
    if (cur_p != 0 && sp_len(cur_p) > 0) {
      let cl = sp_len(cur_p);
      let st = sup_safe_cached_file(sp_off(cur_p), cl);
      if (st == -2) { return -1015; }
      if (st >= 0) {
        let rl = ld64le(L_WC + 36856);
        let mi = ld64le(OB_AMIME);
        let fn = ld64le(OB_AFNAME);
        if (fn == 0 || sp_len(fn) <= 0) { fn = sup_basename_off(L_TMP1, rl); }
        sup_set_dl_meta(st, mi, fn);
        return rl;
      }
    }
  } else {
    let jl = sup_build_thumb_path(att_id, 0);
    if (jl <= 0) { return -1014; }
    let jst = sup_safe_cached_thumb(L_TMP1, jl);
    if (jst == -2) { return -1015; }
    if (jst >= 0) {
      let bn = sup_basename_off(L_TMP1, jl);
      ap_cd(L_WC + 12288, MT_IMG.off, MT_IMG.len);
      sup_set_dl_meta(jst, sp_mk(L_WC + 12288, MT_IMG.len), bn);
      return jl;
    }
    let wl = sup_build_thumb_path(att_id, 1);
    if (wl <= 0) { return -1014; }
    let wst = sup_safe_cached_thumb(L_TMP1, wl);
    if (wst == -2) { return -1015; }
    if (wst >= 0) {
      let bn = sup_basename_off(L_TMP1, wl);
      ap_cd(L_WC + 12288, S_M_WEBP.off, S_M_WEBP.len);
      sup_set_dl_meta(wst, sp_mk(L_WC + 12288, S_M_WEBP.len), bn);
      return wl;
    }
  }

  // RS #552: fail fast (< 1 ms, 0 RPCs) when DB size_bytes already exceeds SUP_MAX_SZ (500 MiB) for full downloads.
  if (is_thumb == 0 && ld64le(OB_ASIZE) > SUP_MAX_SZ) { return -1004; }

  let refreshed = 0;
  let loc_buf = L_WC + 2048;
  let loc_sp = is_thumb ? ld64le(OB_ATT_TLOC) : ld64le(OB_ATT_LOC);
  let loc_len = sup_decode_loc(loc_sp, loc_buf);
  if (loc_len < 0) {
    // Legacy record missing tg_thumb_locator (or missing tg_locator): try refreshing 1 time via ap_get_messages
    refreshed = 1;
    let rr0 = sup_refresh_att_loc(att_id);
    if (rr0 > 0) {
      if (is_thumb == 0 && ld64le(OB_ASIZE) > SUP_MAX_SZ) {
        ap_go_home(0, 0, 0, 0);
        return -1004;
      }
      loc_sp = is_thumb ? ld64le(OB_ATT_TLOC) : ld64le(OB_ATT_LOC);
      loc_len = sup_decode_loc(loc_sp, loc_buf);
    }
    if (loc_len < 0) {
      ap_go_home(0, 0, 0, 0);
      return is_thumb ? -1018 : -1013;
    }
  }

  let dst_len = 0;
  let tmp_len = 0;
  let offset = 0;
  let err = 0;
  let is_webp = 0;
  let attempt = 0;
  while (attempt < 2) {
    // Build temp path inside loop (full -> attachments-spool/.tg-tmp-<id>.tmp, thumb -> thumbs/.tg_thumb_<id>.tmp)
    if (is_thumb == 0) {
      cpy(L_TMP2, L_MEDIA_DIR, mdl);
      let tp = ap_cd(L_TMP2 + mdl, S_DL_TMP_PFX.off, S_DL_TMP_PFX.len);
      tp = ap_i(tp, att_id);
      tp = ap_cd(tp, S_DL_TMP.off, S_DL_TMP.len);
      tmp_len = tp - L_TMP2;
      mem[L_TMP2 + tmp_len] = 0;
    } else {
      let tdl = sup_thumbs_dir(L_TMP2);
      if (tdl <= 1) { ap_go_home(0, 0, 0, 0); return -1014; }
      let tp = ap_cd(L_TMP2 + tdl, S_TH_TMP_PFX.off, S_TH_TMP_PFX.len);
      tp = ap_i(tp, att_id);
      tp = ap_cd(tp, S_DL_TMP.off, S_DL_TMP.len);
      tmp_len = tp - L_TMP2;
      mem[L_TMP2 + tmp_len] = 0;
    }

    st64le(OB_DL_DC, mem[loc_buf + 1]);
    let fd = sup_open_tmp_safe(L_TMP2, tmp_len);
    if (fd < 0) { ap_go_home(0, 0, 0, 0); return -1015; }
    offset = 0;
    err = 0;
    let hit_eof = 0;
    is_webp = 0;
    while (offset < SUP_MAX_SZ) {
      let cr = ap_file_chunk(loc_buf, loc_len, offset, SUP_CHUNK);
      let cur_dc = cl_dc(0, 0, 0, 0);
      if (cur_dc >= 1 && cur_dc <= 5) { st64le(OB_DL_DC, cur_dc); }
      if (cr < 0) { err = cr; break; }
      let ob = ap_ob(0, 0, 0, 0);
      let n = ld64le(ob);
      if (n <= 0) { hit_eof = 1; break; }
      if (is_thumb && offset == 0 && n >= 12) {
        if (mem[ob + 16] == 82 && mem[ob + 17] == 73 && mem[ob + 18] == 70 && mem[ob + 19] == 70 &&
            mem[ob + 24] == 87 && mem[ob + 25] == 69 && mem[ob + 26] == 66 && mem[ob + 27] == 80) {
          is_webp = 1;
        }
      }
      if (n > SUP_MAX_SZ - offset) { err = -1004; break; }
      let done = 0;
      while (done < n) {
        let w = c_write_f(fd, @mem(ob + 16 + done, n - done), n - done);
        if (w <= 0) { err = -1016; break; }
        done += w;
      }
      if (err < 0) { break; }
      offset += n;
      if (n < SUP_CHUNK) { hit_eof = 1; break; }
    }
    if (err == 0 && hit_eof == 0) {
      // Reached exact 100 MiB boundary without short chunk: probe 4 KiB more to fail closed if oversized.
      let cr2 = ap_file_chunk(loc_buf, loc_len, offset, 4096);
      let cur_dc2 = cl_dc(0, 0, 0, 0);
      if (cur_dc2 >= 1 && cur_dc2 <= 5) { st64le(OB_DL_DC, cur_dc2); }
      if (cr2 < 0) { err = cr2; }
      else if (ld64le(ap_ob(0, 0, 0, 0)) > 0) { err = -1004; }
    }
    c_close(fd);

    // Auto-refresh FILE_REFERENCE_EXPIRED once via ap_get_messages and retry download
    if (err == E_RPC && refreshed == 0 && sup_is_fref_rpc()) {
      tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
      refreshed = 1;
      let rr = sup_refresh_att_loc(att_id);
      if (rr > 0) {
        let new_sp = is_thumb ? ld64le(OB_ATT_TLOC) : ld64le(OB_ATT_LOC);
        let new_ll = sup_decode_loc(new_sp, loc_buf);
        if (new_ll > 0) {
          loc_len = new_ll;
          attempt += 1;
          continue;
        }
        if (is_thumb) { err = -1018; }
      }
    }
    break;
  }

  // Always return safely to home DC so realtime updates resume without missed messages
  ap_go_home(0, 0, 0, 0);

  if (err < 0 || offset <= 0) {
    tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
    return err < 0 ? err : -1016;
  }
  if (is_thumb == 0) {
    // Content-addressed SHA-256 dedup: relative path in L_WC + 20480, absolute path in L_TMP1
    let rel_buf = L_WC + 20480;
    let rp = ap_cd(rel_buf, S_REL_SP.off, S_REL_SP.len);
    if (sup_sha256_file(L_TMP2, tmp_len, rp) != 0) {
      tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
      return -1016;
    }
    rp += 64;
    let mi = ld64le(OB_AMIME);
    rp = sup_ext_for_mime(sp_off(mi), sp_len(mi), rp);
    let rel_len = rp - rel_buf;
    mem[rel_buf + rel_len] = 0;
    // Build absolute <L_MEDIA_DIR>/<sha256>.<ext> in L_TMP1
    cpy(L_TMP1, L_MEDIA_DIR, mdl);
    mem[L_TMP1 + mdl] = 47;
    let base_len = rel_len - S_REL_SP.len;
    cpy(L_TMP1 + mdl + 1, rel_buf + S_REL_SP.len, base_len);
    dst_len = mdl + 1 + base_len;
    mem[L_TMP1 + dst_len] = 0;
    // Dedup check: if regular file already exists at dst, reuse & unlink temp; if symlink/non-regular, fail closed
    zaux(0, 160);
    let lrc = i32s(c_lstat(@mem(L_TMP1, dst_len + 1), @aux(0, 160)));
    if (lrc == 0) {
      let mode = (aux[24] & 255) | ((aux[25] & 255) << 8) | ((aux[26] & 255) << 16) | ((aux[27] & 255) << 24);
      zaux(0, 160);
      tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
      if ((mode & 0xF000) != 0x8000) { return -1015; }
    } else {
      zaux(0, 160);
      if (i32s(c_rename(@mem(L_TMP2, tmp_len + 1), @mem(L_TMP1, dst_len + 1))) != 0) {
        tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
        return -1017;
      }
    }
    tgw_db_bridge::db_att_set_local(att_id, sp_mk(rel_buf, rel_len));
    let fn = ld64le(OB_AFNAME);
    if (fn == 0 || sp_len(fn) <= 0) { fn = sup_basename_off(L_TMP1, dst_len); }
    sup_set_dl_meta(offset, mi, fn);
  } else {
    dst_len = sup_build_thumb_path(att_id, is_webp);
    if (dst_len <= 0 || sup_is_symlink(L_TMP1, dst_len) == 1) {
      tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
      return -1015;
    }
    if (i32s(c_rename(@mem(L_TMP2, tmp_len + 1), @mem(L_TMP1, dst_len + 1))) != 0) {
      tgw_db_bridge::fs_unlink(L_TMP2, tmp_len);
      return -1017;
    }
    sup_evict_thumbs_lru();
    let bn = sup_basename_off(L_TMP1, dst_len);
    if (is_webp) {
      ap_cd(L_WC + 12288, S_M_WEBP.off, S_M_WEBP.len);
      sup_set_dl_meta(offset, sp_mk(L_WC + 12288, S_M_WEBP.len), bn);
    } else {
      ap_cd(L_WC + 12288, MT_IMG.off, MT_IMG.len);
      sup_set_dl_meta(offset, sp_mk(L_WC + 12288, MT_IMG.len), bn);
    }
  }
  sup_trim_mem();
  return dst_len;
}

// ---- supervisor tick ----
func sup_tick(now) {
  let ph = ld64le(SUP_PH);
  if (ph == 0) {
    stm_tick(now);
    if (ld64le(SUP_WANT) == 1) { sup_boot(now); }
    return ld64le(SUP_PH) == 1 ? 1 : 0;
  }
  if (ph == 2) {
    stm_tick(now);
    if (now >= ld64le(SUP_NEXT)) {
      let r = sup_connect_and_sync(now);
      if (r < 0 && r != SUP_ERR_CFG && r != SUP_ERR_SESS && r != SUP_ERR_FATAL && ld64le(SUP_ACC) > 0 && ld64le(SUP_PH) != 0) {
        sup_sched_reconnect(now_ms());
      }
    }
    return 0;
  }
  // ph == 1: online. Serve active HTTP Range streams cooperatively before supervisor poll.
  let sa = stm_tick(now);
  if (sa > 0) { return 2; }
  if (ld64le(SUP_RESYNC) == 1) {
    st64le(SUP_RESYNC, 0);
    sup_sync_dialogs(1);
  }
  let pr = ap_poll(1, 0, 0, 0);
  if (pr > 0) { sup_drain_events(1); }
  else if (pr < 0 && pr != E_TIMEOUT) {
    let fc = sup_check_rpc_fatal(pr, now);
    if (fc == 0) { sup_sched_reconnect(now); return 0; }
    if (fc < 0) { return 0; }
  }
  if (now >= ld64le(SUP_PING)) {
    st64le(SUP_PING, now + 30000);
    if (cl_ping(5000, 0, 0, 0) < 0) {
      sup_sched_reconnect(now);
      return 0;
    }
  }
  if (now >= ld64le(SUP_OBNEXT)) {
    st64le(SUP_OBNEXT, now + sup_jitter_ms());
    sup_ob_step(now);
  }
  return 1;
}
