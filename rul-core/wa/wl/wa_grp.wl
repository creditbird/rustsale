// RS #465: WhatsApp group list sync (textually included into wa_domain_ops, after wa_avatar.wl).
// Why: the phone's group list reaches RSale only through HistorySync (fresh pairing) and through live messages, so a group without a
// stored message never appeared and a group first seen live kept the title "WhatsApp Group" forever. whatsapp-rust (wacore iq/groups.rs
// build_participating_iq / parse_participating_response) asks the edge for every joined group:
//   <iq id="gs-N" type="get" xmlns="w:g2" to="g.us"><participating>[<participants/><description/>]</participating></iq>
// answer: <iq type="result"><groups><group id="<user part, no @g.us>" subject="..." [creation/creator]>[<participant jid [phone_number] [type]/>]</group>...</groups></iq>
// Same machinery as wa_avatar.wl: runs only when the outbox is idle and the link is online, one IQ in flight, rate-limited, and any failure is
// swallowed here (a diag line + a Vietnamese sentence, see dl_gs_err) so it can never stop the inbound loop.
// FRAME CAP (RS #465 round 2): wa_ws now receives Noise frames up to 2 MiB, inflates up to 2 MiB and decodes up to a 4 MiB tape; a bigger frame
// is DROPPED with the link kept (GS-E413). The default query is still the LIGHT one (no members, no description). RUSTSALE_WA_GROUPS_FULL=1
// adds the members; the first full query that is lost (link dropped / frame dropped / no answer) turns members off until the worker restarts
// (GS_NOFULL, a light success never clears it); two light queries lost in flight switch the sync off until the worker restarts. Storage: record kind 6 (group + subject, no message) and 7 (member) in wa_ingest.wl.

data GS_S_ID str "gs-";
data GS_S_GUS str "g.us";
data GS_S_PART str "participating";
data GS_S_GRPS str "groups";
data GS_S_COMS str "communities";   // RS #480: wacore GroupParticipatingIq also reads <communities><community/></communities>
data GS_S_COMM str "community";
data GS_S_SUBJ str "subject";
data GS_S_PHN str "phone_number";
data GS_S_DESC str "description";
data GS_S_GP2 str "w:gp2";
data GS_E_OFF str "RUSTSALE_WA_GROUPS_SYNC";
data GS_E_WARM str "RUSTSALE_WA_GROUPS_WARMUP_MS";
data GS_E_GAP str "RUSTSALE_WA_GROUPS_GAP_MS";
data GS_E_FULL str "RUSTSALE_WA_GROUPS_FULL";

const GS_JIDB    = 0x007E3300;   // 128 B: group jid being stored
const GS_MAXG    = 2000;         // groups stored per answer
const GS_MAXP    = 1500;         // members stored per group
const GS_MAXSUBJ = 400;          // subject bytes kept (WhatsApp allows 100 characters: accented uppercase is up to ~300 bytes of UTF-8)

func gs_env_int(d, dn, def, lh) {
  let lo = sp_off(lh); let hi = sp_len(lh);
  let n = env_get(d, dn, GS_ENVB, 16);
  if (n <= 0) { return def; }
  let v = js_int(GS_ENVB, n);
  if (v < 0) { return def; }
  if (v < lo) { return lo; }
  if (v > hi) { return hi; }
  return v;
}

func gs_cfg() {
  if (ld64le(GS_CFG_OK) != 0) { return 0; }
  st64le(GS_CFG_OK, 1);
  let off = env_get(GS_E_OFF.off, GS_E_OFF.len, GS_ENVB, 8);
  if (off == 1 && mem[GS_ENVB] == 48) { st64le(GS_C_OFF, 1); }
  let fu = env_get(GS_E_FULL.off, GS_E_FULL.len, GS_ENVB, 8);
  if (fu == 1 && mem[GS_ENVB] == 49) { st64le(GS_C_FULL, 1); }
  st64le(GS_C_WARM, gs_env_int(GS_E_WARM.off, GS_E_WARM.len, 20000, sp_mk(0, 3600000)));
  st64le(GS_C_GAP, gs_env_int(GS_E_GAP.off, GS_E_GAP.len, 1800000, sp_mk(0, 86400000)));
  return 0;
}

// a live event says the group list may have changed (message from a group, w:gp2 change); honoured after the minimum gap
func gs_hint() { st64le(GS_WANT, 1); return 0; }

