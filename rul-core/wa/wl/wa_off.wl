// RS #483: WhatsApp active IQ + offline backlog pull (textually included into wa_domain_ops, after wa_grp.wl).
// Why: the worker logs in with a PASSIVE ClientPayload and, until now, never left passive mode and never looked at <ib>. The edge sends nothing
// (no live message, no backlog) to a passive companion. whatsapp-rust 0.7.0 does, in this order, right after login:
//   client/node_io.rs:1069  send_unified_session()          <ib><unified_session id=(now_ms + 3 days) % 7 days/></ib>
//   client/node_io.rs:1139  set_passive(false)               <iq xmlns="passive" type="set" to="s.whatsapp.net"><active/></iq>
//                          (wacore iq/passive.rs PassiveModeSpec; a failure only warns, the answer is a bare <iq type="result"/>)
// After the active IQ the edge announces the backlog with <ib><offline_preview count=N message=M .../></ib>, sends a ~5 stanza primer, and then
// waits: without <ib><offline_batch count="200"/></ib> "the backlog is silently dropped after the primer" (handlers/ib.rs "offline_preview",
// client/offline_resume.rs). The pull loop of the original, ported 1:1 here:
//   - offline_preview count>0  -> send_first_batch: arm + send <ib><offline_batch count="200"/></ib>   (ib.rs:206, offline_resume.rs send_first_batch)
//   - every stanza that carries an `offline` attribute while the sync is active counts as processed (node_io.rs process_node);
//     the FIRST stanza of a batch (prev_batch_inflight true -> false) with pending > 0 schedules the next batch 100 ms later
//     (offline_resume.rs on_offline_stanza_arrived / schedule_continuation, REQUEST_DEBOUNCE = 100 ms, BATCH_SIZE = 200)
//   - processed >= total, or <ib><offline count=N/> (ib.rs "offline" -> complete_offline_sync) ends it
// Everything is per connection (offline_batch.reset() on connect, lifecycle.rs:775/1245): of_reset() runs in sup_go_online.
// Every failure is swallowed here (a diag line in wa-worker.log) so it can never stop the inbound loop.

data OF_T_IB str "ib";
data OF_T_PASSIVE str "passive";
data OF_T_ACTIVE str "active";
data OF_T_BATCH str "offline_batch";
data OF_T_COUNT str "count";
data OF_T_OFFLINE str "offline";
data OF_T_PREVIEW str "offline_preview";
data OF_T_USESS str "unified_session";
data OF_S_AC str "ac-";
data OF_V_200 str "200";

const OF_BATCH = 200;
const OF_DEBOUNCE_MS = 100;
const OF_IQ_WAIT_MS = 30000;
const OF_MAX_KIDS = 16;

func of_reset() {
  st64le(OF_AQ, 0); st64le(OF_ACTIVE, 0); st64le(OF_DONE, 0); st64le(OF_TOTAL, 0); st64le(OF_PROC, 0);
  st64le(OF_ARM, 0); st64le(OF_INFL, 0); st64le(OF_NEXT, 0); st64le(OF_NB, 0);
  return 0;
}

// non-negative integer attribute of a node, or 0 when absent / not a number
func of_attr_int(n, kd, kn) {
  let v = tp_attr(n, kd, kn);
  if (v < 0 || sp_len(v) <= 0 || sp_len(v) > 12) { return 0; }
  let r = js_int(sp_off(v), sp_len(v));
  if (r < 0) { return 0; }
  return r;
}

// <ib><unified_session id="N"/></ib>. 0 sent / <0
func of_send_usess() {
  let id = (dl_now_ms() + 259200000) % 604800000;
  let e = ap_i(OF_TAPE + 256, id);
  let q = tp_node(OF_TAPE, OF_T_IB.off, OF_T_IB.len, 3);
  q = tp_body_cnt(q, 1);
  q = tp_node(q, OF_T_USESS.off, OF_T_USESS.len, (1 << 8) | 0);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(OF_TAPE + 256, e - (OF_TAPE + 256)));
  return wa_ws::ws_send_node(sp_mk(OF_TAPE, q - OF_TAPE));
}

