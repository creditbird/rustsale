// RS #385 M4a step 5: outbound message_outbox_jobs drain + Media CDN upload (B2) (textually included into wa_domain_ops after wa_msg.wl).
// Parity: crates/rustsale-core/src/conversation/service.rs (outbound dispatch), whatsapp/client.rs (send_media_message).
// State machine driven by ob_tick(now) from the supervisor tick (online connection only):
//   OB_ST 0 idle | 1 wait media_conn IQ | 2 wait prekey bundle IQ | 3 wait server ack | 4 ready to resume (IQ answered) | 5 wait usync devices | 6 wait group metadata
// The heavy work of one stage (file read, encryption, Signal, node build) runs inside ONE tick so the inbound handler
// (which reuses M_* / L_WA / L_WB) cannot corrupt the outbox state between ticks.
// RS #469: multi-device 1:1 (usync, own devices get a DeviceSentMessage copy) and group send (w:g2 members, SenderKey + SKDM per device).
// Limits (reported): <= 128 devices / group members, stanza <= ~60 KB, usync cache 120 s, no broadcast / newsletter, media <= 15 MiB.
// CDN endpoint (RUSTSALE_WA_CDN_BASE_URL or the media_conn host): https://<dns-or-ip>[:port] over the linked tls.rul (strict verify,
// default CA + RUSTSALE_WA_CA_CERT / RUSTSALE_WA_WS_CA); plain http:// only for loopback (127.0.0.1 / localhost) test servers.

data O_MC_ID str "ob-mc-";
data O_PK_ID str "ob-pk-";
data O_XMLNS_MC str "w:m";
data O_MEDIA_CONN str "media_conn";
data O_USER str "user";
data O_V str "v";
data O_V2 str "2";
data O_MEDIA str "media";
data O_MEDIATYPE str "mediatype";
data O_ERROR str "error";
data O_AUTH str "auth";
data O_TTL str "ttl";
data O_HOST str "host";
data O_HOSTNAME str "hostname";
data O_JID str "jid";
data O_T_IMG str "image";
data O_T_VID str "video";
data O_T_AUD str "audio";
data O_T_DOC str "document";
data O_T_TXT str "text";
data O_T_REACT str "reaction";
data O_HK_IMG str "WhatsApp Image Keys";
data O_HK_VID str "WhatsApp Video Keys";
data O_HK_AUD str "WhatsApp Audio Keys";
data O_HK_DOC str "WhatsApp Document Keys";
data O_MIME_IMG str "image/jpeg";
data O_MIME_VID str "video/mp4";
data O_MIME_AUD str "audio/ogg; codecs=opus";
data O_MIME_DOC str "application/octet-stream";
data O_J_LP str "local_path";
data O_J_PATH str "path";
data O_J_FURL str "file_url";
data O_J_URL str "url";
data O_J_CAP str "caption";
data O_J_DP str "direct_path";
data O_HEXU str "0123456789ABCDEF";
data O_PMID_P str "3EB0";
data O_ENV_CDN str "RUSTSALE_WA_CDN_BASE_URL";
data O_FILE_P str "file://";
data O_HTTP_P str "http://";
data O_HTTPS_P str "https://";
data O_MMG str "https://mmg.whatsapp.net";
data OE_NOTHREAD str "conversation has no recipient";
data OE_UNSUP str "broadcast and newsletter sending is not supported";
data OE_EMPTY str "empty message";
data OE_LONG str "text too long";
data OE_BUILD str "failed to build message";
data OE_PAD str "failed to pad message";
data OE_SESS str "session store unavailable";
data OE_SESSR str "session read failed";
data OE_SESSW str "session write failed";
data OE_BNDL str "invalid prekey bundle";
data OE_ENC str "encryption failed";
data OE_SEND str "send failed";
data OE_MCF str "media_conn request failed";
data OE_MCI str "invalid media_conn response";
data OE_PKF str "prekey request failed";
data OE_PKE str "recipient has no usable prekey bundle";
data OE_NOWA str "not_on_whatsapp: recipient phone number is not registered on WhatsApp";
data OE_BADJID str "invalid recipient phone or jid";
data OE_FOPEN str "cannot read attachment file";
data OE_FBIG str "attachment too large";
data OE_FEMPTY str "attachment is empty";
data OE_FURL str "remote attachment URLs are not supported";
data OE_FPATH str "attachment path missing";
data OE_MENC str "media encryption failed";
data OE_CDN str "CDN endpoint unsupported";
data OE_UP str "media upload failed";
data OE_UPR str "invalid upload response";
data OE_LOST str "connection lost";
data OE_LOSTA str "connection lost before the server acknowledged the message";
data OE_TMO str "timeout waiting for the server";
data OE_TMOA str "acknowledgement timeout";
data OE_A401 str "authentication failure";
data OE_ACKE str "message rejected by server";
data OE_MAXR str "Max retries exceeded: ";
data OE_USF str "device list request failed";
data OE_GMF str "group metadata request failed";
data OE_MANY str "too many devices to send to";
data OE_BIG str "message too large for the number of devices";
data OE_GEMPTY str "group has no participants";
data U_US_ID str "ob-us-";
data U_GM_ID str "ob-gm-";
data U_USYNC str "usync";
data U_SID str "sid";
data U_MODE str "mode";
data U_QUERY str "query";
data U_LAST str "last";
data U_TRUE str "true";
data U_INDEX str "index";
data U_CONTEXT str "context";
data U_DEVICES str "devices";
data U_VERSION str "version";
data U_DEVLIST str "device-list";
data U_DEVICE str "device";
data U_PARTS str "participants";
data U_G2 str "w:g2";
data U_REQUEST str "request";
data U_INTER str "interactive";
data U_GROUP str "group";
data U_ADDRM str "addressing_mode";
data U_LIDM str "lid";
data U_CONTACT str "contact";
data U_OUT str "out";
data U_CODE str "code";
data U_PNJID str "pn_jid";
data U_PHONENUM str "phone_number";
data U_VAL str "val";
data O_MJ_DP hex "7b226469726563745f70617468223a";
data O_MJ_MK hex "2c226d656469615f6b6579223a22";
data O_MJ_SH hex "222c2266696c655f736861323536223a22";
data O_MJ_ES hex "222c2266696c655f656e635f736861323536223a22";
data O_MJ_FL hex "222c2266696c655f6c656e677468223a";
data O_HDR1 hex "20485454502f312e310d0a486f73743a20";
data O_HDR2 hex "0d0a436f6e74656e742d547970653a206170706c69636174696f6e2f6f637465742d73747265616d0d0a436f6e74656e742d4c656e6774683a20";
data O_ORIGIN hex "0d0a4f726967696e3a2068747470733a2f2f7765622e77686174736170702e636f6d";
data O_HDR3 hex "0d0a436f6e6e656374696f6e3a20636c6f73650d0a0d0a";
data O_Q_AUTH hex "3f617574683d";
data O_Q_TOK hex "26746f6b656e3d";
data O_SPOOL str "/attachments-spool";
data O_REL_SP str "attachments-spool/";
data O_ENC_PFX str "/attachments-spool/.wa-enc-";
data O_ENC_TMP str ".tmp";
data O_LEG_V4 str "/rustsale-v4/attachments-spool/";
data O_LEG_RS str "/rsale/attachments-spool/";
data O_LEG_CV4 str "/com.rustsale.crm.v4/attachments-spool/";
data O_MMS hex "504f5354202f6d6d732f";

// libc (plain-HTTP IPv4 media upload + attachment file read)
ffi oc_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi oc_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi oc_close "libc.so.6" "close" (i) -> i32;
ffi oc_rpath "libc.so.6" "realpath" (nul, mut) -> i64;
ffi oc_fstat "libc.so.6" "fstat" (i, mut) -> i32;
ffi oc_sock "libc.so.6" "socket" (i, i, i) -> i32;
ffi oc_conn "libc.so.6" "connect" (i, ro, i) -> i32;
ffi oc_fcntl "libc.so.6" "fcntl" (i, i, i) -> i32;
ffi oc_send "libc.so.6" "send" (i, ro, i, i) -> i64;
ffi oc_recv "libc.so.6" "recv" (i, mut, i, i) -> i64;
ffi oc_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi oc_gai "libc.so.6" "getaddrinfo" (nul, nul, ro, mut) -> i32;
ffi oc_freeai "libc.so.6" "freeaddrinfo" (i) -> void;

// RS #727: OpenSSL 3 streaming EVP/HMAC primitives for 64 KiB outbound media encryption (no 102 MiB RAM buffers)
ffi ob_evp_sha256 "libcrypto.so.3" "EVP_sha256" () -> i64;
ffi ob_evp_md_new "libcrypto.so.3" "EVP_MD_CTX_new" () -> i64;
ffi ob_evp_md_free "libcrypto.so.3" "EVP_MD_CTX_free" (i) -> void;
ffi ob_evp_dgst_init "libcrypto.so.3" "EVP_DigestInit_ex" (i, i, i) -> i64;
ffi ob_evp_dgst_upd "libcrypto.so.3" "EVP_DigestUpdate" (i, ro, i) -> i64;
ffi ob_evp_dgst_fin "libcrypto.so.3" "EVP_DigestFinal_ex" (i, mut, mut) -> i64;
ffi ob_hmac_new "libcrypto.so.3" "HMAC_CTX_new" () -> i64;
ffi ob_hmac_free "libcrypto.so.3" "HMAC_CTX_free" (i) -> void;
ffi ob_hmac_init "libcrypto.so.3" "HMAC_Init_ex" (i, ro, i, i, i) -> i64;
ffi ob_hmac_upd "libcrypto.so.3" "HMAC_Update" (i, ro, i) -> i64;
ffi ob_hmac_fin "libcrypto.so.3" "HMAC_Final" (i, mut, mut) -> i64;
ffi ob_evp_ciph_new "libcrypto.so.3" "EVP_CIPHER_CTX_new" () -> i64;
ffi ob_evp_ciph_free "libcrypto.so.3" "EVP_CIPHER_CTX_free" (i) -> void;
ffi ob_evp_aes256cbc "libcrypto.so.3" "EVP_aes_256_cbc" () -> i64;
ffi ob_evp_enc_init "libcrypto.so.3" "EVP_EncryptInit_ex" (i, i, i, ro, ro) -> i64;
ffi ob_evp_enc_upd "libcrypto.so.3" "EVP_EncryptUpdate" (i, mut, mut, ro, i) -> i64;
ffi ob_evp_enc_fin "libcrypto.so.3" "EVP_EncryptFinal_ex" (i, mut, mut) -> i64;

// extra scratch slots (inside the OB_SOCK / OB_BODY pages)
const OB_RSTART = 0x007B0040;  // start of the JSON object of the upload response
const OB_RLEN   = 0x007B0048;
const OB_CAPL   = 0x007B0050;  // caption length (bytes at OB_CAP_B)
const OB_FNL    = 0x007B0058;  // file name length (bytes at OB_FN_B)
const OB_MIML   = 0x007B0060;  // mime length (bytes at OB_MIME_B)
// CDN target + connection state (inside the OB_SOCK page; +0x00..+0x60 slots/pollfd above)
const OB_UTLS   = 0x007B0070;  // 1 = https (TLS), 0 = plain http (loopback only)
const OB_UHL    = 0x007B0078;  // host length (bytes at OB_UHOST, NUL terminated)
const OB_UPORT  = 0x007B0080;
const OB_UFD    = 0x007B0088;  // socket fd or -1
const OB_UCTX   = 0x007B0090;  // tls ctx slot or -1
const OB_USESS  = 0x007B0098;  // tls session slot or -1
const OB_UVER   = 0x007B00A0;  // 1 = verify peer (fail-closed), 0 = loopback test mode
const OB_UCAL   = 0x007B00A8;  // CA path length (bytes at OB_UCA)
const OB_UAI    = 0x007B00B0;  // 48 B copy of struct addrinfo
const OB_UENV   = 0x007B00F0;  // 8 B env scratch
const OB_UHOST  = 0x007B0900;  // 256 B host (NUL terminated)
const OB_UPORTS = 0x007B0A00;  // 8 B port string (NUL terminated)
const OB_UHINT  = 0x007B0A10;  // 48 B addrinfo hints
const OB_UADDR  = 0x007B0B00;  // 128 B sockaddr of the candidate being dialed
const OB_UCA    = 0x007B0C00;  // 256 B CA file path
const OB_USSRF  = 0x007B00F8;  // 1 = destination host comes from the (untrusted) media_conn stanza: internal IPs are refused
const OB_HEAD   = 0x007B0100;  // http request head (<= 1792 B)
const OB_JO     = 0x007B0800;  // js_next out (40 B)
const OB_RPT    = 0x007B2000;  // 4 KiB realpath of the attachment
const OB_RPS    = 0x007B3000;  // 4 KiB realpath of <dataDir>/attachments-spool
const OB_STAT   = 0x007B4000;  // 160 B struct stat copy
const OB_CAP_B  = 0x007C0000;  // caption (<= 0x4000)
const OB_FN_B   = 0x007C4000;  // file name (<= 255)
const OB_MIME_B = 0x007C4400;  // mime (<= 200)

// ======================= small helpers =======================
func ob_i32(v) {
  let x = v & 0xFFFFFFFF;
  if (x >= 0x80000000) { return x - 0x100000000; }
  return x;
}

func ob_err(d, n) {
  if (n > 200) { n = 200; }
  ap_cd(OB_ERRB, d, n);
  st64le(OB_ERRSP, sp_mk(OB_ERRB, n));
  return 0;
}

// error class: 0 transient, 1 permanent, 2 invalid recipient, 3 ambiguous, 4 auth
func ob_fail(cls, d, n) {
  ob_err(d, n);
  return ob_finish(cls);
}

// ======================= RS #432: outbound reactions (kind 9, 1:1 chats) =======================
// Reactions are queued by conversationNetwork.setReaction in the RX ring (wa_layout.wl) after message_reactions was written, and sent
// through the same Signal/stanza machine as a text message (best effort: not durable across a worker restart).
func rx_alloc() {
  let i = 0;
  while (i < RX_SLOTS) {
    let s = RX_RING + i * RX_SLOT_SZ;
    if (ld64le(s) == 0) { zero(s, RX_SLOT_SZ); st64le(s, 3); return s; }
    i += 1;
  }
  return 0;
}

func rx_free(s) { zero(s, RX_SLOT_SZ); return 0; }

// the reaction in flight was acknowledged by the server
func rx_done() {
  let cur = ld64le(RX_CUR);
  if (cur != 0) { zero(cur, RX_SLOT_SZ); }
  st64le(RX_CUR, 0);
  st64le(OB_MKIND, 0);
  return 0;
}

// ob_finish for a reaction: transient errors retry up to 3 times (5 s, 10 s, 15 s), anything else drops it (message_reactions keeps it).
func rx_finish(cls) {
  let cur = ld64le(RX_CUR);
  if (cur != 0) {
    let at = ld64le(cur + 8);
    if (cls == 0 && at < 3) {
      st64le(cur + 8, at + 1);
      st64le(cur + 56, now_ms() + 5000 * (at + 1));
      st64le(cur, 1);
    } else { zero(cur, RX_SLOT_SZ); }
  }
  st64le(RX_CUR, 0);
  if (cls == 4) {
    wa_db_bridge::db_ob_auth_invalid(ld64le(OB_ACC), ld64le(OB_ERRSP));
    st64le(OB_HALT, 1);
  }
  wa_db_bridge::db_close();
  zero(OB_KEYS, 256);
  st64le(OB_ST, 0);
  st64le(OB_MKIND, 0);
  st64le(OB_NC, now_ms());
  return 0 - 1;
}

// Idle step: starts the oldest pending reaction (1 started, whatever the outcome / 0 none due)
func rx_start(now) {
  let i = 0;
  let best = 0;
  while (i < RX_SLOTS) {
    let s = RX_RING + i * RX_SLOT_SZ;
    if (ld64le(s) == 1 && ld64le(s + 56) <= now) {
      if (best == 0 || ld64le(s + 24) < ld64le(best + 24)) { best = s; }
    }
    i += 1;
  }
  if (best == 0) { return 0; }
  st64le(best, 2);
  st64le(RX_CUR, best);
  st64le(OB_THREAD, sp_mk(best + 128, ld64le(best + 32)));
  st64le(OB_TEXT, 0);
  st64le(OB_ERRSP, 0);
  st64le(OB_ACC, ld64le(SUP_ACC));
  st64le(OB_ATTEMPT, ld64le(best + 8));
  st64le(OB_MKIND, 9);
  st64le(OB_BOK, 0);
  st64le(OB_PBLEN, 0);
  st64le(OB_DPATH, 0);
  md_job_reset();
  ob_run(now);
  return 1;
}

// RS #572: Check if error span contains 429/FloodWait/403/blocked for WA Circuit Breaker
data OE_PAT_429 str "429";
data OE_PAT_FLW str "FloodWait";
data OE_PAT_403 str "403";
data OE_PAT_BLK str "blocked";

func ob_has_cd(es, soff, slen) {
  let o = sp_off(es);
  let n = sp_len(es);
  if (n < slen || slen <= 0) { return 0; }
  let i = 0;
  while (i + slen <= n) {
    let j = 0;
    let ok = 1;
    while (j < slen) {
      if (mem[o + i + j] != cd[soff + j]) { ok = 0; break; }
      j += 1;
    }
    if (ok == 1) { return 1; }
    i += 1;
  }
  return 0;
}

// Ends the current job (retry / failure), releases the machine. Always returns -1.
func ob_finish(cls) {
  if (ld64le(OB_MKIND) == 9) { return rx_finish(cls); }
  let es = ld64le(OB_ERRSP);
  let acc = ld64le(OB_ACC);
  let att = ld64le(OB_ATTEMPT);
  if (cls == 0) {
    if (ob_has_cd(es, OE_PAT_429.off, OE_PAT_429.len) == 1 || ob_has_cd(es, OE_PAT_FLW.off, OE_PAT_FLW.len) == 1) {
      wa_db_bridge::db_ob_fail(0, es, 0);
      wa_db_bridge::db_cb_trip(acc, 2, 1800);
    } else if (att < 3) { wa_db_bridge::db_ob_retry(es, 5 << att); }
    else {
      let p = ap_cd(OB_ERRB2, OE_MAXR.off, OE_MAXR.len);
      p = ap_mem(p, sp_off(es), sp_len(es));
      wa_db_bridge::db_ob_fail(0, sp_mk(OB_ERRB2, p - OB_ERRB2), 0);
    }
  } else if (cls == 1) {
    wa_db_bridge::db_ob_fail(0, es, 0);
    if (ob_has_cd(es, OE_PAT_403.off, OE_PAT_403.len) == 1 || ob_has_cd(es, OE_PAT_BLK.off, OE_PAT_BLK.len) == 1) {
      wa_db_bridge::db_cb_trip(acc, 3, 3600);
    }
  } else if (cls == 2) { wa_db_bridge::db_ob_fail(0, es, 1); }
  else if (cls == 3) { wa_db_bridge::db_ob_fail(1, es, 0); }
  else {
    wa_db_bridge::db_ob_fail(2, es, 0);
    wa_db_bridge::db_ob_auth_invalid(acc, es);
    wa_db_bridge::db_cb_trip(acc, 1, 3600);
    st64le(OB_HALT, 1);
  }
  wa_db_bridge::db_close();
  zero(OB_KEYS, 256);
  st64le(OB_ST, 0);
  st64le(OB_NC, now_ms());
  return 0 - 1;
}

// ======================= JSON =======================
// raw value span of a key of the object mem[o..o+n), or 0
func ob_jget(o, n, kd, kn) {
  let e = o + n;
  let p = js_ws(o, e);
  if (p >= e || mem[p] != 123) { return 0; }
  p = js_ws(p + 1, e);
  while (1) {
    let r = js_next(p, e, OB_JO);
    if (r <= 0) { return 0; }
    if (eq_cd(ld64le(OB_JO), ld64le(OB_JO + 8), kd, kn)) { return sp_mk(ld64le(OB_JO + 16), ld64le(OB_JO + 24)); }
    p = ld64le(OB_JO + 32);
  }
  return 0;
}