// connection lost / stopped: a query in flight counts as lost, the warm-up is re-armed for the next connect
func gs_reset() {
  if (ld64le(GS_ST) == 1) {
    if (ld64le(GS_FULLQ) != 0) { st64le(GS_NOFULL, 1); }
    else { st64le(GS_BAD, ld64le(GS_BAD) + 1); }
    dl_gs_err(503, ld64le(GS_FULLQ));
  }
  st64le(GS_ST, 0);
  st64le(GS_LOST, 0);
  st64le(GS_WARM, 0);
  return 0;
}

// <iq id type="get" xmlns="w:g2" to="g.us"><participating>[<participants/><description/>]</participating></iq>. 0 sent / -1
func gs_send(now, full) {
  let p = ap_cd(GS_IQID, GS_S_ID.off, GS_S_ID.len);
  st64le(GS_IQN, ld64le(GS_IQN) + 1);
  p = ap_i(p, ld64le(GS_IQN));
  st64le(GS_IQL, p - GS_IQID);
  let q = tp_node(L_WB, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(GS_IQID, ld64le(GS_IQL)));
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_GET.off, T_GET.len));
  q = tp_a_cc(q, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(U_G2.off, U_G2.len));
  q = tp_a_cc(q, sp_mk(T_TO.off, T_TO.len), sp_mk(GS_S_GUS.off, GS_S_GUS.len));
  q = tp_body_cnt(q, 1);
  if (full != 0) {
    q = tp_node(q, GS_S_PART.off, GS_S_PART.len, 3);
    q = tp_body_cnt(q, 2);
    q = tp_node(q, U_PARTS.off, U_PARTS.len, 0);
    q = tp_node(q, GS_S_DESC.off, GS_S_DESC.len, 0);
  } else {
    q = tp_node(q, GS_S_PART.off, GS_S_PART.len, 0);
  }
  if (wa_ws::ws_send_node(sp_mk(L_WB, q - L_WB)) < 0) { return -1; }
  st64le(GS_FULLQ, full);
  st64le(GS_LOST, 0);
  st64le(GS_ST, 1);
  st64le(GS_DL, now + 30000);
  return 0;
}

// Idle step (called by ob_tick when no outbox job is waiting). 1 = an IQ was sent this tick. Never fails the caller.
func gs_tick(now) {
  if (ld64le(GS_ST) != 0) { return 0; }
  gs_cfg();
  if (ld64le(GS_C_OFF) != 0) { return 0; }
  if (ld64le(SUP_ACC) <= 0) { return 0; }
  if (ld64le(GS_WARM) == 0) {
    st64le(GS_WARM, 1);
    st64le(GS_WANT, 1);
    st64le(GS_NEXT, now + ld64le(GS_C_WARM));
    return 0;
  }
  if (ld64le(GS_WANT) == 0 || now < ld64le(GS_NEXT)) { return 0; }
  if (ld64le(GS_BAD) >= 2) { return 0; }
  // members only until a full query was lost (GS_NOFULL is never cleared by a light success)
  let full = 0;
  if (ld64le(GS_C_FULL) != 0 && ld64le(GS_NOFULL) == 0 && ld64le(GS_BAD) == 0) { full = 1; }
  st64le(GS_WANT, 0);
  st64le(GS_NEXT, now + ld64le(GS_C_GAP));
  if (gs_send(now, full) < 0) { return 0; }
  return 1;
}

// no answer within the deadline: logged, retried only after a new hint / reconnect. If an oversize frame was dropped meanwhile (GS_LOST)
// that frame was most likely the answer: same outcome as before #481 (GS-E413), only decided now instead of at the drop.
func gs_guard(now) {
  if (ld64le(GS_ST) != 1 || now <= ld64le(GS_DL)) { return 0; }
  if (ld64le(GS_LOST) != 0) { return gs_lost(now); }
  st64le(GS_ST, 0);
  if (ld64le(GS_FULLQ) != 0) { st64le(GS_NOFULL, 1); st64le(GS_WANT, 1); }
  dl_gs_err(408, ld64le(GS_FULLQ));
  return 0;
}

// RS #465 / #481: wa_ws dropped a frame (too big for the rx buffers) while our query was in flight. It may have been the answer, or an
// unrelated frame (QA N1 of PR #477: a 3 MiB junk frame switched the sync off for good although the real answer came 1.5 s later).
// So: keep waiting for the answer, but only a short grace (10 s) and never past the 30 s deadline; the link is kept either way.
func gs_dropped(now) {
  if (ld64le(GS_ST) != 1) { return 0; }
  if (ld64le(GS_LOST) == 0) {
    st64le(GS_LOST, 1);
    if (now + 10000 < ld64le(GS_DL)) { st64le(GS_DL, now + 10000); }
  }
  return 0;
}