// <iq id="ac-N" xmlns="passive" type="set" to="s.whatsapp.net"><active/></iq>. 0 sent / <0
func of_send_active(now) {
  st64le(OF_IQN, ld64le(OF_IQN) + 1);
  let p = ap_cd(OF_IQID, OF_S_AC.off, OF_S_AC.len);
  p = ap_i(p, ld64le(OF_IQN));
  st64le(OF_IQL, p - OF_IQID);
  let q = tp_node(OF_TAPE, T_IQ.off, T_IQ.len, (4 << 8) | 3);
  q = tp_a_cm(q, sp_mk(T_ID.off, T_ID.len), sp_mk(OF_IQID, ld64le(OF_IQL)));
  q = tp_a_cc(q, sp_mk(T_XMLNS.off, T_XMLNS.len), sp_mk(OF_T_PASSIVE.off, OF_T_PASSIVE.len));
  q = tp_a_cc(q, sp_mk(T_TYPE.off, T_TYPE.len), sp_mk(T_SET.off, T_SET.len));
  q = tp_a_cc(q, sp_mk(T_TO.off, T_TO.len), sp_mk(T_SWA.off, T_SWA.len));
  q = tp_body_cnt(q, 1);
  q = tp_node(q, OF_T_ACTIVE.off, OF_T_ACTIVE.len, 0);
  if (wa_ws::ws_send_node(sp_mk(OF_TAPE, q - OF_TAPE)) < 0) {
    dl_active(0, 503);
    return 0 - 1;
  }
  st64le(OF_AQ, 1);
  st64le(OF_AQ_DL, now + OF_IQ_WAIT_MS);
  return 0;
}

// Post-login init of the original (unified session, then the active IQ). The prekey upload sits between them in sup_go_online.
// Returns 0 / <0 when the active IQ could not be sent (the caller treats it like a failed upload).
func of_online(now) {
  of_reset();
  of_send_usess();
  return 0;
}

// answer of our active IQ. 1 = consumed
func of_on_iq(n) {
  if (ld64le(OF_AQ) != 1) { return 0; }
  let iv = tp_attr(n, T_ID.off, T_ID.len);
  if (iv < 0) { return 0; }
  let il = ld64le(OF_IQL);
  if (sp_len(iv) != il || ceq(sp_off(iv), OF_IQID, il) == 0) { return 0; }
  st64le(OF_AQ, 0);
  let ty = tp_attr(n, T_TYPE.off, T_TYPE.len);
  if (ty >= 0 && eq_mem_cd(sp_off(ty), sp_len(ty), T_RESULT.off, T_RESULT.len)) { dl_active(1, 0); return 1; }
  let code = 0;
  let er = tp_child(n, O_ERROR.off, O_ERROR.len);
  if (er >= 0) { code = of_attr_int(er, AV_S_CODE.off, AV_S_CODE.len); }
  dl_active(0, code);
  return 1;
}

// <ib><offline_batch count="200"/></ib>. 0 sent / <0. One batch in flight until its first stanza arrives.
func of_send_batch() {
  let q = tp_node(OF_TAPE, OF_T_IB.off, OF_T_IB.len, 3);
  q = tp_body_cnt(q, 1);
  q = tp_node(q, OF_T_BATCH.off, OF_T_BATCH.len, (1 << 8) | 0);
  q = tp_a_cc(q, sp_mk(OF_T_COUNT.off, OF_T_COUNT.len), sp_mk(OF_V_200.off, OF_V_200.len));
  if (wa_ws::ws_send_node(sp_mk(OF_TAPE, q - OF_TAPE)) < 0) { dl_off_batch(0 - 1, ld64le(OF_TOTAL), ld64le(OF_PROC)); return 0 - 1; }
  st64le(OF_NB, ld64le(OF_NB) + 1);
  st64le(OF_INFL, 1);
  dl_off_batch(ld64le(OF_NB), ld64le(OF_TOTAL), ld64le(OF_PROC));
  return 0;
}

func of_end() {
  st64le(OF_ACTIVE, 0); st64le(OF_ARM, 0); st64le(OF_INFL, 0); st64le(OF_NEXT, 0);
  return 0;
}