func ob_hex4(p) {
  let v = 0;
  let i = 0;
  while (i < 4) {
    let h = hexv(mem[p + i]);
    if (h < 0) { return 0 - 1; }
    v = (v << 4) | h;
    i += 1;
  }
  return v;
}

func ob_utf8(dst, cp) {
  if (cp < 0x80) { mem[dst] = cp; return 1; }
  if (cp < 0x800) { mem[dst] = 0xC0 | (cp >> 6); mem[dst + 1] = 0x80 | (cp & 63); return 2; }
  if (cp < 0x10000) {
    mem[dst] = 0xE0 | (cp >> 12); mem[dst + 1] = 0x80 | ((cp >> 6) & 63); mem[dst + 2] = 0x80 | (cp & 63);
    return 3;
  }
  mem[dst] = 0xF0 | (cp >> 18); mem[dst + 1] = 0x80 | ((cp >> 12) & 63);
  mem[dst + 2] = 0x80 | ((cp >> 6) & 63); mem[dst + 3] = 0x80 | (cp & 63);
  return 4;
}

// JSON string content (no quotes) mem[src..src+n) -> raw bytes at dst (cap). Returns the length or -1.
func ob_unesc(src, n, dst, cap) {
  let i = 0;
  let o = 0;
  while (i < n) {
    let c = mem[src + i];
    if (c != 92) {
      if (o >= cap) { return 0 - 1; }
      mem[dst + o] = c;
      o += 1;
      i += 1;
    } else {
      if (i + 1 >= n) { return 0 - 1; }
      let d = mem[src + i + 1];
      let v = 0 - 1;
      if (d == 110) { v = 10; }
      else if (d == 116) { v = 9; }
      else if (d == 114) { v = 13; }
      else if (d == 98) { v = 8; }
      else if (d == 102) { v = 12; }
      else if (d == 34 || d == 92 || d == 47) { v = d; }
      if (v >= 0) {
        if (o >= cap) { return 0 - 1; }
        mem[dst + o] = v;
        o += 1;
        i += 2;
      } else if (d == 117) {
        if (i + 6 > n) { return 0 - 1; }
        let cp = ob_hex4(src + i + 2);
        if (cp < 0) { return 0 - 1; }
        i += 6;
        if (cp >= 0xD800 && cp < 0xDC00) {
          if (i + 6 > n || mem[src + i] != 92 || mem[src + i + 1] != 117) { return 0 - 1; }
          let lo = ob_hex4(src + i + 2);
          if (lo < 0xDC00 || lo > 0xDFFF) { return 0 - 1; }
          cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
          i += 6;
        } else if (cp >= 0xDC00 && cp < 0xE000) { return 0 - 1; }
        if (o + 4 > cap) { return 0 - 1; }
        o += ob_utf8(dst + o, cp);
      } else { return 0 - 1; }
    }
  }
  return o;
}

// raw JSON string value span (with quotes) -> unescaped bytes at dst. Length or -1 (not a string / bad escape / too long).
func ob_jstr_unesc(vs, dst, cap) {
  let o = sp_off(vs);
  let n = sp_len(vs);
  if (n < 2 || mem[o] != 34 || mem[o + n - 1] != 34) { return 0 - 1; }
  return ob_unesc(o + 1, n - 2, dst, cap);
}

// unescaped copy of a JSON string value into the job arena (bump allocation); span or 0
func ob_arena_jstr(vs) {
  let sp = ld64le(OB_SP);
  let cap = OB_STR_END - sp;
  if (cap <= 0) { return 0; }
  let n = ob_jstr_unesc(vs, sp, cap);
  if (n < 0) { return 0; }
  st64le(OB_SP, sp + n);
  return sp_mk(sp, n);
}

// ======================= media kind / path / file =======================
func ob_span_is(s, d, n) {
  if (s == 0) { return 0; }
  return eq_mem_cd(sp_off(s), sp_len(s), d, n);
}

// 0 text, 1 image, 2 video, 3 audio, 4 document
func ob_mkind() {
  let ct = ld64le(OB_CTYPE);
  let at = ld64le(OB_ATYPE);
  let has = ld64le(OB_HASATT);
  let nm = ct;
  if (has != 0 && at != 0 && sp_len(at) > 0) { nm = at; }
  let k = 0;
  if (nm != 0 && sp_len(nm) > 0) {
    if (ob_span_is(nm, O_T_IMG.off, O_T_IMG.len)) { k = 1; }
    else if (ob_span_is(nm, O_T_VID.off, O_T_VID.len)) { k = 2; }
    else if (ob_span_is(nm, O_T_AUD.off, O_T_AUD.len)) { k = 3; }
    else if (ob_span_is(nm, O_T_TXT.off, O_T_TXT.len)) { k = 0; }
    else { k = 4; }
  }
  if (k == 0 && has != 0) { k = 4; }
  return k;
}

// content_json string value -> L_TMP1 (<= 3900 B). Length or -1.
func ob_pj(cj, d, n) {
  let v = ob_jget(sp_off(cj), sp_len(cj), d, n);
  if (v == 0) { return 0 - 1; }
  let l = ob_jstr_unesc(v, L_TMP1, 3900);
  if (l <= 0) { return 0 - 1; }
  return l;
}

// Local path of the attachment into L_TMP1 (nul terminated). Length, -1 absent, -2 remote URL (unsupported).
func ob_path() {
  let l = 0 - 1;
  let cj = ld64le(OB_CJSON);
  if (cj != 0 && sp_len(cj) > 1) {
    l = ob_pj(cj, O_J_LP.off, O_J_LP.len);
    if (l < 0) { l = ob_pj(cj, O_J_PATH.off, O_J_PATH.len); }
    if (l < 0) { l = ob_pj(cj, O_J_FURL.off, O_J_FURL.len); }
    if (l < 0) { l = ob_pj(cj, O_J_URL.off, O_J_URL.len); }
  }
  if (l < 0) {
    let ap = ld64le(OB_APATH);
    if (ap != 0 && sp_len(ap) > 0 && sp_len(ap) <= 3900) {
      l = sp_len(ap);
      cpy(L_TMP1, sp_off(ap), l);
    }
  }
  if (l < 0) { return 0 - 1; }
  if (l > 7 && eq_mem_cd(L_TMP1, 7, O_FILE_P.off, O_FILE_P.len)) {
    cpy(L_TMP1, L_TMP1 + 7, l - 7);
    l -= 7;
  }
  if ((l > 7 && eq_mem_cd(L_TMP1, 7, O_HTTP_P.off, O_HTTP_P.len)) || (l > 8 && eq_mem_cd(L_TMP1, 8, O_HTTPS_P.off, O_HTTPS_P.len))) { return 0 - 2; }
  mem[L_TMP1 + l] = 0;
  return l;
}

// realpath(mem[src..src+n)) -> mem[dst..). Resolved length, or -1. (glibc realpath writes <= 4096 B into aux.)
func ob_realpath(src, n, dst) {
  if (n <= 0 || n > 3900) { return 0 - 1; }
  mem[src + n] = 0;
  zaux(0, 4096);
  let rp = oc_rpath(@mem(src, n + 1), @aux(0, 4096));
  if (rp == 0) { zaux(0, 4096); return 0 - 1; }
  let k = 0;
  while (k < 4095 && aux[k] != 0) { k += 1; }
  if (k <= 0 || k >= 4095) { zaux(0, 4096); return 0 - 1; }
  aux2mem(dst, 0, k);
  mem[dst + k] = 0;
  zaux(0, 4096);
  return k;
}

func ob_plain_base_ok(o, n) {
  if (n <= 0 || n > 255) { return 0; }
  if (n == 1 && mem[o] == 46) { return 0; }
  if (n == 2 && mem[o] == 46 && mem[o + 1] == 46) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c == 0 || c == 47 || c == 92) { return 0; }
    i += 1;
  }
  return 1;
}

func ob_find_cd(o, n, d, dn) {
  if (dn <= 0 || n < dn) { return 0 - 1; }
  let i = 0;
  while (i + dn <= n) {
    let j = 0; let ok = 1;
    while (j < dn) { if (mem[o + i + j] != cd[d + j]) { ok = 0; break; } j += 1; }
    if (ok) { return i; }
    i += 1;
  }
  return 0 - 1;
}

// Rewrites L_TMP1 (len l) from a relative attachments-spool/<base> or legacy absolute spool path into <dataDir>/attachments-spool/<base>.
// Returns new length, or 0 if not a legacy/relative pattern, or -1 if invalid.
func ob_try_rebase_spool(l, only_rel) {
  let dd = ld64le(ST_DD_LEN);
  if (dd <= 0 || dd + 20 > 3800) { return 0 - 1; }
  let bo = 0 - 1; let bl = 0;
  if (only_rel) {
    if (l <= O_REL_SP.len || !eq_mem_cd(L_TMP1, O_REL_SP.len, O_REL_SP.off, O_REL_SP.len)) { return 0; }
    bo = O_REL_SP.len; bl = l - bo;
  } else {
    let pos = ob_find_cd(L_TMP1, l, O_LEG_V4.off, O_LEG_V4.len);
    if (pos >= 0) { bo = pos + O_LEG_V4.len; bl = l - bo; }
    if (bo < 0) {
      pos = ob_find_cd(L_TMP1, l, O_LEG_RS.off, O_LEG_RS.len);
      if (pos >= 0) { bo = pos + O_LEG_RS.len; bl = l - bo; }
    }
    if (bo < 0) {
      pos = ob_find_cd(L_TMP1, l, O_LEG_CV4.off, O_LEG_CV4.len);
      if (pos >= 0) { bo = pos + O_LEG_CV4.len; bl = l - bo; }
    }
    if (bo < 0) { return 0; }
  }
  if (!ob_plain_base_ok(L_TMP1 + bo, bl)) { return 0 - 1; }
  if (dd + 1 + O_REL_SP.len + bl > 3900) { return 0 - 1; }
  // Stage base into OB_RPT temporarily, then build <dataDir>/attachments-spool/<base> in L_TMP1
  cpy(OB_RPT, L_TMP1 + bo, bl);
  cpy(L_TMP1, L_DATA_DIR, dd);
  mem[L_TMP1 + dd] = 47;
  let q = ap_cd(L_TMP1 + dd + 1, O_REL_SP.off, O_REL_SP.len);
  cpy(q, OB_RPT, bl);
  let nl = (q - L_TMP1) + bl;
  mem[L_TMP1 + nl] = 0;
  return nl;
}

// Containment check of the attachment path in L_TMP1 (length l): accepts relative attachments-spool/<name>, current absolute
// <dataDir>/attachments-spool/<name>, or legacy /rustsale-v4|/rsale|/com.rustsale.crm.v4/attachments-spool/<name>.
// No NUL / ".." segment, and realpath strictly inside realpath(<dataDir>/attachments-spool). Resolved path -> OB_RPT; length or -1.
func ob_spool_check(l) {
  if (l <= 1 || l > 3900) { return 0 - 1; }
  let i = 0;
  while (i < l) {
    if (mem[L_TMP1 + i] == 0) { return 0 - 1; }
    if (mem[L_TMP1 + i] == 46 && mem[L_TMP1 + i + 1] == 46 && (i == 0 || mem[L_TMP1 + i - 1] == 47) && (i + 2 >= l || mem[L_TMP1 + i + 2] == 47)) { return 0 - 1; }
    i += 1;
  }
  if (mem[L_TMP1] != 47) {
    let rl = ob_try_rebase_spool(l, 1);
    if (rl <= 0) { return 0 - 1; }
    l = rl;
  }
  let dd = ld64le(ST_DD_LEN);
  if (dd <= 0 || dd + O_SPOOL.len > 3800) { return 0 - 1; }
  cpy(OB_RPT, L_DATA_DIR, dd);
  let q = ap_cd(OB_RPT + dd, O_SPOOL.off, O_SPOOL.len);
  let sl = ob_realpath(OB_RPT, q - OB_RPT, OB_RPS);
  if (sl <= 1) { return 0 - 1; }
  let tl = ob_realpath(L_TMP1, l, OB_RPT);
  let ok = 0;
  if (tl > sl + 1 && mem[OB_RPT + sl] == 47) {
    ok = 1;
    let j = 0;
    while (j < sl) {
      if (mem[OB_RPT + j] != mem[OB_RPS + j]) { ok = 0; break; }
      j += 1;
    }
  }
  if (ok) { return tl; }
  let rl2 = ob_try_rebase_spool(l, 0);
  if (rl2 <= 0) { return 0 - 1; }
  tl = ob_realpath(L_TMP1, rl2, OB_RPT);
  if (tl <= sl + 1 || mem[OB_RPT + sl] != 47) { return 0 - 1; }
  let j2 = 0;
  while (j2 < sl) {
    if (mem[OB_RPT + j2] != mem[OB_RPS + j2]) { return 0 - 1; }
    j2 += 1;
  }
  return tl;
}

// RS #727: per-kind outbound size limit (defense-in-depth): image/video/audio <= 16 MiB, document <= 100 MiB.
func ob_kind_cap(kind) {
  if (kind == 4) { return OB_CAP_DOC; }
  return OB_CAP_MEDIA;
}

func ob_tmp_unlink() {
  let ptl = ld64le(OB_SPTL);
  if (ptl > 0) {
    oc_unlink(@mem(OB_SPT, ptl + 1));
    st64le(OB_SPTL, 0);
  }
  return 0;
}

func ob_write_all_io(fd, n) {
  let done = 0;
  while (done < n) {
    let w = dl_write(fd, @io(done, n - done), n - done);
    if (w <= 0 || w > n - done) { return 0 - 1; }
    done += w;
  }
  return 0;
}

func ob_write_all_mem(fd, off, n) {
  let done = 0;
  while (done < n) {
    let w = dl_write(fd, @mem(off + done, n - done), n - done);
    if (w <= 0 || w > n - done) { return 0 - 1; }
    done += w;
  }
  return 0;
}

func ob_zero_io(n) {
  let i = 0;
  while (i < n) { io[i] = 0; i += 1; }
  return 0;
}

// Validates and opens the source attachment inside <dataDir>/attachments-spool (O_NOFOLLOW + fstat S_ISREG + per-kind size cap).
// Returns fd (>= 0), or -1 io, -2 too big, -3 empty, -4 remote url, -5 no path / rejected path.
func ob_open_src(kind) {
  let l = ob_path();
  if (l == 0 - 2) { return 0 - 4; }
  if (l < 0) { return 0 - 5; }
  let tl = ob_spool_check(l);
  if (tl < 0) { return 0 - 5; }
  // O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK (a FIFO cannot block the open)
  let fd = ob_i32(oc_open(@mem(OB_RPT, tl + 1), 0xA0800, 0));
  if (fd < 0) { return 0 - 1; }
  zaux(0, 160);
  if (ob_i32(oc_fstat(fd, @aux(0, 160))) != 0) { zaux(0, 160); oc_close(fd); return 0 - 1; }
  aux2mem(OB_STAT, 0, 160);
  zaux(0, 160);
  let mode = ld32le(OB_STAT + 24);
  if ((mode & 0xF000) != 0x8000) { oc_close(fd); return 0 - 5; }
  let sz = ld64le(OB_STAT + 48);
  let cap = ob_kind_cap(kind);
  if (sz > cap) { oc_close(fd); return 0 - 2; }
  if (sz <= 0) { oc_close(fd); return 0 - 3; }
  return fd;
}

