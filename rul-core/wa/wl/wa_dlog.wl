// RS #465: wa-worker diagnostic log (textually included into wa_domain_ops, after wa_tape.wl, before wa_sup.wl).
// One text line per event in <data-dir>/logs/wa-worker.log (never in RSale's app.log): "t=<epoch ms> ev=<stage> k=v ...".
// WHAT IS LOGGED: stage words, counters, error codes, timestamps and masked JIDs ("<kind>:***1234", at most the last 4 digits and only
// when the number has >= 8 digits). NEVER logged: message text, full phone numbers / JIDs, keys, blobs, names, ids. Every value is a
// number, a word from a fixed list in this file, or a masked JID, so there is no path from message content to the file.
// SIZE LIMIT: the active file never exceeds RUSTSALE_WA_LOG_MAX bytes (default 2 MiB, clamped 4 KiB..8 MiB); at the limit it is renamed to
// wa-worker.log.1 (replacing the old one) and a new file starts, so the disk use is bounded by twice the limit.
// A failing log write is dropped (counted); the log never changes the worker's behaviour.

ffi dl_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi dl_lseek "libc.so.6" "lseek" (i, i, i) -> i64;
ffi dl_rename "libc.so.6" "rename" (nul, nul) -> i32;

const DL_INIT  = 0x004A4000;   // 0 not tried yet, 1 ready, 2 disabled (no data dir / open failed)
const DL_FD    = 0x004A4008;
const DL_MAX   = 0x004A4010;   // size limit of one file
const DL_SIZE  = 0x004A4018;   // bytes in the active file
const DL_PL    = 0x004A4020;   // length of the log path
const DL_HBMS  = 0x004A4028;   // heartbeat interval ms
const DL_HBAT  = 0x004A4030;   // next heartbeat (monotonic ms), 0 = unset
const DL_ECODE = 0x004A4038;   // decrypt failure stage of the stanza being handled (0 = none)
const DL_EDET  = 0x004A4040;   // detail code of that failure (module error code, positive)
const DL_ETYPE = 0x004A4048;   // enc type of that failure: 1 pkmsg, 2 msg, 3 skmsg
const DL_C_RX  = 0x004A4050;   // counters (since process start)
const DL_C_MSG = 0x004A4058;
const DL_C_DOK = 0x004A4060;
const DL_C_DFL = 0x004A4068;
const DL_C_IOK = 0x004A4070;
const DL_C_IER = 0x004A4078;
const DL_C_RTR = 0x004A4080;
const DL_C_HSC = 0x004A4088;   // HistorySync chunks accepted
const DL_C_DRP = 0x004A4090;   // log lines dropped (write error)
const DL_C_ROT = 0x004A4098;   // rotations
const DL_C_NLS = 0x004A40A0;   // RS #478: channel (newsletter) messages skipped because the database predates kind 'newsletter'

const DL_DEF_MAX = 2097152;
const DL_MIN_MAX = 4096;
const DL_CEIL_MAX = 8388608;
const DL_DEF_HB = 300000;

