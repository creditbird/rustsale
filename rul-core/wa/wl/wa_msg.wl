// RS #385 M4a step 4: inbound messaging layer (textually included into wa_domain_ops, after wa_sup.wl).
// <message> stanza -> Signal decrypt (pkmsg / msg / skmsg + SenderKey SKDM) -> unpad -> waproto unwrap/decode ->
// normalized record (M_REC) -> wa_db_bridge::db_ingest_msg(); <receipt> stanza -> wa_db_bridge::db_ingest_receipt().
// Parity: crates/rustsale-core/src/conversation/whatsapp/{phone.rs,normalizer.rs}.

data X_ENC str "enc";
data X_PLAINTEXT str "plaintext";
data X_PKMSG str "pkmsg";
data X_MSGT str "msg";
data X_SKMSG str "skmsg";
data X_FROM str "from";
data X_PART str "participant";
data X_NOTIFY str "notify";
data X_TT str "t";
data X_ITEM str "item";
data X_GJ str "@g.us";
data X_BC str "@broadcast";
data X_NL str "@newsletter";
data X_CUS str "@c.us";
data X_SWAJ str "@s.whatsapp.net";
data X_CLASS str "class";
data X_CATEGORY str "category";
data X_PEER str "peer";
data X_LIDS str "@lid";
data X_DOTLID str ".lid";
data X_SPN str "sender_pn";
data X_PPN str "participant_pn";
data X_RECIP str "recipient";
data X_RPN str "recipient_pn";
data X_NOTIF str "notification";
data X_RETRY str "retry";
data X_RCOUNT str "count";
data X_RV str "v";
data X_RERR str "error";
data X_ONE str "1";
data X_COUNT str "count";
data X_KEYS str "keys";
data X_DEVID str "device-identity";
data X_ZERO str "0";
data X_TEXTT str "text";
data X_B64T str "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// top-level Message field numbers of the scan slots 0..19 (conv, skdm, ext, image, video, audio, doc, sticker, reaction, protocol, 10 wrappers)
data X_SLOTF hex "010206030908071a2e0c2825373b353a1f3e4368";
// media role table: type_idx(0 image,1 video,2 audio,3 doc,4 sticker) * 32 + field -> role
data X_ROLES hex "00010203040506070809000a000000000b0d0000000000000000000000000000000102040500080300060709000a00000b0d00000000000000000000000000000001020405000008090a000000000000000d00000000000000000000000000000001020e040500080c090a00000000000b0d000003000000000000000000000000010409080206070a050000000000000b0d0000000000000000000000000000";
data X_TNAMES str "imagevideoaudiofilesticker";
data X_TOFF hex "00050a0f13";
data X_TLEN hex "0505050407";
data X_MIMES str "image/jpegvideo/mp4audio/oggapplication/octet-streamimage/webp";
data X_MOFF hex "000a131c34";
data X_MLEN hex "0a0909180a";
data X_DJPG str "data:image/jpeg;base64,";
data X_DPNG str "data:image/png;base64,";
data X_MN1 str "{\"j\":";
data X_MN2 str ",\"u\":\"";
data X_MN3 str "\",\"p\":";
data X_MN4 str ",\"l\":";
data X_M1 str "{\"media_type\":\"";
data X_M_MIME str ",\"mime_type\":";
data X_M_DP str ",\"direct_path\":";
data X_M_KEY str ",\"media_key\":\"";
data X_M_SHA str ",\"file_sha256\":\"";
data X_M_ESHA str ",\"file_enc_sha256\":\"";
data X_M_W str ",\"width\":";
data X_M_H str ",\"height\":";

const G_GRP = 0x006B0310;    // span: SenderKey group id (from) or 0
const G_SND = 0x006B0318;    // span: SenderKey sender (participant, or from for a DM)
const G_MNJ = 0x006B0340;    // RS #442: [jid off, user len, jid len] of the mention being emitted
const G_ADDR = 0x006B0320;   // span: Signal address (participant if present else from)
const MSG_MAX_TEXT = 60000;
const MSG_MAX_THUMB = 36000;

// ---------- string arena ----------
func str_alloc(n) {
  let p = ld64le(G_SP);
  if (n < 0 || p + n > M_STR_END) { st64le(G_ERR, 1); return 0; }
  st64le(G_SP, p + n);
  return p;
}
func str_keep(o, n) {
  let d = str_alloc(n + 1);
  if (d == 0) { return 0; }
  if (n > 0) { cpy(d, o, n); }
  mem[d + n] = 0;
  return sp_mk(d, n);
}
func str_cd(d, n) {
  let p = str_alloc(n + 1);
  if (p == 0) { return 0; }
  ap_cd(p, d, n);
  mem[p + n] = 0;
  return sp_mk(p, n);
}
func keep_text(sp) {
  let n = sp_len(sp);
  if (n > MSG_MAX_TEXT) { n = MSG_MAX_TEXT; }
  return str_keep(sp_off(sp), n);
}

// ---------- base64 (standard, padded) ----------
func b64e(src, n, dst) {
  let i = 0; let p = dst;
  while (i + 3 <= n) {
    let v = (mem[src + i] << 16) | (mem[src + i + 1] << 8) | mem[src + i + 2];
    mem[p] = cd[X_B64T.off + ((v >> 18) & 63)];
    mem[p + 1] = cd[X_B64T.off + ((v >> 12) & 63)];
    mem[p + 2] = cd[X_B64T.off + ((v >> 6) & 63)];
    mem[p + 3] = cd[X_B64T.off + (v & 63)];
    p += 4; i += 3;
  }
  let rem = n - i;
  if (rem == 1) {
    let v1 = mem[src + i] << 16;
    mem[p] = cd[X_B64T.off + ((v1 >> 18) & 63)];
    mem[p + 1] = cd[X_B64T.off + ((v1 >> 12) & 63)];
    mem[p + 2] = 61; mem[p + 3] = 61;
    p += 4;
  }
  if (rem == 2) {
    let v2 = (mem[src + i] << 16) | (mem[src + i + 1] << 8);
    mem[p] = cd[X_B64T.off + ((v2 >> 18) & 63)];
    mem[p + 1] = cd[X_B64T.off + ((v2 >> 12) & 63)];
    mem[p + 2] = cd[X_B64T.off + ((v2 >> 6) & 63)];
    mem[p + 3] = 61;
    p += 4;
  }
  return p;
}