// ======================= streaming media encryption (WhatsApp media v2, 64 KiB chunks) =======================
// Streams plaintext from sfd -> AES-256-CBC + SHA256(plain) + HMAC-SHA256(iv||ct)[0..10] + SHA256(enc||mac)
// into a 0600 temp file <dataDir>/attachments-spool/.wa-enc-<pid>-<seq>.tmp (O_CREAT|O_EXCL|O_NOFOLLOW).
// OB_KEYS: +0 media key | +32 iv | +48 cipher key | +80 mac key | +112 ref key | +144 sha256(plain) | +176 sha256(enc||mac) | +208 hmac
// Returns open temp fd (>= 0) on success (OB_SPT/OB_SPTL/OB_MBLEN/OB_MELEN set), or negative: -1 io, -2 too big, -3 empty, -6 crypto/tmp.
func ob_stream_encrypt(kind, sfd) {
  if (ensure_io(0x11000) < 0) { return 0 - 6; }
  let dd = ld64le(ST_DD_LEN);
  if (dd <= 0 || dd > 3800) { return 0 - 6; }
  if (wa_crypto::rand(OB_KEYS, 32, 0, 0) < 0) { return 0 - 6; }
  let il = 0;
  if (kind == 1) { il = O_HK_IMG.len; ap_cd(OB_INFO, O_HK_IMG.off, il); }
  else if (kind == 2) { il = O_HK_VID.len; ap_cd(OB_INFO, O_HK_VID.off, il); }
  else if (kind == 3) { il = O_HK_AUD.len; ap_cd(OB_INFO, O_HK_AUD.off, il); }
  else { il = O_HK_DOC.len; ap_cd(OB_INFO, O_HK_DOC.off, il); }
  if (wa_crypto::hkdf(sp_mk(OB_KEYS, 32), sp_mk(OB_KEYS, 0), sp_mk(OB_INFO, il), sp_mk(OB_KEYS + 32, 112)) < 0) {
    zero(OB_KEYS + 32, 112);
    return 0 - 6;
  }
  // Ensure <dataDir>/attachments-spool exists and build <dataDir>/attachments-spool/.wa-enc-<pid>-<seq>.tmp
  cpy(OB_SDIR, L_DATA_DIR, dd);
  let dp = ap_cd(OB_SDIR + dd, O_SPOOL.off, O_SPOOL.len);
  mem[dp] = 0;
  oc_mkdir(@mem(OB_SDIR, dp - OB_SDIR + 1), 448);
  let seq = ld64le(OB_SSEQ) + 1;
  st64le(OB_SSEQ, seq);
  let pid = ld64le(ST_PID);
  if (pid <= 0) { pid = 1; }
  cpy(OB_SPT, L_DATA_DIR, dd);
  let tp = ap_cd(OB_SPT + dd, O_ENC_PFX.off, O_ENC_PFX.len);
  tp = ap_i(tp, pid);
  mem[tp] = 45; tp += 1;
  tp = ap_i(tp, seq);
  tp = ap_cd(tp, O_ENC_TMP.off, O_ENC_TMP.len);
  mem[tp] = 0;
  let ptl = tp - OB_SPT;
  st64le(OB_SPTL, 0);
  // O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW (0xA00C2), mode 0600 (384)
  let tfd = ob_i32(oc_open(@mem(OB_SPT, ptl + 1), 0xA00C2, 384));
  if (tfd < 0) {
    zero(OB_KEYS + 32, 112);
    return 0 - 6;
  }
  st64le(OB_SPTL, ptl);

  let sha_md = ob_evp_sha256();
  let ciph = ob_evp_aes256cbc();
  let sha_p = ob_evp_md_new();
  let sha_e = ob_evp_md_new();
  let hctx = ob_hmac_new();
  let cctx = ob_evp_ciph_new();
  let err = 0;
  if (sha_md == 0 || ciph == 0 || sha_p == 0 || sha_e == 0 || hctx == 0 || cctx == 0) { err = 0 - 6; }
  if (err == 0 && ob_i32(ob_evp_dgst_init(sha_p, sha_md, 0)) != 1) { err = 0 - 6; }
  if (err == 0 && ob_i32(ob_evp_dgst_init(sha_e, sha_md, 0)) != 1) { err = 0 - 6; }
  if (err == 0 && ob_i32(ob_hmac_init(hctx, @mem(OB_KEYS + 80, 32), 32, sha_md, 0)) != 1) { err = 0 - 6; }
  if (err == 0 && ob_i32(ob_hmac_upd(hctx, @mem(OB_KEYS + 32, 16), 16)) != 1) { err = 0 - 6; }
  if (err == 0 && ob_i32(ob_evp_enc_init(cctx, ciph, 0, @mem(OB_KEYS + 48, 32), @mem(OB_KEYS + 32, 16))) != 1) { err = 0 - 6; }

  let cap = ob_kind_cap(kind);
  let tot_plain = 0;
  let tot_enc = 0;
  while (err == 0) {
    let r = oc_read(sfd, @mem(OB_SBUF_I, OB_SCHUNK), OB_SCHUNK);
    if (r < 0) { err = 0 - 1; break; }
    if (r == 0) { break; }
    tot_plain += r;
    if (tot_plain > cap) { err = 0 - 2; break; }
    if (ob_i32(ob_evp_dgst_upd(sha_p, @mem(OB_SBUF_I, r), r)) != 1) { err = 0 - 6; break; }
    zaux(0, 16);
    if (ob_i32(ob_evp_enc_upd(cctx, @io(0, 65568), @aux(0, 4), @mem(OB_SBUF_I, r), r)) != 1) { err = 0 - 6; break; }
    let olen = aux[0] | (aux[1] << 8) | (aux[2] << 16) | (aux[3] << 24);
    if (olen < 0 || olen > 65568) { err = 0 - 6; break; }
    if (olen > 0) {
      if (ob_i32(ob_hmac_upd(hctx, @io(0, olen), olen)) != 1) { err = 0 - 6; break; }
      if (ob_i32(ob_evp_dgst_upd(sha_e, @io(0, olen), olen)) != 1) { err = 0 - 6; break; }
      if (ob_write_all_io(tfd, olen) < 0) { err = 0 - 1; break; }
      tot_enc += olen;
    }
  }
  if (err == 0 && tot_plain == 0) { err = 0 - 3; }
  if (err == 0) {
    zaux(0, 16);
    if (ob_i32(ob_evp_enc_fin(cctx, @io(0, 64), @aux(0, 4))) != 1) { err = 0 - 6; }
    else {
      let flen = aux[0] | (aux[1] << 8) | (aux[2] << 16) | (aux[3] << 24);
      if (flen < 0 || flen > 64) { err = 0 - 6; }
      else if (flen > 0) {
        if (ob_i32(ob_hmac_upd(hctx, @io(0, flen), flen)) != 1) { err = 0 - 6; }
        else if (ob_i32(ob_evp_dgst_upd(sha_e, @io(0, flen), flen)) != 1) { err = 0 - 6; }
        else if (ob_write_all_io(tfd, flen) < 0) { err = 0 - 1; }
        else { tot_enc += flen; }
      }
    }
  }
  if (err == 0) {
    zaux(0, 16);
    if (ob_i32(ob_hmac_fin(hctx, @mem(OB_KEYS + 208, 32), @aux(0, 4))) != 1) { err = 0 - 6; }
    else if (ob_i32(ob_evp_dgst_upd(sha_e, @mem(OB_KEYS + 208, 10), 10)) != 1) { err = 0 - 6; }
    else if (ob_write_all_mem(tfd, OB_KEYS + 208, 10) < 0) { err = 0 - 1; }
    else { tot_enc += 10; }
  }
  if (err == 0) {
    zaux(0, 16);
    if (ob_i32(ob_evp_dgst_fin(sha_p, @mem(OB_KEYS + 144, 32), @aux(0, 4))) != 1) { err = 0 - 6; }
  }
  if (err == 0) {
    zaux(0, 16);
    if (ob_i32(ob_evp_dgst_fin(sha_e, @mem(OB_KEYS + 176, 32), @aux(0, 4))) != 1) { err = 0 - 6; }
  }

  // Always release OpenSSL contexts and scrub derived key material + streaming buffers.
  if (cctx != 0) { ob_evp_ciph_free(cctx); }
  if (hctx != 0) { ob_hmac_free(hctx); }
  if (sha_p != 0) { ob_evp_md_free(sha_p); }
  if (sha_e != 0) { ob_evp_md_free(sha_e); }
  zaux(0, 16);
  zero(OB_KEYS + 32, 112);
  zero(OB_KEYS + 208, 32);
  zero(OB_SBUF_I, OB_SCHUNK);
  ob_zero_io(65568);
  if (err != 0) {
    oc_close(tfd);
    ob_tmp_unlink();
    return err;
  }
  st64le(OB_MBLEN, tot_plain);
  st64le(OB_MELEN, tot_enc);
  return tfd;
}

// ======================= CDN upload over HTTP/1.1 (TLS via tls.rul, DNS via getaddrinfo) =======================
// target: env RUSTSALE_WA_CDN_BASE_URL else the media_conn host. Forms: https://host[:port] (default 443), http://host[:port]
// (loopback only), or scheme-less host[:port] (loopback -> http, anything else -> https).
// Fills OB_UTLS/OB_UHL/OB_UPORT/OB_UVER/OB_UCAL + OB_UHOST/OB_UCA. 0 or -1 (unsupported / unsafe).
// Host bytes are limited to [A-Za-z0-9._-] so CR/LF/control bytes, '@', '\\', '?', '#', spaces can never reach the request head.
func ob_cdn_target() { return ob_cdn_target2(OB_MCHOST, ld64le(OB_MCHL)); }
// same, with the fallback base (fo, fn) used when the env override is unset (RS #424: history download falls back to mmg.whatsapp.net)
func ob_cdn_target2(fo, fn) { return ob_cdn_target3(fo, fn, O_ENV_CDN.off, O_ENV_CDN.len); }
// RS #481: same with the name of the env override (the client revision page has its own, so a media CDN override never redirects it)
func ob_cdn_target3(fo, fn, eo, el) {
  let n = env_get(eo, el, OB_CDNB, 120);
  let src = OB_CDNB;
  st64le(OB_USSRF, 0);
  if (n <= 0) { src = fo; n = fn; st64le(OB_USSRF, 1); }
  let sch = 2;
  if (n > 7 && eq_mem_cd(src, 7, O_HTTP_P.off, O_HTTP_P.len)) { src += 7; n -= 7; sch = 0; }
  else if (n > 8 && eq_mem_cd(src, 8, O_HTTPS_P.off, O_HTTPS_P.len)) { src += 8; n -= 8; sch = 1; }
  let i = 0;
  while (i < n && mem[src + i] != 47) { i += 1; }
  n = i;
  if (n <= 0 || n > 260) { return 0 - 1; }
  let hl = n;
  i = 0;
  while (i < n) {
    let c = mem[src + i];
    if (c == 58) { hl = i; break; }
    let ok = 0;
    if ((c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c == 46 || c == 45 || c == 95) { ok = 1; }
    if (ok == 0) { return 0 - 1; }
    i += 1;
  }
  if (hl <= 0 || hl > 253) { return 0 - 1; }
  if (mem[src] == 46 || mem[src] == 45) { return 0 - 1; }
  cpy(OB_UHOST, src, hl);
  mem[OB_UHOST + hl] = 0;
  st64le(OB_UHL, hl);
  let lb = is_loopback(OB_UHOST, hl);
  if (sch == 2) { sch = 1; if (lb) { sch = 0; } }
  if (sch == 0 && lb == 0) { return 0 - 1; }
  st64le(OB_UTLS, sch);
  let port = 80;
  if (sch == 1) { port = 443; }
  if (hl < n) {
    let p = hl + 1;
    port = 0;
    let dg = 0;
    while (p < n) {
      let c = mem[src + p];
      if (c < 48 || c > 57) { return 0 - 1; }
      port = port * 10 + (c - 48);
      dg += 1;
      if (port > 65535) { return 0 - 1; }
      p += 1;
    }
    if (dg == 0 || port == 0) { return 0 - 1; }
  }
  st64le(OB_UPORT, port);
  let ver = 1;
  let cal = 0;
  if (sch == 1) {
    let ei = env_get(ENV_INSEC.off, ENV_INSEC.len, OB_UENV, 4);
    if (ei == 1 && mem[OB_UENV] == 49 && lb) { ver = 0; }
    cal = env_get(ENV_CA2.off, ENV_CA2.len, OB_UCA, 250);
    if (cal <= 0) { cal = env_get(ENV_CA.off, ENV_CA.len, OB_UCA, 250); }
    if (cal < 0) { cal = 0; }
    mem[OB_UCA + cal] = 0;
  }
  st64le(OB_UVER, ver);
  st64le(OB_UCAL, cal);
  return 0;
}

// base64url (no padding) of sha256(enc||mac) into OB_NUMB. Length (43).
func ob_tokb64() {
  let e = b64e(OB_KEYS + 176, 32, OB_NUMB);
  let n = e - OB_NUMB;
  let i = 0;
  while (i < n) {
    let c = mem[OB_NUMB + i];
    if (c == 43) { mem[OB_NUMB + i] = 45; }
    else if (c == 47) { mem[OB_NUMB + i] = 95; }
    i += 1;
  }
  while (n > 0 && mem[OB_NUMB + n - 1] == 61) { n -= 1; }
  return n;
}

// polls one fd. Returns revents (bit0 IN, bit2 OUT, bit3 ERR, bit4 HUP), 0 on timeout, -1 on error.
func ob_wait(fd, ev, ms) {
  st32le(OB_SOCK + 32, fd);
  mem[OB_SOCK + 36] = ev & 255;
  mem[OB_SOCK + 37] = 0;
  mem[OB_SOCK + 38] = 0;
  mem[OB_SOCK + 39] = 0;
  let r = ob_i32(oc_poll(@mem(OB_SOCK + 32, 8), 1, ms));
  if (r < 0) { return 0 - 1; }
  if (r == 0) { return 0; }
  return mem[OB_SOCK + 38] | (mem[OB_SOCK + 39] << 8);
}

func ob_send_all(fd, off, n) {
  let done = 0;
  let dl = now_ms() + 30000;
  while (done < n) {
    let w = oc_send(fd, @mem(off + done, n - done), n - done, 0x4000);
    if (w > 0) { done += w; }
    else {
      if (now_ms() > dl) { return 0 - 1; }
      let r = ob_wait(fd, 4, 1000);
      if (r < 0 || (r & 24) != 0) { return 0 - 1; }
    }
  }
  return 0;
}

// 1 when the response holds a complete JSON object after the headers (position saved in OB_RSTART/OB_RLEN)
func ob_resp_done(rn) {
  let i = 0;
  while (i + 3 < rn) {
    if (mem[OB_HTTP + i] == 13 && mem[OB_HTTP + i + 1] == 10 && mem[OB_HTTP + i + 2] == 13 && mem[OB_HTTP + i + 3] == 10) {
      let j = i + 4;
      while (j < rn && mem[OB_HTTP + j] != 123) { j += 1; }
      if (j >= rn) { return 0; }
      let e = js_skip(OB_HTTP + j, OB_HTTP + rn);
      if (e < 0) { return 0; }
      st64le(OB_RSTART, OB_HTTP + j);
      st64le(OB_RLEN, e - (OB_HTTP + j));
      return 1;
    }
    i += 1;
  }
  return 0;
}

// ======================= CDN connection (DNS + TCP + TLS) =======================
// Every open path ends in ob_net_close(): TLS session, TLS ctx and socket are released on success and on every error.
func ob_net_reset() {
  st64le(OB_UFD, 0 - 1);
  st64le(OB_UCTX, 0 - 1);
  st64le(OB_USESS, 0 - 1);
  return 0;
}

func ob_net_close() {
  let sess = ld64le(OB_USESS);
  let ctx = ld64le(OB_UCTX);
  let fd = ld64le(OB_UFD);
  if (sess >= 0) {
    tls::shutdown(sess);
    tls::session_free(sess);
  }
  if (ctx >= 0) { tls::ctx_free(ctx); }
  if (fd >= 0) { oc_close(fd); }
  ob_net_reset();
  return 0;
}

// non-blocking connect of the sockaddr in OB_UADDR (alen bytes) until deadline dl. fd or -1.
func ob_dial(fam, alen, dl) {
  let fd = ob_i32(oc_sock(fam, 0x80801, 0));
  if (fd < 0) { return 0 - 1; }
  let r = ob_i32(oc_conn(fd, @mem(OB_UADDR, alen), alen));
  if (r < 0) {
    let rem = dl - now_ms();
    if (rem <= 0) { oc_close(fd); return 0 - 1; }
    let w = ob_wait(fd, 4, rem);
    if (w <= 0 || (w & 56) != 0) { oc_close(fd); return 0 - 1; }
  }
  return fd;
}

// SSRF guard: 1 when the candidate address in OB_UADDR (family fam) is loopback / private / link-local / unspecified / CGNAT / multicast.
func ob_ip_internal(fam) {
  let a = 0 - 1; let b = 0;
  if (fam == 2) { a = mem[OB_UADDR + 4]; b = mem[OB_UADDR + 5]; }
  else if (fam == 10) {
    let z = 1; let k = 0;
    while (k < 10) { if (mem[OB_UADDR + 8 + k] != 0) { z = 0; } k += 1; }
    if (z == 1 && mem[OB_UADDR + 18] == 255 && mem[OB_UADDR + 19] == 255) { a = mem[OB_UADDR + 20]; b = mem[OB_UADDR + 21]; }
    else {
      let h = mem[OB_UADDR + 8]; let h1 = mem[OB_UADDR + 9];
      if (h == 255) { return 1; }
      if (h == 254 && (h1 & 192) >= 128) { return 1; }
      if ((h & 254) == 252) { return 1; }
      let allz = 1; k = 0;
      while (k < 15) { if (mem[OB_UADDR + 8 + k] != 0) { allz = 0; } k += 1; }
      if (allz == 1 && mem[OB_UADDR + 23] <= 1) { return 1; }
      return 0;
    }
  } else { return 1; }
  if (a == 0 || a == 10 || a == 127 || a >= 224) { return 1; }
  if (a == 169 && b == 254) { return 1; }
  if (a == 172 && b >= 16 && b <= 31) { return 1; }
  if (a == 192 && b == 168) { return 1; }
  if (a == 100 && b >= 64 && b <= 127) { return 1; }
  return 0;
}

// resolves OB_UHOST:OB_UPORT (getaddrinfo, numeric or DNS) and connects to the first reachable candidate. fd or -1.
func ob_net_open(dl) {
  let hl = ld64le(OB_UHL);
  if (pxy::has_env_proxy() == 1) {
    pxy::init();
    if (hl <= 0 || hl > 512) { return 0 - 1; }
    let pi = 0;
    while (pi < hl) { pxy_buf[pi] = mem[OB_UHOST + pi]; pi += 1; }
    if (pxy::set_target(0, hl, ld64le(OB_UPORT)) < 0) { return 0 - 1; }
    let pfd = pxy::dial_env(ld64le(OB_USSRF) == 0 ? 1 : 0);
    if (pfd < 0) { return 0 - 1; }
    let pfl = ob_i32(oc_fcntl(pfd, 3, 0));
    if (pfl >= 0) { oc_fcntl(pfd, 4, pfl | 2048); }
    return pfd;
  }
  let pe = ap_i(OB_UPORTS, ld64le(OB_UPORT));
  mem[pe] = 0;
  zero(OB_UHINT, 48);
  st32le(OB_UHINT + 8, 1);
  st32le(OB_UHINT + 12, 6);
  zaux(0, 64);
  let rc = ob_i32(oc_gai(@mem(OB_UHOST, hl + 1), @mem(OB_UPORTS, pe - OB_UPORTS + 1), @mem(OB_UHINT, 48), @aux(0, 8)));
  aux2mem(OB_UAI, 0, 8);
  zaux(0, 64);
  let ai = ld64le(OB_UAI);
  if (rc != 0 || ai == 0) { return 0 - 1; }
  let cur = ai;
  let fd = 0 - 1;
  let tries = 0;
  while (cur != 0 && tries < 8 && fd < 0) {
    c_memcpy(@aux(0, 48), cur, 48);
    aux2mem(OB_UAI, 0, 48);
    zaux(0, 64);
    let fam = ld32le(OB_UAI + 4);
    let alen = ld32le(OB_UAI + 16);
    let ap = ld64le(OB_UAI + 24);
    let nx = ld64le(OB_UAI + 40);
    if ((fam == 2 || fam == 10) && alen > 0 && alen <= 128 && ap != 0) {
      c_memcpy(@aux(0, alen), ap, alen);
      aux2mem(OB_UADDR, 0, alen);
      zaux(0, 128);
      if (ld64le(OB_USSRF) == 0 || ob_ip_internal(fam) == 0) { fd = ob_dial(fam, alen, dl); }
    }
    cur = nx;
    tries += 1;
  }
  oc_freeai(ai);
  return fd;
}

// writes the pending TLS ciphertext of sess to fd. 0 or -1.
func ob_tls_drain(fd, sess, dl) {
  while (1) {
    let n = tls::drain_ciphertext(sess, 0, 65536);
    if (n < 0) { return 0 - 1; }
    if (n == 0) { return 0; }
    let sent = 0;
    while (sent < n) {
      let rem = n - sent;
      let w = oc_send(fd, @tls_cipher(sent, rem), rem, 0x4000);
      if (w > 0) { sent += w; }
      else {
        if (now_ms() > dl) { return 0 - 1; }
        let r = ob_wait(fd, 4, 1000);
        if (r < 0 || (r & 56) != 0) { return 0 - 1; }
      }
    }
  }
  return 0;
}

// reads once from the socket and feeds the TLS read BIO. bytes fed (>0), 0 would block, -1 EOF/error.
func ob_tls_pump(fd, sess) {
  let n = oc_recv(fd, @tls_cipher(0, 65536), 65536, 0);
  if (n > 0) {
    if (tls::feed_ciphertext(sess, 0, n) < 0) { return 0 - 1; }
    return n;
  }
  if (n == 0) { return 0 - 1; }
  return 0;
}

// waits up to ms for socket input and feeds it to TLS. 0 ok (or timeout), -1 closed/error.
func ob_tls_wait_in(fd, sess, ms) {
  let w = ob_wait(fd, 1, ms);
  if (w < 0) { return 0 - 1; }
  if ((w & 1) != 0) {
    if (ob_tls_pump(fd, sess) < 0) { return 0 - 1; }
    return 0;
  }
  if ((w & 56) != 0) { return 0 - 1; }
  return 0;
}

// TLS client handshake on fd (SNI + hostname verification + optional CA). 0 or -1; caller always runs ob_net_close().
func ob_tls_open(fd, dl) {
  let ctx = tls::ctx_client_new(ld64le(OB_UVER));
  if (ctx < 0) { return 0 - 1; }
  st64le(OB_UCTX, ctx);
  let cal = ld64le(OB_UCAL);
  if (cal > 0) {
    let i = 0;
    while (i < cal) { tls_str[i] = mem[OB_UCA + i]; i += 1; }
    if (tls::ctx_load_ca_file(ctx, 0, cal) < 0) { return 0 - 1; }
  }
  let hl = ld64le(OB_UHL);
  let j = 0;
  while (j < hl) { tls_str[j] = mem[OB_UHOST + j]; j += 1; }
  let sess = tls::session_new(ctx, 0, 0, hl);
  if (sess < 0) { return 0 - 1; }
  st64le(OB_USESS, sess);
  while (1) {
    let hs = tls::handshake_step(sess);
    if (ob_tls_drain(fd, sess, dl) < 0) { return 0 - 1; }
    if (hs == 1) { return 0; }
    if (hs < 0) { return 0 - 1; }
    if (now_ms() > dl) { return 0 - 1; }
    if (ob_tls_wait_in(fd, sess, 1000) < 0) { return 0 - 1; }
  }
  return 0 - 1;
}

// sends mem[off..off+n) over the open connection (TLS records of <= 16 KiB, or plain). 0 or -1.
func ob_io_send(fd, off, n) {
  if (ld64le(OB_UTLS) == 0) { return ob_send_all(fd, off, n); }
  let sess = ld64le(OB_USESS);
  let dl = now_ms() + 30000;
  let sent = 0;
  while (sent < n) {
    let chunk = n - sent;
    if (chunk > 16384) { chunk = 16384; }
    let i = 0;
    while (i < chunk) { tls_plain[i] = mem[off + sent + i]; i += 1; }
    let w = tls::write_plain(sess, 0, chunk);
    if (w < 0) { return 0 - 1; }
    if (ob_tls_drain(fd, sess, dl) < 0) { return 0 - 1; }
    if (w > 0) { sent += w; }
    else {
      if (now_ms() > dl) { return 0 - 1; }
      if (ob_tls_wait_in(fd, sess, 100) < 0) { return 0 - 1; }
    }
  }
  return 0;
}

// reads the HTTP response into OB_HTTP until a complete JSON object follows the headers. rn (bytes) or -1.
func ob_io_recv(fd) {
  let rn = 0;
  let dl = now_ms() + 30000;
  let tl = ld64le(OB_UTLS);
  let sess = ld64le(OB_USESS);
  let done = 0;
  while (done == 0) {
    if (now_ms() > dl) { break; }
    let room = OB_HTTP_CAP - rn;
    if (room <= 0) { break; }
    if (tl == 0) {
      let n = oc_recv(fd, @mem(OB_HTTP + rn, room), room, 0);
      if (n > 0) {
        rn += n;
        if (ob_resp_done(rn) != 0) { done = 1; }
      } else if (n == 0) { break; }
      else {
        let w = ob_wait(fd, 1, 1000);
        if (w < 0 || (w & 8) != 0) { break; }
      }
    } else {
      let want = room;
      if (want > 16384) { want = 16384; }
      let n = tls::read_plain(sess, 0, want);
      if (n > 0) {
        let k = 0;
        while (k < n) { mem[OB_HTTP + rn + k] = tls_plain[k]; k += 1; }
        rn += n;
        ob_tls_drain(fd, sess, dl);
        if (ob_resp_done(rn) != 0) { done = 1; }
      } else if (n == 0) {
        if (ob_tls_wait_in(fd, sess, 1000) < 0) { break; }
      } else { break; }
    }
  }
  if (rn < 12) { return 0 - 1; }
  if (mem[OB_HTTP + 9] != 50) { return 0 - 1; }
  if (ob_resp_done(rn) == 0) { return 0 - 1; }
  return rn;
}

// POST head (OB_HEAD, hl bytes) + body streamed in 64 KiB chunks from tfd (bl bytes). 0 on 2xx JSON response, else -1.
func ob_http_post(hl, tfd, bl) {
  if (dl_lseek(tfd, 0, 0) != 0) { return 0 - 1; }
  ob_net_reset();
  let fd = ob_net_open(now_ms() + 15000);
  if (fd < 0) { return 0 - 1; }
  st64le(OB_UFD, fd);
  if (ld64le(OB_UTLS) == 1) {
    if (ob_tls_open(fd, now_ms() + 20000) < 0) { ob_net_close(); return 0 - 1; }
  }
  if (ob_io_send(fd, OB_HEAD, hl) < 0) { ob_net_close(); return 0 - 1; }
  let rem = bl;
  while (rem > 0) {
    let want = rem > OB_SCHUNK ? OB_SCHUNK : rem;
    let got = 0;
    while (got < want) {
      let nr = oc_read(tfd, @mem(OB_SBUF_I + got, want - got), want - got);
      if (nr <= 0) { break; }
      got += nr;
    }
    if (got != want) { zero(OB_SBUF_I, OB_SCHUNK); ob_net_close(); return 0 - 1; }
    if (ob_io_send(fd, OB_SBUF_I, got) < 0) { zero(OB_SBUF_I, OB_SCHUNK); ob_net_close(); return 0 - 1; }
    rem -= got;
  }
  zero(OB_SBUF_I, OB_SCHUNK);
  let rn = ob_io_recv(fd);
  ob_net_close();
  if (rn < 0) { return 0 - 1; }
  return 0;
}

// Host header value: host[:port] (port only when not the scheme default). Returns the new end.
func ob_ap_host(p) {
  p = ap_mem(p, OB_UHOST, ld64le(OB_UHL));
  let port = ld64le(OB_UPORT);
  let dp = 80;
  if (ld64le(OB_UTLS) == 1) { dp = 443; }
  if (port != dp) {
    mem[p] = 58;
    p = ap_i(p + 1, port);
  }
  return p;
}

// Uploads encrypted temp file tfd (enc||mac, OB_MELEN bytes). 0 ok (OB_MURL / OB_DPATH set), -1 transient, -2 unsupported CDN endpoint, -3 bad response.
func ob_upload(kind, tfd) {
  if (ob_cdn_target() < 0) { return 0 - 2; }
  // auth comes from the server's media_conn stanza: only URL-safe token bytes may reach the request line
  let ml = ld64le(OB_MCAL);
  if (ml <= 0 || ml > 255) { return 0 - 2; }
  let ai = 0;
  while (ai < ml) {
    let c = mem[OB_MCAUTH + ai];
    let aok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 46 || c == 95 || c == 126 || c == 43 || c == 47 || c == 61 || c == 45;
    if (!aok) { return 0 - 2; }
    ai += 1;
  }
  let tn = ob_tokb64();
  let p = ap_cd(OB_HEAD, O_MMS.off, O_MMS.len);
  if (kind == 1) { p = ap_cd(p, O_T_IMG.off, O_T_IMG.len); }
  else if (kind == 2) { p = ap_cd(p, O_T_VID.off, O_T_VID.len); }
  else if (kind == 3) { p = ap_cd(p, O_T_AUD.off, O_T_AUD.len); }
  else { p = ap_cd(p, O_T_DOC.off, O_T_DOC.len); }
  mem[p] = 47;
  p += 1;
  p = ap_mem(p, OB_NUMB, tn);
  p = ap_cd(p, O_Q_AUTH.off, O_Q_AUTH.len);
  p = ap_mem(p, OB_MCAUTH, ld64le(OB_MCAL));
  p = ap_cd(p, O_Q_TOK.off, O_Q_TOK.len);
  p = ap_mem(p, OB_NUMB, tn);
  p = ap_cd(p, O_HDR1.off, O_HDR1.len);
  p = ob_ap_host(p);
  p = ap_cd(p, O_HDR2.off, O_HDR2.len);
  p = ap_i(p, ld64le(OB_MELEN));
  p = ap_cd(p, O_ORIGIN.off, O_ORIGIN.len);
  p = ap_cd(p, O_HDR3.off, O_HDR3.len);
  if (ob_http_post(p - OB_HEAD, tfd, ld64le(OB_MELEN)) < 0) { return 0 - 1; }
  let os = ld64le(OB_RSTART);
  let ol = ld64le(OB_RLEN);
  let d = ob_jget(os, ol, O_J_DP.off, O_J_DP.len);
  if (d == 0) { return 0 - 3; }
  let ds = ob_arena_jstr(d);
  if (ds == 0 || sp_len(ds) == 0 || sp_len(ds) > 2000) { return 0 - 3; }
  st64le(OB_DPATH, ds);
  let u = ob_jget(os, ol, O_J_URL.off, O_J_URL.len);
  let us = 0;
  if (u != 0) { us = ob_arena_jstr(u); }
  if (us == 0 || sp_len(us) == 0) {
    let sp = ld64le(OB_SP);
    let need = O_MMG.len + sp_len(ds);
    if (sp + need > OB_STR_END) { return 0 - 3; }
    let q = ap_cd(sp, O_MMG.off, O_MMG.len);
    q = ap_mem(q, sp_off(ds), sp_len(ds));
    st64le(OB_SP, q);
    us = sp_mk(sp, q - sp);
  }
  st64le(OB_MURL, us);
  return 0;
}

// metadata json of the attachment (OB_MMETA)
func ob_meta() {
  let dp = ld64le(OB_DPATH);
  let p = ap_cd(OB_JSON, O_MJ_DP.off, O_MJ_DP.len);
  p = ap_jstr(p, sp_off(dp), sp_len(dp));
  p = ap_cd(p, O_MJ_MK.off, O_MJ_MK.len);
  p = b64e(OB_KEYS, 32, p);
  p = ap_cd(p, O_MJ_SH.off, O_MJ_SH.len);
  p = b64e(OB_KEYS + 144, 32, p);
  p = ap_cd(p, O_MJ_ES.off, O_MJ_ES.len);
  p = b64e(OB_KEYS + 176, 32, p);
  p = ap_cd(p, O_MJ_FL.off, O_MJ_FL.len);
  p = ap_i(p, ld64le(OB_MBLEN));
  mem[p] = 125;
  p += 1;
  st64le(OB_MMETA, sp_mk(OB_JSON, p - OB_JSON));
  return 0;
}

// ======================= IQs =======================
func ob_newid(d, n) {
  let p = ap_cd(OB_IQID, d, n);
  st64le(OB_IQ, ld64le(OB_IQ) + 1);
  p = ap_i(p, ld64le(OB_IQ));
  st64le(OB_IQL, p - OB_IQID);
  return 0;
}

// <iq id type="set" xmlns="w:m" to="s.whatsapp.net"><media_conn/></iq>. 0 waiting / -1 finished.
func ob_send_mc(now) {
  ob_newid(O_MC_ID.off, O_MC_ID.len);
  let p = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), sp_mk(OB_IQID, ld64le(OB_IQL)));
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_SET.off, T_SET.len));
  p = tp_a_cc(p, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(O_XMLNS_MC.off, O_XMLNS_MC.len));
  p = tp_a_cc(p, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  p = tp_body_cnt(p, 1);
  p = tp_node(p, O_MEDIA_CONN.off, O_MEDIA_CONN.len, 0);
  if (wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB)) < 0) { return ob_fail(0, OE_MCF.off, OE_MCF.len); }
  st64le(OB_ST, 1);
  st64le(OB_DL, now + 20000);
  return 0;
}

