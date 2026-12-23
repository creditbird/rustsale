// RS #385 M4a step 3: persistent supervisor (textually included into wa_domain_ops).
// One WSS+Noise Login-mode session is kept for the newest enabled account (connected|synced, valid v2 session db).
// wa_ws is a single global connection, so only ONE account is served at a time (documented limitation).
// Lifecycle: boot -> sup_boot (pick account, load device blob, connect, upload PreKeys) -> tick loop (keepalive is automatic in wa_ws,
// 515 -> immediate reconnect, close/error -> exponential backoff 1s..60s, 401 -> logged_out handling).

data T_IQ str "iq";
data T_ID str "id";
data T_XMLNS str "xmlns";
data T_TYPE str "type";
data T_TO str "to";
data T_ENCRYPT str "encrypt";
data T_SET str "set";
data T_GET str "get";
data T_RESULT str "result";
data T_SWA str "s.whatsapp.net";
data T_REGISTRATION str "registration";
data T_IDENTITY str "identity";
data T_LIST str "list";
data T_KEY str "key";
data T_VALUE str "value";
data T_SKEY str "skey";
data T_SIGNATURE str "signature";
data T_PKUP_ID str "prekey-up-1";
data T_MESSAGE str "message";
data T_RECEIPT str "receipt";
data T_ACK str "ack";
data S_LOGGED_OUT str "logged_out";

const SUP_PH = 0x00431100;       // 0 off, 1 online, 2 waiting to reconnect
const SUP_ACC = 0x00431108;
const SUP_USER = 0x00431110;
const SUP_DEV = 0x00431118;
const SUP_LID = 0x00431148;      // RS #465: numeric user part of the account's own LID (0 = unknown); the phone's peer stanzas come from it
const SUP_NEXT = 0x00431120;     // reconnect deadline (monotonic ms)
const SUP_BO = 0x00431128;       // backoff ms
const SUP_FNL = 0x00431130;
const SUP_UPL = 0x00431138;      // 1 once PreKeys were uploaded on the current connection
const SUP_WANT = 0x00431140;     // 1: try to pick an account on the next idle tick
const SUP_FN = 0x00431150;       // session filename (<= 160 B)
const SPATH = 0x00431800;        // session db path scratch (1 KiB)
const PK_BATCH = 30;
const PK_LOW = 30;               // RS #469: an <encrypt> notification whose <count value> is below this tops the server's one-time prekeys up
const SUP_PW = 0x00431320;       // RS #469: 16 B protobuf writer ctx (ADVSignedDeviceIdentity)
const RT_RING = 0x00431200;      // RS #469: 16 slots x 16 B (+0 id/from hash, +8 retry count) of the retry receipts sent
const RT_NEXT = 0x00431300;      // next ring slot to recycle
const RT_MAX = 5;                // the phone gives up after 5 retries

func sup_spath() {
  let sd = ld64le(ST_SD_LEN);
  let fl = ld64le(SUP_FNL);
  if (sd <= 0 || fl <= 0 || sd + 1 + fl > 1000) { return 0; }
  cpy(SPATH, L_SESS_DIR, sd);
  mem[SPATH + sd] = 47;
  cpy(SPATH + sd + 1, SUP_FN, fl);
  return sd + 1 + fl;
}

// Opens the active account's session db. 0 ok / <0.
func sess_open() {
  let n = sup_spath();
  if (n <= 0) { return -1; }
  wa_db_bridge::db_close();   // sqlitx has ONE connection: release rustsale.db before opening the session db
  return wa_store::store_open(sp_mk(SPATH, n), 0) < 0 ? -2 : 0;
}

// user number + device id of the loaded PairResult (L_PR). user < 0 on failure.
func pr_user() {
  let jid = ld64le(L_PR + 0x18);
  let jo = L_PR + sp_off(jid); let jl = sp_len(jid);
  let dl = jid_digits(jo, jl);
  if (jl <= 0 || dl < 5 || dl > 18) { return -1; }
  let user = 0; let i = 0;
  while (i < dl) { user = user * 10 + (mem[jo + i] - 48); i += 1; }
  return user;
}

// numeric user part of the PairResult's own LID in L_PR (0 when absent / not a digit run of 5..18)
func pr_lid() {
  let lid = ld64le(L_PR + 0x20);
  let lo = L_PR + sp_off(lid); let ll = sp_len(lid);
  if (ll <= 0 || ll > 100) { return 0; }
  let dl = jid_digits(lo, ll);
  if (dl < 5 || dl > 18) { return 0; }
  let v = 0; let i = 0;
  while (i < dl) { v = v * 10 + (mem[lo + i] - 48); i += 1; }
  return v;
}