// ---------- JIDs ----------
func jid_is(o, n, d, dn) {
  if (n < dn) { return 0; }
  return eq_mem_cd(o + n - dn, dn, d, dn);
}
// user@server with ':device' / '.agent' cut from the user part, '@c.us' -> '@s.whatsapp.net'. Returns an arena span or 0.
func jid_norm(o, n) {
  let at = 0; let found = 0;
  while (at < n) {
    if (mem[o + at] == 64) { found = 1; break; }
    at += 1;
  }
  if (found == 0) { return str_keep(o, n); }
  let ul = 0;
  while (ul < at) {
    let c = mem[o + ul];
    if (c == 58 || c == 46) { break; }
    ul += 1;
  }
  let sl = n - at;
  let dst = str_alloc(ul + sl + 24);
  if (dst == 0) { return 0; }
  cpy(dst, o, ul);
  let p = dst + ul;
  if (eq_mem_cd(o + at, sl, X_CUS.off, X_CUS.len)) { p = ap_cd(p, X_SWAJ.off, X_SWAJ.len); }
  else { cpy(p, o + at, sl); p += sl; }
  mem[p] = 0;
  st64le(G_SP, p + 1);
  return sp_mk(dst, p - dst);
}
// digits of a normalized user JID on s.whatsapp.net with 7..15 digits, else 0
func jid_phone(js) {
  let o = sp_off(js); let n = sp_len(js);
  let ul = jid_digits(o, n);
  if (ul < 7 || ul > 15) { return 0; }
  if (!eq_mem_cd(o + ul, n - ul, X_SWAJ.off, X_SWAJ.len)) { return 0; }
  return sp_mk(o, ul);
}
// numeric user part of a JID or -1
func jid_user_num(o, n) {
  let dl = jid_digits(o, n);
  if (dl < 5 || dl > 18) { return 0 - 1; }
  let v = 0; let i = 0;
  while (i < dl) { v = v * 10 + (mem[o + i] - 48); i += 1; }
  return v;
}


// RS #465: true when the JID is one of OUR OWN users (domain aware: phone number only on @s.whatsapp.net, LID only on @lid)
func is_own_jid(o, n) {
  let u = jid_user_num(o, n);
  if (u <= 0) { return 0; }
  // @lid and @hosted.lid carry a LID user; @s.whatsapp.net, @c.us and @hosted carry the phone number
  if (jid_is(o, n, X_LIDS.off, X_LIDS.len) || (n > 4 && eq_mem_cd(o + n - 4, 4, X_DOTLID.off, X_DOTLID.len))) { if (ld64le(SUP_LID) > 0 && u == ld64le(SUP_LID)) { return 1; } return 0; }
  // any other domain (@s.whatsapp.net, @c.us, @hosted for Business Cloud-API devices): the user part is the phone number
  if (ld64le(SUP_USER) > 0 && u == ld64le(SUP_USER)) { return 1; }
  return 0;
}
// RS #465: a usable phone-number JID attribute span (numeric user on @s.whatsapp.net, <= 200 B)
func pn_attr_ok(sp) {
  if (sp < 0 || sp_len(sp) <= 0 || sp_len(sp) > 200) { return 0; }
  if (!jid_is(sp_off(sp), sp_len(sp), X_SWAJ.off, X_SWAJ.len)) { return 0; }
  if (jid_user_num(sp_off(sp), sp_len(sp)) <= 0) { return 0; }
  return 1;
}

// ---------- protobuf helpers ----------
// first LEN field `fno` of the message at span sp: its span or 0
func pb_find(sp, fno, cur) {
  pb_init(cur, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(cur, 0, 0, 0);
    if (r <= 0) { return 0; }
    if (ld64le(cur + 24) == fno && ld64le(cur + 32) == 2) { return sp_mk(ld64le(cur + 40), ld64le(cur + 48)); }
  }
  return 0;
}
// first varint field `fno` or -1
func pb_getv(sp, fno, cur) {
  pb_init(cur, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(cur, 0, 0, 0);
    if (r <= 0) { return 0 - 1; }
    if (ld64le(cur + 24) == fno && ld64le(cur + 32) == 0) { return ld64le(cur + 16); }
  }
  return 0 - 1;
}

// records the first LEN field of every interesting top-level Message field in M_SC (u64 span slots)
func msg_scan(sp) {
  zero(M_SC, 256);
  let c = M_CUR;
  pb_init(c, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    if (ld64le(c + 32) == 2) {
      let f = ld64le(c + 24);
      let i = 0;
      while (i < 20) {
        if (cd[X_SLOTF.off + i] == f) {
          if (ld64le(M_SC + i * 8) == 0) { st64le(M_SC + i * 8, sp_mk(ld64le(c + 40), ld64le(c + 48))); }
          break;
        }
        i += 1;
      }
    }
  }
  return 0;
}

// SenderKeyDistributionMessage {1 groupId, 2 axolotlBytes} -> sender key store
func skdm_store(ssp) {
  let ax = pb_find(ssp, 2, M_CUR + 64);
  if (ax == 0 || sp_len(ax) == 0) { return 0; }
  let grp = ld64le(G_GRP);
  if (grp == 0) { grp = pb_find(ssp, 1, M_CUR + 64); }
  if (grp == 0 || sp_len(grp) == 0) { return 0; }
  let sl = wa_signal::sig_group_process_skdm(ax, sp_mk(M_SESS2, M_SESS_CAP), 0, 0);
  if (sl <= 0) { return 0; }
  wa_store::store_sender_key_put(grp, ld64le(G_SND), sp_mk(M_SESS2, sl), now_s());
  zero(M_SESS2, sl);
  return 1;
}

// strips up to 10 wrapper layers (ephemeral, viewOnce*, documentWithCaption, edited, deviceSent, ...), storing every SKDM on the way.
// Returns the innermost layer; M_SC holds the scan of that layer.
func msg_unwrap(sp) {
  let depth = 0;
  while (1) {
    msg_scan(sp);
    let sk = ld64le(M_SC + 8);
    if (sk != 0 && ld64le(G_HIST) == 0) { skdm_store(sk); }
    let w = 10; let found = 0;
    while (w < 20) {
      if (ld64le(M_SC + w * 8) != 0) { found = 1; break; }
      w += 1;
    }
    if (found == 0 || depth >= 10) { return sp; }
    let ifn = 1;
    if (w == 16) { ifn = 2; }
    let inner = pb_find(ld64le(M_SC + w * 8), ifn, M_CUR + 128);
    if (inner == 0) { return sp; }
    sp = inner;
    depth += 1;
  }
  return sp;
}