func ob_leaf(par, kd, kn, wl) {
  let c = tp_child(par, kd, kn);
  if (c < 0) { return 0 - 1; }
  let s = tp_content(c);
  if (s < 0 || sp_len(s) != wl) { return 0 - 1; }
  return s;
}

// <media_conn auth ttl><host hostname/></media_conn> under the iq n. 0 / -1
func ob_parse_mc(n) {
  let mc = tp_child(n, O_MEDIA_CONN.off, O_MEDIA_CONN.len);
  if (mc < 0) { return 0 - 1; }
  let au = tp_attr(mc, O_AUTH.off, O_AUTH.len);
  if (au < 0 || sp_len(au) == 0 || sp_len(au) > 255) { return 0 - 1; }
  let h = tp_child(mc, O_HOST.off, O_HOST.len);
  if (h < 0) { return 0 - 1; }
  let hn = tp_attr(h, O_HOSTNAME.off, O_HOSTNAME.len);
  if (hn < 0 || sp_len(hn) == 0 || sp_len(hn) > 255) { return 0 - 1; }
  cpy(OB_MCAUTH, sp_off(au), sp_len(au));
  st64le(OB_MCAL, sp_len(au));
  cpy(OB_MCHOST, sp_off(hn), sp_len(hn));
  st64le(OB_MCHL, sp_len(hn));
  let ttl = 300;
  let tv = tp_attr(mc, O_TTL.off, O_TTL.len);
  if (tv >= 0) {
    let t = js_int(sp_off(tv), sp_len(tv));
    if (t > 0) { ttl = t; }
  }
  if (ttl > 3600) { ttl = 3600; }
  st64le(OB_MCEXP, now_ms() + ttl * 1000);
  return 0;
}

// ======================= media orchestration =======================
// 1 uploaded (OB_MURL / OB_DPATH / OB_MMETA set) / 0 waiting for media_conn / -1 finished (failed)
func ob_media(now) {
  let kind = ld64le(OB_MKIND);
  if (ld64le(OB_MCAL) == 0 || now >= ld64le(OB_MCEXP)) { return ob_send_mc(now); }
  let sfd = ob_open_src(kind);
  if (sfd < 0) {
    if (sfd == 0 - 2) { return ob_fail(1, OE_FBIG.off, OE_FBIG.len); }
    if (sfd == 0 - 3) { return ob_fail(1, OE_FEMPTY.off, OE_FEMPTY.len); }
    if (sfd == 0 - 4) { return ob_fail(1, OE_FURL.off, OE_FURL.len); }
    if (sfd == 0 - 5) { return ob_fail(1, OE_FPATH.off, OE_FPATH.len); }
    return ob_fail(1, OE_FOPEN.off, OE_FOPEN.len);
  }
  let tfd = ob_stream_encrypt(kind, sfd);
  oc_close(sfd);
  if (tfd < 0) {
    if (tfd == 0 - 2) { return ob_fail(1, OE_FBIG.off, OE_FBIG.len); }
    if (tfd == 0 - 3) { return ob_fail(1, OE_FEMPTY.off, OE_FEMPTY.len); }
    if (tfd == 0 - 1) { return ob_fail(1, OE_FOPEN.off, OE_FOPEN.len); }
    return ob_fail(0, OE_MENC.off, OE_MENC.len);
  }
  let ur = ob_upload(kind, tfd);
  oc_close(tfd);
  ob_tmp_unlink();
  if (ur == 0 - 2) { return ob_fail(1, OE_CDN.off, OE_CDN.len); }
  if (ur == 0 - 3) { return ob_fail(0, OE_UPR.off, OE_UPR.len); }
  if (ur < 0) { return ob_fail(0, OE_UP.off, OE_UP.len); }
  ob_meta();
  return 1;
}

// caption / file name / mime of the media message (OB_CAP_B / OB_FN_B / OB_MIME_B)
func ob_prep() {
  let kind = ld64le(OB_MKIND);
  let cl = 0;
  let tx = ld64le(OB_TEXT);
  if (tx != 0 && sp_len(tx) > 0) {
    cl = sp_len(tx);
    if (cl > 0x4000) { cl = 0x4000; }
    cpy(OB_CAP_B, sp_off(tx), cl);
  } else {
    let cj = ld64le(OB_CJSON);
    if (cj != 0 && sp_len(cj) > 1) {
      let v = ob_jget(sp_off(cj), sp_len(cj), O_J_CAP.off, O_J_CAP.len);
      if (v != 0) {
        let u = ob_jstr_unesc(v, OB_CAP_B, 0x4000);
        if (u > 0) { cl = u; }
      }
    }
  }
  st64le(OB_CAPL, cl);
  let fl = 0;
  let af = ld64le(OB_AFNAME);
  if (af != 0 && sp_len(af) > 0) {
    fl = sp_len(af);
    if (fl > 255) { fl = 255; }
    cpy(OB_FN_B, sp_off(af), fl);
  } else {
    let l = ob_path();
    if (l > 0) {
      let i = l;
      while (i > 0 && mem[L_TMP1 + i - 1] != 47) { i -= 1; }
      fl = l - i;
      if (fl > 255) { fl = 255; }
      cpy(OB_FN_B, L_TMP1 + i, fl);
    }
  }
  st64le(OB_FNL, fl);
  let ml = 0;
  let am = ld64le(OB_AMIME);
  if (am != 0 && sp_len(am) > 0 && sp_len(am) <= 200) {
    ml = sp_len(am);
    cpy(OB_MIME_B, sp_off(am), ml);
  } else if (kind == 1) { ml = O_MIME_IMG.len; ap_cd(OB_MIME_B, O_MIME_IMG.off, ml); }
  else if (kind == 2) { ml = O_MIME_VID.len; ap_cd(OB_MIME_B, O_MIME_VID.off, ml); }
  else if (kind == 3) { ml = O_MIME_AUD.len; ap_cd(OB_MIME_B, O_MIME_AUD.off, ml); }
  else { ml = O_MIME_DOC.len; ap_cd(OB_MIME_B, O_MIME_DOC.off, ml); }
  st64le(OB_MIML, ml);
  return 0;
}

// Message protobuf into OB_PB (OB_PBLEN). 0 / -2 text too long / -3 empty / -4 build error
func ob_build() {
  let kind = ld64le(OB_MKIND);
  wa_proto::pbw_init(OB_PW, OB_PB, OB_BUF_CAP, 0);
  if (kind == 0) {
    let tx = ld64le(OB_TEXT);
    if (tx == 0 || sp_len(tx) == 0) { return 0 - 3; }
    if (sp_len(tx) > 50000) { return 0 - 2; }
    if (wa_proto::pbw_bytes(OB_PW, 1, sp_off(tx), sp_len(tx)) < 0) { return 0 - 4; }
  } else if (kind == 9) {
    // Message.reactionMessage (46) { key (1) { remoteJid (1), fromMe (2), id (3) }, text (2) = emoji (empty = remove), senderTimestampMs (4) }
    let cur = ld64le(RX_CUR);
    if (cur == 0) { return 0 - 3; }
    wa_proto::pbw_init(OB_PW2, OB_PB2, OB_BUF_CAP, 0);
    let rr = wa_proto::pbw_bytes(OB_PW2, 1, cur + 128, ld64le(cur + 32));
    if (rr >= 0) { rr = wa_proto::pbw_u(OB_PW2, 2, ld64le(cur + 16)); }
    if (rr >= 0) { rr = wa_proto::pbw_bytes(OB_PW2, 3, cur + 256, ld64le(cur + 40)); }
    let rkl = wa_proto::pbw_pos(OB_PW2) - OB_PB2;
    wa_proto::pbw_init(RX_PW3, OB_ENC, OB_BUF_CAP, 0);
    if (rr >= 0) { rr = wa_proto::pbw_bytes(RX_PW3, 1, OB_PB2, rkl); }
    if (rr >= 0) { rr = wa_proto::pbw_bytes(RX_PW3, 2, cur + 384, ld64le(cur + 48)); }
    if (rr >= 0) { rr = wa_proto::pbw_u(RX_PW3, 4, ld64le(cur + 24)); }
    let rbl = wa_proto::pbw_pos(RX_PW3) - OB_ENC;
    if (rr >= 0) { rr = wa_proto::pbw_bytes(OB_PW, 46, OB_ENC, rbl); }
    zero(OB_PB2, rkl);
    zero(OB_ENC, rbl);
    if (rr < 0) { return 0 - 4; }
  } else {
    wa_proto::pbw_init(OB_PW2, OB_PB2, OB_BUF_CAP, 0);
    let murl = ld64le(OB_MURL);
    let dp = ld64le(OB_DPATH);
    let tsf = 12;
    let top = 3;
    if (kind == 2) { tsf = 14; top = 9; }
    else if (kind == 3) { tsf = 10; top = 8; }
    else if (kind == 4) { tsf = 11; top = 7; }
    let t = kind - 1;
    let f = 1;
    let r = 0;
    while (f <= 20 && r >= 0) {
      let role = cd[X_ROLES.off + t * 32 + f];
      if (f == tsf) { r = wa_proto::pbw_u(OB_PW2, f, now_s()); }
      else if (role == 1) { if (murl != 0 && sp_len(murl) > 0) { r = wa_proto::pbw_bytes(OB_PW2, f, sp_off(murl), sp_len(murl)); } }
      else if (role == 2) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_MIME_B, ld64le(OB_MIML)); }
      else if (role == 3) { if (ld64le(OB_CAPL) > 0) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_CAP_B, ld64le(OB_CAPL)); } }
      else if (role == 4) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_KEYS + 144, 32); }
      else if (role == 5) { r = wa_proto::pbw_u(OB_PW2, f, ld64le(OB_MBLEN)); }
      else if (role == 8) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_KEYS, 32); }
      else if (role == 9) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_KEYS + 176, 32); }
      else if (role == 10) { r = wa_proto::pbw_bytes(OB_PW2, f, sp_off(dp), sp_len(dp)); }
      else if (role == 12 || role == 14) { if (ld64le(OB_FNL) > 0) { r = wa_proto::pbw_bytes(OB_PW2, f, OB_FN_B, ld64le(OB_FNL)); } }
      f += 1;
    }
    let nl = wa_proto::pbw_pos(OB_PW2) - OB_PB2;
    if (r >= 0) { r = wa_proto::pbw_bytes(OB_PW, top, OB_PB2, nl); }
    zero(OB_PB2, nl);
    if (r < 0) { return 0 - 4; }
  }
  st64le(OB_PBLEN, wa_proto::pbw_pos(OB_PW) - OB_PB);
  return 0;
}