// one child of an <ib> stanza
func of_child(q) {
  let t = tp_tag(q);
  let o = sp_off(t); let l = sp_len(t);
  if (eq_mem_cd(o, l, OF_T_PREVIEW.off, OF_T_PREVIEW.len)) {
    let total = of_attr_int(q, OF_T_COUNT.off, OF_T_COUNT.len);
    dl_ib(OF_T_PREVIEW.off, OF_T_PREVIEW.len, total, of_attr_int(q, T_MESSAGE.off, T_MESSAGE.len));
    if (total > 0) {
      st64le(OF_ACTIVE, 1); st64le(OF_DONE, 0); st64le(OF_TOTAL, total); st64le(OF_PROC, 0);
      st64le(OF_ARM, 1); st64le(OF_INFL, 0); st64le(OF_NEXT, 0); st64le(OF_NB, 0);
      of_send_batch();
    } else {
      of_end();
    }
    return 0;
  }
  if (eq_mem_cd(o, l, OF_T_OFFLINE.off, OF_T_OFFLINE.len)) {
    dl_ib(OF_T_OFFLINE.off, OF_T_OFFLINE.len, of_attr_int(q, OF_T_COUNT.off, OF_T_COUNT.len), ld64le(OF_PROC));
    of_end();
    st64le(OF_DONE, 1);
    return 0;
  }
  if (eq_mem_cd(o, l, DL_W_DIRTY.off, DL_W_DIRTY.len)) { dl_ib(DL_W_DIRTY.off, DL_W_DIRTY.len, 0, 0); return 0; }
  if (eq_mem_cd(o, l, DL_W_EDGE.off, DL_W_EDGE.len)) { dl_ib(DL_W_EDGE.off, DL_W_EDGE.len, 0, 0); return 0; }
  if (eq_mem_cd(o, l, DL_W_THREAD.off, DL_W_THREAD.len)) { dl_ib(DL_W_THREAD.off, DL_W_THREAD.len, 0, 0); return 0; }
  dl_ib(DL_W_OTHER.off, DL_W_OTHER.len, 0, 0);
  return 0;
}

// <ib> stanza (tape root n)
func of_on_ib(n) {
  let c = tp_nchild(n);
  if (c > OF_MAX_KIDS) { c = OF_MAX_KIDS; }
  let q = tp_child0(n);
  let i = 0;
  while (i < c) {
    of_child(q);
    q = tp_skip(q);
    i += 1;
  }
  return 0;
}

// Any stanza, before it is dispatched: counts the ones the edge flags as offline (attribute `offline`) and, on the first stanza of a
// batch, schedules the next batch (node_io.rs process_node + offline_resume.rs on_offline_stanza_arrived).
func of_stanza(b) {
  if (ld64le(OF_ACTIVE) != 1) { return 0; }
  if (tp_attr(b, OF_T_OFFLINE.off, OF_T_OFFLINE.len) < 0) { return 0; }
  let proc = ld64le(OF_PROC) + 1;
  st64le(OF_PROC, proc);
  let total = ld64le(OF_TOTAL);
  if (ld64le(OF_ARM) == 1 && ld64le(OF_INFL) == 1 && total - proc > 0 && ld64le(OF_DONE) == 0) {
    st64le(OF_INFL, 0);
    st64le(OF_NEXT, now_ms() + OF_DEBOUNCE_MS);
  }
  if (proc >= total) {
    dl_off_done(total, proc, ld64le(OF_NB));
    of_end();
  }
  return 0;
}

// periodic: next batch when its debounce passed, active IQ answer deadline
func of_tick(now) {
  if (ld64le(OF_AQ) == 1 && now > ld64le(OF_AQ_DL)) {
    st64le(OF_AQ, 0);
    dl_active(0, 408);
  }
  let nx = ld64le(OF_NEXT);
  if (nx != 0 && now >= nx) {
    st64le(OF_NEXT, 0);
    if (ld64le(OF_ACTIVE) == 1 && ld64le(OF_ARM) == 1 && ld64le(OF_DONE) == 0) { of_send_batch(); }
  }
  return 0;
}