data DL_ENV_MAX_RS str "RSALE_WA_LOG_MAX";
data DL_ENV_MAX str "RUSTSALE_WA_LOG_MAX";
data DL_ENV_HB_RS str "RSALE_WA_LOG_HB_MS";
data DL_ENV_HB str "RUSTSALE_WA_LOG_HB_MS";
data DL_SUF str "/logs/wa-worker.log";
data DL_PFX str "/logs/wa-";
data DL_EXT str ".log";
data DL_ROT1 str ".1";
data DL_T str "t=";
data DL_EVK str " ev=";
data DL_MASK str "***";
data DL_K_TAG str " tag=";
data DL_K_N str " n=";
data DL_K_FROM str " from=";
data DL_K_GRP str " grp=";
data DL_K_PEER str " peer=";
data DL_K_MINE str " mine=";
data DL_K_ENCS str " encs=";
data DL_K_OK str " ok=";
data DL_K_FAIL str " fail=";
data DL_K_KIND str " kind=";
data DL_K_ECODE str " ecode=";
data DL_K_EDET str " edet=";
data DL_K_ETYPE str " etype=";
data DL_K_RC str " rc=";
data DL_K_CODE str " code=";
data DL_K_MS str " ms=";
data DL_K_ACC str " acc=";
data DL_K_TYPE str " type=";
data DL_K_INL str " inline=";
data DL_K_CONV str " conv=";
data DL_K_MSGS str " msgs=";
data DL_K_SKIP str " skip=";
data DL_K_RX str " rx=";
data DL_K_MSGC str " msg=";
data DL_K_DOK str " dec_ok=";
data DL_K_DFL str " dec_fail=";
data DL_K_IOK str " ingest_ok=";
data DL_K_IER str " ingest_err=";
data DL_K_RTR str " retry=";
data DL_K_HSC str " hs_chunks=";
data DL_K_DRP str " dropped=";
data DL_K_ROT str " rotations=";
data DL_K_PH str " phase=";
data DL_K_WHY str " why=";
data DL_E_RX str "rx";
data DL_E_MSG str "msg";
data DL_E_DEC str "dec";
data DL_E_ING str "ingest";
data DL_E_ACK str "ack";
data DL_E_NLS str "nl_skip";
data DL_E_RETRY str "retry";
data DL_E_SKIP str "skip";
data DL_E_ONLINE str "online";
data DL_E_BACKOFF str "backoff";
data DL_E_LOGOUT str "logged_out";
data DL_E_STERR str "stream_err";
data DL_E_HSC str "hs_chunk";
data DL_E_HSERR str "hs_err";
data DL_E_HSDONE str "hs_done";
data DL_E_HB str "hb";
data DL_E_START str "log_start";
data DL_E_GSL str "gs_list";
data DL_E_REV str "wa_rev";
data DL_E_ASK str "as_keys";
data DL_K_CONF str " conflict=";
data DL_K_BAD str " bad=";
data DL_V_ASREJ str "Bỏ khoá đồng bộ app-state WhatsApp không đến từ thiết bị của chính tài khoản (RS #479)";
data DL_E_GSE str "gs_err";
data DL_K_GSC str " code=GS-E";
data DL_K_FULL str " full=";
data DL_V_GSE str "Không lấy được danh sách nhóm WhatsApp (RS #465), sẽ thử lại sau";
data DL_V_GS413 str "Danh sách nhóm WhatsApp trả về quá lớn so với bộ đệm nhận (RS #465), đã bỏ gói đó và vẫn giữ kết nối";
data DL_E_FDROP str "frame_drop";
data DL_K_WSC str " code=WS-E413";
data DL_K_ERR str " err=";
data DL_K_LEN str " len=";
data DL_V_FDROP str "Bỏ một gói tin WhatsApp quá lớn hoặc không giải mã được (RS #465), vẫn giữ kết nối";
data DL_W_PN str "pn";
data DL_W_LID str "lid";
data DL_W_G str "g";
data DL_W_BC str "bc";
data DL_W_NL str "nl";
data DL_W_X str "x";
data DL_W_OTHER str "other";
data DL_W_BCAST str "broadcast";
data DL_W_NOPART str "group_no_participant";
data DL_W_NOTMINE str "own_device_not_ingested";
data DL_W_NOSESS str "session_open_failed";
data DL_W_NLNOPT str "newsletter_no_plaintext";
data DL_W_NLKIND str "newsletter_unsupported";
data DL_TG_PRES str "presence";
data DL_TG_CHAT str "chatstate";
data DL_TG_CALL str "call";
data DL_TG_IB str "ib";
data DL_TG_FAIL str "failure";
// RS #483: ib / active IQ / offline pull diagnostics
data DL_W_DIRTY str "dirty";
data DL_W_EDGE str "edge_routing";
data DL_W_THREAD str "thread_metadata";
data DL_E_IB str "ib";
data DL_E_ACTIVE str "active_iq";
data DL_E_OFFB str "offline_batch";
data DL_E_OFFD str "offline_done";
data DL_K_CHILD str " child=";
data DL_K_TOTAL str " total=";
data DL_K_PROC str " proc=";
// RS #559: PII-safe outbox usync / prekey / PKE diagnostics (only masked JID + counts + codes/flags)
data DL_E_OBUS str "ob_usync";
data DL_E_OBPK str "ob_pk";
data DL_E_OBPKE str "ob_pke";
data DL_E_OBTX str "ob_tx";
data DL_E_OBRRX str "ob_retry_rx";
data DL_E_OBRTX str "ob_retry_tx";
data DL_K_KEYS str " keys=";
data DL_K_IQE str " iq_err=";
data DL_K_DEVS str " devs=";
data DL_K_RDEVS str " rdevs=";
data DL_K_LID str " lid=";
data DL_K_NOWA str " no_wa=";
data DL_K_USZ str " us_zero=";
data DL_K_UERR str " uerr=";
data DL_K_REQ str " req=";
data DL_K_RXN str " rx=";
data DL_K_MISS str " miss=";
data DL_K_WHYC str " why_code=";
data DL_K_SOLO str " solo=";
data DL_K_LTRY str " lid_try=";
data DL_K_NP str " np=";
data DL_K_OWN str " own=";
data DL_K_PK404 str " pk_404=";
data DL_K_FALL str " fall=";

func dl_now_ms() { return sys_clock(0) / 1000000; }

// non-negative integer from an environment variable, or -1 when unset / invalid
func dl_env_int(d, dn) {
  ap_cd(L_ENV, d, dn);
  mem[L_ENV + dn] = 0;
  let ptr = c_getenv(@mem(L_ENV, dn + 1));
  if (ptr == 0) { return 0 - 1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > 9) { return 0 - 1; }
  c_memcpy(@mem(L_ENV, n), ptr, n);
  let v = js_int(L_ENV, n);
  zero(L_ENV, 16);
  return v;
}

// opens the active file for append (trunc != 0: also truncates, used after a rotation). Returns the fd or -1.
func dl_open_file(trunc) {
  let fl = 0xA0441;
  if (trunc != 0) { fl = 0xA0641; }
  let fd = ob_i32(oc_open(@mem(L_DLP, ld64le(DL_PL) + 1), fl, 0x180));
  if (fd < 0) { st64le(DL_FD, 0 - 1); return 0 - 1; }
  let sz = dl_lseek(fd, 0, 2);
  if (sz < 0) { sz = 0; }
  st64le(DL_SIZE, sz);
  st64le(DL_FD, fd);
  return fd;
}

func dl_beg(d, dn) {
  let p = ap_cd(L_DLG, DL_T.off, DL_T.len);
  p = ap_i(p, dl_now_ms());
  p = ap_cd(p, DL_EVK.off, DL_EVK.len);
  p = ap_cd(p, d, dn);
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0) { p = dl_n(p, DL_K_ACC.off, DL_K_ACC.len, pin); }
  return p;
}
func dl_n(p, kd, kn, v) { p = ap_cd(p, kd, kn); return ap_i(p, v); }