// provider message id "3EB0" + 20 hex chars
func ob_pmid_new() {
  wa_crypto::rand(OB_NUMB, 10, 0, 0);
  ap_cd(OB_PMID, O_PMID_P.off, O_PMID_P.len);
  let i = 0;
  while (i < 10) {
    let b = mem[OB_NUMB + i];
    mem[OB_PMID + 4 + i * 2] = cd[O_HEXU.off + (b >> 4)];
    mem[OB_PMID + 5 + i * 2] = cd[O_HEXU.off + (b & 15)];
    i += 1;
  }
  st64le(OB_PMIDL, 24);
  return 0;
}

// Alice X3DH from OB_BNDL -> session into M_SESS. Length / -1 invalid bundle / -2 store error
func ob_session_new(th) {
  zero(M_PRM, 352);
  cpy(M_PRM, K_ID_PRIV, 32);
  cpy(M_PRM + 0x20, K_IDPUB, 32);
  cpy(M_PRM + 0xA0, OB_BNDL + 16, 32);
  cpy(M_PRM + 0xC0, OB_BNDL + 48, 32);
  cpy(M_PRM + 0xE0, OB_BNDL + 80, 64);
  let flags = 0;
  if (ld32le(OB_BNDL + 12) != 0) { flags = 1; cpy(M_PRM + 0x120, OB_BNDL + 144, 32); }
  st32le(M_PRM + 0x140, flags);
  st32le(M_PRM + 0x144, ld32le(K_CFG));
  st32le(M_PRM + 0x148, ld32le(OB_BNDL));
  st32le(M_PRM + 0x14C, ld32le(OB_BNDL + 8));
  st32le(M_PRM + 0x150, ld32le(OB_BNDL + 4));
  let sl = wa_signal::sig_alice_init(M_PRM, M_SESS, M_SESS_CAP, 0);
  zero(M_PRM, 352);
  if (sl <= 0) { return 0 - 1; }
  if (wa_store::store_identity_put(th, sp_mk(OB_BNDL + 16, 32), now_s()) < 0) { return 0 - 2; }
  return sl;
}

func ob_wipe(pl, sl) {
  zero(OB_PAD, pl);
  if (sl > 0) { zero(M_SESS, sl); }
  zero(M_PRM, 352);
  return 0;
}

// ======================= RS #469: multi-device / group fan-out =======================
// 1:1: <participants> carries one <to jid><enc/></to> per device of the recipient AND of our own account (the own copies are wrapped in a
// DeviceSentMessage so the phone shows the message we sent from RSale). Groups: pairwise SenderKeyDistributionMessage per device that has not
// got ours yet + one <enc type="skmsg"/>. Device lists come from usync (cached 120 s per chat), group members from w:g2 metadata.
func md_job_reset() {
  st64le(MD_OK, 0); st64le(MD_BF, 0); st64le(MD_GOK, 0); st64le(MD_FALL, 0); st64le(MD_ANYPK, 0); st64le(MD_OWNUC, 0);
  st64le(MD_NO_WA, 0); st64le(MD_US_ZERO, 0); st64le(MD_PK_404, 0);
  st64le(MD_RLIDL, 0); st64le(MD_PK_SOLO, 0); st64le(MD_LID_TRY, 0);
  st64le(MD_US_ERR, 0); st64le(MD_PK_IQE, 0);
  st64le(MD_PK_REQ, 0); st64le(MD_PK_RX, 0); st64le(MD_PK_OK, 0); st64le(MD_PK_FAIL, 0);
  st64le(MD_PK_MISS, 0); st64le(MD_PK_UERR, 0); st64le(MD_PK_WHY, 0); st64le(MD_PK_HASO, 0);
  st64le(MD_OTRY, 0);
  return 0;
}

// RS #555: Defense-in-depth in-memory JID normalizer for legacy/raw external_thread_id values (e.g. "+971500000900" or "0900000668").
// Leaves @lid, @g.us, @broadcast, @newsletter untouched; normalizes raw phones or @s.whatsapp.net/@c.us to <digits>@s.whatsapp.net in OB_NTH.
// Returns normalized span, or 0 if invalid.
func ob_norm_thread(th) {
  let o = sp_off(th);
  let n = sp_len(th);
  let s = 0;
  let e = n;
  while (s < e) {
    let ch = mem[o + s];
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) { break; }
    s += 1;
  }
  while (s < e) {
    let ch = mem[o + e - 1];
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) { break; }
    e -= 1;
  }
  if (e <= s) { return 0; }
  let at = 0 - 1;
  let i = s;
  while (i < e) {
    if (mem[o + i] == 64) { at = i; break; }
    i += 1;
  }
  let pe = e;
  if (at >= 0) {
    let sl = e - at;
    if (at <= s) { return 0; }
    let is_swa = eq_mem_cd(o + at, sl, X_SWAJ.off, X_SWAJ.len);
    let is_cus = eq_mem_cd(o + at, sl, X_CUS.off, X_CUS.len);
    if (is_swa == 0 && is_cus == 0) { return th; }
    pe = at;
  }
  // Extract pure digits into OB_NTH (skip +, space, tab, -, (, ), .)
  let d = 0;
  i = s;
  while (i < pe) {
    let ch = mem[o + i];
    if (ch == 43 || ch == 32 || ch == 9 || ch == 45 || ch == 40 || ch == 41 || ch == 46) {
      i += 1;
    } else if (ch >= 48 && ch <= 57) {
      if (d >= 32) { return 0; }
      mem[OB_NTH + d] = ch;
      d += 1;
      i += 1;
    } else {
      return 0;
    }
  }
  // Strip leading "00"
  if (d >= 2 && mem[OB_NTH] == 48 && mem[OB_NTH + 1] == 48) {
    let k = 0;
    while (k + 2 < d) { mem[OB_NTH + k] = mem[OB_NTH + k + 2]; k += 1; }
    d -= 2;
  }
  // VN domestic 10-digit starting with '0' -> '84' + 9 digits
  if (d == 10 && mem[OB_NTH] == 48) {
    let k = 9;
    while (k > 0) { mem[OB_NTH + k + 1] = mem[OB_NTH + k]; k -= 1; }
    mem[OB_NTH] = 56;
    mem[OB_NTH + 1] = 52;
    d = 11;
  }
  if (d < 7 || d > 15) { return 0; }
  ap_cd(OB_NTH + d, X_SWAJ.off, X_SWAJ.len);
  return sp_mk(OB_NTH, d + X_SWAJ.len);
}

func md_is_group(th) { return jid_is(sp_off(th), sp_len(th), X_GJ.off, X_GJ.len); }

// 1 when the chat is LID addressed (a @lid chat, or a group in lid addressing mode)
func md_lm(th, grp) {
  if (grp != 0) { return ld64le(MD_ALM); }
  if (jid_is(sp_off(th), sp_len(th), X_LIDS.off, X_LIDS.len)) { return 1; }
  return 0;
}

// own bare jid (MD_OWN) and own device jid (MD_OWND) in the domain of the chat
func md_own(lm) {
  let u = ld64le(SUP_USER);
  let sv = X_SWAJ.off;
  let sn = X_SWAJ.len;
  if (lm != 0 && ld64le(SUP_LID) > 0) { u = ld64le(SUP_LID); sv = X_LIDS.off; sn = X_LIDS.len; }
  let p = ap_i(MD_OWN, u);
  p = ap_cd(p, sv, sn);
  st64le(MD_OWNL, p - MD_OWN);
  let q = ap_i(MD_OWND, u);
  let dv = ld64le(SUP_DEV);
  if (dv > 0) { mem[q] = 58; q = ap_i(q + 1, dv); }
  q = ap_cd(q, sv, sn);
  st64le(MD_OWNDL, q - MD_OWND);
  return 0;
}

// Adds device `id` of the user jid mem[uo..uo+un) to MD_DEV (our own current device and hosted id 99 are skipped).
// 1 added / 0 skipped / -1 list full
func md_dev_add(uo, un, id) {
  if (id < 0 || id >= 99) { return 0; }
  let at = 0;
  let found = 0;
  while (at < un) { if (mem[uo + at] == 64) { found = 1; break; } at += 1; }
  if (found == 0 || at == 0 || un - at > 20) { return 0; }
  let ul = 0;
  while (ul < at) { let ch = mem[uo + ul]; if (ch == 58 || ch == 46) { break; } ul += 1; }
  if (ul == 0 || ul > 24) { return 0; }
  if (id == ld64le(SUP_DEV) && is_own_jid(uo, un) != 0) { return 0; }
  let p = ap_mem(OB_NUMB, uo, ul);
  if (id > 0) { mem[p] = 58; p = ap_i(p + 1, id); }
  let sl = un - at;
  if (eq_mem_cd(uo + at, sl, X_CUS.off, X_CUS.len) != 0) {
    p = ap_cd(p, X_SWAJ.off, X_SWAJ.len);
  } else {
    p = ap_mem(p, uo + at, sl);
  }
  let jl = p - OB_NUMB;
  let n = ld64le(MD_N);
  let i = 0;
  while (i < n) {
    let ee = MD_DEV + i * 64;
    if (ld64le(ee) == jl && ceq(ee + 16, OB_NUMB, jl) != 0) { return 0; }
    i += 1;
  }
  if (n >= MD_MAX) { return 0 - 1; }
  let e = MD_DEV + n * 64;
  zero(e, 64);
  st64le(e, jl);
  cpy(e + 16, OB_NUMB, jl);
  st64le(MD_N, n + 1);
  return 1;
}

// RS #559: extract numeric <error code="..."/> child from a node, or 0 if absent/unreadable
func md_iq_err_code(n) {
  let er = tp_child(n, O_ERROR.off, O_ERROR.len);
  if (er < 0) { return 0; }
  let ec = tp_attr(er, U_CODE.off, U_CODE.len);
  if (ec < 0) { return 0; }
  let v = js_int(sp_off(ec), sp_len(ec));
  if (v < 0) { return 0; }
  return v;
}

// RS #559: canonicalize a JID into mem[dst..dst+len) (strips :0 and .agent, maps @c.us -> @s.whatsapp.net). Returns len or 0.
func md_jid_canon(so, sn, dst) {
  if (sn <= 0 || sn > 63) { return 0; }
  let at = 0;
  let found = 0;
  while (at < sn) {
    if (mem[so + at] == 64) { found = 1; break; }
    at += 1;
  }
  if (found == 0 || at == 0) { return 0; }
  let sl = sn - at;
  if (sl > 24) { return 0; }
  let ul = 0;
  let col = 0 - 1;
  let i = 0;
  while (i < at) {
    let ch = mem[so + i];
    if (ch == 58) { col = i; break; }
    if (ch == 46 && ul == 0) { ul = i; }
    i += 1;
  }
  if (ul == 0) { ul = (col >= 0) ? col : at; }
  if (ul == 0 || ul > 24) { return 0; }
  let did = 0;
  if (col >= 0 && col + 1 < at) {
    let d = js_int(so + col + 1, at - col - 1);
    if (d > 0) { did = d; }
  }
  let p = ap_mem(dst, so, ul);
  if (did > 0) { mem[p] = 58; p = ap_i(p + 1, did); }
  if (eq_mem_cd(so + at, sl, X_CUS.off, X_CUS.len) != 0) {
    p = ap_cd(p, X_SWAJ.off, X_SWAJ.len);
  } else {
    p = ap_mem(p, so + at, sl);
  }
  return p - dst;
}

// RS #559: bare user@server form of a JID into mem[dst..dst+len) (strips :dev and .agent, maps @c.us -> @s.whatsapp.net). Returns len or 0.
func md_jid_bare(so, sn, dst) {
  if (sn <= 0 || sn > 63) { return 0; }
  let at = 0;
  let found = 0;
  while (at < sn) {
    if (mem[so + at] == 64) { found = 1; break; }
    at += 1;
  }
  if (found == 0 || at == 0) { return 0; }
  let sl = sn - at;
  if (sl > 24) { return 0; }
  let ul = 0;
  while (ul < at) {
    let ch = mem[so + ul];
    if (ch == 58 || ch == 46) { break; }
    ul += 1;
  }
  if (ul == 0 || ul > 24) { return 0; }
  let p = ap_mem(dst, so, ul);
  if (eq_mem_cd(so + at, sl, X_CUS.off, X_CUS.len) != 0) {
    p = ap_cd(p, X_SWAJ.off, X_SWAJ.len);
  } else {
    p = ap_mem(p, so + at, sl);
  }
  return p - dst;
}

// RS #559: numeric device id from a JID string (0 if omitted or ":0")
func md_jid_dev(so, sn) {
  let i = 0;
  let col = 0 - 1;
  let at = sn;
  while (i < sn) {
    let ch = mem[so + i];
    if (ch == 64) { at = i; break; }
    if (ch == 58 && col < 0) { col = i; }
    i += 1;
  }
  if (col < 0 || col + 1 >= at) { return 0; }
  let d = js_int(so + col + 1, at - col - 1);
  if (d < 0) { return 0; }
  return d;
}

func md_rdev_count() {
  let n = ld64le(MD_N);
  let i = 0;
  let r = 0;
  while (i < n) {
    if ((ld64le(MD_DEV + i * 64 + 8) & 1) == 0) { r += 1; }
    i += 1;
  }
  return r;
}

func md_rdev_usable() {
  let n = ld64le(MD_N);
  let i = 0;
  let r = 0;
  while (i < n) {
    let f = ld64le(MD_DEV + i * 64 + 8);
    if ((f & 1) == 0 && (f & 8) == 0 && (f & 6) != 0) { r += 1; }
    i += 1;
  }
  return r;
}

// RS #559: fallback to the recipient's @lid JID learned from usync when PN prekey fetch yields 0 usable bundles
func md_switch_to_lid(th) {
  let n = ld64le(MD_N);
  let i = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 1) == 0) { st64le(e + 8, f | 8); }
    i += 1;
  }
  md_dev_add(MD_RLID, ld64le(MD_RLIDL), 0);
  st64le(MD_LID_TRY, 1);
  st64le(MD_PK_SOLO, 1);
  st64le(MD_BF, 0);
  st64le(MD_CEXP, 0);
  return 0;
}

// <iq><usync><list><user jid><devices><device-list><device id/>...  -> MD_DEV. 0 / -1 malformed / -2 too many devices
func md_parse_usync(n) {
  let us = tp_child(n, U_USYNC.off, U_USYNC.len);
  if (us < 0) { return 0 - 1; }
  let grp = md_is_group(ld64le(OB_THREAD));
  st64le(MD_RLIDL, 0);
  st64le(MD_US_ERR, 0);
  let resn = tp_child(us, T_RESULT.off, T_RESULT.len);
  if (resn >= 0) {
    let rdv = tp_child(resn, U_DEVICES.off, U_DEVICES.len);
    if (rdv >= 0) {
      let rde = md_iq_err_code(rdv);
      if (rde > 0) { st64le(MD_US_ERR, rde); }
    }
  }
  let lst = tp_child(us, T_LIST.off, T_LIST.len);
  if (lst < 0) { return 0 - 1; }
  st64le(MD_N, 0);
  let c = tp_nchild(lst);
  let q = tp_child0(lst);
  let i = 0;
  while (i < c) {
    if (tp_is_tag(q, O_USER.off, O_USER.len)) {
      let jv = tp_attr(q, O_JID.off, O_JID.len);
      let pv = tp_attr(q, U_PNJID.off, U_PNJID.len);
      if (pv < 0) { pv = tp_attr(q, U_PHONENUM.off, U_PHONENUM.len); }
      let is_own_u = 0;
      if (jv >= 0 && is_own_jid(sp_off(jv), sp_len(jv)) != 0) { is_own_u = 1; }
      if (is_own_u == 0 && pv >= 0 && is_own_jid(sp_off(pv), sp_len(pv)) != 0) { is_own_u = 1; }
      if (is_own_u == 0) {
        let ct = tp_child(q, U_CONTACT.off, U_CONTACT.len);
        if (ct >= 0) {
          let cty = tp_attr(ct, T_TYPE.off, T_TYPE.len);
          if (cty >= 0 && eq_mem_cd(sp_off(cty), sp_len(cty), U_OUT.off, U_OUT.len) != 0) { st64le(MD_NO_WA, 1); }
        }
        let ue = md_iq_err_code(q);
        if (ue > 0) {
          st64le(MD_US_ERR, ue);
          if (ue == 404) { st64le(MD_NO_WA, 1); }
        }
        // RS #559: capture 1:1 recipient bare @lid mapping from <lid val="...@lid"/> or @lid jid (never for groups)
        if (grp == 0) {
          let ln = tp_child(q, U_LIDM.off, U_LIDM.len);
          if (ln >= 0) {
            let lv = tp_attr(ln, U_VAL.off, U_VAL.len);
            if (lv >= 0 && jid_is(sp_off(lv), sp_len(lv), X_LIDS.off, X_LIDS.len) != 0) {
              let ll = md_jid_bare(sp_off(lv), sp_len(lv), MD_RLID);
              if (ll > 0) { st64le(MD_RLIDL, ll); }
            }
          }
          if (ld64le(MD_RLIDL) == 0 && jv >= 0 && jid_is(sp_off(jv), sp_len(jv), X_LIDS.off, X_LIDS.len) != 0) {
            let ll = md_jid_bare(sp_off(jv), sp_len(jv), MD_RLID);
            if (ll > 0) { st64le(MD_RLIDL, ll); }
          }
        }
      }
      let dv = tp_child(q, U_DEVICES.off, U_DEVICES.len);
      if (is_own_u == 0 && dv >= 0) {
        let de = md_iq_err_code(dv);
        if (de > 0) {
          st64le(MD_US_ERR, de);
          if (de == 404) { st64le(MD_NO_WA, 1); }
        }
      }
      if (jv >= 0 && dv >= 0) {
        let dl = tp_child(dv, U_DEVLIST.off, U_DEVLIST.len);
        if (dl >= 0) {
          let dc = tp_nchild(dl);
          let dq = tp_child0(dl);
          let j = 0;
          while (j < dc) {
            if (tp_is_tag(dq, U_DEVICE.off, U_DEVICE.len)) {
              let iv = tp_attr(dq, T_ID.off, T_ID.len);
              if (iv >= 0) {
                let did = js_int(sp_off(iv), sp_len(iv));
                if (did >= 0) {
                  if (md_dev_add(sp_off(jv), sp_len(jv), did) < 0) { return 0 - 2; }
                }
              }
            }
            dq = tp_skip(dq);
            j += 1;
          }
        }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  return 0;
}

// flags every entry: bit0 = one of our own devices (1:1 chats with somebody else only; they get the DeviceSentMessage copy)
func md_flag_own(th, grp) {
  let n = ld64le(MD_N);
  let selfc = is_own_jid(sp_off(th), sp_len(th));
  let i = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = 0;
    if (grp == 0 && selfc == 0 && is_own_jid(e + 16, ld64le(e)) != 0) { f = 1; }
    st64le(e + 8, f);
    i += 1;
  }
  return 0;
}

// the device list of the job is known: the recipient must be in it (else the chat's own jid = device 0), then it is cached
func md_list_done(th, grp) {
  md_flag_own(th, grp);
  if (grp == 0) {
    let n = ld64le(MD_N);
    let i = 0;
    let other = 0;
    while (i < n) {
      if ((ld64le(MD_DEV + i * 64 + 8) & 1) == 0) { other += 1; }
      i += 1;
    }
    if (other == 0) {
      if (ld64le(MD_NO_WA) == 0) {
        if (ld64le(MD_FALL) == 0) { st64le(MD_US_ZERO, 1); }
        md_dev_add(sp_off(th), sp_len(th), 0);
        md_flag_own(th, grp);
      }
    }
  }
  st64le(MD_OK, 1);
  if (sp_len(th) <= 120 && ld64le(MD_FALL) == 0 && ld64le(MD_NO_WA) == 0 && ld64le(MD_US_ZERO) == 0) {
    cpy(MD_CTH, sp_off(th), sp_len(th));
    st64le(MD_CTL, sp_len(th));
    st64le(MD_CEXP, now_ms() + 120000);
  } else { st64le(MD_CEXP, 0); }
  return 0;
}

// <iq><group addressing_mode><participant jid/>... -> MD_PAR. 0 / -1 malformed / -2 too many members / -3 empty
func md_parse_group(n) {
  let g = tp_child(n, U_GROUP.off, U_GROUP.len);
  if (g < 0) { return 0 - 1; }
  let am = tp_attr(g, U_ADDRM.off, U_ADDRM.len);
  st64le(MD_ALM, 0);
  if (am >= 0 && eq_mem_cd(sp_off(am), sp_len(am), U_LIDM.off, U_LIDM.len)) { st64le(MD_ALM, 1); }
  let c = tp_nchild(g);
  let q = tp_child0(g);
  let i = 0;
  let gn = 0;
  while (i < c) {
    if (tp_is_tag(q, X_PART.off, X_PART.len)) {
      let jv = tp_attr(q, O_JID.off, O_JID.len);
      if (jv >= 0 && sp_len(jv) > 0 && sp_len(jv) <= 56) {
        if (gn >= MD_MAX) { return 0 - 2; }
        let e = MD_PAR + gn * 64;
        st64le(e, sp_len(jv));
        cpy(e + 8, sp_off(jv), sp_len(jv));
        gn += 1;
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  if (gn == 0) { return 0 - 3; }
  st64le(MD_GN, gn);
  return 0;
}

// <iq id type="get" xmlns="w:g2" to=GROUP><query request="interactive"/></iq>. 0 waiting / -1 finished
func md_send_gm(now, th) {
  ob_newid(U_GM_ID.off, U_GM_ID.len);
  let p = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), sp_mk(OB_IQID, ld64le(OB_IQL)));
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  p = tp_a_cc(p, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(U_G2.off, U_G2.len));
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), th);
  p = tp_body_cnt(p, 1);
  p = tp_node(p, U_QUERY.off, U_QUERY.len, (1 << 8) | 0);
  p = tp_a_cc(p, sp_mk(U_REQUEST.off, U_REQUEST.len), sp_mk(U_INTER.off, U_INTER.len));
  if (wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB)) < 0) { return ob_fail(0, OE_GMF.off, OE_GMF.len); }
  st64le(OB_ST, 6);
  st64le(OB_DL, now + 20000);
  return 0;
}