// ---------- RS #442: contextInfo.mentionedJid (field 15, repeated) -> RC_MJ ----------
// UTF-16 code units of the UTF-8 bytes mem[o .. o+n)
func mn_u16(o, n) {
  let u = 0; let i = 0;
  while (i < n) {
    let b = mem[o + i];
    if (b < 128) { u += 1; }
    else {
      if (b >= 240) { u += 2; }
      else { if (b >= 192) { u += 1; } }
    }
    i += 1;
  }
  return u;
}
func mn_eq(a, b, n) {
  let i = 0;
  while (i < n) {
    if (mem[a + i] != mem[b + i]) { return 0; }
    i += 1;
  }
  return 1;
}
// jid made of [0-9A-Za-z@._:-] only (JSON / SQL safe)
func mn_safe(o, n) {
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    let ok = 0;
    if (c >= 48 && c <= 58) { ok = 1; }
    if (c >= 65 && c <= 90) { ok = 1; }
    if (c >= 97 && c <= 122) { ok = 1; }
    if (c == 64 || c == 46 || c == 95 || c == 45) { ok = 1; }
    if (ok == 0) { return 0; }
    i += 1;
  }
  return 1;
}
// every whole-word "@<user>" of the text -> one JSON entry (position in UTF-16 units); returns the new end
func mn_emit(p, buf, to, tn) {
  let jo = ld64le(G_MNJ); let ul = ld64le(G_MNJ + 8); let jl = ld64le(G_MNJ + 16); let uo = jo;
  let i = 0; let u16 = 0; let b = 0; let c = 0; let nx = 0;
  while (i < tn) {
    b = mem[to + i];
    if (b == 64 && i + 1 + ul <= tn && p - buf < 3800) {
      if (mn_eq(to + i + 1, uo, ul) == 1) {
        nx = 0;
        if (i + 1 + ul < tn) {
          c = mem[to + i + 1 + ul];
          if (c >= 48 && c <= 57) { nx = 1; }
        }
        if (nx == 0) {
          if (p - buf > 1) { mem[p] = 44; p += 1; }
          p = ap_cd(p, X_MN1.off, X_MN1.len);
          p = ap_jstr(p, jo, jl);
          p = ap_cd(p, X_MN2.off, X_MN2.len);
          p = ap_mem(p, uo, ul);
          p = ap_cd(p, X_MN3.off, X_MN3.len);
          p = ap_i(p, u16);
          p = ap_cd(p, X_MN4.off, X_MN4.len);
          p = ap_i(p, 1 + ul);
          mem[p] = 125;
          p += 1;
        }
      }
    }
    if (b < 128) { u16 += 1; }
    else {
      if (b >= 240) { u16 += 2; }
      else { if (b >= 192) { u16 += 1; } }
    }
    i += 1;
  }
  return p;
}
// contextInfo span cx -> RC_MJ (needs RC_TEXT already set). Jids whose "@<digits>" is not in the text yield no entry.
func rec_mentions(cx) {
  let tx = ld64le(RC_TEXT);
  if (tx == 0 || sp_len(tx) == 0) { return 0; }
  let buf = 0; let p = 0;
  let c = M_CUR + 192;
  pb_init(c, sp_off(cx), sp_len(cx), 0);
  let seen = 0;
  while (seen < 64) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    if (ld64le(c + 24) == 15 && ld64le(c + 32) == 2) {
      seen += 1;
      let jo = ld64le(c + 40); let jl = ld64le(c + 48);
      let ul = 0;
      while (ul < jl && mem[jo + ul] != 64 && mem[jo + ul] != 58) { ul += 1; }
      let dg = 1; let k = 0;
      while (k < ul) {
        if (mem[jo + k] < 48 || mem[jo + k] > 57) { dg = 0; }
        k += 1;
      }
      if (jl <= 80 && ul >= 1 && ul <= 20 && dg == 1 && mn_safe(jo, jl) == 1) {
        if (buf == 0) {
          buf = str_alloc(4096);
          if (buf == 0) { return 0; }
          mem[buf] = 91;
          p = buf + 1;
        }
        st64le(G_MNJ, jo); st64le(G_MNJ + 8, ul); st64le(G_MNJ + 16, jl);
        p = mn_emit(p, buf, sp_off(tx), sp_len(tx));
      }
    }
  }
  if (buf != 0 && p - buf > 1) {
    mem[p] = 93;
    mem[p + 1] = 0;
    st64le(RC_MJ, sp_mk(buf, p + 1 - buf));
  }
  return 0;
}

// ---------- record builders ----------
func rec_ctx(cx) {
  if (cx == 0) { return 0; }
  let q = pb_find(cx, 1, M_CUR + 64);
  if (q != 0 && sp_len(q) > 0) { st64le(RC_QID, str_keep(sp_off(q), sp_len(q))); }
  let q2 = pb_find(cx, 2, M_CUR + 64);
  if (q2 != 0 && sp_len(q2) > 0) { st64le(RC_QPART, str_keep(sp_off(q2), sp_len(q2))); }
  rec_mentions(cx);
  return 0;
}

func rec_text(tx) {
  st64le(RC_KIND, 0);
  st64le(RC_TEXT, keep_text(tx));
  st64le(RC_CTYPE, str_cd(X_TEXTT.off, X_TEXTT.len));
  return 1;
}

// optional string member of the media metadata JSON
func meta_s(p, kd, kn, v) {
  if (v == 0 || sp_len(v) == 0 || sp_len(v) > 500) { return p; }
  p = ap_cd(p, kd, kn);
  return ap_jstr(p, sp_off(v), sp_len(v));
}
func meta_b(p, kd, kn, v) {
  if (v == 0 || sp_len(v) == 0 || sp_len(v) > 128) { return p; }
  p = ap_cd(p, kd, kn);
  p = b64e(sp_off(v), sp_len(v), p);
  mem[p] = 34;
  return p + 1;
}
func meta_n(p, kd, kn, v) {
  if (v <= 0) { return p; }
  p = ap_cd(p, kd, kn);
  return ap_i(p, v - 1);
}

// collects the media field roles of a media message into M_ROLE (role r at +r*8; roles 5..7 hold value+1)
func media_parse(sp, t) {
  zero(M_ROLE, 128);
  let c = M_CUR + 192;
  pb_init(c, sp_off(sp), sp_len(sp), 0);
  while (1) {
    let r = pb_next(c, 0, 0, 0);
    if (r <= 0) { break; }
    let f = ld64le(c + 24);
    if (f < 32) {
      let role = cd[X_ROLES.off + t * 32 + f];
      if (role != 0 && ld64le(M_ROLE + role * 8) == 0) {
        let wt = ld64le(c + 32);
        if (role >= 5 && role <= 7) {
          if (wt == 0) { st64le(M_ROLE + role * 8, ld64le(c + 16) + 1); }
        } else {
          if (wt == 2) { st64le(M_ROLE + role * 8, sp_mk(ld64le(c + 40), ld64le(c + 48))); }
        }
      }
    }
  }
  return 0;
}

func rec_thumb(t) {
  let th = ld64le(M_ROLE + 88);
  if (th == 0 || sp_len(th) == 0 || sp_len(th) > MSG_MAX_THUMB) { return 0; }
  let n = sp_len(th);
  let dst = str_alloc(n * 2 + 64);
  if (dst == 0) { return 0; }
  let p = 0;
  if (t == 4) { p = ap_cd(dst, X_DPNG.off, X_DPNG.len); }
  else { p = ap_cd(dst, X_DJPG.off, X_DJPG.len); }
  p = b64e(sp_off(th), n, p);
  mem[p] = 0;
  st64le(G_SP, p + 1);
  st64le(RC_THUMB, sp_mk(dst, p - dst));
  return 1;
}