// the grace after a drop ended without an answer: that frame was the answer. A lost full query turns members off and a light one follows;
// a lost light query gives the list up for this boot.
func gs_lost(now) {
  st64le(GS_ST, 0);
  st64le(GS_LOST, 0);
  let full = ld64le(GS_FULLQ);
  dl_gs_err(413, full);
  if (full != 0) {
    st64le(GS_NOFULL, 1);
    st64le(GS_WANT, 1);
    st64le(GS_NEXT, now + 60000);
  } else {
    st64le(GS_BAD, 2);
  }
  return 0;
}

// kind-6 record: this group exists and has this subject (a live message leaves it without a message count). 0 ok / 1 skipped / -1 db error
func gs_put_group(jo, jl, sj) {
  if (sj < 0 || sp_len(sj) == 0 || sp_len(sj) > GS_MAXSUBJ) { return 1; }
  rec_reset();
  st64le(RC_ACC, ld64le(SUP_ACC));
  st64le(RC_GRP, 1);
  st64le(RC_CHAT, jid_norm(jo, jl));
  st64le(RC_GNAME, str_keep(sp_off(sj), sp_len(sj)));
  st64le(RC_KIND, 6);
  if (ld64le(G_ERR) != 0) { return 1; }
  if (wa_db_bridge::db_ingest_msg() < 0) { return 0 - 1; }
  return 0;
}

// kind-7 record: member `q` (<participant jid [phone_number] [type]/>) of the group GS_JIDB. 0 ok / 1 skipped / -1 db error
func gs_put_member(q, jl) {
  let jv = tp_attr(q, O_JID.off, O_JID.len);
  if (jv < 0 || sp_len(jv) == 0 || sp_len(jv) > 200) { return 1; }
  rec_reset();
  st64le(RC_ACC, ld64le(SUP_ACC));
  st64le(RC_GRP, 1);
  st64le(RC_CHAT, jid_norm(GS_JIDB, jl));
  let snd = jid_norm(sp_off(jv), sp_len(jv));
  st64le(RC_SENDER, snd);
  let ph = jid_phone(snd);
  if (ph == 0) {
    // a LID member: the edge adds its phone number as phone_number="<digits>@s.whatsapp.net"
    let pn = tp_attr(q, GS_S_PHN.off, GS_S_PHN.len);
    if (pn >= 0 && sp_len(pn) > 0 && sp_len(pn) <= 200) { ph = jid_phone(jid_norm(sp_off(pn), sp_len(pn))); }
  }
  st64le(RC_PHONE, ph);
  let ty = tp_attr(q, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && sp_len(ty) > 0) { st64le(RC_FME, 4); }
  st64le(RC_KIND, 7);
  if (ld64le(G_ERR) != 0) { return 1; }
  if (wa_db_bridge::db_ingest_msg() < 0) { return 0 - 1; }
  return 0;
}

// the group's <id> attribute -> GS_JIDB ("<id>@g.us" unless it already has a domain). Length or 0.
func gs_group_jid(g) {
  let idv = tp_attr(g, T_ID.off, T_ID.len);
  if (idv < 0) { return 0; }
  let n = sp_len(idv);
  if (n < 3 || n > 100) { return 0; }
  cpy(GS_JIDB, sp_off(idv), n);
  let at = 0; let i = 0;
  while (i < n) { if (mem[GS_JIDB + i] == 64) { at = 1; } i += 1; }
  if (at == 0) {
    ap_cd(GS_JIDB + n, X_GJ.off, X_GJ.len);
    n += X_GJ.len;
  }
  // RS #465 N2: only a real group jid ("...@g.us") is stored as a group; any other domain is skipped
  if (jid_is(GS_JIDB, n, X_GJ.off, X_GJ.len) == 0) { return 0; }
  return n;
}