// usync device query for the chat user + our own user (1:1) or for every group member. 0 waiting / -1 finished
func md_send_us(now, th, grp) {
  ob_newid(U_US_ID.off, U_US_ID.len);
  let p = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), sp_mk(OB_IQID, ld64le(OB_IQL)));
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  p = tp_a_cc(p, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(U_USYNC.off, U_USYNC.len));
  p = tp_a_cc(p, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  p = tp_body_cnt(p, 1);
  p = tp_node(p, U_USYNC.off, U_USYNC.len, (5 << 8) | 3);
  p = tp_a_cm(p, sp_mk(U_SID.off, U_SID.len), sp_mk(OB_IQID, ld64le(OB_IQL)));
  p = tp_a_cc(p, sp_mk(U_MODE.off, U_MODE.len), sp_mk(U_QUERY.off, U_QUERY.len));
  p = tp_a_cc(p, sp_mk(U_LAST.off, U_LAST.len), sp_mk(U_TRUE.off, U_TRUE.len));
  p = tp_a_cc(p, sp_mk(U_INDEX.off, U_INDEX.len), sp_mk(X_ZERO.off, X_ZERO.len));
  p = tp_a_cc(p, sp_mk(U_CONTEXT.off, U_CONTEXT.len), sp_mk(T_MESSAGE.off, T_MESSAGE.len));
  p = tp_body_cnt(p, 2);
  let want_lid = 0;
  if (grp == 0 && jid_is(sp_off(th), sp_len(th), X_SWAJ.off, X_SWAJ.len) != 0) { want_lid = 1; }
  p = tp_node(p, U_QUERY.off, U_QUERY.len, 3);
  p = tp_body_cnt(p, 1 + want_lid);
  p = tp_node(p, U_DEVICES.off, U_DEVICES.len, (1 << 8) | 0);
  p = tp_a_cc(p, sp_mk(U_VERSION.off, U_VERSION.len), sp_mk(O_V2.off, O_V2.len));
  if (want_lid != 0) {
    p = tp_node(p, U_LIDM.off, U_LIDM.len, 0);
  }
  p = tp_node(p, T_LIST.off, T_LIST.len, 3);
  if (grp != 0) {
    let gn = ld64le(MD_GN);
    p = tp_body_cnt(p, gn);
    let i = 0;
    while (i < gn) {
      let e = MD_PAR + i * 64;
      p = tp_node(p, O_USER.off, O_USER.len, (1 << 8) | 0);
      p = tp_a_cm(p, sp_mk(O_JID.off, O_JID.len), sp_mk(e + 8, ld64le(e)));
      i += 1;
    }
  } else {
    let ownn = 0;
    if (ld64le(MD_OWNL) > 0 && is_own_jid(sp_off(th), sp_len(th)) == 0) { ownn = 1; }
    p = tp_body_cnt(p, 1 + ownn);
    p = tp_node(p, O_USER.off, O_USER.len, (1 << 8) | 0);
    p = tp_a_cm(p, sp_mk(O_JID.off, O_JID.len), th);
    if (ownn != 0) {
      p = tp_node(p, O_USER.off, O_USER.len, (1 << 8) | 0);
      p = tp_a_cm(p, sp_mk(O_JID.off, O_JID.len), sp_mk(MD_OWN, ld64le(MD_OWNL)));
    }
  }
  if (wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB)) < 0) { return ob_fail(0, OE_USF.off, OE_USF.len); }
  st64le(OB_ST, 5);
  st64le(OB_DL, now + 20000);
  return 0;
}

// ======================= RS #724: our own devices and the account's two addresses =======================
// Our phone writes to us from <our LID>@lid, so its Signal session is stored under that address, while a phone-number chat lists our devices as
// <our number>@s.whatsapp.net. WhatsApp takes ONE namespace per stanza (mixed <participants> are refused as a whole), so the address on the wire
// follows the chat and the session address is looked up separately, LID first. Flags of an own entry (bit 0): 2 session, 4 bundle, 8 given up,
// 16 gets a <to> in this stanza, 32 its session lives under the account's OTHER address.

// our device entry e under the other address (phone number <-> LID) into MD_ALTJ. Length / 0 when that address is unknown
func md_own_alt(e) {
  let u = ld64le(SUP_LID);
  let sv = X_LIDS.off;
  let sn = X_LIDS.len;
  if (jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len)) { u = ld64le(SUP_USER); sv = X_SWAJ.off; sn = X_SWAJ.len; }
  if (u <= 0) { return 0; }
  let p = ap_i(MD_ALTJ, u);
  let d = md_jid_dev(e + 16, ld64le(e));
  if (d > 0) { mem[p] = 58; p = ap_i(p + 1, d); }
  p = ap_cd(p, sv, sn);
  return p - MD_ALTJ;
}

// address of the Signal session of entry e (valid until the next md_own_alt)
func md_sess_jid(e) {
  if ((ld64le(e + 8) & 32) != 0) { return sp_mk(MD_ALTJ, md_own_alt(e)); }
  return sp_mk(e + 16, ld64le(e));
}

// 1 a Signal session is stored for the address / 0 none / -1 store error. The session store is open.
func md_has_sess(js) {
  let sl = wa_store::store_session_get(js, M_SESS, M_SESS_CAP);
  if (sl > 0) { zero(M_SESS, sl); return 1; }
  if (sl == 0 - 42) { return 0; }
  return 0 - 1;
}

// finds the session of our own device entry e: under our LID first, then under the phone number; without one a new session belongs to the LID.
// Sets the flags 2 and 32. 0 / -1 store error
func md_own_sess(e) {
  let f = ld64le(e + 8) & 29;
  let al = md_own_alt(e);
  let x = 0;
  if (al > 0 && !jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len)) { x = 32; }
  st64le(e + 8, f | x);
  let r = md_has_sess(md_sess_jid(e));
  if (r == 0 && al > 0) {
    st64le(e + 8, f | (32 - x));
    r = md_has_sess(md_sess_jid(e));
    if (r > 0) { x = 32 - x; }
  }
  if (r > 0) { f = f | 2; }
  st64le(e + 8, f | x);
  if (r < 0) { return 0 - 1; }
  return 0;
}

// 1 when the stanza goes to a LID (the choice md_to makes; before a device of the contact is usable: the likely one)
func md_to_lid(th) {
  let only = md_rdev_usable();
  let n = ld64le(MD_N);
  let i = 0;
  let any = 0;
  let pn = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 9) == 0 && (only == 0 || (f & 6) != 0)) {
      any = 1;
      if (!jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len)) { pn = 1; }
    }
    i += 1;
  }
  if (any != 0 && pn == 0) { return 1; }
  if (ld64le(MD_LID_TRY) != 0 && ld64le(MD_RLIDL) > 0) { return 1; }
  return md_lm(th, 0);
}

// addresses our own devices in the namespace of the stanza (lid = md_to_lid). A device without an address there, or listed twice, is taken off the list.
func md_own_ns(lid) {
  let i = 0;
  while (i < ld64le(MD_N)) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    let keep = 1;
    if ((f & 1) != 0 && jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len) != lid) {
      let al = md_own_alt(e);
      keep = 0;
      if (al > 0 && al <= 47 && md_find_dev(MD_ALTJ, al) < 0) {
        zero(e + 16, 48);
        cpy(e + 16, MD_ALTJ, al);
        st64le(e, al);
        st64le(e + 8, 1 | (f & 4));
        keep = 1;
      }
    }
    if (keep != 0) { i += 1; }
    else {
      let last = ld64le(MD_N) - 1;
      if (i < last) {
        cpy(e, MD_DEV + last * 64, 64);
        cpy(MD_BND + i * 256, MD_BND + last * 256, 256);
      }
      st64le(MD_N, last);
    }
  }
  return 0;
}

// our own device entry known under the jid mem[so..so+sn) by its other address, or -1
func md_find_own(so, sn) {
  let cl = md_jid_canon(so, sn, MD_JCAN);
  if (cl <= 0) { return 0 - 1; }
  let cnt = ld64le(MD_N);
  let k = 0;
  while (k < cnt) {
    let e = MD_DEV + k * 64;
    if ((ld64le(e + 8) & 1) != 0 && md_own_alt(e) == cl && ceq(MD_ALTJ, MD_JCAN, cl) != 0) { return k; }
    k += 1;
  }
  return 0 - 1;
}

// Our own devices without a session or a bundle: ONE request of their own, under our LID, once the contact can be served. Its outcome never decides
// about the contact's message (see md_own_done). 1 waiting / 0 nothing to ask / -1 finished (failed)
func md_own_fetch(now) {
  if (ld64le(MD_OTRY) != 0 || ld64le(SUP_LID) <= 0 || now < ld64le(MD_OCD) || md_rdev_usable() == 0) { return 0; }
  let n = ld64le(MD_N);
  let i = 0;
  let m = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 1) != 0 && (f & 6) == 0) {
      f = 1;
      if (!jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len)) { f = 33; }
      st64le(e + 8, f);
      m += 1;
    }
    i += 1;
  }
  if (m == 0) { return 0; }
  st64le(MD_OTRY, 1);
  st64le(MD_PK_SOLO, 2);
  if (md_send_pk(now) < 0) { return 0 - 1; }
  st64le(OB_DL, now + MD_OWN_MS);
  return 1;
}

// the request of md_own_fetch is over (answered, refused or timed out): a device still without a bundle goes without a copy of this message
func md_own_done() {
  let n = ld64le(MD_N);
  let i = 0;
  let left = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 1) != 0 && (f & 6) == 0) { st64le(e + 8, f | 8); left += 1; }
    i += 1;
  }
  if (left > 0) { st64le(MD_OCD, now_ms() + MD_OCD_MS); }
  st64le(MD_PK_SOLO, 1);
  return 0;
}

// 1 when an entry with the flags f belongs into the prekey request: no session, no bundle, not given up. solo 0 all / 1 the contact's devices / 2 our own
func md_pk_want(f, solo) {
  if ((f & 14) != 0) { return 0; }
  if (solo == 1 && (f & 1) != 0) { return 0; }
  if (solo == 2 && (f & 1) == 0) { return 0; }
  return 1;
}

// entries the next prekey request has to ask for (see md_pk_want)
func md_missing() {
  let n = ld64le(MD_N);
  let solo = ld64le(MD_PK_SOLO);
  let i = 0;
  let m = 0;
  while (i < n) {
    if (md_pk_want(ld64le(MD_DEV + i * 64 + 8), solo) != 0) { m += 1; }
    i += 1;
  }
  return m;
}

// contact devices without a session, bundle or failure mark (solo=1 count)
func md_missing_r() {
  let n = ld64le(MD_N);
  let i = 0;
  let m = 0;
  while (i < n) {
    if (md_pk_want(ld64le(MD_DEV + i * 64 + 8), 1) != 0) { m += 1; }
    i += 1;
  }
  return m;
}

// ONE batch prekey request for every device without a session. 0 waiting / -1 finished
func md_send_pk(now) {
  ob_newid(O_PK_ID.off, O_PK_ID.len);
  let solo = ld64le(MD_PK_SOLO);
  let req = md_missing();
  st64le(MD_PK_REQ, req);
  st64le(MD_PK_RX, 0);
  st64le(MD_PK_OK, 0);
  st64le(MD_PK_FAIL, 0);
  st64le(MD_PK_MISS, 0);
  st64le(MD_PK_UERR, 0);
  st64le(MD_PK_WHY, 0);
  st64le(MD_PK_HASO, 0);
  st64le(MD_PK_IQE, 0);
  let p = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), sp_mk(OB_IQID, ld64le(OB_IQL)));
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  p = tp_a_cc(p, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(T_ENCRYPT.off, T_ENCRYPT.len));
  p = tp_a_cc(p, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  p = tp_body_cnt(p, 1);
  p = tp_node(p, T_KEY.off, T_KEY.len, 3);
  p = tp_body_cnt(p, req);
  let n = ld64le(MD_N);
  let i = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if (md_pk_want(f, solo) != 0) {
      if ((f & 1) != 0) { st64le(MD_PK_HASO, 1); }
      let js = sp_mk(e + 16, ld64le(e));
      if (solo == 2) { js = md_sess_jid(e); }
      p = tp_node(p, O_USER.off, O_USER.len, (1 << 8) | 0);
      p = tp_a_cm(p, sp_mk(O_JID.off, O_JID.len), js);
    }
    i += 1;
  }
  st64le(MD_BF, 1);
  if (wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB)) < 0) { return ob_fail(0, OE_PKF.off, OE_PKF.len); }
  st64le(OB_ST, 2);
  st64le(OB_DL, now + 20000);
  return 0;
}

func ob_hex_val(ch) {
  if (ch >= 48 && ch <= 57) { return ch - 48; }
  if (ch >= 97 && ch <= 102) { return ch - 87; }
  if (ch >= 65 && ch <= 70) { return ch - 55; }
  return 0 - 1;
}

// RS #559: read a 1..maxb big-endian binary uint (or even-length ASCII hex up to 2*maxb chars) from child <kd>
func ob_leaf_u32(par, kd, kn, maxb) {
  let c = tp_child(par, kd, kn);
  if (c < 0) { return 0 - 1; }
  let s = tp_content(c);
  if (s < 0) { return 0 - 1; }
  let o = sp_off(s);
  let n = sp_len(s);
  if (n >= 1 && n <= maxb) { return be_int(o, n); }
  if (n > maxb && n <= maxb * 2 && (n & 1) == 0) {
    let v = 0;
    let i = 0;
    while (i < n) {
      let h = ob_hex_val(mem[o + i]);
      if (h < 0) { return 0 - 1; }
      v = (v << 4) | h;
      i += 1;
    }
    return v;
  }
  return 0 - 1;
}

// RS #559: read a 32-byte Curve25519 key (accepts 32 B raw or 33 B with 0x05 DJB key-type prefix)
func ob_leaf_key32(par, kd, kn) {
  let c = tp_child(par, kd, kn);
  if (c < 0) { return 0 - 1; }
  let s = tp_content(c);
  if (s < 0) { return 0 - 1; }
  let o = sp_off(s);
  let n = sp_len(s);
  if (n == 32) { return s; }
  if (n == 33 && mem[o] == 5) { return sp_mk(o + 1, 32); }
  return 0 - 1;
}

// one <user jid><registration/>[<keys>]<identity/><skey>..</skey>[<key>..</key>][</keys>]</user> -> OB_BNDL. 0 / -1 / -2 (404 not found)
func ob_parse_user(u) {
  zero(OB_BNDL, 256);
  let errn = tp_child(u, O_ERROR.off, O_ERROR.len);
  if (errn >= 0) {
    let ec = md_iq_err_code(u);
    if (ec > 0) { st64le(MD_PK_UERR, ec); }
    st64le(MD_PK_WHY, 1);
    if (ec == 404) { return 0 - 2; }
    return 0 - 1;
  }
  let kn = tp_child(u, X_KEYS.off, X_KEYS.len);
  if (kn < 0) { kn = u; }
  else {
    let kerr = tp_child(kn, O_ERROR.off, O_ERROR.len);
    if (kerr >= 0) {
      let kec = md_iq_err_code(kn);
      if (kec > 0) { st64le(MD_PK_UERR, kec); }
      st64le(MD_PK_WHY, 1);
      if (kec == 404) { return 0 - 2; }
      return 0 - 1;
    }
  }
  let reg = ob_leaf_u32(u, T_REGISTRATION.off, T_REGISTRATION.len, 4);
  if (reg < 0 && kn != u) { reg = ob_leaf_u32(kn, T_REGISTRATION.off, T_REGISTRATION.len, 4); }
  if (reg < 0) { st64le(MD_PK_WHY, 2); return 0 - 1; }
  let idn = ob_leaf_key32(kn, T_IDENTITY.off, T_IDENTITY.len);
  if (idn < 0) { st64le(MD_PK_WHY, 3); return 0 - 1; }
  let sk = tp_child(kn, T_SKEY.off, T_SKEY.len);
  if (sk < 0) { st64le(MD_PK_WHY, 4); return 0 - 1; }
  let sid = ob_leaf_u32(sk, T_ID.off, T_ID.len, 3);
  let sv = ob_leaf_key32(sk, T_VALUE.off, T_VALUE.len);
  let sg = ob_leaf(sk, T_SIGNATURE.off, T_SIGNATURE.len, 64);
  if (sid < 0 || sv < 0 || sg < 0) { st64le(MD_PK_WHY, 5); return 0 - 1; }
  st32le(OB_BNDL, reg);
  cpy(OB_BNDL + 16, sp_off(idn), 32);
  st32le(OB_BNDL + 4, sid);
  cpy(OB_BNDL + 48, sp_off(sv), 32);
  cpy(OB_BNDL + 80, sp_off(sg), 64);
  let ky = tp_child(kn, T_KEY.off, T_KEY.len);
  if (ky >= 0) {
    let kid = ob_leaf_u32(ky, T_ID.off, T_ID.len, 3);
    let kv = ob_leaf_key32(ky, T_VALUE.off, T_VALUE.len);
    if (kid >= 0 && kv >= 0) {
      st32le(OB_BNDL + 8, kid);
      cpy(OB_BNDL + 144, sp_off(kv), 32);
      st32le(OB_BNDL + 12, 1);
    }
  }
  return 0;
}

