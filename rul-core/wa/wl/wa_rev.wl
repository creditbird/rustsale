// RS #481: WhatsApp client revision. The ClientPayload carries the web client's version (primary 2, secondary 3000, tertiary = revision); a
// stale revision is what makes the edge answer a new login with a "client too old" style failure sooner or later. whatsapp-rust 0.7.0
// (src/version.rs) reads the same number from https://web.whatsapp.com/sw.js (`client_revision` inside the service worker script, as
// `client_revision\":N` or `"client_revision":N`). NOT from `/` : a plain HTTP/1.1 GET of `/` answers 302 -> /login/ and the login page has
// no revision (QA of PR #504, B1). The request is HTTP/1.0 so the answer is never chunked (the number cannot be cut by chunk framing).
// Here: one small HTTPS GET (no cookies, no JS, 5 s budget, reads at most 256 KiB), result cached 6 h in memory (failure: retried after
// 10 min), used only when it is a uint32 tertiary in 1000000000..4294967295 AND newer than the built-in WA_REV. Any failure keeps the
// built-in revision and is logged (ev=wa_rev ok=0 n=<-code>). RUSTSALE_WA_CLIENT_REV (#467) wins and skips the lookup; RUSTSALE_WA_REV_FETCH=0
// turns it off; with a loopback test endpoint (RUSTSALE_WA_WS_HOST) nothing is fetched unless RUSTSALE_WA_REV_URL (loopback, http) is given.

data RV_HOST str "web.whatsapp.com";
data RV_E_URL str "RUSTSALE_WA_REV_URL";
data RV_E_OFF str "RUSTSALE_WA_REV_FETCH";
data RV_GET hex "474554202f73772e6a7320485454502f312e300d0a486f73743a20";
data RV_TAIL hex "0d0a557365722d4167656e743a207273616c652d77612d776f726b65720d0a4163636570743a202a2f2a0d0a0d0a";
data RV_KEY hex "636c69656e745f7265766973696f6e";

// 0 - 1 mem, -2 bad target, -4 connect/TLS, -5 send, -6 no data in time, -7 HTTP status, -8 unusable value. >0 = revision
func rv_page() {
  if (wa_crypto::ensure(HS_RSP + HS_RSP_CAP) < 0) { return 0 - 1; }
  ap_cd(HS_FB, RV_HOST.off, RV_HOST.len);
  if (ob_cdn_target3(HS_FB, RV_HOST.len, RV_E_URL.off, RV_E_URL.len) < 0) { return 0 - 2; }
  let p = ap_cd(HS_REQ, RV_GET.off, RV_GET.len);
  p = ob_ap_host(p);
  p = ap_cd(p, RV_TAIL.off, RV_TAIL.len);
  let rl = p - HS_REQ;
  let dl = now_ms() + 5000;
  ob_net_reset();
  let fd = ob_net_open(now_ms() + 3000);
  if (fd < 0) { return 0 - 4; }
  st64le(OB_UFD, fd);
  if (ld64le(OB_UTLS) == 1) {
    if (ob_tls_open(fd, now_ms() + 4000) < 0) { ob_net_close(); return 0 - 4; }
  }
  if (ob_io_send(fd, HS_REQ, rl) < 0) { ob_net_close(); return 0 - 5; }
  let rn = 0;
  let total = 0;
  let seen = 0;
  let res = 0 - 6;
  while (now_ms() <= dl && total <= 262144) {
    let n = hs_recv(fd, HS_RSP + rn, HS_RSP_CAP - rn);
    if (n < 0) { break; }
    rn += n;
    total += n;
    if (seen == 0 && rn >= 12) {
      if (mem[HS_RSP + 9] != 50 || mem[HS_RSP + 10] != 48 || mem[HS_RSP + 11] != 48) { res = 0 - 7; break; }
      seen = 1;
    }
    // first client_revision, then optionally \" or ", then ':' and the digits (the JS text holds it as client_revision\":N)
    let kl = RV_KEY.len;
    let k = 0 - 1;
    let i = 0;
    while (i + kl <= rn && k < 0) {
      if (eq_mem_cd(HS_RSP + i, kl, RV_KEY.off, kl)) { k = i; }
      i += 1;
    }
    if (k >= 0) {
      let j = k + kl;
      while (j < rn && (mem[HS_RSP + j] == 92 || mem[HS_RSP + j] == 34) && j < k + kl + 2) { j += 1; }
      if (j >= rn) {
        // cut right after the key: keep it from its start and read on
        if (k > 0) { ap_mem(HS_RSP, HS_RSP + k, rn - k); rn -= k; }
      } else if (mem[HS_RSP + j] != 58) {
        res = 0 - 8;
        break;
      } else {
        j += 1;
        let v = 0;
        let dg = 0;
        while (j < rn && mem[HS_RSP + j] >= 48 && mem[HS_RSP + j] <= 57 && dg < 12) {
          v = v * 10 + (mem[HS_RSP + j] - 48);
          dg += 1;
          j += 1;
        }
        if (j < rn || dg >= 12) {
          if (dg == 10 && v >= 1000000000 && v <= 4294967295) { res = v; }
          else { res = 0 - 8; }
          break;
        }
        // the number is cut by the end of the buffer: keep it from its start and read on
        if (k > 0) { ap_mem(HS_RSP, HS_RSP + k, rn - k); rn -= k; }
      }
    } else if (rn > kl) {
      ap_mem(HS_RSP, HS_RSP + rn - kl, kl);
      rn = kl;
    }
  }
  ob_net_close();
  zero(HS_RSP, HS_RSP_CAP);
  zero(HS_REQ, 256);
  return res;
}

// Revision to use instead of the built-in one, or 0. Never blocks longer than ~5 s per attempt and at most once per 6 h / 10 min.
func rv_resolve(now) {
  if (wa_crypto::ensure(HS_RSP + HS_RSP_CAP) < 0) { return 0; }
  let off = env_get(RV_E_OFF.off, RV_E_OFF.len, HS_RSP, 8);
  if (off == 1 && mem[HS_RSP] == 48) { return 0; }
  let hasurl = env_get(RV_E_URL.off, RV_E_URL.len, HS_RSP, 130);
  if (hasurl <= 0) {
    let th = env_get(ENV_HOST.off, ENV_HOST.len, HS_RSP, 130);
    if (th <= 0) { th = env_get(ENV_HOST2.off, ENV_HOST2.len, HS_RSP, 130); }
    if (th > 0) { return 0; }
  }
  if (now < ld64le(RV_NEXT)) { return ld64le(RV_CACHE); }
  let r = rv_page();
  if (r > 0) {
    st64le(RV_CACHE, r);
    st64le(RV_NEXT, now + 21600000);
    dl_rev(1, r);
    return r;
  }
  st64le(RV_NEXT, now + 600000);
  dl_rev(0, r);
  return ld64le(RV_CACHE);
}