func rec_meta(t) {
  let m = str_alloc(8192);
  if (m == 0) { return 0; }
  let tl = cd[X_TLEN.off + t];
  let p = ap_cd(m, X_M1.off, X_M1.len);
  p = ap_cd(p, X_TNAMES.off + cd[X_TOFF.off + t], tl);
  mem[p] = 34; p += 1;
  p = meta_s(p, X_M_MIME.off, X_M_MIME.len, ld64le(RC_MIME));
  p = meta_s(p, X_M_DP.off, X_M_DP.len, ld64le(M_ROLE + 80));
  p = meta_b(p, X_M_KEY.off, X_M_KEY.len, ld64le(M_ROLE + 64));
  p = meta_b(p, X_M_SHA.off, X_M_SHA.len, ld64le(M_ROLE + 32));
  p = meta_b(p, X_M_ESHA.off, X_M_ESHA.len, ld64le(M_ROLE + 72));
  p = meta_n(p, X_M_W.off, X_M_W.len, ld64le(M_ROLE + 56));
  p = meta_n(p, X_M_H.off, X_M_H.len, ld64le(M_ROLE + 48));
  mem[p] = 125; p += 1;
  mem[p] = 0;
  st64le(G_SP, p + 1);
  st64le(RC_META, sp_mk(m, p - m));
  return 1;
}

func rec_media(t, sp) {
  media_parse(sp, t);
  st64le(RC_KIND, 1);
  let tn = str_cd(X_TNAMES.off + cd[X_TOFF.off + t], cd[X_TLEN.off + t]);
  st64le(RC_ATYPE, tn);
  st64le(RC_CTYPE, tn);
  let mm = ld64le(M_ROLE + 16);
  if (mm != 0 && sp_len(mm) > 0 && sp_len(mm) <= 200) { st64le(RC_MIME, str_keep(sp_off(mm), sp_len(mm))); }
  else { st64le(RC_MIME, str_cd(X_MIMES.off + cd[X_MOFF.off + t], cd[X_MLEN.off + t])); }
  let cap = ld64le(M_ROLE + 24);
  if (cap != 0 && sp_len(cap) > 0) { st64le(RC_TEXT, keep_text(cap)); }
  if (t == 3) {
    let fnm = ld64le(M_ROLE + 96);
    if (fnm == 0 || sp_len(fnm) == 0) { fnm = ld64le(M_ROLE + 112); }
    if (fnm != 0 && sp_len(fnm) > 0 && sp_len(fnm) <= 500) { st64le(RC_FNAME, str_keep(sp_off(fnm), sp_len(fnm))); }
  }
  let sz = ld64le(M_ROLE + 40);
  if (sz > 1) { st64le(RC_SIZE, sz - 1); }
  let ur = ld64le(M_ROLE + 8);
  if (ur != 0 && sp_len(ur) > 0 && sp_len(ur) <= 2000) { st64le(RC_URL, str_keep(sp_off(ur), sp_len(ur))); }
  rec_thumb(t);
  rec_meta(t);
  rec_ctx(ld64le(M_ROLE + 104));
  return 1;
}

func rec_proto(ps) {
  let ty = pb_getv(ps, 2, M_CUR);
  if (ty == 5) { hs_stage(ps); return 0; }
  if (ty == 6) { as_keyshare(ps); return 0; }   // RS #479: APP_STATE_SYNC_KEY_SHARE (own devices only, see AS_OWN)
  if (ty > 0) { return 0; }
  let key = pb_find(ps, 1, M_CUR);
  if (key == 0) { return 0; }
  let tid = pb_find(key, 3, M_CUR);
  if (tid == 0 || sp_len(tid) == 0) { return 0; }
  st64le(RC_KIND, 3);
  st64le(RC_TGT, str_keep(sp_off(tid), sp_len(tid)));
  return 1;
}

func rec_react(rs) {
  let key = pb_find(rs, 1, M_CUR);
  if (key == 0) { return 0; }
  let tid = pb_find(key, 3, M_CUR);
  if (tid == 0 || sp_len(tid) == 0) { return 0; }
  st64le(RC_KIND, 2);
  st64le(RC_TGT, str_keep(sp_off(tid), sp_len(tid)));
  let em = pb_find(rs, 2, M_CUR);
  if (em != 0 && sp_len(em) > 0 && sp_len(em) <= 64) { st64le(RC_EMOJI, str_keep(sp_off(em), sp_len(em))); }
  return 1;
}

// builds the content part of the record from the innermost layer (M_SC). 1 if something to ingest was found.
func rec_content() {
  let ps = ld64le(M_SC + 72);
  if (ps != 0) { return rec_proto(ps); }
  let rs = ld64le(M_SC + 64);
  if (rs != 0) { return rec_react(rs); }
  let t = 0;
  while (t < 5) {
    let ms = ld64le(M_SC + (3 + t) * 8);
    if (ms != 0) { return rec_media(t, ms); }
    t += 1;
  }
  let es = ld64le(M_SC + 16);
  if (es != 0) {
    let tx = pb_find(es, 1, M_CUR);
    if (tx == 0 || sp_len(tx) == 0) { return 0; }
    rec_text(tx);
    rec_ctx(pb_find(es, 17, M_CUR + 128));
    return 1;
  }
  let cs = ld64le(M_SC);
  if (cs != 0 && sp_len(cs) > 0) { return rec_text(cs); }
  return 0;
}

// ---------- Signal decrypt ----------
// decrypts with the stored 1:1 session; the new session state is persisted. Plaintext length (padded) at M_PT or <0.
func dec_msg(cs) {
  let sl = wa_store::store_session_get(ld64le(G_ADDR), M_SESS, M_SESS_CAP);
  if (sl <= 0) { return dl_fail(11, sl); }
  let pt = wa_signal::sig_decrypt(sp_mk(M_SESS, sl), cs, sp_mk(M_SESS2, M_SESS_CAP), sp_mk(M_PT, M_PT_CAP));
  zero(M_SESS, sl);
  if (pt < 0) { return dl_fail(12, pt); }
  let nl = wa_signal::sig_last_sess_len();
  wa_store::store_session_put(ld64le(G_ADDR), sp_mk(M_SESS2, nl), now_s());
  zero(M_SESS2, nl);
  return pt;
}