// Loads the device blob of the session db into K_* / L_PR. 0 ok / <0.
func sup_load_keys() {
  if (sess_open() < 0) { return -1; }
  let n = wa_store::store_device_load(L_WB, 32768);
  wa_store::store_close();
  if (n < 276 || ld32le(L_WB) != 0x41575352 || ld32le(L_WB + 4) != 1) { zero(L_WB, 32768); return -2; }
  zero(K_CFG, 256);
  st32le(K_CFG, ld32le(L_WB + 8)); st32le(K_CFG + 4, ld32le(L_WB + 12));
  cpy(K_NOISE, L_WB + 16, 32); cpy(K_ID_PRIV, L_WB + 48, 32); cpy(K_IDPUB, L_WB + 80, 32); cpy(K_ADV, L_WB + 112, 32);
  cpy(K_SKP, L_WB + 144, 32); cpy(K_SKPUB, L_WB + 176, 32); cpy(K_SKSIG, L_WB + 208, 64);
  let prl = ld32le(L_WB + 272);
  if (prl <= 0 || prl > 30000 || 276 + prl > n) { zero(L_WB, 32768); lg_zero_keys(); return -3; }
  cpy(L_PR, L_WB + 276, prl);
  zero(L_WB, 32768);
  let u = pr_user();
  if (u < 0) { lg_zero_keys(); return -4; }
  st64le(SUP_USER, u);
  st64le(SUP_DEV, ld32le(L_PR + 8));
  st64le(SUP_LID, pr_lid());
  return 0;
}

// Login-mode connect with the loaded keys. 0 ok / <0.
func sup_connect() {
  let e = ep_setup();
  if (e < 0) { return e; }
  let r = wa_pair::pair_set_keys(K_NOISE, K_ID_PRIV, K_ADV, 0);
  if (r < 0) { return r; }
  let pl = wa_pair::pair_build_login_payload(ld64le(SUP_USER), ld64le(SUP_DEV), 1, sp_mk(L_WE, 32768));
  if (pl < 0) { return pl; }
  r = wa_ws::ws_connect(0, K_NOISE, sp_mk(L_WE, pl), 10000);
  zero(L_WE, pl);
  return r;
}

func sup_zero_state() {
  st64le(SUP_PH, 0); st64le(SUP_ACC, 0); st64le(ST_CUR_ACC, 0); st64le(SUP_USER, 0); st64le(SUP_DEV, 0); st64le(SUP_LID, 0);
  st64le(SUP_UPL, 0); st64le(SUP_FNL, 0);
  return 0;
}

// Drops the connection and clears the key material.
func sup_stop() {
  ob_conn_lost(1);
  wa_ws::ws_disconnect();
  wa_pair::pair_cancel();
  wa_pair::pair_zero_secrets();
  lg_zero_keys();
  sup_zero_state();
  return 0;
}

// 3 random bytes -> 1..0xFFFFC0
func rand_pkbase() {
  wa_crypto::rand(L_WC, 4, 0, 0);
  let v = ld32le(L_WC) & 0xFFFFFF;
  zero(L_WC, 4);
  if (v < 1) { v = 1; }
  if (v > 0xFFFF00) { v = v - 0x100; }
  return v;
}

