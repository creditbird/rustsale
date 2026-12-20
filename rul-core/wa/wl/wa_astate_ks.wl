// RS #479 phase 1: app-state key share store (textually included into wa_domain_ops after wa_astate.wl). See wa_astate.wl for the protocol.
// Needs wa_store (store_app_state_key_put / _get on the open session DB), dl_as_keys (wa_dlog.wl) and as_ks_parse (wa_astate.wl).

// stores the parsed keys into the open session DB (wa_app_state_keys). A key id that is already stored is NOT replaced (key ids are unique, so
// different bytes under a known id are an anomaly, logged by the caller as a conflict). Returns stored | (conflicts << 16) | (known << 32).
func as_ks_store(n) {
  let i = 0; let ok = 0; let cf = 0; let kn = 0;
  while (i < n) {
    let e = AS_KTAB + i * AS_KESZ;
    let idsp = sp_mk(e + 16, ld64le(e));
    let g = wa_store::store_app_state_key_get(idsp, AS_KCMP, 32);
    if (g == 32) {
      if (ceq(AS_KCMP, e + 64, 32)) { kn += 1; } else { cf += 1; }
    } else {
      let r = wa_store::store_app_state_key_put(idsp, sp_mk(e + 64, ld64le(e + 8)));
      if (r >= 0) { ok += 1; }
    }
    i += 1;
  }
  zero(AS_KCMP, 32);
  return ok | (cf << 16) | (kn << 32);
}

// ProtocolMessage ps with type 6: field 7 = AppStateSyncKeyShare. Only from an own device. Never raises: a bad share is dropped and logged.
func as_keyshare(ps) {
  if (ld64le(G_HIST) != 0) { return 0; }   // a message inside a HistorySync blob never delivers keys
  if (ld64le(AS_OWN) == 0) {
    st64le(AS_NREJ, ld64le(AS_NREJ) + 1);
    dl_as_keys(0 - 1, 0, 0, 0);
    return 0;
  }
  let ks = as_pbf(ps, 7, AS_CUR0);
  if (ks == 0 || sp_len(ks) == 0) { dl_as_keys(0, 0, 0, 0); return 0; }
  let n = as_ks_parse(ks);
  if (n <= 0) { zero(AS_KTAB, AS_KMAX * AS_KESZ); dl_as_keys(0, 0, 0, ld64le(AS_NBAD)); return 0; }
  let res = as_ks_store(n);
  zero(AS_KTAB, AS_KMAX * AS_KESZ);
  let ok = res & 0xFFFF;
  st64le(AS_NKEY, ld64le(AS_NKEY) + ok);
  dl_as_keys(n, ok, (res >> 16) & 0xFFFF, ld64le(AS_NBAD));
  if (ok > 0) { ax_hint(31); }   // RS #479 phase 2: collections that waited for a key are fetched again
  return 0;
}