func dec_pkmsg(cs) {
  let ir = wa_signal::sig_parse_prekey(cs, M_META, 96, 0);
  if (ir < 0) { return dl_fail(21, ir); }
  // an existing session (repeated pkmsg of the same sender session) is tried first
  let sl = wa_store::store_session_get(ld64le(G_ADDR), M_SESS, M_SESS_CAP);
  if (sl > 0) {
    let pt = wa_signal::sig_decrypt(sp_mk(M_SESS, sl), ir, sp_mk(M_SESS2, M_SESS_CAP), sp_mk(M_PT, M_PT_CAP));
    zero(M_SESS, sl);
    if (pt >= 0) {
      let nl = wa_signal::sig_last_sess_len();
      wa_store::store_session_put(ld64le(G_ADDR), sp_mk(M_SESS2, nl), now_s());
      zero(M_SESS2, nl);
      return pt;
    }
  }
  if (ld32le(M_META + 0xC) != ld32le(K_CFG + 4)) { return dl_fail(22, 0); }
  zero(M_PRM, 256);
  cpy(M_PRM, K_ID_PRIV, 32);
  cpy(M_PRM + 0x20, K_IDPUB, 32);
  cpy(M_PRM + 0x40, K_SKP, 32);
  cpy(M_PRM + 0x60, K_SKPUB, 32);
  let flags = 0;
  let opk = ld32le(M_META + 8);
  if (ld32le(M_META + 4) != 0) {
    let pr = wa_store::store_prekey_get(0, opk, M_SESS, 64);
    if (pr < 32) { zero(M_PRM, 256); zero(M_SESS, 64); return dl_fail(23, pr); }
    cpy(M_PRM + 0x80, M_SESS, 32);
    zero(M_SESS, 64);
    flags = 1;
  }
  cpy(M_PRM + 0xA0, M_META + 0x40, 32);
  cpy(M_PRM + 0xC0, M_META + 0x20, 32);
  st32le(M_PRM + 0xE0, flags);
  st32le(M_PRM + 0xE4, ld32le(K_CFG));
  st32le(M_PRM + 0xE8, ld32le(M_META));
  let sl2 = wa_signal::sig_bob_init(M_PRM, M_SESS, M_SESS_CAP, 0);
  zero(M_PRM, 256);
  if (sl2 <= 0) { return dl_fail(24, sl2); }
  let pt2 = wa_signal::sig_decrypt(sp_mk(M_SESS, sl2), ir, sp_mk(M_SESS2, M_SESS_CAP), sp_mk(M_PT, M_PT_CAP));
  zero(M_SESS, sl2);
  if (pt2 < 0) { return dl_fail(25, pt2); }
  let nl2 = wa_signal::sig_last_sess_len();
  wa_store::store_session_put(ld64le(G_ADDR), sp_mk(M_SESS2, nl2), now_s());
  zero(M_SESS2, nl2);
  wa_store::store_identity_put(ld64le(G_ADDR), sp_mk(M_META + 0x40, 32), now_s());
  if (flags != 0) { wa_store::store_prekey_del(0, opk); }
  return pt2;
}

func dec_skmsg(cs) {
  let grp = ld64le(G_GRP); let snd = ld64le(G_SND);
  if (grp == 0 || snd == 0) { return dl_fail(31, 0); }
  let sl = wa_store::store_sender_key_get(grp, snd, M_SESS, M_SESS_CAP);
  if (sl <= 0) { return dl_fail(32, sl); }
  let pt = wa_signal::sig_group_decrypt(sp_mk(M_SESS, sl), cs, sp_mk(M_SESS2, M_SESS_CAP), sp_mk(M_PT, M_PT_CAP));
  zero(M_SESS, sl);
  if (pt < 0) { return dl_fail(33, pt); }
  let nl = wa_signal::sig_last_sess_len();
  wa_store::store_sender_key_put(grp, snd, sp_mk(M_SESS2, nl), now_s());
  zero(M_SESS2, nl);
  return pt;
}

// decrypts + unpads one <enc>. Returns the span of the Message protobuf (M_PT2) or -1.
func dec_enc(e) {
  let ty = tp_attr(e, T_TYPE.off, T_TYPE.len);
  let cs = tp_content(e);
  if (ty < 0 || cs < 0) { return dl_fail(1, 0); }
  let to = sp_off(ty); let tl = sp_len(ty);
  let pl = 0 - 1;
  st64le(DL_ETYPE, 0);
  if (eq_mem_cd(to, tl, X_PKMSG.off, X_PKMSG.len)) { st64le(DL_ETYPE, 1); pl = dec_pkmsg(cs); }
  else if (eq_mem_cd(to, tl, X_MSGT.off, X_MSGT.len)) { st64le(DL_ETYPE, 2); pl = dec_msg(cs); }
  else if (eq_mem_cd(to, tl, X_SKMSG.off, X_SKMSG.len)) { st64le(DL_ETYPE, 3); pl = dec_skmsg(cs); }
  else { return dl_fail(2, 0); }
  if (pl < 0) { return 0 - 1; }
  let ul = wa_signal::sig_wa_unpad(sp_mk(M_PT, pl), M_PT2, M_PT_CAP, 0);
  zero(M_PT, pl);
  if (ul < 0) { return dl_fail(3, ul); }
  return sp_mk(M_PT2, ul);
}

// ---------- stanza senders ----------
// <receipt id to [participant]/>
func send_receipt(idv, to, part) {
  let na = 2;
  if (part >= 0) { na = 3; }
  let p = tp_node(L_WB, T_RECEIPT.off, T_RECEIPT.len, na << 8);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), idv);
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), to);
  if (part >= 0) { p = tp_a_cm(p, sp_mk(X_PART.off, X_PART.len), part); }
  return wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
}

// <ack id to class="receipt" [type] [participant]/>
func send_ack(idv, to, ty, part) {
  let na = 3;
  if (ty >= 0) { na += 1; }
  if (part >= 0) { na += 1; }
  let p = tp_node(L_WB, T_ACK.off, T_ACK.len, na << 8);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), idv);
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), to);
  p = tp_a_cc(p, sp_mk(X_CLASS.off, X_CLASS.len), sp_mk(T_RECEIPT.off, T_RECEIPT.len));
  if (ty >= 0) { p = tp_a_cm(p, sp_mk(T_TYPE.off, T_TYPE.len), ty); }
  if (part >= 0) { p = tp_a_cm(p, sp_mk(X_PART.off, X_PART.len), part); }
  return wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
}
// <ack id to class="notification" [type] [participant]/>
func send_ack_notif(idv, to, ty, part) {
  let na = 3;
  if (ty >= 0) { na += 1; }
  if (part >= 0) { na += 1; }
  let p = tp_node(L_WB, T_ACK.off, T_ACK.len, na << 8);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), idv);
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), to);
  p = tp_a_cc(p, sp_mk(X_CLASS.off, X_CLASS.len), sp_mk(X_NOTIF.off, X_NOTIF.len));
  if (ty >= 0) { p = tp_a_cm(p, sp_mk(T_TYPE.off, T_TYPE.len), ty); }
  if (part >= 0) { p = tp_a_cm(p, sp_mk(X_PART.off, X_PART.len), part); }
  return wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
}

// RS #467: the server redelivers every un-acked <notification> on each reconnect; ack it (class="notification", same type)
func node_notification(n) {
  let idv = tp_attr(n, T_ID.off, T_ID.len);
  let fr = tp_attr(n, X_FROM.off, X_FROM.len);
  if (idv < 0 || fr < 0 || sp_len(idv) == 0 || sp_len(idv) > 128 || sp_len(fr) == 0 || sp_len(fr) > 200) { return 0; }
  let part = tp_attr(n, X_PART.off, X_PART.len);
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  send_ack_notif(idv, fr, ty, part);
  // RS #469: the server reports its one-time prekey stock: <notification type="encrypt"><count value="N"/> -> top it up
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), T_ENCRYPT.off, T_ENCRYPT.len)) { notif_prekeys(n); }
  // RS #465: group changes (w:gp2): a new subject renames / creates the group, any other change refreshes the group list
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), GS_S_GP2.off, GS_S_GP2.len)) { gs_notif(n, fr); }
  // RS #479: the server says app-state collections changed (<notification type="server_sync"><collection name="..."/>): fetch them again
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), AX_S_SRVSYNC.off, AX_S_SRVSYNC.len)) { ax_notif(n); }
  return 0;
}