// RS #559: find MD_DEV index matching canonical form of JID mem[so..so+sn), or -1
func md_find_dev(so, sn) {
  let cl = md_jid_canon(so, sn, MD_JCAN);
  if (cl <= 0) { return 0 - 1; }
  let cnt = ld64le(MD_N);
  let k = 0;
  while (k < cnt) {
    let e = MD_DEV + k * 64;
    if (ld64le(e) == cl && ceq(e + 16, MD_JCAN, cl) != 0) { return k; }
    k += 1;
  }
  return 0 - 1;
}

// <list><user jid>..bundle..</user>...</list> -> MD_BND slots (flag 4 = bundle, 8 = no usable bundle). 0 / -1 malformed
func md_parse_bundles(n) {
  let lst = tp_child(n, T_LIST.off, T_LIST.len);
  if (lst < 0) { st64le(MD_PK_WHY, 6); return 0 - 1; }
  let grp = md_is_group(ld64le(OB_THREAD));
  let c = tp_nchild(lst);
  let q = tp_child0(lst);
  let i = 0;
  let cnt = ld64le(MD_N);
  while (i < c) {
    if (tp_is_tag(q, O_USER.off, O_USER.len)) {
      st64le(MD_PK_RX, ld64le(MD_PK_RX) + 1);
      let jv = tp_attr(q, O_JID.off, O_JID.len);
      let k = 0 - 1;
      let via_lid = 0;
      if (jv >= 0) { k = md_find_dev(sp_off(jv), sp_len(jv)); }
      if (k < 0) {
        let pv = tp_attr(q, U_PNJID.off, U_PNJID.len);
        if (pv < 0) { pv = tp_attr(q, U_PHONENUM.off, U_PHONENUM.len); }
        if (pv >= 0) { k = md_find_dev(sp_off(pv), sp_len(pv)); }
      }
      // RS #724: our own device answered under the account's other address
      if (grp == 0 && k < 0 && jv >= 0) { k = md_find_own(sp_off(jv), sp_len(jv)); }
      // RS #559: for 1:1 PN chats only, server may return <user jid="<lid>[:dev]@lid"> matching learned MD_RLID
      if (grp == 0 && k < 0 && jv >= 0 && ld64le(MD_RLIDL) > 0 && jid_is(sp_off(jv), sp_len(jv), X_LIDS.off, X_LIDS.len) != 0) {
        let rlu = jid_user_num(MD_RLID, ld64le(MD_RLIDL));
        let jvu = jid_user_num(sp_off(jv), sp_len(jv));
        if (rlu > 0 && rlu == jvu) {
          let wdev = md_jid_dev(sp_off(jv), sp_len(jv));
          let j = 0;
          while (j < cnt) {
            let ee = MD_DEV + j * 64;
            let ef = ld64le(ee + 8);
            if ((ef & 1) == 0 && (ef & 14) == 0 && md_jid_dev(ee + 16, ld64le(ee)) == wdev) {
              k = j;
              via_lid = 1;
              break;
            }
            j += 1;
          }
        }
      }
      if (k >= 0) {
        let e = MD_DEV + k * 64;
        let f = ld64le(e + 8);
        let pr = ob_parse_user(q);
        if (pr >= 0) {
          if (via_lid != 0) {
            let cl = md_jid_canon(sp_off(jv), sp_len(jv), MD_JCAN);
            if (cl > 0 && cl <= 47) {
              st64le(e, cl);
              cpy(e + 16, MD_JCAN, cl);
              st64le(MD_LID_TRY, 1);
              st64le(MD_CEXP, 0);
            }
          }
          cpy(MD_BND + k * 256, OB_BNDL, 256);
          st64le(e + 8, f | 4);
          st64le(MD_PK_OK, ld64le(MD_PK_OK) + 1);
        } else {
          if (pr == 0 - 2 && (f & 1) == 0) { st64le(MD_PK_404, 1); }
          st64le(e + 8, f | 8);
          st64le(MD_PK_FAIL, ld64le(MD_PK_FAIL) + 1);
        }
      } else {
        st64le(MD_PK_MISS, ld64le(MD_PK_MISS) + 1);
        if (ld64le(MD_PK_WHY) == 0) { st64le(MD_PK_WHY, 7); }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  zero(OB_BNDL, 256);
  return 0;
}

// marks the devices that already have a session (flag 2). 0 / -1 (job failed)
func md_sessions() {
  if (sess_open() < 0) { return ob_fail(0, OE_SESS.off, OE_SESS.len); }
  let n = ld64le(MD_N);
  let i = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 10) == 0) {
      let r = 0;
      if ((f & 1) != 0) { r = md_own_sess(e); }
      else {
        r = md_has_sess(md_sess_jid(e));
        if (r > 0) { st64le(e + 8, f | 2); }
      }
      if (r < 0) { wa_store::store_close(); return ob_fail(0, OE_SESSR.off, OE_SESSR.len); }
    }
    i += 1;
  }
  wa_store::store_close();
  return 0;
}

// Plans the fan-out of the claimed job: group members (w:g2), device list (usync), sessions, prekey bundles.
// 1 ready / 0 waiting for an IQ / -1 finished (failed)
func md_plan(now, th) {
  let grp = md_is_group(th);
  md_own(md_lm(th, grp));
  if (ld64le(MD_OK) == 0) {
    if (now < ld64le(MD_CEXP) && sp_len(th) == ld64le(MD_CTL) && ceq(sp_off(th), MD_CTH, sp_len(th)) != 0) {
      md_flag_own(th, grp);
      st64le(MD_OK, 1);
    } else if (grp != 0 && ld64le(MD_GOK) == 0) {
      return md_send_gm(now, th);
    } else if (ld64le(MD_FALL) != 0) {
      if (grp != 0) { return ob_fail(0, OE_USF.off, OE_USF.len); }
      st64le(MD_N, 0);
      md_dev_add(sp_off(th), sp_len(th), 0);
      // RS #724: no device list, but our phone still gets its copy when it has a session (no extra request for it)
      md_dev_add(MD_OWN, ld64le(MD_OWNL), 0);
      st64le(MD_PK_SOLO, 1);
      st64le(MD_OTRY, 1);
      md_list_done(th, grp);
    } else {
      return md_send_us(now, th, grp);
    }
  }
  let to_lid = 0;
  if (grp == 0) { to_lid = md_to_lid(th); md_own_ns(to_lid); }
  if (md_sessions() < 0) { return 0 - 1; }
  // RS #724 (B5): never run an own-only prekey IQ under MD_PK_SOLO=0 (20s fatal timeout, ignores MD_OCD),
  // and never batch own devices into a @lid contact request or while own-prekey cooldown MD_OCD is active.
  if (grp == 0 && ld64le(MD_PK_SOLO) == 0 && (to_lid != 0 || now < ld64le(MD_OCD) || md_missing_r() == 0)) {
    st64le(MD_PK_SOLO, 1);
  }
  if (md_missing() > 0 && ld64le(MD_BF) == 0) { return md_send_pk(now); }
  if (grp == 0) {
    let o = md_own_fetch(now);
    if (o != 0) { return o < 0 ? 0 - 1 : 0; }
  }
  return 1;
}

// ---- encrypt stage ----
func sd_wipe() {
  zero(OB_PAD, OB_BUF_CAP);
  zero(OB_PB, OB_BUF_CAP);
  zero(OB_PB2, OB_BUF_CAP);
  zero(OB_ENC, OB_BUF_CAP);
  zero(M_PRM, 352);
  return 0;
}

func sd_abort(cls, d, n) {
  wa_store::store_close();
  sd_wipe();
  return ob_fail(cls, d, n);
}

func sd_fail(code) {
  if (code == 0 - 1) { return sd_abort(0, OE_SESSR.off, OE_SESSR.len); }
  if (code == 0 - 2) { return sd_abort(0, OE_SESSW.off, OE_SESSW.len); }
  if (code == 0 - 3) { return sd_abort(2, OE_BNDL.off, OE_BNDL.len); }
  if (code == 0 - 5) { return sd_abort(1, OE_BIG.off, OE_BIG.len); }
  return sd_abort(0, OE_ENC.off, OE_ENC.len);
}

// <enc v="2" type="msg|pkmsg|skmsg" [mediatype]> OB_ENC[0..cl) </enc>; typ 0 msg / 1 pkmsg / 2 skmsg; wm = carry the mediatype
func sd_enc(p, typ, cl, wm) {
  let kind = ld64le(OB_MKIND);
  let na = 2;
  if (wm != 0 && kind >= 1 && kind <= 4) { na = 3; }
  p = tp_node(p, X_ENC.off, X_ENC.len, (na << 8) | 2);
  p = tp_a_cc(p, sp_mk(O_V.off, O_V.len), sp_mk(O_V2.off, O_V2.len));
  if (typ == 1) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_PKMSG.off, X_PKMSG.len)); }
  else if (typ == 2) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_SKMSG.off, X_SKMSG.len)); }
  else { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_MSGT.off, X_MSGT.len)); }
  if (na == 3) {
    if (kind == 1) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_IMG.off, O_T_IMG.len)); }
    else if (kind == 2) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_VID.off, O_T_VID.len)); }
    else if (kind == 3) { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_AUD.off, O_T_AUD.len)); }
    else { p = tp_a_cc(p, sp_mk(O_MEDIATYPE.off, O_MEDIATYPE.len), sp_mk(O_T_DOC.off, O_T_DOC.len)); }
  }
  p = tp_body_b(p, OB_ENC, cl);
  zero(OB_ENC, cl);
  return p;
}

// Encrypts mem[src..src+sn) with the session M_SESS[0..sl) of the address js into OB_ENC and stores the advanced session (M_SESS is wiped).
// (message type << 32) | length / -2 session write / -4 encryption failed
func sd_seal(js, sl, src, sn) {
  let er = wa_signal::sig_encrypt(sp_mk(M_SESS, sl), sp_mk(src, sn), sp_mk(M_SESS2, M_SESS_CAP), sp_mk(OB_ENC, OB_BUF_CAP));
  if (er < 0) { zero(M_SESS, sl); return 0 - 4; }
  let nl = wa_signal::sig_last_sess_len();
  let pr = wa_store::store_session_put(js, sp_mk(M_SESS2, nl), now_s());
  zero(M_SESS, sl);
  zero(M_SESS2, nl);
  if (pr < 0) { zero(OB_ENC, er & 0xFFFFFFFF); return 0 - 2; }
  return er;
}

// Encrypts mem[src..src+sn) for the device entry ei (existing session or X3DH from its bundle, saved back) and appends
// <to jid><enc/></to> (dir = 1: only the <enc/>, the legacy single-device layout). New p / -1 session read / -2 session write /
// -3 bundle unusable / -4 encryption failed
func sd_to(p, ei, src, pk) {
  let sn = pk & 0xFFFFFFFF;
  let wm = (pk >> 32) & 1;
  let dir = (pk >> 33) & 1;
  if (p - L_WB + sn + 512 > 0xF800) { return 0 - 5; }
  let e = MD_DEV + ei * 64;
  let jsp = md_sess_jid(e);
  let sl = wa_store::store_session_get(jsp, M_SESS, M_SESS_CAP);
  if (sl == 0 - 42) {
    if ((ld64le(e + 8) & 4) == 0) { return 0 - 3; }
    cpy(OB_BNDL, MD_BND + ei * 256, 256);
    sl = ob_session_new(jsp);
    zero(OB_BNDL, 256);
    if (sl == 0 - 2) { return 0 - 2; }
    if (sl <= 0) { return 0 - 3; }
  } else if (sl <= 0) { return 0 - 1; }
  let er = sd_seal(jsp, sl, src, sn);
  if (er < 0) { return er; }
  let typ = 0;
  if ((er >> 32) == 3) { typ = 1; st64le(MD_ANYPK, 1); }
  if (dir == 0) {
    p = tp_node(p, T_TO.off, T_TO.len, (1 << 8) | 3);
    p = tp_a_cm(p, sp_mk(O_JID.off, O_JID.len), sp_mk(e + 16, ld64le(e)));
    p = tp_body_cnt(p, 1);
  }
  return sd_enc(p, typ, er & 0xFFFFFFFF, wm);
}

// the sender-key distribution marker of device entry e under the group: 1 = it has NOT got our current SKDM yet
func sd_unmarked(th, e) {
  let jl = ld64le(e);
  let k = MD_KEYB + 64;
  mem[k] = 100;
  mem[k + 1] = 58;
  cpy(k + 2, e + 16, jl);
  let sl = wa_store::store_sender_key_get(th, sp_mk(k, jl + 2), M_SESS, 512);
  if (sl <= 0) { return 1; }
  let same = 0;
  if (sl == ld64le(MD_SKL) && ceq(M_SESS, MD_SKB, sl) != 0) { same = 1; }
  zero(M_SESS, sl);
  if (same != 0) { return 0; }
  return 1;
}

// pass 1: flag 16 on every usable device that gets a <to> in this stanza. Returns their count, MD_OWNUC = own devices among them (1:1)
func sd_need(th, grp) {
  st64le(MD_SENT + 16, 0);
  let n = ld64le(MD_N);
  let i = 0;
  let np = 0;
  let ow = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8) & 47;
    if ((f & 8) == 0 && (f & 6) != 0) {
      let need = 1;
      if (grp != 0) { need = sd_unmarked(th, e); }
      // group: a usable device that already holds our sender key can read the skmsg (MD_SENT+16 = how many)
      if (grp != 0 && need == 0) { st64le(MD_SENT + 16, ld64le(MD_SENT + 16) + 1); }
      if (need != 0) {
        f = f | 16;
        np += 1;
        if ((f & 1) != 0 && grp == 0) { ow += 1; }
      }
    }
    st64le(e + 8, f);
    i += 1;
  }
  st64le(MD_OWNUC, ow);
  return np;
}

// our own sender key of the group (own device jid) + its SKDM (MD_SKB / MD_SKL): loaded or created. 0 / -1
func gk_ensure(th) {
  let kl = ld64le(MD_OWNDL);
  cpy(MD_KEYB, MD_OWND, kl);
  mem[MD_KEYB + kl] = 35;
  let own = sp_mk(MD_OWND, kl);
  let ks = sp_mk(MD_KEYB, kl + 1);
  let sl = wa_store::store_sender_key_get(th, own, M_SESS, M_SESS_CAP);
  let kd = wa_store::store_sender_key_get(th, ks, MD_SKB, 128);
  if (sl > 0) { zero(M_SESS, sl); }
  if (sl > 0 && kd > 0) { st64le(MD_SKL, kd); return 0; }
  wa_crypto::rand(OB_NUMB, 4, 0, 0);
  let chain = ld32le(OB_NUMB) & 0x7FFFFFFF;
  let skl = wa_signal::sig_group_create(chain, 0, sp_mk(M_SESS2, 256), sp_mk(MD_SKB, 128));
  if (skl <= 0) { return 0 - 1; }
  let nl = wa_signal::sig_last_sess_len();
  let r1 = wa_store::store_sender_key_put(th, own, sp_mk(M_SESS2, nl), now_s());
  let r2 = wa_store::store_sender_key_put(th, ks, sp_mk(MD_SKB, skl), now_s());
  zero(M_SESS2, nl);
  if (r1 < 0 || r2 < 0) { return 0 - 1; }
  st64le(MD_SKL, skl);
  return 0;
}

// skmsg of the padded message OB_PAD[0..pl) into OB_ENC. Length / -1 key missing / -2 write / -4 encryption failed
func sd_skmsg(th, pl) {
  let own = sp_mk(MD_OWND, ld64le(MD_OWNDL));
  let sl = wa_store::store_sender_key_get(th, own, M_SESS, M_SESS_CAP);
  if (sl <= 0) { return 0 - 1; }
  let cl = wa_signal::sig_group_encrypt(sp_mk(M_SESS, sl), sp_mk(OB_PAD, pl), sp_mk(M_SESS2, M_SESS_CAP), sp_mk(OB_ENC, OB_BUF_CAP));
  zero(M_SESS, sl);
  if (cl < 0) { return 0 - 4; }
  let nl = wa_signal::sig_last_sess_len();
  let pr = wa_store::store_sender_key_put(th, own, sp_mk(M_SESS2, nl), now_s());
  zero(M_SESS2, nl);
  if (pr < 0) { zero(OB_ENC, cl); return 0 - 2; }
  return cl;
}

// padded Message{senderKeyDistributionMessage{groupId, axolotlSenderKeyDistributionMessage}} into OB_PB. Length / <= 0 error
func sd_alt_skdm(th) {
  wa_proto::pbw_init(OB_PW2, OB_ENC, OB_BUF_CAP, 0);
  let r = wa_proto::pbw_bytes(OB_PW2, 1, sp_off(th), sp_len(th));
  if (r >= 0) { r = wa_proto::pbw_bytes(OB_PW2, 2, MD_SKB, ld64le(MD_SKL)); }
  let il = wa_proto::pbw_pos(OB_PW2) - OB_ENC;
  wa_proto::pbw_init(OB_PW, OB_PB2, OB_BUF_CAP, 0);
  if (r >= 0) { r = wa_proto::pbw_bytes(OB_PW, 2, OB_ENC, il); }
  let ol = wa_proto::pbw_pos(OB_PW) - OB_PB2;
  zero(OB_ENC, il);
  if (r < 0) { zero(OB_PB2, ol); return 0 - 1; }
  let al = wa_signal::sig_wa_pad(sp_mk(OB_PB2, ol), OB_PB, OB_BUF_CAP, 0);
  zero(OB_PB2, ol);
  return al;
}

// padded Message{deviceSentMessage{destinationJid, message = OB_PB[0..pbl)}} into OB_PB (the plain message is consumed). Length / <= 0 error
func sd_alt_dsm(th, pbl) {
  wa_proto::pbw_init(OB_PW2, OB_ENC, OB_BUF_CAP, 0);
  let r = wa_proto::pbw_bytes(OB_PW2, 1, sp_off(th), sp_len(th));
  if (r >= 0) { r = wa_proto::pbw_bytes(OB_PW2, 2, OB_PB, pbl); }
  let il = wa_proto::pbw_pos(OB_PW2) - OB_ENC;
  wa_proto::pbw_init(OB_PW, OB_PB2, OB_BUF_CAP, 0);
  if (r >= 0) { r = wa_proto::pbw_bytes(OB_PW, 31, OB_ENC, il); }
  let ol = wa_proto::pbw_pos(OB_PW) - OB_PB2;
  zero(OB_ENC, il);
  if (r < 0) { zero(OB_PB2, ol); return 0 - 1; }
  let al = wa_signal::sig_wa_pad(sp_mk(OB_PB2, ol), OB_PB, OB_BUF_CAP, 0);
  zero(OB_PB2, ol);
  return al;
}

// pass 2: one <to> per flagged device (MD_WR written, MD_SENT of them for the contact). New p / negative sd_to code
// RS #724: the contact's devices come first; a copy for our own device that fails bundle/crypto is left out and never stops the message (stanza overflow -5 still aborts cleanly)
func sd_parts(p, dir, pl, al) {
  let grp = md_is_group(ld64le(OB_THREAD));
  st64le(MD_WR, 0);
  st64le(MD_SENT, 0);
  let n = ld64le(MD_N);
  let own = 0;
  while (own < 2) {
    let i = 0;
    while (i < n) {
      let e = MD_DEV + i * 64;
      let f = ld64le(e + 8);
      if ((f & 16) != 0 && (f & 1) == own) {
        let src = OB_PAD;
        let sn = pl;
        let wm = 1;
        if (grp != 0) { src = OB_PB; sn = al; wm = 0; }
        else if (own != 0) { src = OB_PB; sn = al; }
        let q = sd_to(p, i, src, sn | (wm << 32) | (dir << 33));
        if (q >= 0) {
          p = q;
          st64le(MD_WR, ld64le(MD_WR) + 1);
          if (own == 0) { st64le(MD_SENT, ld64le(MD_SENT) + 1); }
        } else if (dir == 0 && (q == 0 - 3 || (own != 0 && q != 0 - 5))) {
          // no usable bundle: this device did NOT get the SKDM, so it must not be marked as having it
          st64le(e + 8, f - 16);
        } else { return q; }
        if (p - L_WB > 0xF000) { return 0 - 5; }
      }
      i += 1;
    }
    own += 1;
  }
  return p;
}