// first-use setup: path, limits, file. The first line records the limits.
func dl_init() {
  st64le(DL_INIT, 2);
  let dd = ld64le(ST_DD_LEN);
  if (dd <= 0 || dd > 1800) { return 0; }
  cpy(L_DLP, L_DATA_DIR, dd);
  let pin = ld64le(ST_PIN_ACC);
  let q = L_DLP + dd;
  if (pin > 0) {
    q = ap_cd(q, DL_PFX.off, DL_PFX.len);
    q = ap_i(q, pin);
    q = ap_cd(q, DL_EXT.off, DL_EXT.len);
  } else {
    q = ap_cd(q, DL_SUF.off, DL_SUF.len);
  }
  mem[q] = 0;
  let pl = q - L_DLP;
  st64le(DL_PL, pl);
  cpy(L_DLP + 2048, L_DLP, pl);
  let r = ap_cd(L_DLP + 2048 + pl, DL_ROT1.off, DL_ROT1.len);
  mem[r] = 0;
  let mx = dl_env_int(DL_ENV_MAX_RS.off, DL_ENV_MAX_RS.len);
  if (mx < 0) { mx = dl_env_int(DL_ENV_MAX.off, DL_ENV_MAX.len); }
  if (mx < 0) { mx = DL_DEF_MAX; }
  if (mx < DL_MIN_MAX) { mx = DL_MIN_MAX; }
  if (mx > DL_CEIL_MAX) { mx = DL_CEIL_MAX; }
  st64le(DL_MAX, mx);
  let hb = dl_env_int(DL_ENV_HB_RS.off, DL_ENV_HB_RS.len);
  if (hb < 0) { hb = dl_env_int(DL_ENV_HB.off, DL_ENV_HB.len); }
  if (hb < 1000 || hb > 86400000) { hb = DL_DEF_HB; }
  st64le(DL_HBMS, hb);
  if (dl_open_file(0) < 0) { return 0; }
  st64le(DL_INIT, 1);
  return 1;
}

func dl_rotate() {
  let fd = ld64le(DL_FD);
  if (fd >= 0) { oc_close(fd); }
  dl_rename(@mem(L_DLP, ld64le(DL_PL) + 1), @mem(L_DLP + 2048, ld64le(DL_PL) + 3));
  st64le(DL_C_ROT, ld64le(DL_C_ROT) + 1);
  return dl_open_file(1);
}

// terminates the line built at L_DLG..p and appends it to the file (rotating first when it would not fit)
func dl_emit(p) {
  let st = ld64le(DL_INIT);
  if (st == 0) { dl_init(); st = ld64le(DL_INIT); }
  if (st != 1) { return 0; }
  if (p - L_DLG > 1000) { p = L_DLG + 1000; }
  mem[p] = 10;
  let len = p - L_DLG + 1;
  if (ld64le(DL_SIZE) + len > ld64le(DL_MAX)) { dl_rotate(); }
  let fd = ld64le(DL_FD);
  if (fd < 0) { fd = dl_open_file(0); }
  if (fd < 0) { st64le(DL_C_DRP, ld64le(DL_C_DRP) + 1); return 0; }
  let w = dl_write(fd, @mem(L_DLG, len), len);
  if (w <= 0) { st64le(DL_C_DRP, ld64le(DL_C_DRP) + 1); return 0; }
  st64le(DL_SIZE, ld64le(DL_SIZE) + w);
  return 1;
}

// masked JID (appended as " from=<kind>:***1234"): "<kind>:***" + the last 4 characters of the user part (digits only, anything else -> '*'), the last 4 only when the user
// part has >= 8 characters; kind comes from a fixed list.
func dl_jid(p, o, n) {
  p = ap_cd(p, DL_K_FROM.off, DL_K_FROM.len);
  let e = 0;
  while (e < n) {
    let c = mem[o + e];
    if (c == 64 || c == 58 || c == 95) { break; }
    e += 1;
  }
  if (jid_is(o, n, X_SWAJ.off, X_SWAJ.len) || jid_is(o, n, X_CUS.off, X_CUS.len)) { p = ap_cd(p, DL_W_PN.off, DL_W_PN.len); }
  else if (jid_is(o, n, X_LIDS.off, X_LIDS.len)) { p = ap_cd(p, DL_W_LID.off, DL_W_LID.len); }
  else if (jid_is(o, n, X_GJ.off, X_GJ.len)) { p = ap_cd(p, DL_W_G.off, DL_W_G.len); }
  else if (jid_is(o, n, X_BC.off, X_BC.len)) { p = ap_cd(p, DL_W_BC.off, DL_W_BC.len); }
  else if (jid_is(o, n, X_NL.off, X_NL.len)) { p = ap_cd(p, DL_W_NL.off, DL_W_NL.len); }
  else { p = ap_cd(p, DL_W_X.off, DL_W_X.len); }
  mem[p] = 58; p += 1;
  p = ap_cd(p, DL_MASK.off, DL_MASK.len);
  if (e >= 8) {
    let i = e - 4;
    while (i < e) {
      let c = mem[o + i];
      if (c >= 48 && c <= 57) { mem[p] = c; } else { mem[p] = 42; }
      p += 1;
      i += 1;
    }
  }
  return p;
}