// RS #469: tops the server's one-time prekeys up (PK_BATCH new keys) when the <count value> of an encrypt notification is below PK_LOW.
func notif_prekeys(n) {
  let cnt = tp_nchild(n);
  let q = tp_child0(n);
  let i = 0;
  while (i < cnt) {
    if (tp_is_tag(q, X_COUNT.off, X_COUNT.len)) {
      let v = tp_attr(q, T_VALUE.off, T_VALUE.len);
      if (v >= 0 && sp_len(v) > 0 && sp_len(v) <= 6) {
        let c = js_int(sp_off(v), sp_len(v));
        if (c >= 0 && c < PK_LOW) { return sup_upload_prekeys(); }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  return 0;
}

// RS #469 (N2): number of retry receipts already sent for this message (djb2 hash of id + sender, ring of 16): returns the NEW count 1..RT_MAX,
// or 0 when RT_MAX retries were already sent (the phone stops resending, so do not loop).
func retry_count(idv, to, part) {
  let h = 5381;
  let i = 0;
  while (i < sp_len(idv)) { h = h * 33 + mem[sp_off(idv) + i]; i += 1; }
  i = 0;
  while (i < sp_len(to)) { h = h * 33 + mem[sp_off(to) + i]; i += 1; }
  if (part >= 0) {
    i = 0;
    while (i < sp_len(part)) { h = h * 33 + mem[sp_off(part) + i]; i += 1; }
  }
  if (h == 0) { h = 1; }
  let k = 0;
  while (k < 16) {
    let s = RT_RING + k * 16;
    if (ld64le(s) == h) {
      let c = ld64le(s + 8);
      if (c >= RT_MAX) { return 0; }
      st64le(s + 8, c + 1);
      return c + 1;
    }
    k += 1;
  }
  let nx = ld64le(RT_NEXT) & 15;
  let s2 = RT_RING + nx * 16;
  st64le(s2, h);
  st64le(s2 + 8, 1);
  st64le(RT_NEXT, nx + 1);
  return 1;
}

// RS #469 (N2): <keys><type>5</type><identity/><key><id/><value/></key><skey><id/><value/><signature/></skey><device-identity/></keys>
// with ONE fresh one-time prekey (kept in the session db so the resent pkmsg can be decrypted). Appends to the tape at p; the new tape end / <0.
func retry_keys(p) {
  let base = rand_pkbase();
  let kp = L_WB + 0x5000;
  if (wa_crypto::rand(kp, 32, 0, 0) < 0) { return 0 - 1; }
  if (wa_crypto::x25519_pub(kp, kp + 32, 0, 0) < 0) { zero(kp, 64); return 0 - 1; }
  if (sess_open() < 0) { zero(kp, 64); return 0 - 2; }
  let sr = wa_store::store_prekey_put(0, base, sp_mk(kp, 64), now_s());
  wa_store::store_close();
  if (sr < 0) { zero(kp, 64); return 0 - 3; }
  let dl = sup_device_identity(L_WB + 0x6000, 0x1000);
  if (dl <= 0) { zero(kp, 64); return 0 - 4; }
  let rb = L_WB + 0x4800;
  p = tp_node(p, X_KEYS.off, X_KEYS.len, 3);
  p = tp_body_cnt(p, 5);
  mem[rb] = 5;
  p = tp_leaf_b(p, T_TYPE.off, T_TYPE.len, sp_mk(rb, 1));
  p = tp_leaf_b(p, T_IDENTITY.off, T_IDENTITY.len, sp_mk(K_IDPUB, 32));
  p = tp_node(p, T_KEY.off, T_KEY.len, 3);
  p = tp_body_cnt(p, 2);
  mem[rb] = (base >> 16) & 255; mem[rb + 1] = (base >> 8) & 255; mem[rb + 2] = base & 255;
  p = tp_leaf_b(p, T_ID.off, T_ID.len, sp_mk(rb, 3));
  p = tp_leaf_b(p, T_VALUE.off, T_VALUE.len, sp_mk(kp + 32, 32));
  p = tp_node(p, T_SKEY.off, T_SKEY.len, 3);
  p = tp_body_cnt(p, 3);
  let sid = ld32le(K_CFG + 4);
  mem[rb] = (sid >> 16) & 255; mem[rb + 1] = (sid >> 8) & 255; mem[rb + 2] = sid & 255;
  p = tp_leaf_b(p, T_ID.off, T_ID.len, sp_mk(rb, 3));
  p = tp_leaf_b(p, T_VALUE.off, T_VALUE.len, sp_mk(K_SKPUB, 32));
  p = tp_leaf_b(p, T_SIGNATURE.off, T_SIGNATURE.len, sp_mk(K_SKSIG, 64));
  p = tp_leaf_b(p, X_DEVID.off, X_DEVID.len, sp_mk(L_WB + 0x6000, dl));
  zero(kp, 64);
  return p;
}

// RS #467: a message that could not be decrypted -> <receipt id to [participant] type="retry"><retry count id t v="1" error="0"/>
// <registration>4 B BE</registration>[<keys>…</keys>]</receipt>, so the phone re-encrypts and resends it instead of the message vanishing.
// RS #469 (N2): count = number of retries so far (1..5); from the 2nd retry on the receipt carries the keys so the phone can build a fresh session.
func send_retry(n, idv, to, part) {
  let cnt = retry_count(idv, to, part);
  if (cnt == 0) { return 0; }
  let na = 3;
  if (part >= 0) { na = 4; }
  let p = tp_node(L_WB, T_RECEIPT.off, T_RECEIPT.len, (na << 8) | 3);
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), idv);
  p = tp_a_cm(p, sp_mk(T_TO.off, T_TO.len), to);
  p = tp_a_cc(p, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(X_RETRY.off, X_RETRY.len));
  if (part >= 0) { p = tp_a_cm(p, sp_mk(X_PART.off, X_PART.len), part); }
  let nb = 2;
  if (cnt >= 2) { nb = 3; }
  p = tp_body_cnt(p, nb);
  let tv = tp_attr(n, X_TT.off, X_TT.len);
  let ta = 4;
  if (tv >= 0 && sp_len(tv) > 0 && sp_len(tv) <= 20) { ta = 5; }
  p = tp_node(p, X_RETRY.off, X_RETRY.len, ta << 8);
  let cb = L_WB + 0x4C00;
  mem[cb] = 48 + cnt;
  p = tp_a_cm(p, sp_mk(X_RCOUNT.off, X_RCOUNT.len), sp_mk(cb, 1));
  p = tp_a_cm(p, sp_mk(T_ID.off, T_ID.len), idv);
  if (ta == 5) { p = tp_a_cm(p, sp_mk(X_TT.off, X_TT.len), tv); }
  p = tp_a_cc(p, sp_mk(X_RV.off, X_RV.len), sp_mk(X_ONE.off, X_ONE.len));
  p = tp_a_cc(p, sp_mk(X_RERR.off, X_RERR.len), sp_mk(X_ZERO.off, X_ZERO.len));
  let rb = L_WB + 0x4000;
  st32be(rb, ld32le(K_CFG));
  p = tp_leaf_b(p, T_REGISTRATION.off, T_REGISTRATION.len, sp_mk(rb, 4));
  if (cnt >= 2) {
    let q = retry_keys(p);
    if (q < 0) { return 0; }   // keys unavailable: do not send a retry the phone cannot answer
    p = q;
  }
  let sr = wa_ws::ws_send_node(sp_mk(L_WB, p - L_WB));
  zero(L_WB + 0x4800, 0x20);
  zero(L_WB + 0x6000, 0x1000);
  return sr;
}

// ---------- header fields shared by message and receipt records ----------
func rec_reset() {
  st64le(G_SP, M_STR);
  st64le(G_ERR, 0);
  zero(M_REC, 0xD0);
  st64le(RC_KIND, 0 - 1);
  return 0;
}

// chat/sender/phone/ts of the stanza at n (from / participant / t)
func rec_header(n, fr, part) {
  st64le(RC_ACC, ld64le(SUP_ACC));
  let fo = sp_off(fr); let fl = sp_len(fr);
  let isg = jid_is(fo, fl, X_GJ.off, X_GJ.len);
  st64le(RC_GRP, isg);
  let chat = jid_norm(fo, fl);
  st64le(RC_CHAT, chat);
  let snd = chat;
  if (part >= 0) { snd = jid_norm(sp_off(part), sp_len(part)); }
  st64le(RC_SENDER, snd);
  st64le(RC_PHONE, jid_phone(snd));
  let tv = tp_attr(n, X_TT.off, X_TT.len);
  let ts = 0 - 1;
  if (tv >= 0) { ts = js_int(sp_off(tv), sp_len(tv)); }
  if (ts <= 0) { ts = now_s(); }
  st64le(RC_TS, ts);
  return 0;
}

// ---------- RS #478: <message from="<id>@newsletter"> (a channel the account follows) ----------
// A channel message is NOT end-to-end encrypted: the Message protobuf sits in a <plaintext> child. It is stored as an inbound message of a
// conversation with kind 'newsletter' (RC_GRP = 2; no phone identity: the sender is the channel itself). Text and media only. A database whose
// channel_conversations.kind CHECK predates 'newsletter' makes the write fail: the message is skipped and only a running count is logged
// (NLS_RC from db_ingest_msg), the worker never stops. The receipt is sent in every case, as it was when channels were ignored.
func node_newsletter(n, idv, fr) {
  let fo = sp_off(fr); let fl = sp_len(fr);
  let pt = tp_child(n, X_PLAINTEXT.off, X_PLAINTEXT.len);
  let cs = 0 - 1;
  if (pt >= 0) { cs = tp_content(pt); }
  if (cs < 0 || sp_len(cs) == 0) { dl_skip(DL_W_NLNOPT.off, DL_W_NLNOPT.len, fo, fl); send_receipt(idv, fr, 0 - 1); return 0; }
  rec_reset();
  st64le(G_GRP, 0); st64le(G_SND, 0); st64le(G_ADDR, 0); st64le(AS_OWN, 0);
  // G_HIST = 1: no SKDM is stored (no session database is open here) and no live-only side effect runs
  st64le(G_HIST, 1);
  msg_unwrap(cs);
  rec_content();
  st64le(G_HIST, 0);
  let kind = ld64le(RC_KIND);
  dl_dec(fo, fl, (kind + 1) << 8, (1 << 16) | 1);
  if (kind != 0 && kind != 1) { dl_skip(DL_W_NLKIND.off, DL_W_NLKIND.len, fo, fl); send_receipt(idv, fr, 0 - 1); return 0; }
  rec_header(n, fr, 0 - 1);
  st64le(RC_GRP, 2);
  st64le(RC_PMID, str_keep(sp_off(idv), sp_len(idv)));
  if (ld64le(G_ERR) == 0 && ld64le(SUP_ACC) > 0) {
    let rc = wa_db_bridge::db_ingest_msg();
    if (rc == NLS_RC) { dl_nl_skip(); } else { dl_ingest(rc, kind); }
  } else { dl_ingest(0 - 99, kind); }
  wa_db_bridge::db_close();
  dl_ack(send_receipt(idv, fr, 0 - 1));
  return 0;
}

// ---------- <message> ----------
func node_message(n) {
  let idv = tp_attr(n, T_ID.off, T_ID.len);
  let fr = tp_attr(n, X_FROM.off, X_FROM.len);
  if (idv < 0 || fr < 0) { return 0; }
  let part = tp_attr(n, X_PART.off, X_PART.len);
  let fo = sp_off(fr); let fl = sp_len(fr);
  dl_msg_reset();
  if (jid_is(fo, fl, X_NL.off, X_NL.len)) { return node_newsletter(n, idv, fr); }
  if (jid_is(fo, fl, X_BC.off, X_BC.len)) { dl_skip(DL_W_BCAST.off, DL_W_BCAST.len, fo, fl); send_receipt(idv, fr, part); return 0; }
  let isg = jid_is(fo, fl, X_GJ.off, X_GJ.len);
  if (isg && part < 0) { dl_skip(DL_W_NOPART.off, DL_W_NOPART.len, fo, fl); send_receipt(idv, fr, part); return 0; }
  // RS #465: a live group message hints that the group list (titles) may be stale
  if (isg) { gs_hint(); }
  let who = fr;
  if (isg) { who = part; }
  // RS #465: spans used for the STORED record (chat / sender). `fr` / `part` stay the raw addresses of the Signal session and the receipts.
  // LID addressing: the server adds the phone-number JID as sender_pn / participant_pn, so a LID contact lands in the same conversation as in history.
  let cfr = fr; let cpart = part;
  if (isg == 0 && jid_is(fo, fl, X_LIDS.off, X_LIDS.len)) {
    let spn = tp_attr(n, X_SPN.off, X_SPN.len);
    if (pn_attr_ok(spn)) { cfr = spn; }
  }
  if (isg && part >= 0 && jid_is(sp_off(part), sp_len(part), X_LIDS.off, X_LIDS.len)) {
    let ppn = tp_attr(n, X_PPN.off, X_PPN.len);
    if (pn_attr_ok(ppn)) { cpart = ppn; }
  }
  // own JID: the phone's category="peer" stanzas are HistorySync notifications (decrypted, their records are never ingested);
  // every other stanza of an own device is a message the user sent from the phone (mine = 1 -> stored as outbound).
  let peer = 0; let mine = 0;
  // RS #465: the phone sends its stanzas from the account's own LID (<lid>@lid) as well as from the phone number
  if (is_own_jid(sp_off(who), sp_len(who))) {
    let cat = tp_attr(n, X_CATEGORY.off, X_CATEGORY.len);
    if (isg == 0 && cat >= 0 && eq_mem_cd(sp_off(cat), sp_len(cat), X_PEER.off, X_PEER.len)) { peer = 1; }
    if (peer == 0) {
      if (isg) { mine = 1; }
      else {
        let rcp = tp_attr(n, X_RECIP.off, X_RECIP.len);
        if (rcp >= 0 && sp_len(rcp) > 0 && sp_len(rcp) <= 200 && !jid_is(sp_off(rcp), sp_len(rcp), X_BC.off, X_BC.len) && !jid_is(sp_off(rcp), sp_len(rcp), X_NL.off, X_NL.len) && is_own_jid(sp_off(rcp), sp_len(rcp)) == 0) {
          cfr = rcp; mine = 1;
          if (jid_is(sp_off(rcp), sp_len(rcp), X_LIDS.off, X_LIDS.len)) {
            let rpn = tp_attr(n, X_RPN.off, X_RPN.len);
            if (pn_attr_ok(rpn)) { cfr = rpn; }
          }
        }
      }
      if (mine == 0) { dl_skip(DL_W_NOTMINE.off, DL_W_NOTMINE.len, fo, fl); send_receipt(idv, fr, part); return 0; }
    }
  }
  rec_reset();
  if (part >= 0) { st64le(G_GRP, fr); st64le(G_SND, part); st64le(G_ADDR, part); }
  else { st64le(G_GRP, 0); st64le(G_SND, fr); st64le(G_ADDR, fr); }
  if (sess_open() < 0) { dl_skip(DL_W_NOSESS.off, DL_W_NOSESS.len, fo, fl); return 0; }
  // RS #479: app-state key shares are honoured only when the stanza comes from an own device (peer, or a 1:1 message the phone sent), never from a group
  let asown = 0;
  if (peer != 0 || (mine != 0 && isg == 0)) { asown = 1; }
  st64le(AS_OWN, asown);
  let oks = 0; let encs = 0;
  let cnt = tp_nchild(n);
  let q = tp_child0(n);
  let i = 0;
  while (i < cnt) {
    if (tp_is_tag(q, X_ENC.off, X_ENC.len)) {
      encs += 1;
      let r = dec_enc(q);
      if (r >= 0) {
        oks += 1;
        msg_unwrap(r);
        if (ld64le(RC_KIND) < 0) { rec_content(); }
      }
    }
    q = tp_skip(q);
    i += 1;
  }
  st64le(AS_OWN, 0);
  wa_store::store_close();
  zero(M_PT2, M_PT_CAP);
  if (peer != 0) { st64le(RC_KIND, 0 - 1); }
  // a message sent from the phone is ingested as outbound text / media only (reactions / revokes of own devices stay ignored)
  if (mine != 0 && ld64le(RC_KIND) != 0 && ld64le(RC_KIND) != 1) { st64le(RC_KIND, 0 - 1); }
  dl_dec(fo, fl, isg | (peer << 1) | (mine << 2) | ((ld64le(RC_KIND) + 1) << 8), (encs << 16) | oks);
  if (oks > 0 && ld64le(RC_KIND) >= 0) {
    rec_header(n, cfr, cpart);
    if (mine != 0) {
      st64le(RC_FME, 1);
      if (isg) { st64le(RC_SENDER, 0); st64le(RC_PHONE, 0); }
    }
    st64le(RC_PMID, str_keep(sp_off(idv), sp_len(idv)));
    let nm = tp_attr(n, X_NOTIFY.off, X_NOTIFY.len);
    if (mine == 0 && nm >= 0 && sp_len(nm) > 0 && sp_len(nm) <= 200) { st64le(RC_NAME, str_keep(sp_off(nm), sp_len(nm))); }
    if (ld64le(G_ERR) == 0) { dl_ingest(wa_db_bridge::db_ingest_msg(), ld64le(RC_KIND)); }
    else { dl_ingest(0 - 99, ld64le(RC_KIND)); }
    wa_db_bridge::db_close();
  }
  if (oks > 0) { dl_ack(send_receipt(idv, fr, part)); }
  else if (encs > 0) { dl_retry(send_retry(n, idv, fr, part)); }   // RS #467: undecryptable -> ask the phone to resend
  if (peer != 0) { hs_accept(); }
  return 0;
}

// ---------- <receipt> ----------
func ingest_receipt_id(idsp) {
  let mark = ld64le(G_SP);
  st64le(RC_PMID, str_keep(sp_off(idsp), sp_len(idsp)));
  wa_db_bridge::db_ingest_receipt();
  st64le(G_SP, mark);
  return 0;
}

func node_receipt(n) {
  let idv = tp_attr(n, T_ID.off, T_ID.len);
  let fr = tp_attr(n, X_FROM.off, X_FROM.len);
  if (idv < 0 || fr < 0) { return 0; }
  let part = tp_attr(n, X_PART.off, X_PART.len);
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  // RS #724: incoming <receipt type="retry">: ack right away and queue the resend without touching delivery status
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), X_RETRY.off, X_RETRY.len)) {
    send_ack(idv, fr, ty, part);
    rr_on_receipt(n, idv, fr, part);
    return 0;
  }
  rec_reset();
  rec_header(n, fr, part);
  st64le(RC_KIND, 4);
  if (ty >= 0 && sp_len(ty) > 0 && sp_len(ty) <= 32) { st64le(RC_RCPT, str_keep(sp_off(ty), sp_len(ty))); }
  if (ld64le(G_ERR) == 0 && ld64le(SUP_ACC) > 0) {
    ingest_receipt_id(idv);
    let lst = tp_child(n, T_LIST.off, T_LIST.len);
    if (lst >= 0) {
      let cnt = tp_nchild(lst);
      if (cnt > 256) { cnt = 256; }
      let q = tp_child0(lst);
      let i = 0;
      while (i < cnt) {
        if (tp_is_tag(q, X_ITEM.off, X_ITEM.len)) {
          let iv = tp_attr(q, T_ID.off, T_ID.len);
          if (iv >= 0 && sp_len(iv) > 0) { ingest_receipt_id(iv); }
        }
        q = tp_skip(q);
        i += 1;
      }
    }
    wa_db_bridge::db_close();
  }
  send_ack(idv, fr, ty, part);
  return 0;
}

// Handles one decoded stanza (tape root: L_WA, or the big rx window for an oversize stanza, see wa_ws::ws_tape_off).
func sup_node(n) {
  let b = wa_ws::ws_tape_off();
  let t = tp_tag(b);
  dl_rx(t);
  of_stanza(b);
  if (eq_mem_cd(sp_off(t), sp_len(t), OF_T_IB.off, OF_T_IB.len)) { return of_on_ib(b); }
  if (eq_mem_cd(sp_off(t), sp_len(t), T_MESSAGE.off, T_MESSAGE.len)) { return node_message(b); }
  if (eq_mem_cd(sp_off(t), sp_len(t), T_RECEIPT.off, T_RECEIPT.len)) { return node_receipt(b); }
  if (eq_mem_cd(sp_off(t), sp_len(t), T_IQ.off, T_IQ.len)) { return ob_on_iq(b); }
  if (eq_mem_cd(sp_off(t), sp_len(t), T_ACK.off, T_ACK.len)) { return ob_on_ack(b); }
  if (eq_mem_cd(sp_off(t), sp_len(t), X_NOTIF.off, X_NOTIF.len)) { return node_notification(b); }
  return 0;
}