// remembers (after a successful send) which devices got our SKDM
func sd_mark(th) {
  if (sess_open() < 0) { return 0; }
  let n = ld64le(MD_N);
  let i = 0;
  while (i < n) {
    let e = MD_DEV + i * 64;
    if ((ld64le(e + 8) & 16) != 0) {
      let jl = ld64le(e);
      let k = MD_KEYB + 64;
      mem[k] = 100;
      mem[k + 1] = 58;
      cpy(k + 2, e + 16, jl);
      wa_store::store_sender_key_put(th, sp_mk(k, jl + 2), sp_mk(MD_SKB, ld64le(MD_SKL)), now_s());
    }
    i += 1;
  }
  wa_store::store_close();
  return 0;
}

// RS #559: outer <message to> of a 1:1 stanza: the bare @lid when every copy for the contact goes to @lid device(s) of a phone-number chat (including
// the cached MD_CEXP msg #2+), else the chat. Needs the flags of sd_need. RS #724: also the destinationJid of the copies for our own devices.
func md_to(th) {
  let n = ld64le(MD_N);
  let i = 0;
  let first_r = 0;
  let all_lid = 1;
  while (i < n) {
    let e = MD_DEV + i * 64;
    let f = ld64le(e + 8);
    if ((f & 16) != 0 && (f & 1) == 0) {
      if (first_r == 0) { first_r = e; }
      if (!jid_is(e + 16, ld64le(e), X_LIDS.off, X_LIDS.len)) { all_lid = 0; }
    }
    i += 1;
  }
  if (first_r != 0 && all_lid != 0) {
    let bl = md_jid_bare(first_r + 16, ld64le(first_r), MD_JCAN);
    if (bl > 0) { return sp_mk(MD_JCAN, bl); }
    if (ld64le(MD_RLIDL) > 0) { return sp_mk(MD_RLID, ld64le(MD_RLIDL)); }
    return th;
  }
  if (ld64le(MD_LID_TRY) != 0 && ld64le(MD_RLIDL) > 0) { return sp_mk(MD_RLID, ld64le(MD_RLIDL)); }
  return th;
}

// Builds, encrypts and sends the message. 0 sent (waiting for ack or for an IQ) / -1 finished (failed)
func ob_send(now) {
  let kind = ld64le(OB_MKIND);
  let th = ld64le(OB_THREAD);
  if (kind != 0 && kind != 9) { ob_prep(); }
  let mp = md_plan(now, th);
  if (mp <= 0) { return mp; }
  let grp = md_is_group(th);
  let br = ob_build();
  if (br == 0 - 2) { return ob_fail(1, OE_LONG.off, OE_LONG.len); }
  if (br == 0 - 3) { return ob_fail(1, OE_EMPTY.off, OE_EMPTY.len); }
  if (br < 0) { return ob_fail(1, OE_BUILD.off, OE_BUILD.len); }
  let pbl = ld64le(OB_PBLEN);
  let pl = wa_signal::sig_wa_pad(sp_mk(OB_PB, pbl), OB_PAD, OB_BUF_CAP, 0);
  if (pl <= 0) { zero(OB_PB, pbl); return ob_fail(0, OE_PAD.off, OE_PAD.len); }
  if (sess_open() < 0) { sd_wipe(); return ob_fail(0, OE_SESS.off, OE_SESS.len); }
  if (grp != 0) {
    if (gk_ensure(th) < 0) { return sd_abort(0, OE_SESSW.off, OE_SESSW.len); }
  }
  let np = sd_need(th, grp);
  let mto = th;
  if (grp == 0) { mto = md_to(th); }
  let want = 0;
  if (grp != 0 && np > 0) { want = 1; }
  if (grp == 0 && ld64le(MD_OWNUC) > 0) { want = 1; }
  let al = 0;
  if (want != 0) {
    if (grp != 0) { al = sd_alt_skdm(th); } else { al = sd_alt_dsm(mto, pbl); }
    if (al <= 0) { return sd_abort(0, OE_PAD.off, OE_PAD.len); }
  }
  if (pbl > al) { zero(OB_PB + al, pbl - al); }
  let rnp = np - ld64le(MD_OWNUC);
  if (grp == 0 && rnp <= 0) {
    dl_ob_pke(th, np);
    if (ld64le(MD_NO_WA) != 0 || ld64le(MD_PK_404) != 0) {
      return sd_abort(2, OE_NOWA.off, OE_NOWA.len);
    }
    return sd_abort(1, OE_PKE.off, OE_PKE.len);
  }
  st64le(MD_ANYPK, 0);
  let dir = 0;
  if (grp == 0 && np == 1 && ld64le(MD_OWNUC) == 0) {
    let n = ld64le(MD_N);
    let i = 0;
    while (i < n) {
      let e = MD_DEV + i * 64;
      if ((ld64le(e + 8) & 16) != 0) {
        if (ld64le(e) == sp_len(mto) && ceq(e + 16, sp_off(mto), sp_len(mto)) != 0) { dir = 1; }
        break;
      }
      i += 1;
    }
  }
  ob_pmid_new();
  let na = 3;
  if (grp != 0 && ld64le(MD_ALM) != 0) { na = 4; }
  let p = tp_node(L_WB, T_MESSAGE.off, T_MESSAGE.len, (na << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), sp_mk(OB_PMID, 24));
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), mto);
  if (kind == 0) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(O_T_TXT.off, O_T_TXT.len)); }
  else if (kind == 9) { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(O_T_REACT.off, O_T_REACT.len)); }
  else { p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(O_MEDIA.off, O_MEDIA.len)); }
  if (na == 4) { p = tp_a_cc(p, sp_mk(U_ADDRM.off, U_ADDRM.len), sp_mk(U_LIDM.off, U_LIDM.len)); }
  let cntp = p;
  p = tp_body_cnt(p, 0);
  let nch = 0;
  st64le(MD_WR, 0);
  if (dir != 0) {
    p = sd_parts(p, 1, pl, al);
    if (p < 0) { return sd_fail(p); }
    nch += 1;
  } else if (np > 0) {
    let p0 = p;
    p = tp_node(p, U_PARTS.off, U_PARTS.len, 3);
    let pcnt = p;
    p = tp_body_cnt(p, 0);
    p = sd_parts(p, 0, pl, al);
    if (p < 0) { return sd_fail(p); }
    let wr = ld64le(MD_WR);
    // 1:1: not one device of the contact got a copy (bundle error / absent / bad signature) -> the message would be lost silently
    if (grp == 0 && ld64le(MD_SENT) == 0) { return sd_abort(2, OE_BNDL.off, OE_BNDL.len); }
    st32be(pcnt, wr);
    if (wr == 0) { p = p0; } else { nch += 1; }
  }
  // group: nobody can read the skmsg (no device got the SKDM now and none had it before) -> the message would be lost silently
  if (grp != 0 && ld64le(MD_WR) == 0 && ld64le(MD_SENT + 16) == 0) { return sd_abort(2, OE_BNDL.off, OE_BNDL.len); }
  if (grp != 0) {
    let cl = sd_skmsg(th, pl);
    if (cl < 0) { return sd_fail(cl); }
    if (p - L_WB + cl + 256 > 0xF800) { zero(OB_ENC, cl); return sd_abort(1, OE_BIG.off, OE_BIG.len); }
    p = sd_enc(p, 2, cl, 1);
    nch += 1;
  }
  if (ld64le(MD_ANYPK) != 0) {
    let dil = sup_device_identity(OB_PB2, OB_BUF_CAP);
    if (dil > 0 && p - L_WB + dil + 64 > 0xF800) { zero(OB_PB2, dil); return sd_abort(1, OE_BIG.off, OE_BIG.len); }
    if (dil > 0) {
      p = tp_node(p, X_DEVID.off, X_DEVID.len, 2);
      p = tp_body_b(p, OB_PB2, dil);
      zero(OB_PB2, dil);
      nch += 1;
    }
  }
  if (p - L_WB > 0xF800) { return sd_abort(1, OE_BIG.off, OE_BIG.len); }
  st32be(cntp, nch);
  wa_store::store_close();
  let sr = wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
  zero(OB_PAD, pl);
  zero(OB_PB, pbl > al ? pbl : al);
  if (sr < 0) { return ob_fail(0, OE_SEND.off, OE_SEND.len); }
  if (grp == 0) {
    dl_ob_tx(th, jid_is(sp_off(mto), sp_len(mto), X_LIDS.off, X_LIDS.len));
    if (kind != 9) { rr_record_mto(OB_PMID, 24, sp_off(mto), sp_len(mto)); }
  }
  st64le(OB_ST, 3);
  st64le(OB_DL, now + 30000);
  return 0;
}

// Runs the claimed job as far as it can go without waiting. 0 waiting / -1 finished
func ob_run(now) {
  let th = ld64le(OB_THREAD);
  if (th == 0 || sp_len(th) == 0) { return ob_fail(1, OE_NOTHREAD.off, OE_NOTHREAD.len); }
  if (jid_is(sp_off(th), sp_len(th), X_BC.off, X_BC.len) || jid_is(sp_off(th), sp_len(th), X_NL.off, X_NL.len)) {
    return ob_fail(1, OE_UNSUP.off, OE_UNSUP.len);
  }
  th = ob_norm_thread(th);
  if (th == 0) { return ob_fail(2, OE_BADJID.off, OE_BADJID.len); }
  st64le(OB_THREAD, th);
  let kind = ld64le(OB_MKIND);
  if (kind != 9) {
    kind = ob_mkind();
    st64le(OB_MKIND, kind);
  }
  if (kind != 0 && kind != 9 && ld64le(OB_DPATH) == 0) {
    let m = ob_media(now);
    if (m <= 0) { return 0; }
  }
  return ob_send(now);
}

// ======================= stanza handlers =======================
// <iq> answer for the media_conn / prekey / usync / group metadata request in flight
func ob_on_iq(n) {
  if (of_on_iq(n) != 0) { return 0; }
  if (gs_on_iq(n) != 0) { return 0; }
  if (ax_on_iq(n) != 0) { return 0; }
  if (av_on_iq(n) != 0) { return 0; }
  if (rr_on_iq(n) != 0) { return 0; }
  let st = ld64le(OB_ST);
  if (st != 1 && st != 2 && st != 5 && st != 6) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0) { return 0; }
  let il = ld64le(OB_IQL);
  if (sp_len(iv) != il || ceq(sp_off(iv), OB_IQID, il) == 0) { return 0; }
  let th = ld64le(OB_THREAD);
  let grp = md_is_group(th);
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), O_ERROR.off, O_ERROR.len)) {
    let iqe = md_iq_err_code(n);
    if (st == 1) { ob_fail(0, OE_MCF.off, OE_MCF.len); return 0; }
    if (st == 6) { ob_fail(0, OE_GMF.off, OE_GMF.len); return 0; }
    // prekey batch refused / usync refused: log PII-safe diagnostics and retry solo/LID when possible
    if (st == 5) {
      st64le(MD_US_ERR, iqe);
      st64le(MD_FALL, 1);
      dl_ob_usync(th, iqe, 0 - 1, 0);
    } else if (st == 2) {
      st64le(MD_PK_IQE, iqe);
      dl_ob_pk(th, iqe);
      if (ld64le(MD_PK_SOLO) == 2) {
        md_own_done();
      } else if (grp == 0 && ld64le(MD_PK_SOLO) == 0 && ld64le(MD_PK_HASO) != 0) {
        st64le(MD_PK_SOLO, 1);
        st64le(MD_BF, 0);
      } else if (grp == 0 && iqe == 404 && ld64le(MD_PK_HASO) == 0) {
        st64le(MD_PK_404, 1);
      } else if (grp == 0 && ld64le(MD_LID_TRY) == 0 && ld64le(MD_RLIDL) > 0 && ld64le(MD_NO_WA) == 0 && ld64le(MD_PK_404) == 0 && md_rdev_usable() == 0) {
        md_switch_to_lid(th);
      }
    }
    st64le(OB_ST, 4);
    return 0;
  }
  if (st == 1) {
    if (ob_parse_mc(n) < 0) { ob_fail(0, OE_MCI.off, OE_MCI.len); return 0; }
  } else if (st == 2) {
    md_parse_bundles(n);
    dl_ob_pk(th, 0);
    if (ld64le(MD_PK_SOLO) == 2) { md_own_done(); }
    else if (grp == 0 && md_rdev_usable() == 0 && ld64le(MD_LID_TRY) == 0 && ld64le(MD_RLIDL) > 0 && ld64le(MD_NO_WA) == 0 && ld64le(MD_PK_404) == 0) {
      md_switch_to_lid(th);
    }
  } else if (st == 5) {
    let ur = md_parse_usync(n);
    if (ur == 0 - 2) { dl_ob_usync(th, 0, ur, md_rdev_count()); ob_fail(1, OE_MANY.off, OE_MANY.len); return 0; }
    if (ur < 0) { st64le(MD_FALL, 1); dl_ob_usync(th, 0, ur, 0); }
    else { md_list_done(th, grp); dl_ob_usync(th, 0, 0, md_rdev_count()); }
  } else {
    let gr = md_parse_group(n);
    if (gr == 0 - 2) { ob_fail(1, OE_MANY.off, OE_MANY.len); return 0; }
    if (gr == 0 - 3) { ob_fail(1, OE_GEMPTY.off, OE_GEMPTY.len); return 0; }
    if (gr < 0) { ob_fail(0, OE_GMF.off, OE_GMF.len); return 0; }
    st64le(MD_GOK, 1);
  }
  st64le(OB_ST, 4);
  return 0;
}

// <ack id class="message" [error]/> for the message in flight
func ob_on_ack(n) {
  if (ld64le(OB_ST) != 3) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0 || sp_len(iv) != 24 || ceq(sp_off(iv), OB_PMID, 24) == 0) { return 0; }
  let cl = tp_attr(n, X_CLASS.off, X_CLASS.len);
  if (cl >= 0 && eq_mem_cd(sp_off(cl), sp_len(cl), T_MESSAGE.off, T_MESSAGE.len) == 0) { return 0; }
  let er = tp_attr(n, O_ERROR.off, O_ERROR.len);
  if (er >= 0) {
    let code = js_int(sp_off(er), sp_len(er));
    if (code == 401 || code == 403) { ob_fail(4, OE_A401.off, OE_A401.len); }
    else { ob_fail(1, OE_ACKE.off, OE_ACKE.len); }
    return 0;
  }
  if (md_is_group(ld64le(OB_THREAD)) != 0) { sd_mark(ld64le(OB_THREAD)); }
  if (ld64le(OB_MKIND) == 9) { rx_done(); }
  else {
    wa_db_bridge::db_ob_complete(sp_mk(OB_PMID, 24));
    wa_db_bridge::db_close();
  }
  zero(OB_KEYS, 256);
  st64le(OB_ST, 0);
  st64le(OB_NC, now_ms());
  return 0;
}

// the connection went away: the job in flight is released (transient) or marked ambiguous when it may have been sent
func ob_conn_lost(hard) {
  gs_reset();
  ax_reset();
  av_reset();
  rr_reset(hard);
  st64le(OB_MCEXP, 0);
  st64le(MD_CEXP, 0);
  st64le(MD_OCD, 0);
  let st = ld64le(OB_ST);
  if (st == 0) { return 0; }
  if (st == 3) { ob_fail(3, OE_LOSTA.off, OE_LOSTA.len); }
  else { ob_fail(0, OE_LOST.off, OE_LOST.len); }
  return 0;
}


// RS #569: per-account poll jitter 100..300 ms to avoid SQLite WAL write contention across parallel workers.
func ob_jitter_ms() {
  let a = ld64le(ST_PIN_ACC);
  if (a <= 0) { a = ld64le(SUP_ACC); }
  if (a <= 0) { return 200; }
  return 100 + (((a * 73 + ld64le(ST_PID)) & 0x7FFFFFFF) % 201);
}

// ======================= campaigns (B4) =======================
// Idle step of the outbox: lets the campaign engine queue the next recipient (pacing: random delay between messages, pause after a burst).
func camp_tick(now) {
  if (now < ld64le(CP_NEXT)) { return 0; }
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { return 0; }
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0 && acc != pin) { return 0; }
  let r = wa_db_bridge::db_camp_step(acc);
  wa_db_bridge::db_close();
  if (r == 0 || r == 3 || r < 0) { st64le(CP_NEXT, now + 1000); return 0; }
  if (r == 2) { return 0; }
  let mn = ld64le(CP_MIN);
  if (mn < 1) { mn = 1; }
  let mx = ld64le(CP_MAX);
  if (mx < mn) { mx = mn; }
  if (mx > 3600) { mx = 3600; }
  if (mn > mx) { mn = mx; }
  let d = mn;
  if (mx > mn) {
    wa_crypto::rand(OB_NUMB, 4, 0, 0);
    d = mn + ld32le(OB_NUMB) % (mx - mn + 1);
  }
  let bl = ld64le(CP_BURST);
  if (bl < 1) { bl = 1; }
  if (bl > 100) { bl = 100; }
  let cnt = ld64le(CP_CNT) + 1;
  if (cnt >= bl) {
    cnt = 0;
    let ps = ld64le(CP_PAUSE);
    if (ps > d) { d = ps; }
    if (d > 86400) { d = 86400; }
  }
  st64le(CP_CNT, cnt);
  st64le(CP_NEXT, now + d * 1000);
  return 0;
}

// driven by the supervisor on every online tick (now = monotonic ms)
func ob_tick(now) {
  if (ld64le(OB_HALT) != 0) { return 0; }
  if (ld64le(OB_BOOT) == 0) {
    st64le(OB_BOOT, 1);
    wa_db_bridge::db_ob_recover();
    wa_db_bridge::db_close();
    wa_db_bridge::db_camp_recover();
    wa_db_bridge::db_close();
  }
  gs_guard(now);
  ax_guard(now);
  av_guard(now);
  let st = ld64le(OB_ST);
  if (st == 0) {
    if (rr_step(now) != 0) { return 0; }
    if (now < ld64le(OB_NC)) { return 0; }
    st64le(OB_NC, now + ob_jitter_ms());
    let acc = ld64le(SUP_ACC);
    if (acc <= 0) { return 0; }
    let pin = ld64le(ST_PIN_ACC);
    if (pin > 0 && acc != pin) { return 0; }
    if (rx_start(now) != 0) { return 0; }
    let r = wa_db_bridge::db_ob_peek(acc);
    if (r <= 0) { wa_db_bridge::db_close(); camp_tick(now); if (gs_tick(now) != 0) { return 0; } if (ax_tick(now) != 0) { return 0; } return av_tick(now); }
    r = wa_db_bridge::db_ob_claim(acc);
    wa_db_bridge::db_close();
    if (r <= 0) { return 0; }
    st64le(OB_MKIND, 0);
    st64le(OB_BOK, 0);
    st64le(OB_PBLEN, 0);
    st64le(OB_DPATH, 0);
    md_job_reset();
    return ob_run(now);
  }
  if (st == 4) { return ob_run(now); }
  if (now > ld64le(OB_DL)) {
    if (st == 3) { ob_fail(3, OE_TMOA.off, OE_TMOA.len); }
    else if (st == 5) { st64le(MD_FALL, 1); st64le(OB_ST, 4); }
    else if (st == 2 && ld64le(MD_PK_SOLO) == 2) { dl_ob_pk(ld64le(OB_THREAD), 0 - 1); md_own_done(); st64le(OB_ST, 4); }   // RS #724: no answer
    else { ob_fail(0, OE_TMO.off, OE_TMO.len); }
  }
  return 0;
}