// Stores the <group> / <community> children of `root` (tag tn/tl; members too when GS_FULLQ) in the open write transaction. Returns the running count of stored
// groups (starts at `stored`), -1 on a database error.
func gs_store_list(root, tn, tl, stored0) {
  let full = ld64le(GS_FULLQ);
  let c = tp_nchild(root);
  let g = tp_child0(root);
  let i = 0; let stored = stored0; let bad = 0;
  while (i < c && stored < GS_MAXG && bad == 0) {
    if (tp_is_tag(g, tn, tl)) {
      let jl = gs_group_jid(g);
      if (jl > 0) {
        let sj = tp_attr(g, GS_S_SUBJ.off, GS_S_SUBJ.len);
        let r = gs_put_group(GS_JIDB, jl, sj);
        if (r < 0) { bad = 1; }
        else if (r == 0) {
          stored += 1;
          if (full != 0) {
            let pc = tp_nchild(g);
            let q = tp_child0(g);
            let k = 0; let m = 0;
            while (k < pc && m < GS_MAXP && bad == 0) {
              if (tp_is_tag(q, X_PART.off, X_PART.len)) {
                let rr = gs_put_member(q, jl);
                if (rr < 0) { bad = 1; }
                m += 1;
              }
              q = tp_skip(q);
              k += 1;
            }
          }
        }
      }
    }
    g = tp_skip(g);
    i += 1;
  }
  if (bad != 0) { return 0 - 1; }
  return stored;
}

// Stores the answer's groups (<groups>, root) and community parent groups (<communities>, croot; each one may be missing = -1) and members
// when asked, in ONE write transaction. Returns the number of groups stored, -1 on a database error.
func gs_store(root, croot) {
  let stored = 0;
  st64le(G_HIST, 1);
  if (root >= 0) { stored = gs_store_list(root, U_GROUP.off, U_GROUP.len, stored); }
  if (stored >= 0 && croot >= 0) { stored = gs_store_list(croot, GS_S_COMM.off, GS_S_COMM.len, stored); }
  st64le(G_HIST, 0);
  if (stored < 0) { wa_db_bridge::db_hist_abort(); wa_db_bridge::db_close(); return 0 - 1; }
  if (wa_db_bridge::db_hist_commit() < 0) { wa_db_bridge::db_close(); return 0 - 1; }
  wa_db_bridge::db_close();
  return stored;
}

// Handles the answer to our IQ. 1 = consumed (the outbox must not look at it), 0 = not ours.
func gs_on_iq(n) {
  if (ld64le(GS_ST) != 1) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0) { return 0; }
  let il = ld64le(GS_IQL);
  if (sp_len(iv) != il || ceq(sp_off(iv), GS_IQID, il) == 0) { return 0; }
  st64le(GS_ST, 0);
  st64le(GS_LOST, 0);
  let now = now_ms();
  let full = ld64le(GS_FULLQ);
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), T_RESULT.off, T_RESULT.len)) {
    let root = tp_child(n, GS_S_GRPS.off, GS_S_GRPS.len);
    let croot = tp_child(n, GS_S_COMS.off, GS_S_COMS.len);
    if (root < 0 && croot < 0) { dl_gs_err(0, full); return 1; }
    let ns = gs_store(root, croot);
    if (ns < 0) { dl_gs_err(0, full); return 1; }
    st64le(GS_BAD, 0);
    st64le(GS_NGRP, ns);
    if (ns > 0) { wa_db_bridge::db_hist_invalidate(); }
    dl_gs_list(ns, full);
    return 1;
  }
  let code = 0;
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), O_ERROR.off, O_ERROR.len)) {
    let er = tp_child(n, O_ERROR.off, O_ERROR.len);
    if (er >= 0) {
      let cv = tp_attr(er, AV_S_CODE.off, AV_S_CODE.len);
      if (cv >= 0) { code = js_int(sp_off(cv), sp_len(cv)); }
    }
  }
  if (code < 0) { code = 0; }
  dl_gs_err(code, full);
  // a server error is not retried for a minute at least
  if (ld64le(GS_NEXT) < now + 60000) { st64le(GS_NEXT, now + 60000); }
  return 1;
}

// <notification type="w:gp2" from=GROUP> (called by node_notification after the ack). A <subject subject="..."/> child renames / creates
// the group right away; any other group change only hints that the list should be refreshed.
func gs_notif(n, fr) {
  if (jid_is(sp_off(fr), sp_len(fr), X_GJ.off, X_GJ.len) == 0) { return 0; }
  let c = tp_nchild(n);
  let q = tp_child0(n);
  let i = 0; let sj = 0 - 1;
  while (i < c) {
    if (tp_is_tag(q, GS_S_SUBJ.off, GS_S_SUBJ.len)) {
      let sv = tp_attr(q, GS_S_SUBJ.off, GS_S_SUBJ.len);
      if (sv >= 0) { sj = sv; }
    }
    q = tp_skip(q);
    i += 1;
  }
  if (sj < 0) { gs_hint(); return 0; }
  gs_put_group(sp_off(fr), sp_len(fr), sj);
  wa_db_bridge::db_close();
  return 0;
}