// stanza tag from a fixed list (anything else is "other")
func dl_tag(p, t) {
  p = ap_cd(p, DL_K_TAG.off, DL_K_TAG.len);
  let o = sp_off(t); let l = sp_len(t);
  if (eq_mem_cd(o, l, T_MESSAGE.off, T_MESSAGE.len)) { return ap_cd(p, T_MESSAGE.off, T_MESSAGE.len); }
  if (eq_mem_cd(o, l, T_RECEIPT.off, T_RECEIPT.len)) { return ap_cd(p, T_RECEIPT.off, T_RECEIPT.len); }
  if (eq_mem_cd(o, l, T_IQ.off, T_IQ.len)) { return ap_cd(p, T_IQ.off, T_IQ.len); }
  if (eq_mem_cd(o, l, T_ACK.off, T_ACK.len)) { return ap_cd(p, T_ACK.off, T_ACK.len); }
  if (eq_mem_cd(o, l, X_NOTIF.off, X_NOTIF.len)) { return ap_cd(p, X_NOTIF.off, X_NOTIF.len); }
  if (eq_mem_cd(o, l, DL_TG_PRES.off, DL_TG_PRES.len)) { return ap_cd(p, DL_TG_PRES.off, DL_TG_PRES.len); }
  if (eq_mem_cd(o, l, DL_TG_CHAT.off, DL_TG_CHAT.len)) { return ap_cd(p, DL_TG_CHAT.off, DL_TG_CHAT.len); }
  if (eq_mem_cd(o, l, DL_TG_CALL.off, DL_TG_CALL.len)) { return ap_cd(p, DL_TG_CALL.off, DL_TG_CALL.len); }
  if (eq_mem_cd(o, l, DL_TG_IB.off, DL_TG_IB.len)) { return ap_cd(p, DL_TG_IB.off, DL_TG_IB.len); }
  if (eq_mem_cd(o, l, DL_TG_FAIL.off, DL_TG_FAIL.len)) { return ap_cd(p, DL_TG_FAIL.off, DL_TG_FAIL.len); }
  return ap_cd(p, DL_W_OTHER.off, DL_W_OTHER.len);
}

func dl_cnt(a) { st64le(a, ld64le(a) + 1); return 0; }

// ---------- hooks ----------
// decrypt failure bookkeeping: remembers the stage and the module error code, returns -1 (the value dec_* functions return on failure)
func dl_fail(code, det) {
  st64le(DL_ECODE, code);
  if (det < 0) { det = 0 - det; }
  st64le(DL_EDET, det);
  return 0 - 1;
}
func dl_msg_reset() { st64le(DL_ECODE, 0); st64le(DL_EDET, 0); st64le(DL_ETYPE, 0); return 0; }