// Generates PK_BATCH one-time prekeys into the session db and sends the PreKey upload IQ. 0 ok / <0.
func sup_upload_prekeys() {
  let base = rand_pkbase();
  if (sess_open() < 0) { return -1; }
  let keys = L_WC + 8192;           // PK_BATCH x 64 B: priv(32) | pub(32); +8 KiB keeps lg_finish's key/phone/lid/fname strings in L_WC+0.. intact
  let i = 0;
  while (i < PK_BATCH) {
    let k = keys + i * 64;
    if (wa_crypto::rand(k, 32, 0, 0) < 0) { wa_store::store_close(); zero(keys, PK_BATCH * 64); return -2; }
    if (wa_crypto::x25519_pub(k, k + 32, 0, 0) < 0) { wa_store::store_close(); zero(keys, PK_BATCH * 64); return -3; }
    let sr = wa_store::store_prekey_put(0, base + i, sp_mk(k, 64), now_s());
    if (sr < 0) { wa_store::store_close(); zero(keys, PK_BATCH * 64); return -4; }
    i += 1;
  }
  wa_store::store_close();
  // tape: <iq id xmlns type to> registration type identity list skey
  let p = L_WB;
  p = tp_node(p, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  p = tp_a_cc(p, sp_mk(T_ID.off, T_ID.len), sp_mk(T_PKUP_ID.off, T_PKUP_ID.len));
  p = tp_a_cc(p, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(T_ENCRYPT.off, T_ENCRYPT.len));
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_SET.off, T_SET.len));
  p = tp_a_cc(p, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  p = tp_body_cnt(p, 5);
  // registration (4 B BE)
  let rb = L_WE;
  st32be(rb, ld32le(K_CFG));
  p = tp_leaf_b(p, T_REGISTRATION.off, T_REGISTRATION.len, sp_mk(rb, 4));
  mem[rb] = 5;
  p = tp_leaf_b(p, T_TYPE.off, T_TYPE.len, sp_mk(rb, 1));
  p = tp_leaf_b(p, T_IDENTITY.off, T_IDENTITY.len, sp_mk(K_IDPUB, 32));
  // list of one-time keys
  p = tp_node(p, T_LIST.off, T_LIST.len, 3);
  p = tp_body_cnt(p, PK_BATCH);
  i = 0;
  while (i < PK_BATCH) {
    let k = keys + i * 64;
    p = tp_node(p, T_KEY.off, T_KEY.len, 3);
    p = tp_body_cnt(p, 2);
    let id = base + i;
    mem[rb] = (id >> 16) & 255; mem[rb + 1] = (id >> 8) & 255; mem[rb + 2] = id & 255;
    p = tp_leaf_b(p, T_ID.off, T_ID.len, sp_mk(rb, 3));
    p = tp_leaf_b(p, T_VALUE.off, T_VALUE.len, sp_mk(k + 32, 32));
    i += 1;
  }
  // signed prekey
  p = tp_node(p, T_SKEY.off, T_SKEY.len, 3);
  p = tp_body_cnt(p, 3);
  let sid = ld32le(K_CFG + 4);
  mem[rb] = (sid >> 16) & 255; mem[rb + 1] = (sid >> 8) & 255; mem[rb + 2] = sid & 255;
  p = tp_leaf_b(p, T_ID.off, T_ID.len, sp_mk(rb, 3));
  p = tp_leaf_b(p, T_VALUE.off, T_VALUE.len, sp_mk(K_SKPUB, 32));
  p = tp_leaf_b(p, T_SIGNATURE.off, T_SIGNATURE.len, sp_mk(K_SKSIG, 64));
  let tl = p - L_WB;
  let sr2 = wa_ws::ws_send_node(sp_mk(L_WB, tl));
  zero(keys, PK_BATCH * 64);
  zero(L_WB, tl);
  zero(rb, 8);
  return sr2;
}

// RS #469: ADVSignedDeviceIdentity (details 1, accountSignatureKey 2, accountSignature 3, deviceSignature 4) of the loaded PairResult
// into dst. Length / <0. It goes in <device-identity> of a retry receipt with keys and of a pkmsg.
func sup_device_identity(dst, cap) {
  let d = ld64le(L_PR + 0x30);
  let k = ld64le(L_PR + 0x28);
  let a = ld64le(L_PR + 0x38);
  let sg = ld64le(L_PR + 0x40);
  if (sp_len(d) <= 0 || sp_len(a) != 64 || sp_len(sg) != 64) { return 0 - 1; }
  wa_proto::pbw_init(SUP_PW, dst, cap, 0);
  let r = wa_proto::pbw_bytes(SUP_PW, 1, L_PR + sp_off(d), sp_len(d));
  if (r >= 0 && sp_len(k) == 32) { r = wa_proto::pbw_bytes(SUP_PW, 2, L_PR + sp_off(k), 32); }
  if (r >= 0) { r = wa_proto::pbw_bytes(SUP_PW, 3, L_PR + sp_off(a), 64); }
  if (r >= 0) { r = wa_proto::pbw_bytes(SUP_PW, 4, L_PR + sp_off(sg), 64); }
  if (r < 0) { return 0 - 2; }
  return wa_proto::pbw_pos(SUP_PW) - dst;
}

// Reconnect schedule: SUP_BO doubles 1s..60s.
func sup_backoff(now) {
  ob_conn_lost(0);
  let bo = ld64le(SUP_BO);
  if (bo < 1000) { bo = 1000; } else if (bo < 60000) { bo = bo * 2; }
  if (bo > 60000) { bo = 60000; }
  st64le(SUP_BO, bo);
  st64le(SUP_NEXT, now + bo);
  st64le(SUP_PH, 2);
  st64le(SUP_UPL, 0);
  dl_backoff(bo);
  return 0;
}

// A prekey upload could not be sent: the peer may already have closed the socket after a <stream:error code="401"/>.
// Drain the unread frames first so the 401 is never dropped. Returns 1 when a 401 was read (caller runs sup_logged_out), else 0.
func sup_upl_failed() {
  let k = 0;
  while (k < 8) {
    let n = wa_ws::ws_poll_step(5, L_WA, 65536);
    if (n <= 0) { return 0; }
    if (wa_ws::ws_last_event() == 2) {
      if (wa_ws::ws_last_stream_error() == 401) { return 1; }
      return 0;
    }
    k += 1;
  }
  return 0;
}