// a stanza arrived (tape root t = tag span)
func dl_rx(t) {
  dl_cnt(DL_C_RX);
  let p = dl_beg(DL_E_RX.off, DL_E_RX.len);
  p = dl_tag(p, t);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, ld64le(DL_C_RX));
  return dl_emit(p);
}
// a message stanza that is not decrypted at all (reason = a word of this file)
func dl_skip(rd, rn, fo, fl) {
  let p = dl_beg(DL_E_SKIP.off, DL_E_SKIP.len);
  p = ap_cd(p, DL_K_WHY.off, DL_K_WHY.len);
  p = ap_cd(p, rd, rn);
  p = dl_jid(p, fo, fl);
  return dl_emit(p);
}
// result of the decrypt loop of one <message>
func dl_dec(fo, fl, flags, eo) {
  let isg = flags & 1; let peer = (flags >> 1) & 1; let mine = (flags >> 2) & 1;
  let kind = (flags >> 8) - 1;
  let encs = eo >> 16; let oks = eo & 0xFFFF;
  dl_cnt(DL_C_MSG);
  st64le(DL_C_DOK, ld64le(DL_C_DOK) + oks);
  st64le(DL_C_DFL, ld64le(DL_C_DFL) + (encs - oks));
  let p = dl_beg(DL_E_DEC.off, DL_E_DEC.len);
  p = dl_jid(p, fo, fl);
  p = dl_n(p, DL_K_GRP.off, DL_K_GRP.len, isg);
  p = dl_n(p, DL_K_PEER.off, DL_K_PEER.len, peer);
  p = dl_n(p, DL_K_MINE.off, DL_K_MINE.len, mine);
  p = dl_n(p, DL_K_ENCS.off, DL_K_ENCS.len, encs);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, oks);
  p = dl_n(p, DL_K_FAIL.off, DL_K_FAIL.len, encs - oks);
  p = dl_n(p, DL_K_KIND.off, DL_K_KIND.len, kind);
  if (encs > oks) {
    p = dl_n(p, DL_K_ECODE.off, DL_K_ECODE.len, ld64le(DL_ECODE));
    p = dl_n(p, DL_K_EDET.off, DL_K_EDET.len, ld64le(DL_EDET));
    p = dl_n(p, DL_K_ETYPE.off, DL_K_ETYPE.len, ld64le(DL_ETYPE));
  }
  return dl_emit(p);
}
// result of db_ingest_msg (rc 0 = stored)
func dl_ingest(rc, kind) {
  if (rc >= 0) { dl_cnt(DL_C_IOK); } else { dl_cnt(DL_C_IER); }
  let p = dl_beg(DL_E_ING.off, DL_E_ING.len);
  p = dl_n(p, DL_K_KIND.off, DL_K_KIND.len, kind);
  p = dl_n(p, DL_K_RC.off, DL_K_RC.len, rc);
  return dl_emit(p);
}
// RS #478: one line with the running COUNT only, at the 1st skipped channel message and then every 100th (no JID, no content)
func dl_nl_skip() {
  dl_cnt(DL_C_NLS);
  let n = ld64le(DL_C_NLS);
  if (n != 1 && (n % 100) != 0) { return 0; }
  let p = dl_beg(DL_E_NLS.off, DL_E_NLS.len);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  return dl_emit(p);
}
func dl_ack(rc) {
  let p = dl_beg(DL_E_ACK.off, DL_E_ACK.len);
  p = dl_n(p, DL_K_RC.off, DL_K_RC.len, rc);
  return dl_emit(p);
}
func dl_retry(rc) {
  dl_cnt(DL_C_RTR);
  let p = dl_beg(DL_E_RETRY.off, DL_E_RETRY.len);
  p = dl_n(p, DL_K_RC.off, DL_K_RC.len, rc);
  return dl_emit(p);
}
// supervisor stages
func dl_online() {
  let p = dl_beg(DL_E_ONLINE.off, DL_E_ONLINE.len);
  if (ld64le(ST_PIN_ACC) <= 0) { p = dl_n(p, DL_K_ACC.off, DL_K_ACC.len, ld64le(SUP_ACC)); }
  return dl_emit(p);
}
func dl_backoff(ms) {
  let p = dl_beg(DL_E_BACKOFF.off, DL_E_BACKOFF.len);
  p = dl_n(p, DL_K_MS.off, DL_K_MS.len, ms);
  return dl_emit(p);
}
func dl_logged_out() {
  let p = dl_beg(DL_E_LOGOUT.off, DL_E_LOGOUT.len);
  if (ld64le(ST_PIN_ACC) <= 0) { p = dl_n(p, DL_K_ACC.off, DL_K_ACC.len, ld64le(SUP_ACC)); }
  return dl_emit(p);
}
func dl_stream_err(code) {
  let p = dl_beg(DL_E_STERR.off, DL_E_STERR.len);
  p = dl_n(p, DL_K_CODE.off, DL_K_CODE.len, code);
  return dl_emit(p);
}
// HistorySync
func dl_hs_chunk(ty, inl) {
  dl_cnt(DL_C_HSC);
  let p = dl_beg(DL_E_HSC.off, DL_E_HSC.len);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, ld64le(DL_C_HSC));
  p = dl_n(p, DL_K_TYPE.off, DL_K_TYPE.len, ty);
  p = dl_n(p, DL_K_INL.off, DL_K_INL.len, inl);
  return dl_emit(p);
}
func dl_hs_err(code) {
  let p = dl_beg(DL_E_HSERR.off, DL_E_HSERR.len);
  p = dl_n(p, DL_K_CODE.off, DL_K_CODE.len, code);
  return dl_emit(p);
}
func dl_hs_done(ty, conv, msgs, skip) {
  let p = dl_beg(DL_E_HSDONE.off, DL_E_HSDONE.len);
  p = dl_n(p, DL_K_TYPE.off, DL_K_TYPE.len, ty);
  p = dl_n(p, DL_K_CONV.off, DL_K_CONV.len, conv);
  p = dl_n(p, DL_K_MSGS.off, DL_K_MSGS.len, msgs);
  p = dl_n(p, DL_K_SKIP.off, DL_K_SKIP.len, skip);
  return dl_emit(p);
}
// RS #465: group list sync. ok=1 n=<groups stored> full=<0|1>
func dl_gs_list(n, full) {
  let p = dl_beg(DL_E_GSL.off, DL_E_GSL.len);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, 1);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  p = dl_n(p, DL_K_FULL.off, DL_K_FULL.len, full);
  return dl_emit(p);
}
// RS #479: app-state sync key share. n = keys in the share (-1 = rejected: not an own device), ok = keys stored, conflict = id already stored
// with other bytes (kept), bad = malformed keys dropped. Counts only: key ids and key bytes are never logged.
func dl_as_keys(n, ok, conf, bad) {
  let p = dl_beg(DL_E_ASK.off, DL_E_ASK.len);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, ok);
  p = dl_n(p, DL_K_CONF.off, DL_K_CONF.len, conf);
  p = dl_n(p, DL_K_BAD.off, DL_K_BAD.len, bad);
  if (n < 0) { p = ap_cd(p, DL_K_MSGC.off, DL_K_MSGC.len); p = ap_cd(p, DL_V_ASREJ.off, DL_V_ASREJ.len); }
  return dl_emit(p);
}
// RS #479 phase 2: app-state sync. coll = collection index (0 critical_block, 1 critical_unblock_low, 2 regular_high, 3 regular_low, 4 regular).
// Counts only: no key, no jid, no name and no message text is ever logged.
data DL_E_ASY str "as_sync";
data DL_E_ASX str "as_err";
data DL_K_COLL str " coll=";
data DL_K_PATS str " patches=";
data DL_K_MUTS str " mutations=";
data DL_K_CHGD str " changed=";
data DL_K_ACODE str " code=AS-E";
data DL_V_ASX str "Đồng bộ app-state WhatsApp (RS #479) dừng ở collection này, các thay đổi của patch lỗi KHÔNG được áp dụng";
data DL_V_ASX100 str "Snapshot app-state (RS #479 A2): tải / giải mã / xác thực lỗi, collection này dừng, KHÔNG có thay đổi nào được áp dụng (mã - 100 = mã lỗi tải của history sync)";
data DL_V_ASX115 str "Snapshot app-state (RS #479 A2): tham chiếu ExternalBlobReference không hợp lệ, bỏ qua collection này";
data DL_E_ASS str "as_snap";
data DL_E_ASO str "as_owner";
data DL_K_RECS str " records=";
data DL_V_ASO str "State app-state WhatsApp của tài khoản đã bị xoá vì tài khoản đổi số điện thoại hoặc chưa có chủ sở hữu (RS #479 A2, N1 của PR #518)";
func dl_as_sync(ci, np, nm, ch) {
  let p = dl_beg(DL_E_ASY.off, DL_E_ASY.len);
  p = dl_n(p, DL_K_COLL.off, DL_K_COLL.len, ci);
  p = dl_n(p, DL_K_PATS.off, DL_K_PATS.len, np);
  p = dl_n(p, DL_K_MUTS.off, DL_K_MUTS.len, nm);
  p = dl_n(p, DL_K_CHGD.off, DL_K_CHGD.len, ch);
  return dl_emit(p);
}
// code = 1 version gap, 2 key not known, 3 malformed / MAC mismatch / duplicate index, 4 database, 5 not handled (externalMutations, too many records, too slow),
// 101..114 snapshot download / open (100 + the history-sync code: 104 connect / TLS, 105 send, 106 HTTP, 107 body, 108 sha256(enc), 109 blob shape, 110 crypto,
// 111 MAC, 112 decrypt, 113 sha256(plain)), 115 unusable snapshot reference, 408 timeout, 503 link lost,
// other = HTTP-like code of the server's <error>
func dl_as_err(code, ci) {
  let p = dl_beg(DL_E_ASX.off, DL_E_ASX.len);
  p = dl_n(p, DL_K_ACODE.off, DL_K_ACODE.len, code);
  p = dl_n(p, DL_K_COLL.off, DL_K_COLL.len, ci);
  p = ap_cd(p, DL_K_MSGC.off, DL_K_MSGC.len);
  if (code == 115) { p = ap_cd(p, DL_V_ASX115.off, DL_V_ASX115.len); }
  else if (code > 100 && code < 115) { p = ap_cd(p, DL_V_ASX100.off, DL_V_ASX100.len); }
  else { p = ap_cd(p, DL_V_ASX.off, DL_V_ASX.len); }
  return dl_emit(p);
}
// RS #479 A2: one snapshot applied. Counts only.
func dl_as_snap(ci, nr, ch) {
  let p = dl_beg(DL_E_ASS.off, DL_E_ASS.len);
  p = dl_n(p, DL_K_COLL.off, DL_K_COLL.len, ci);
  p = dl_n(p, DL_K_RECS.off, DL_K_RECS.len, nr);
  p = dl_n(p, DL_K_CHGD.off, DL_K_CHGD.len, ch);
  return dl_emit(p);
}
// RS #479 A2 (N1): the appstate of the account was deleted (owner changed / unknown)
func dl_as_owner() {
  let p = dl_beg(DL_E_ASO.off, DL_E_ASO.len);
  p = ap_cd(p, DL_K_MSGC.off, DL_K_MSGC.len);
  p = ap_cd(p, DL_V_ASO.off, DL_V_ASO.len);
  return dl_emit(p);
}
// RS #481: client revision lookup. ok=1 n=<revision> | ok=0 n=<-error code>
func dl_rev(ok, v) {
  let p = dl_beg(DL_E_REV.off, DL_E_REV.len);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, ok);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, v);
  return dl_emit(p);
}
// code = HTTP-like error code of the IQ (406, 429, 500 ...), 503 = link lost / no answer, 0 = unusable answer
func dl_gs_err(code, full) {
  let p = dl_beg(DL_E_GSE.off, DL_E_GSE.len);
  p = dl_n(p, DL_K_GSC.off, DL_K_GSC.len, code);
  p = dl_n(p, DL_K_FULL.off, DL_K_FULL.len, full);
  p = ap_cd(p, DL_K_MSGC.off, DL_K_MSGC.len);
  if (code == 413) { p = ap_cd(p, DL_V_GS413.off, DL_V_GS413.len); }
  else { p = ap_cd(p, DL_V_GSE.off, DL_V_GSE.len); }
  return dl_emit(p);
}
// RS #465: a frame was dropped with the link kept. err = wa_ws error (-7 too big, zlib/binary decode errors), len = Noise payload bytes, n = frames
func dl_frame_drop(err, plen, n) {
  let p = dl_beg(DL_E_FDROP.off, DL_E_FDROP.len);
  p = ap_cd(p, DL_K_WSC.off, DL_K_WSC.len);
  p = dl_n(p, DL_K_ERR.off, DL_K_ERR.len, 0 - err);
  p = dl_n(p, DL_K_LEN.off, DL_K_LEN.len, plen);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  p = ap_cd(p, DL_K_MSGC.off, DL_K_MSGC.len);
  p = ap_cd(p, DL_V_FDROP.off, DL_V_FDROP.len);
  return dl_emit(p);
}
// RS #483: an <ib> child (word from a fixed list); n = count attribute (offline_preview / offline), m = messages announced / processed
func dl_ib(wd, wn, n, m) {
  let p = dl_beg(DL_E_IB.off, DL_E_IB.len);
  p = ap_cd(p, DL_K_CHILD.off, DL_K_CHILD.len);
  p = ap_cd(p, wd, wn);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  p = dl_n(p, DL_K_MSGS.off, DL_K_MSGS.len, m);
  return dl_emit(p);
}
// RS #483: answer (or send failure 503 / timeout 408) of the <iq xmlns="passive"><active/></iq>
func dl_active(ok, code) {
  let p = dl_beg(DL_E_ACTIVE.off, DL_E_ACTIVE.len);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, ok);
  p = dl_n(p, DL_K_CODE.off, DL_K_CODE.len, code);
  return dl_emit(p);
}
// RS #483: <ib><offline_batch count="200"/></ib> sent (n = batch number on this connection, -1 = send failed)
func dl_off_batch(n, total, proc) {
  let p = dl_beg(DL_E_OFFB.off, DL_E_OFFB.len);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, n);
  p = dl_n(p, DL_K_TOTAL.off, DL_K_TOTAL.len, total);
  p = dl_n(p, DL_K_PROC.off, DL_K_PROC.len, proc);
  return dl_emit(p);
}
// RS #483: all announced offline stanzas arrived
func dl_off_done(total, proc, nb) {
  let p = dl_beg(DL_E_OFFD.off, DL_E_OFFD.len);
  p = dl_n(p, DL_K_TOTAL.off, DL_K_TOTAL.len, total);
  p = dl_n(p, DL_K_PROC.off, DL_K_PROC.len, proc);
  p = dl_n(p, DL_K_N.off, DL_K_N.len, nb);
  return dl_emit(p);
}
// RS #559: PII-safe outbox usync diagnostic (masked JID + counts + error codes/flags, never raw phone/content)
func dl_ob_usync(th, iqe, ur, rdevs) {
  let p = dl_beg(DL_E_OBUS.off, DL_E_OBUS.len);
  if (th != 0 && sp_len(th) > 0) { p = dl_jid(p, sp_off(th), sp_len(th)); }
  p = dl_n(p, DL_K_IQE.off, DL_K_IQE.len, iqe);
  p = dl_n(p, DL_K_RC.off, DL_K_RC.len, ur);
  p = dl_n(p, DL_K_DEVS.off, DL_K_DEVS.len, ld64le(MD_N));
  p = dl_n(p, DL_K_RDEVS.off, DL_K_RDEVS.len, rdevs);
  p = dl_n(p, DL_K_LID.off, DL_K_LID.len, ld64le(MD_RLIDL) > 0 ? 1 : 0);
  p = dl_n(p, DL_K_NOWA.off, DL_K_NOWA.len, ld64le(MD_NO_WA));
  p = dl_n(p, DL_K_USZ.off, DL_K_USZ.len, ld64le(MD_US_ZERO));
  p = dl_n(p, DL_K_UERR.off, DL_K_UERR.len, ld64le(MD_US_ERR));
  return dl_emit(p);
}
// RS #559: PII-safe outbox prekey batch diagnostic
func dl_ob_pk(th, iqe) {
  let p = dl_beg(DL_E_OBPK.off, DL_E_OBPK.len);
  if (th != 0 && sp_len(th) > 0) { p = dl_jid(p, sp_off(th), sp_len(th)); }
  p = dl_n(p, DL_K_IQE.off, DL_K_IQE.len, iqe);
  p = dl_n(p, DL_K_REQ.off, DL_K_REQ.len, ld64le(MD_PK_REQ));
  p = dl_n(p, DL_K_RXN.off, DL_K_RXN.len, ld64le(MD_PK_RX));
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, ld64le(MD_PK_OK));
  p = dl_n(p, DL_K_FAIL.off, DL_K_FAIL.len, ld64le(MD_PK_FAIL));
  p = dl_n(p, DL_K_MISS.off, DL_K_MISS.len, ld64le(MD_PK_MISS));
  p = dl_n(p, DL_K_UERR.off, DL_K_UERR.len, ld64le(MD_PK_UERR));
  p = dl_n(p, DL_K_WHYC.off, DL_K_WHYC.len, ld64le(MD_PK_WHY));
  p = dl_n(p, DL_K_PK404.off, DL_K_PK404.len, ld64le(MD_PK_404));
  p = dl_n(p, DL_K_SOLO.off, DL_K_SOLO.len, ld64le(MD_PK_SOLO));
  p = dl_n(p, DL_K_LTRY.off, DL_K_LTRY.len, ld64le(MD_LID_TRY));
  return dl_emit(p);
}
// RS #559: PII-safe diagnostic when 1:1 ob_send hits rnp <= 0 (explains OE_NOWA vs OE_PKE)
func dl_ob_pke(th, np) {
  let p = dl_beg(DL_E_OBPKE.off, DL_E_OBPKE.len);
  if (th != 0 && sp_len(th) > 0) { p = dl_jid(p, sp_off(th), sp_len(th)); }
  p = dl_n(p, DL_K_DEVS.off, DL_K_DEVS.len, ld64le(MD_N));
  p = dl_n(p, DL_K_NP.off, DL_K_NP.len, np);
  p = dl_n(p, DL_K_OWN.off, DL_K_OWN.len, ld64le(MD_OWNUC));
  p = dl_n(p, DL_K_NOWA.off, DL_K_NOWA.len, ld64le(MD_NO_WA));
  p = dl_n(p, DL_K_PK404.off, DL_K_PK404.len, ld64le(MD_PK_404));
  p = dl_n(p, DL_K_USZ.off, DL_K_USZ.len, ld64le(MD_US_ZERO));
  p = dl_n(p, DL_K_FALL.off, DL_K_FALL.len, ld64le(MD_FALL));
  p = dl_n(p, DL_K_IQE.off, DL_K_IQE.len, ld64le(MD_PK_IQE));
  p = dl_n(p, DL_K_UERR.off, DL_K_UERR.len, ld64le(MD_PK_UERR));
  p = dl_n(p, DL_K_WHYC.off, DL_K_WHYC.len, ld64le(MD_PK_WHY));
  p = dl_n(p, DL_K_MISS.off, DL_K_MISS.len, ld64le(MD_PK_MISS));
  p = dl_n(p, DL_K_LID.off, DL_K_LID.len, ld64le(MD_RLIDL) > 0 ? 1 : 0);
  return dl_emit(p);
}
// RS #724: PII-safe line per 1:1 message handed to the server: copies for the contact's devices (np), copies for our own devices (own), LID addressed (lid)
func dl_ob_tx(th, lid) {
  let p = dl_beg(DL_E_OBTX.off, DL_E_OBTX.len);
  p = dl_jid(p, sp_off(th), sp_len(th));
  p = dl_n(p, DL_K_DEVS.off, DL_K_DEVS.len, ld64le(MD_N));
  p = dl_n(p, DL_K_NP.off, DL_K_NP.len, ld64le(MD_SENT));
  p = dl_n(p, DL_K_OWN.off, DL_K_OWN.len, ld64le(MD_WR) - ld64le(MD_SENT));
  p = dl_n(p, DL_K_LID.off, DL_K_LID.len, lid);
  return dl_emit(p);
}
// RS #724: PII-safe incoming retry receipt received (masked sender + retry count + has_keys + reject code 0=accepted)
func dl_ob_retry_rx(fr, cnt, keys, why) {
  let p = dl_beg(DL_E_OBRRX.off, DL_E_OBRRX.len);
  if (fr != 0 && sp_len(fr) > 0) { p = dl_jid(p, sp_off(fr), sp_len(fr)); }
  p = dl_n(p, DL_K_N.off, DL_K_N.len, cnt);
  p = dl_n(p, DL_K_KEYS.off, DL_K_KEYS.len, keys);
  p = dl_n(p, DL_K_WHYC.off, DL_K_WHYC.len, why);
  return dl_emit(p);
}
// RS #724: PII-safe retry resend outcome (masked sender + retry count + pkmsg flag + ok/why_code)
func dl_ob_retry_tx(fr, cnt, pk, why) {
  let p = dl_beg(DL_E_OBRTX.off, DL_E_OBRTX.len);
  if (fr != 0 && sp_len(fr) > 0) { p = dl_jid(p, sp_off(fr), sp_len(fr)); }
  p = dl_n(p, DL_K_N.off, DL_K_N.len, cnt);
  p = dl_n(p, DL_K_TYPE.off, DL_K_TYPE.len, pk);
  p = dl_n(p, DL_K_OK.off, DL_K_OK.len, why == 0 ? 1 : 0);
  if (why != 0) { p = dl_n(p, DL_K_WHYC.off, DL_K_WHYC.len, why); }
  return dl_emit(p);
}
// periodic counters line (monotonic now in ms): first call only arms the timer
func dl_tick(now) {
  if (ld64le(DL_INIT) == 0) { dl_init(); }
  if (ld64le(DL_INIT) != 1) { return 0; }
  let at = ld64le(DL_HBAT);
  if (at == 0) {
    st64le(DL_HBAT, now + ld64le(DL_HBMS));
    let p0 = dl_beg(DL_E_START.off, DL_E_START.len);
    p0 = dl_n(p0, DL_K_MS.off, DL_K_MS.len, ld64le(DL_MAX));
    return dl_emit(p0);
  }
  if (now < at) { return 0; }
  st64le(DL_HBAT, now + ld64le(DL_HBMS));
  let p = dl_beg(DL_E_HB.off, DL_E_HB.len);
  p = dl_n(p, DL_K_RX.off, DL_K_RX.len, ld64le(DL_C_RX));
  p = dl_n(p, DL_K_MSGC.off, DL_K_MSGC.len, ld64le(DL_C_MSG));
  p = dl_n(p, DL_K_DOK.off, DL_K_DOK.len, ld64le(DL_C_DOK));
  p = dl_n(p, DL_K_DFL.off, DL_K_DFL.len, ld64le(DL_C_DFL));
  p = dl_n(p, DL_K_IOK.off, DL_K_IOK.len, ld64le(DL_C_IOK));
  p = dl_n(p, DL_K_IER.off, DL_K_IER.len, ld64le(DL_C_IER));
  p = dl_n(p, DL_K_RTR.off, DL_K_RTR.len, ld64le(DL_C_RTR));
  p = dl_n(p, DL_K_HSC.off, DL_K_HSC.len, ld64le(DL_C_HSC));
  p = dl_n(p, DL_K_DRP.off, DL_K_DRP.len, ld64le(DL_C_DRP));
  p = dl_n(p, DL_K_ROT.off, DL_K_ROT.len, ld64le(DL_C_ROT));
  p = dl_n(p, DL_K_PH.off, DL_K_PH.len, ld64le(SUP_PH));
  return dl_emit(p);
}