// RS #465: frames that decrypted but could not be unpacked/decoded (bigger than the decode window) are dropped by wa_ws with the link kept.
// Logged here; an answer to the group-list query in flight is accounted to that query (GS-E413).
func sup_drops(now) {
  let d = wa_ws::ws_drop_take();
  if (d <= 0) { return 0; }
  dl_frame_drop(wa_ws::ws_drop_err(), wa_ws::ws_drop_len(), d);
  gs_dropped(now);
  return 0;
}

// Brings the supervisor online for the loaded account (keys must be loaded). 1 online / 0 backoff.
func sup_go_online(now) {
  wa_ws::ws_disconnect();
  let r = sup_connect();
  if (r < 0) { wa_ws::ws_disconnect(); sup_backoff(now); return 0; }
  st64le(SUP_PH, 1);
  st64le(SUP_BO, 0);
  // RS #483: post-login init of whatsapp-rust (node_io.rs 1069..1139): unified session, prekeys, then LEAVE PASSIVE MODE.
  // The edge sends no live message and no backlog to a passive companion.
  of_online(now);
  if (ld64le(SUP_UPL) == 0) {
    if (sup_upload_prekeys() < 0) {
      if (sup_upl_failed() == 1) { sup_logged_out(); return 0; }
      wa_ws::ws_disconnect(); sup_backoff(now); return 0;
    }
    st64le(SUP_UPL, 1);
  }
  if (of_send_active(now) < 0) {
    if (sup_upl_failed() == 1) { sup_logged_out(); return 0; }
    wa_ws::ws_disconnect(); sup_backoff(now); return 0;
  }
  dl_online();
  return 1;
}

// Picks the newest eligible account from rustsale.db, loads its keys and goes online.
func sup_boot(now) {
  st64le(SUP_WANT, 0);
  if (!wa_db_bridge::fs_exists(L_DB_PATH, ld64le(ST_DB_LEN))) { return 0; }
  let acc = wa_db_bridge::db_pick_account(L_TMP2 + 2048);
  wa_db_bridge::db_close();
  if (acc <= 0) { return 0; }
  let fl = ld64le(L_TMP2 + 2056);
  if (fl < 4 || fl > 160) { return 0; }
  cpy(SUP_FN, L_TMP2 + 2064, fl);
  st64le(SUP_FNL, fl);
  st64le(SUP_ACC, acc);
  st64le(ST_CUR_ACC, acc);
  if (sup_load_keys() < 0) { sup_stop(); return 0; }
  return sup_go_online(now);
}

// 401: the phone removed the device.
func sup_logged_out() {
  let acc = ld64le(SUP_ACC);
  dl_logged_out();
  sup_stop();
  if (acc > 0) {
    wa_db_bridge::db_logged_out(acc);
    wa_db_bridge::db_cb_trip(acc, 1, 3600);
    wa_db_bridge::db_close();
  }
  return 0;
}

// stops the supervisor before a QR login / when its account is disconnected; wants=1 resumes it later
func sup_suspend(wants) {
  if (ld64le(SUP_PH) != 0) { sup_stop(); }
  st64le(SUP_WANT, wants);
  return 0;
}

func sup_tick(now) {
  let ph = ld64le(SUP_PH);
  if (ph == 0) {
    if (ld64le(SUP_WANT) == 1) { sup_boot(now); }
    return ld64le(SUP_PH) == 1;
  }
  if (ph == 2) {
    if (now < ld64le(SUP_NEXT)) { return 0; }
    return sup_go_online(now);
  }
  let n = wa_ws::ws_poll_step(5, L_WA, 65536);
  let ev = wa_ws::ws_last_event();
  sup_drops(now);
  if (n < 0) { wa_ws::ws_disconnect(); sup_backoff(now); return 0; }
  if (n == 0) {
    if (ev == 6) { wa_ws::ws_disconnect(); sup_backoff(now); return 0; }
    of_tick(now);
    ob_tick(now);
    hs_tick(now);
    dl_tick(now);
    return 1;
  }
  if (ev == 2) {
    let sc = wa_ws::ws_last_stream_error();
    dl_stream_err(sc);
    if (sc == 401) { sup_logged_out(); return 0; }
    wa_ws::ws_disconnect();
    if (sc == 515) { ob_conn_lost(0); st64le(SUP_UPL, 1); st64le(SUP_NEXT, now); st64le(SUP_PH, 2); return 0; }
    sup_backoff(now);
    return 0;
  }
  sup_node(n);
  of_tick(now);
  ob_tick(now);
  hs_tick(now);
  return 1;
}
