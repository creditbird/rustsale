// RS #572 Wave 4 Track 1: Included into daemon_pool.wl
// - AES-256-GCM Proxy Credential Vault (via common/secret_vault.rul + libcrypto.so.3)
// - accounts.testProxy RPC (HTTP + Desktop NDJSON, SSRF + Vietnamese messages + zeroize)
// - Circuit Breaker health_json reader/writer + outreach-circuit-breaker realtime event
// - Zalo Multi-Account Outbound Rotation (round_robin / sticky) + account_daily_counters + Failover + Auto-Pause
// - Idempotent migration for whatsapp_outreach_campaigns (rotation_strategy, rr_cursor, pause_reason)

const PM_VAULT_INIT  = 730;
const PM_VAULT_MODE  = 731; // 0=keyring, 1=env, 2=file
const PM_Z_RR_CURSOR = 732;
const PM_Z_STRAT     = 733; // 0=round_robin, 1=sticky
const PM_Z_TPL_ID    = 734;
const PM_Z_NCANDS    = 735;
const PM_Z_NLEADS    = 736;
const PM_Z_DELAY_S   = 737;
const PM_Z_BURST_MAX = 738;
const PM_Z_BURST_DEL = 739;
const PM_Z_CAND_IDS  = 800; // pm[800..831]: candidate channel_account_ids (up to 32)
const PM_Z_CAND_BAD  = 832; // pm[832..863]: local trip flag during current outreach call
const PM_V_OLEN1     = 900;
const PM_V_OLEN2     = 901;
const PM_V_TAG0      = 902; // 16 B tag in pm[902..903]
const PM_V_TAG1      = 903;
const PM_V_RAND0     = 904; // 32 B rand in pm[904..907]
const PM_V_RAND1     = 905;
const PM_V_RAND2     = 906;
const PM_V_RAND3     = 907;

// Dedicated disjoint vault scratch:
// - pb[PB_VAULT_SCR .. +8192): ro (key, nonce, aad, ct/pt in, b64 scratch)
// - jout[JOUT_VOUT .. +4096): mut (EVP output buffer)
// - pm[PM_V_OLEN1 .. PM_V_RAND3]: mut (EVP outlen, tag, getrandom)
const PB_VAULT_SCR   = 6540000; // inside pb before PB_EMAIL_BIN (6549504); PB_RESP_MAX stays <= 720000
const VS_KEY         = 6540000; // 32 B
const VS_NONCE       = 6540064; // 12 B
const VS_AAD         = 6540096; // 8 B
const VS_IN          = 6540128; // 2048 B
const VS_B64_IN      = 6542176; // 2048 B
const VS_B64_OUT     = 6544224; // 3072 B
const VS_TMP         = 6547296; // 2048 B
const JOUT_VOUT      = 32768; // 4 KiB inside jout (ensured >= 40960 B)

// Zalo outreach scratch inside PB_EV_SCR tail (PB_EV_SCR + 16384 .. +262144)
const Z_LEADS_OFF    = 5309696; // 256 * 8 = 2048 B lead IDs
const Z_IMEIS_OFF    = 5311744; // 32 * 128 = 4096 B IMEI strings
const Z_IMEIL_OFF    = 5315840; // 32 * 8 = 256 B IMEI lengths
const Z_SKIP_OFF     = 5316096; // 256 * 8 = 2048 B skipped lead IDs
const Z_ASSIGN_OFF   = 5318144; // 65536 B assignments JSON
const Z_TMP_OFF      = 5383680; // 65536 B scratch
const Z_HEALTH_OFF   = 5449216; // 4096 B health_json scratch
const Z_RATE_OFF     = 5453312; // 4096 B rate_policy_json scratch
const Z_LABEL_OFF    = 5457408; // 512 B account label scratch
const Z_CD_OFF       = 5457920; // 64 B cooldown_until scratch

// Data strings for Wave 4
data W4_MKEY         str "proxy_vault_key";
data W4_ACC_PFX      str "proxy_acc_";
data W4_SECRETS_SFX  str "/secrets";
data W4_SS_PFX       str "--secret-store=";
data W4_SD_PFX       str "--secrets-dir=";
data W4_SS_ENV       str "env";
data W4_SS_KEYRING   str "keyring";
data W4_B64_TBL      str "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
data W4_PRAGMA_SD    str "PRAGMA secure_delete=ON;";
data W4_MASK_MARKER  str "://***@";
data W4_DEF_THOST    str "example.com";

data OP_ACC_TESTPXY  str "accounts.testProxy";
data K_THOST         str "targetHost";
data K_THOST_S       str "target_host";
data K_TPORT         str "targetPort";
data K_TPORT_S       str "target_port";
data K_CIRC_ST       str "circuit_state";
data K_COOLDOWN      str "cooldown_until";
data K_REASON_VI     str "reason_vi";
data K_CONSEC_F      str "consecutive_failures";

data J_A_CSTATE      str ",\"circuitState\":\"";
data J_A_CDUNTIL     str "\",\"cooldownUntil\":";
data J_A_CREASON     str ",\"circuitReasonVi\":";
data S_CLOSED        str "closed";
data S_OPEN          str "open";

// testProxy JSON fragments & Vietnamese messages
data J_TP_1          str "{\"ok\":";
data J_TP_2          str ",\"latencyMs\":";
data J_TP_3          str ",\"scheme\":\"";
data J_TP_4          str "\",\"maskedProxy\":\"";
data J_TP_5          str "\",\"code\":\"";
data J_TP_6          str "\",\"message\":\"";
data J_TP_7          str "\"}";

data S_SCH_HTTP_N    str "http";
data S_SCH_HTTPS_N   str "https";
data S_SCH_S5_N      str "socks5";
data S_SCH_S5H_N     str "socks5h";
data S_SCH_DIR_N     str "direct";

data C_OK            str "ok";
data C_BAD_URL       str "bad_url";
data C_SSRF          str "ssrf_blocked";
data C_DNS           str "dns_failed";
data C_CONNECT       str "connect_failed";
data C_AUTH          str "auth_failed";
data C_HANDSHAKE     str "handshake_failed";
data C_TIMEOUT       str "timeout";

data M_TP_OK_S5      str "Kết nối proxy SOCKS5 thành công (";
data M_TP_OK_HTTP    str "Kết nối proxy HTTP CONNECT thành công (";
data M_TP_OK_END     str " ms)";
data M_TP_BAD_URL    str "Địa chỉ proxy không hợp lệ (chỉ hỗ trợ http://, socks5://, socks5h://)";
data M_TP_SSRF       str "Từ chối proxy nội bộ/metadata vì lý do bảo mật SSRF";
data M_TP_DNS        str "Không thể phân giải tên miền máy chủ proxy";
data M_TP_CONNECT    str "Không thể kết nối tới máy chủ proxy";
data M_TP_AUTH       str "Xác thực proxy thất bại (sai tên đăng nhập hoặc mật khẩu)";
data M_TP_HANDSHAKE  str "Bắt tay giao thức proxy thất bại";
data M_TP_TIMEOUT    str "Hết thời gian chờ kết nối tới máy chủ proxy";
data M_TP_NO_PROXY   str "Tài khoản chưa cấu hình địa chỉ proxy";

// WA campaigns migration SQL
data S_WA_TINFO      str "PRAGMA table_info(whatsapp_outreach_campaigns);";
data S_COL_ROT       str "rotation_strategy";
data S_COL_RRC       str "rr_cursor";
data S_COL_PRSN      str "pause_reason";
data S_ALT_WA_ROT    str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN rotation_strategy TEXT NOT NULL DEFAULT 'round_robin';";
data S_ALT_WA_RRC    str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN rr_cursor INTEGER NOT NULL DEFAULT 0;";
data S_ALT_WA_PRSN   str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN pause_reason TEXT;";

// Zalo outreach SQL & JSON keys
data K_ACC_IDS       str "accountIds";
data K_ACC_IDS_S     str "account_ids";
data K_IMEIS         str "imeis";
data K_STRATEGY      str "strategy";
data K_TPL_ID        str "templateId";
data K_TPL_ID_S      str "template_id";
data K_LEAD_IDS      str "leadIds";
data K_LEAD_IDS_S    str "lead_ids";
data K_INTER_DEL     str "interMessageDelaySeconds";
data K_INTER_DEL_S   str "inter_message_delay_seconds";
data K_BURST_MAX     str "burstMaxMessages";
data K_BURST_MAX_S   str "burst_max_messages";
data K_BURST_DEL     str "burstDelaySeconds";
data K_BURST_DEL_S   str "burst_delay_seconds";
data S_STICKY        str "sticky";
data S_RR            str "round_robin";

data K_RP_DCAP       str "dailyCap";
data K_RP_DLIM       str "daily_limit";
data K_RP_CDCAP      str "coldDailyCap";
data K_RP_CDLIM      str "cold_daily_limit";
data K_RP_QHS        str "quietHoursStart";
data K_RP_QHS_S      str "quiet_hours_start";
data K_RP_QHE        str "quietHoursEnd";
data K_RP_QHE_S      str "quiet_hours_end";

data S_SQL_IMEI_AID  str "SELECT COALESCE((SELECT channel_account_id FROM zalo_sessions WHERE imei = ?1 AND channel_account_id IS NOT NULL ORDER BY id DESC LIMIT 1), 0)";
data S_SQL_IMEI_AID2 str "SELECT COALESCE((SELECT id FROM channel_accounts WHERE channel = 'zalo' AND provider_account_key = ?1 LIMIT 1), 0)";
data S_SQL_AID_IMEI  str "SELECT COALESCE((SELECT imei FROM zalo_sessions WHERE channel_account_id = ?1 ORDER BY id DESC LIMIT 1), '')";
data S_SQL_AID_IMEI2 str "SELECT COALESCE((SELECT provider_account_key FROM channel_accounts WHERE id = ?1 LIMIT 1), '')";
data S_SQL_Z_ACC_CHK str "SELECT ca.enabled, ca.paused_at IS NOT NULL, COALESCE(ca.rate_policy_json,'{}'), COALESCE(ca.health_json,'{}'), COALESCE(NULLIF(ca.label,''), NULLIF(ca.display_name,''), ca.provider_account_key, ''), COALESCE(dc.outbound_count,0), COALESCE(dc.cold_outbound_count,0), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%H:%M','now','localtime') FROM channel_accounts ca LEFT JOIN account_daily_counters dc ON dc.channel_account_id = ca.id AND dc.day_utc = strftime('%Y-%m-%d','now') WHERE ca.id = ?1 AND ca.channel = 'zalo' LIMIT 1";
data S_SQL_Z_STICKY  str "SELECT cc.channel_account_id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE ci.lead_id = ?1 AND ca.channel = 'zalo' AND ca.enabled = 1 AND ca.paused_at IS NULL ORDER BY COALESCE(cc.last_message_at, cc.updated_at) DESC, cc.id DESC LIMIT 1";
data S_SQL_Z_ISCOLD  str "SELECT CASE WHEN EXISTS (SELECT 1 FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id WHERE ci.lead_id = ?1 AND cc.channel_account_id = ?2) THEN 0 ELSE 1 END";
data S_SQL_CNT_OK    str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 1, ?2, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET outbound_count = outbound_count + 1, cold_outbound_count = cold_outbound_count + excluded.cold_outbound_count, last_sent_at = excluded.last_sent_at";
data S_SQL_CNT_FAIL  str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 0, 0, 1, NULL) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET failed_count = failed_count + 1";
data S_SQL_NOW_PLUS  str "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?1 || ' seconds')";
data S_SQL_UPD_HLTH  str "UPDATE channel_accounts SET health_json = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?2";

// Error matchers for Circuit Breaker classification
data E_PAT_ERR       str "\"err\":";
data E_PAT_122       str "122";
data E_PAT_Z122      str "zalo_122";
data E_PAT_401       str "401";
data E_PAT_LGOUT     str "logged_out";
data E_PAT_FLOOD1    str "FloodWait";
data E_PAT_FLOOD2    str "flood_wait";
data E_PAT_429       str "429";
data E_PAT_BLOCK     str "block";
data E_PAT_403       str "403";
data E_PAT_AUTHEXP   str "auth_expired";
data E_PAT_RATELIM   str "rate_limit";
data E_PAT_QUEUED1   str "\"queued\":0";

data RC_Z122         str "zalo_122";
data RC_AUTH401      str "auth_401";
data RC_FLOOD        str "flood_wait";
data RC_BLOCKED      str "blocked";
data RC_AUTHEXP      str "auth_expired";
data RC_RATELIM      str "rate_limit";
data RC_DAILY        str "daily_limit";
data RC_COLD         str "cold_daily_limit";

data RV_Z122         str "Zalo tạm giới hạn gửi tin (mã 122) — tự động tạm ngưng";
data RV_AUTH401      str "Phiên đăng nhập bị đăng xuất hoặc không hợp lệ (401) — cần đăng nhập lại";
data RV_FLOOD        str "Vượt tần suất gửi tin (FloodWait/429) — tự động hạ nhiệt";
data RV_BLOCKED      str "Tài khoản bị chặn gửi tin — tự động kích hoạt Circuit Breaker";
data RV_AUTHEXP      str "Phiên xác thực đã hết hạn — cần đăng nhập lại";
data RV_RATELIM      str "Chạm giới hạn tần suất gửi tin — tự động tạm ngưng";
data RV_ALL_PAUSED   str "Tất cả tài khoản Zalo đã chạm hạn mức hoặc đang tạm khóa chống chặn (Circuit Breaker)";

data J_CB_HLTH_1     str "{\"circuit_state\":\"open\",\"reason_code\":\"";
data J_CB_HLTH_2     str "\",\"reason_vi\":\"";
data J_CB_HLTH_3     str "\",\"cooldown_until\":\"";
data J_CB_HLTH_4     str "\",\"tripped_at\":\"";
data J_CB_HLTH_5     str "\",\"consecutive_failures\":";
data J_CB_HLTH_6     str "}";

data J_EV_CB_1       str "{\"event\":\"outreach-circuit-breaker\",\"data\":{\"channel\":\"zalo\",\"channelAccountId\":";
data J_EV_CB_2       str ",\"accountLabel\":\"";
data J_EV_CB_3       str "\",\"reasonCode\":\"";
data J_EV_CB_4       str "\",\"reasonVi\":\"";
data J_EV_CB_5       str "\",\"cooldownUntil\":\"";
data J_EV_CB_6       str "\",\"failoverAccountId\":";
data J_EV_CB_7       str ",\"campaignPaused\":";
data J_EV_CB_8       str ",\"message\":\"";
data J_EV_CB_9       str "\"}}";

data J_Z_SUB_1       str "{\"imeis\":[\"";
data J_Z_SUB_2       str "\"],\"templateId\":";
data J_Z_SUB_3       str ",\"leadIds\":[";
data J_Z_SUB_4       str "],\"accountId\":";
data J_Z_SUB_5       str "}";

data J_Z_RES_1       str "{\"id\":0,\"ok\":{\"queued\":";
data J_Z_RES_2       str ",\"skipped\":";
data J_Z_RES_3       str ",\"skippedLeadIds\":[";
data J_Z_RES_4       str "],\"strategy\":\"";
data J_Z_RES_5       str "\",\"paused\":";
data J_Z_RES_6       str ",\"pauseReason\":";
data J_Z_RES_7       str ",\"assignments\":[";
data J_Z_RES_8       str "]}}";
data J_Z_ASG_1       str "{\"leadId\":";
data J_Z_ASG_2       str ",\"accountId\":";

// ---------------- Zeroize & Inline Base64 ----------------

func pb_zero(off, n) {
  let i = 0;
  while (i < n) { pb[off + i] = 0; i += 1; }
  return 0;
}

func pb_b64_enc(src, slen, dst) {
  let i = 0;
  let o = 0;
  while (i < slen) {
    let b0 = pb[src + i];
    let b1 = (i + 1 < slen) ? pb[src + i + 1] : 0;
    let b2 = (i + 2 < slen) ? pb[src + i + 2] : 0;
    let t = (b0 << 16) | (b1 << 8) | b2;
    pb[dst + o]     = cd[W4_B64_TBL.off + ((t >> 18) & 63)];
    pb[dst + o + 1] = cd[W4_B64_TBL.off + ((t >> 12) & 63)];
    pb[dst + o + 2] = (i + 1 < slen) ? cd[W4_B64_TBL.off + ((t >> 6) & 63)] : 61;
    pb[dst + o + 3] = (i + 2 < slen) ? cd[W4_B64_TBL.off + (t & 63)] : 61;
    o += 4;
    i += 3;
  }
  return o;
}

func b64_val(c) {
  if (c >= 65 && c <= 90) { return c - 65; }
  if (c >= 97 && c <= 122) { return c - 71; }
  if (c >= 48 && c <= 57) { return c + 4; }
  if (c == 43) { return 62; }
  if (c == 47) { return 63; }
  return -1;
}

func pb_b64_dec(src, slen, dst, dcap) {
  if (slen <= 0 || (slen % 4) != 0) { return -1; }
  let i = 0;
  let o = 0;
  while (i < slen) {
    let c0 = pb[src + i];
    let c1 = pb[src + i + 1];
    let c2 = pb[src + i + 2];
    let c3 = pb[src + i + 3];
    let v0 = b64_val(c0);
    let v1 = b64_val(c1);
    if (v0 < 0 || v1 < 0) { return -1; }
    let p2 = (c2 == 61) ? 1 : 0;
    let p3 = (c3 == 61) ? 1 : 0;
    let v2 = p2 == 1 ? 0 : b64_val(c2);
    let v3 = p3 == 1 ? 0 : b64_val(c3);
    if (v2 < 0 || v3 < 0) { return -1; }
    let t = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (o >= dcap) { return -1; }
    pb[dst + o] = (t >> 16) & 255; o += 1;
    if (p2 == 0) {
      if (o >= dcap) { return -1; }
      pb[dst + o] = (t >> 8) & 255; o += 1;
    }
    if (p3 == 0) {
      if (o >= dcap) { return -1; }
      pb[dst + o] = t & 255; o += 1;
    }
    i += 4;
  }
  return o;
}

// ---------------- Proxy Credential Vault (AES-256-GCM + secret_vault) ----------------

func wipe_proxy_vault() {
  pb_zero(PB_VAULT_SCR, 9200);
  if (region_len(jout) >= JOUT_VOUT + 4096) {
    let i = 0;
    while (i < 4096) { jout[JOUT_VOUT + i] = 0; i += 1; }
  }
  let k = PM_V_OLEN1;
  while (k <= PM_V_RAND3) { pm[k] = 0; k += 1; }
  sv::zero();
  return 0;
}

func proxy_vault_ensure() {
  let jcur = region_len(jout);
  if (jcur < JOUT_VOUT + 4096) {
    region_grow(jout, (JOUT_VOUT + 4096) - jcur);
  }
  if (pm[PM_VAULT_INIT] == 1) { return 0; }
  sv::init();
  // Determine backend from paths[14336..] ("--secret-store=<v>"), default 2 (file).
  // Note: "--secret-store=env" is read-only in secret_vault; for per-account encrypted proxy
  // credentials we store AES-256-GCM ciphertexts in the 0600 file vault under <secrets-dir>.
  let mode = 2;
  let sslen = meta[23];
  if (sslen > W4_SS_PFX.len && sslen < 256) {
    let i = 0;
    while (i < sslen) { pb[VS_TMP + i] = paths[14336 + i]; i += 1; }
    if (pb_starts_cd(VS_TMP, sslen, W4_SS_PFX.off, W4_SS_PFX.len) == 1) {
      let vo = VS_TMP + W4_SS_PFX.len;
      let vl = sslen - W4_SS_PFX.len;
      if (pb_eq_cd(vo, vl, W4_SS_KEYRING.off, W4_SS_KEYRING.len) == 1) { mode = 0; }
    }
  }
  // Determine secrets_dir from paths[15360..] ("--secrets-dir=<dir>") or fallback "<dataDir>/secrets"
  let dlen = 0;
  let sdlen = meta[24];
  if (sdlen > W4_SD_PFX.len && sdlen < 2000) {
    let i = 0;
    while (i < sdlen) { pb[VS_TMP + i] = paths[15360 + i]; i += 1; }
    if (pb_starts_cd(VS_TMP, sdlen, W4_SD_PFX.off, W4_SD_PFX.len) == 1) {
      let vl = sdlen - W4_SD_PFX.len;
      i = 0;
      while (i < vl) { sv_cfg[i] = pb[VS_TMP + W4_SD_PFX.len + i]; i += 1; }
      dlen = vl;
    }
  }
  if (dlen == 0) {
    let ddlen = meta[20];
    let i = 0;
    while (i < ddlen && i < 3800) { sv_cfg[i] = paths[i]; i += 1; }
    let j = 0;
    while (j < W4_SECRETS_SFX.len) { sv_cfg[i + j] = cd[W4_SECRETS_SFX.off + j]; j += 1; }
    dlen = i + W4_SECRETS_SFX.len;
  }
  pm[PM_VAULT_MODE] = mode;
  sv::configure(mode, dlen, 0);
  pm[PM_VAULT_INIT] = 1;
  return 0;
}

func sv_set_name_cd(soff, slen) {
  let i = 0;
  while (i < slen) { sv_name[i] = cd[soff + i]; i += 1; }
  return slen;
}

func sv_set_acc_name(aid) {
  let p = put_cd(VS_TMP, W4_ACC_PFX.off, W4_ACC_PFX.len);
  p = put_i64(p, aid);
  let n = p - VS_TMP;
  let i = 0;
  while (i < n) { sv_name[i] = pb[VS_TMP + i]; i += 1; }
  return n;
}

func vault_fill_rand(n_bytes) {
  let n_words = (n_bytes + 7) / 8;
  let got = 0;
  // getrandom into pm[PM_V_RAND0..PM_V_RAND3] (32 bytes)
  let r = c_getrandom(@pm(PM_V_RAND0, n_words), n_bytes, 0);
  if (r != n_bytes) { return -1; }
  return 0;
}

func copy_pm_rand_to_pb(dst, n_bytes) {
  let i = 0;
  while (i < n_bytes) {
    let w = pm[PM_V_RAND0 + (i / 8)];
    pb[dst + i] = (w >> ((i % 8) * 8)) & 255;
    i += 1;
  }
  return 0;
}

func vault_load_or_create_mkey(allow_create) {
  proxy_vault_ensure();
  let nlen = sv_set_name_cd(W4_MKEY.off, W4_MKEY.len);
  let gl = sv::get(nlen);
  if (gl > 0 && gl <= 128) {
    let i = 0;
    while (i < gl) { pb[VS_B64_IN + i] = sv_val[i]; i += 1; }
    sv::zero();
    let dl = pb_b64_dec(VS_B64_IN, gl, VS_KEY, 64);
    pb_zero(VS_B64_IN, 128);
    if (dl == 32) { return 0; }
    pb_zero(VS_KEY, 32);
    return -1;
  }
  sv::zero();
  if (allow_create == 0 || pm[PM_VAULT_MODE] == 1) { return -2; }
  if (vault_fill_rand(32) < 0) { return -3; }
  copy_pm_rand_to_pb(VS_KEY, 32);
  let el = pb_b64_enc(VS_KEY, 32, VS_B64_OUT);
  let i = 0;
  while (i < el) { sv_val[i] = pb[VS_B64_OUT + i]; i += 1; }
  pb_zero(VS_B64_OUT, 128);
  sv_set_name_cd(W4_MKEY.off, W4_MKEY.len);
  let sr = sv::set(W4_MKEY.len, el);
  sv::zero();
  if (sr < 0) { pb_zero(VS_KEY, 32); return sr; }
  return 0;
}

// Encrypt pb[pt_off..pt_off+pt_len) and store in secret_vault under proxy_acc_<aid>.
// Always wipes plaintext input & all intermediate buffers!
func proxy_vault_store(aid, pt_off, pt_len) {
  if (aid <= 0 || pt_len <= 0 || pt_len > 1024) {
    if (pt_len > 0 && pt_len <= 2048) { pb_zero(pt_off, pt_len); }
    return -1;
  }
  if (vault_load_or_create_mkey(1) < 0) {
    pb_zero(pt_off, pt_len);
    wipe_proxy_vault();
    return -2;
  }
  if (vault_fill_rand(12) < 0) {
    pb_zero(pt_off, pt_len);
    wipe_proxy_vault();
    return -3;
  }
  copy_pm_rand_to_pb(VS_NONCE, 12);
  st64le(VS_AAD, aid);
  put_pb(VS_IN, pt_off, pt_len);
  pb_zero(pt_off, pt_len);

  let ctx = evp_new();
  if (ctx == 0) { wipe_proxy_vault(); return -4; }
  let ok = 0;
  let out1 = 0;
  let out2 = 0;
  let ciph = evp_gcm();
  pm[PM_V_OLEN1] = 0;
  pm[PM_V_OLEN2] = 0;
  pm[PM_V_TAG0] = 0;
  pm[PM_V_TAG1] = 0;
  if (evp_enc_init(ctx, ciph, 0, @pb(VS_KEY, 32), @pb(VS_NONCE, 12)) == 1) {
    if (evp_enc_upd(ctx, @null, @pm(PM_V_OLEN1, 1), @pb(VS_AAD, 8), 8) == 1) {
      if (evp_enc_upd(ctx, @jout(JOUT_VOUT, 4096), @pm(PM_V_OLEN1, 1), @pb(VS_IN, pt_len), pt_len) == 1) {
        out1 = pm[PM_V_OLEN1] & 0xFFFFFFFF;
        if (evp_enc_fin(ctx, @jout(JOUT_VOUT + out1, 4096 - out1), @pm(PM_V_OLEN2, 1)) == 1) {
          out2 = pm[PM_V_OLEN2] & 0xFFFFFFFF;
          if (evp_ctrl(ctx, 16, 16, @pm(PM_V_TAG0, 2)) == 1) {
            ok = 1;
          }
        }
      }
    }
  }
  evp_free(ctx);
  if (ok == 0) { wipe_proxy_vault(); return -5; }

  let tot = out1 + out2;
  let i = 0;
  while (i < 12) { pb[VS_B64_IN + i] = pb[VS_NONCE + i]; i += 1; }
  i = 0;
  while (i < tot) { pb[VS_B64_IN + 12 + i] = jout[JOUT_VOUT + i]; i += 1; }
  i = 0;
  while (i < 16) {
    let w = pm[PM_V_TAG0 + (i / 8)];
    pb[VS_B64_IN + 12 + tot + i] = (w >> ((i % 8) * 8)) & 255;
    i += 1;
  }
  let el = pb_b64_enc(VS_B64_IN, 12 + tot + 16, VS_B64_OUT);
  if (el <= 0 || el > 3000) { wipe_proxy_vault(); return -6; }
  i = 0;
  while (i < el) { sv_val[i] = pb[VS_B64_OUT + i]; i += 1; }
  let nlen = sv_set_acc_name(aid);
  let sr = sv::set(nlen, el);
  wipe_proxy_vault();
  return sr < 0 ? sr : 0;
}

// Decrypt proxy_acc_<aid> into pb[dst_off..dst_off+len). Returns len (>0) or <0.
func proxy_vault_load(aid, dst_off, dst_cap) {
  if (aid <= 0 || dst_cap <= 0) { return -1; }
  if (vault_load_or_create_mkey(0) < 0) { wipe_proxy_vault(); return -2; }
  let nlen = sv_set_acc_name(aid);
  let gl = sv::get(nlen);
  if (gl <= 0 || gl > 3000) { wipe_proxy_vault(); return -3; }
  let i = 0;
  while (i < gl) { pb[VS_B64_OUT + i] = sv_val[i]; i += 1; }
  sv::zero();
  let rl = pb_b64_dec(VS_B64_OUT, gl, VS_B64_IN, 2048);
  if (rl < 29 || rl > 1500) { wipe_proxy_vault(); return -4; }
  let ct_len = rl - 28;
  i = 0;
  while (i < 12) { pb[VS_NONCE + i] = pb[VS_B64_IN + i]; i += 1; }
  i = 0;
  while (i < ct_len) { pb[VS_IN + i] = pb[VS_B64_IN + 12 + i]; i += 1; }
  // Copy 16-byte tag into pm[PM_V_TAG0..1]
  pm[PM_V_TAG0] = ld64le(VS_B64_IN + 12 + ct_len);
  pm[PM_V_TAG1] = ld64le(VS_B64_IN + 20 + ct_len);
  st64le(VS_AAD, aid);

  let ctx = evp_new();
  if (ctx == 0) { wipe_proxy_vault(); return -5; }
  let ok = 0;
  let out1 = 0;
  let out2 = 0;
  let ciph = evp_gcm();
  pm[PM_V_OLEN1] = 0;
  pm[PM_V_OLEN2] = 0;
  if (evp_dec_init(ctx, ciph, 0, @pb(VS_KEY, 32), @pb(VS_NONCE, 12)) == 1) {
    if (evp_dec_upd(ctx, @null, @pm(PM_V_OLEN1, 1), @pb(VS_AAD, 8), 8) == 1) {
      if (evp_dec_upd(ctx, @jout(JOUT_VOUT, 4096), @pm(PM_V_OLEN1, 1), @pb(VS_IN, ct_len), ct_len) == 1) {
        out1 = pm[PM_V_OLEN1] & 0xFFFFFFFF;
        if (evp_ctrl(ctx, 17, 16, @pm(PM_V_TAG0, 2)) == 1) {
          if (evp_dec_fin(ctx, @jout(JOUT_VOUT + out1, 4096 - out1), @pm(PM_V_OLEN2, 1)) == 1) {
            out2 = pm[PM_V_OLEN2] & 0xFFFFFFFF;
            ok = 1;
          }
        }
      }
    }
  }
  evp_free(ctx);
  let tot = out1 + out2;
  if (ok == 0 || tot <= 0 || tot > dst_cap) {
    wipe_proxy_vault();
    return -6;
  }
  i = 0;
  while (i < tot) { pb[dst_off + i] = jout[JOUT_VOUT + i]; i += 1; }
  wipe_proxy_vault();
  return tot;
}

func proxy_vault_delete(aid) {
  if (aid <= 0) { return 0; }
  proxy_vault_ensure();
  let nlen = sv_set_acc_name(aid);
  sv::delete(nlen);
  sv::zero();
  return 0;
}

// Find "://" end index (offset after "://") or -1
func proxy_find_auth_start(off, len) {
  let i = 0;
  while (i + 2 < len) {
    if (pb[off + i] == 58 && pb[off + i + 1] == 47 && pb[off + i + 2] == 47) { return i + 3; }
    i += 1;
  }
  return -1;
}

// Find last '@' inside authority of proxy URL at pb[off..off+len), or -1
func proxy_find_at(off, len) {
  let astart = proxy_find_auth_start(off, len);
  if (astart < 0) { return -1; }
  let aend = astart;
  while (aend < len) {
    let c = pb[off + aend];
    if (c == 47 || c == 63 || c == 35) { break; }
    aend += 1;
  }
  let at = -1;
  let j = astart;
  while (j < aend) {
    if (pb[off + j] == 64) { at = j; }
    j += 1;
  }
  return at;
}

// Build masked proxy URL ("scheme://***@host:port...") into pb[dst..], return length
func proxy_mask_into(src, slen, dst) {
  let astart = proxy_find_auth_start(src, slen);
  let at = proxy_find_at(src, slen);
  if (astart >= 0 && at >= astart) {
    let p = put_pb(dst, src, astart);
    pb[p] = 42; pb[p + 1] = 42; pb[p + 2] = 42; pb[p + 3] = 64; p += 4;
    p = put_pb(p, src + at + 1, slen - (at + 1));
    return p - dst;
  }
  put_pb(dst, src, slen);
  return slen;
}

// Reconstruct raw proxy URL into pb[dst..] (max 512 B):
// If stored proxy URL at pb[src..src+slen) has "://***@", loads credentials from secret_vault for aid.
// Otherwise copies stored URL directly (backward compatible with legacy raw URL or no-auth URL).
func proxy_unmask_for_account(aid, src, slen, dst) {
  if (slen <= 0 || slen > 512) { return 0; }
  let astart = proxy_find_auth_start(src, slen);
  let at = proxy_find_at(src, slen);
  if (aid > 0 && astart >= 0 && at == astart + 3 && pb[src + astart] == 42 && pb[src + astart + 1] == 42 && pb[src + astart + 2] == 42) {
    // Load encrypted user:pass from vault into M_TMP4 (3072 B)
    let ulen = proxy_vault_load(aid, M_TMP4, 512);
    if (ulen > 0 && astart + ulen + 1 + (slen - (at + 1)) <= 512) {
      let p = put_pb(dst, src, astart);
      p = put_pb(p, M_TMP4, ulen);
      pb[p] = 64; p += 1;
      p = put_pb(p, src + at + 1, slen - (at + 1));
      pb_zero(M_TMP4, 512);
      return p - dst;
    }
    pb_zero(M_TMP4, 512);
  }
  put_pb(dst, src, slen);
  return slen;
}

// ---------------- Circuit Breaker Fields in format_account_row ----------------

// Parse health_json in pb[hoff..hoff+hlen) and append:
// ,"circuitState":"open"|"closed","cooldownUntil":...,"circuitReasonVi":...
func append_circuit_fields(p, hoff, hlen) {
  let is_open = 0;
  let cd_len = 0;
  let rv_len = 0;
  if (hlen > 2 && hlen < 4096) {
    ensure_jsrc(hlen);
    let i = 0;
    while (i < hlen) { jsrc[i] = pb[hoff + i]; i += 1; }
    if (json::parse(hlen) > 0 && json::node_kind(0) == 7) {
      let sn = find_key(0, K_CIRC_ST.off, K_CIRC_ST.len);
      if (sn >= 0 && json::node_kind(sn) == 5) {
        let sl = json::unescape_str(sn, 0);
        if (jout_eq_cd(sl, S_OPEN.off, S_OPEN.len) == 1) { is_open = 1; }
      }
      let cn = find_key(0, K_COOLDOWN.off, K_COOLDOWN.len);
      if (cn >= 0 && json::node_kind(cn) == 5) {
        let cl = json::unescape_str(cn, 0);
        if (cl > 0 && cl < 64) {
          i = 0; while (i < cl) { pb[Z_CD_OFF + i] = jout[i]; i += 1; }
          cd_len = cl;
        }
      }
      let rn = find_key(0, K_REASON_VI.off, K_REASON_VI.len);
      if (rn >= 0 && json::node_kind(rn) == 5) {
        let rl = json::unescape_str(rn, 0);
        if (rl > 0 && rl < 500) {
          i = 0; while (i < rl) { pb[Z_LABEL_OFF + i] = jout[i]; i += 1; }
          rv_len = rl;
        }
      }
    }
  }
  p = put_cd(p, J_A_CSTATE.off, J_A_CSTATE.len);
  p = put_cd(p, is_open == 1 ? S_OPEN.off : S_CLOSED.off, is_open == 1 ? S_OPEN.len : S_CLOSED.len);
  p = put_cd(p, J_A_CDUNTIL.off, J_A_CDUNTIL.len);
  if (cd_len > 0) {
    pb[p] = 34; p += 1;
    p = put_json_esc_pb(p, Z_CD_OFF, cd_len);
    pb[p] = 34; p += 1;
  } else {
    p = put_cd(p, J_NULL.off, J_NULL.len);
  }
  p = put_cd(p, J_A_CREASON.off, J_A_CREASON.len);
  if (rv_len > 0) {
    pb[p] = 34; p += 1;
    p = put_json_esc_pb(p, Z_LABEL_OFF, rv_len);
    pb[p] = 34; p += 1;
  } else {
    p = put_cd(p, J_NULL.off, J_NULL.len);
  }
  return p;
}

// ---------------- Idempotent WA Outreach Migration ----------------

func migrate_wa_campaigns_w4(db) {
  let mask = 0;
  let exists = 0;
  let st = prep_cd_sql(db, S_WA_TINFO.off, S_WA_TINFO.len);
  if (st != 0) {
    while (sql_step(st) == SQLITE_ROW) {
      exists = 1;
      let n = read_col_str(st, 1, M_TMP1, 128);
      if (n > 0) {
        if (pb_eq_cd(M_TMP1, n, S_COL_ROT.off, S_COL_ROT.len) == 1) { mask |= 1; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_RRC.off, S_COL_RRC.len) == 1) { mask |= 2; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_PRSN.off, S_COL_PRSN.len) == 1) { mask |= 4; }
      }
    }
    sql_fin(st);
  }
  if (exists == 1) {
    if ((mask & 1) == 0) { exec_cd_sql(db, S_ALT_WA_ROT.off, S_ALT_WA_ROT.len); }
    if ((mask & 2) == 0) { exec_cd_sql(db, S_ALT_WA_RRC.off, S_ALT_WA_RRC.len); }
    if ((mask & 4) == 0) { exec_cd_sql(db, S_ALT_WA_PRSN.off, S_ALT_WA_PRSN.len); }
  }
  return 0;
}

// ---------------- accounts.testProxy RPC ----------------

func op_accounts_test_proxy(args_len) {
  let aid = 0;
  let raw_plen = 0;
  let th_len = 0;
  let tport = 443;

  // Default target host: example.com
  th_len = put_cd(M_TMP2, W4_DEF_THOST.off, W4_DEF_THOST.len) - M_TMP2;

  if (args_len > 0 && args_len <= 260000) {
    ensure_jsrc(args_len);
    let i = 0;
    while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
    if (json::parse(args_len) > 0 && json::node_kind(0) == 7) {
      aid = extract_aid_from_node(0);
      let pn = find_key(0, K_PROXY.off, K_PROXY.len);
      if (pn < 0) { pn = find_key(0, K_PROXY_S.off, K_PROXY_S.len); }
      if (pn >= 0 && json::node_kind(pn) == 5) {
        let pl = json::unescape_str(pn, 0);
        if (pl > 0 && pl <= 512) {
          i = 0; while (i < pl) { pb[M_ENV_V + i] = jout[i]; i += 1; }
          raw_plen = pl;
        }
      }
      let hn = find_key(0, K_THOST.off, K_THOST.len);
      if (hn < 0) { hn = find_key(0, K_THOST_S.off, K_THOST_S.len); }
      if (hn >= 0) {
        if (json::node_kind(hn) == 5) {
          let hl = json::unescape_str(hn, 0);
          if (hl > 0 && hl <= 255) {
            i = 0; while (i < hl) { pb[M_TMP2 + i] = jout[i]; i += 1; }
            th_len = hl;
          } else {
            th_len = 0;
          }
        } else {
          th_len = 0;
        }
      }
      let ptn = find_key(0, K_TPORT.off, K_TPORT.len);
      if (ptn < 0) { ptn = find_key(0, K_TPORT_S.off, K_TPORT_S.len); }
      if (ptn >= 0 && json::node_kind(ptn) == 4) {
        let pv = json::read_i64(ptn);
        if (json::last_status() == 0 && pv >= 1 && pv <= 65535) { tport = pv; }
      }
    }
    // Wipe args copy from jsrc/jout immediately so raw proxy credentials don't linger
    i = 0; while (i < args_len) { jsrc[i] = 0; tx[256 + i] = 0; i += 1; }
    i = 0; while (i < 1024) { jout[i] = 0; i += 1; }
  }

  // If proxyUrl omitted (or masked with id), resolve from DB + vault
  if (raw_plen == 0 && aid > 0) {
    raw_plen = read_proxy_for_account(aid);
  } else if (raw_plen > 0 && aid > 0) {
    put_pb(M_TMP1, M_ENV_V, raw_plen);
    raw_plen = proxy_unmask_for_account(aid, M_TMP1, raw_plen, M_ENV_V);
    pb_zero(M_TMP1, 512);
  }

  if (raw_plen <= 0) {
    pb_zero(M_ENV_V, 576);
    let p = PB_RESP;
    p = put_cd(p, J_TP_1.off, J_TP_1.len);
    p = put_cd(p, J_FALSE.off, J_FALSE.len);
    p = put_cd(p, J_TP_2.off, J_TP_2.len);
    p = put_i64(p, 0);
    p = put_cd(p, J_TP_3.off, J_TP_3.len);
    p = put_cd(p, S_SCH_DIR_N.off, S_SCH_DIR_N.len);
    p = put_cd(p, J_TP_4.off, J_TP_4.len);
    p = put_cd(p, J_TP_5.off, J_TP_5.len);
    p = put_cd(p, C_BAD_URL.off, C_BAD_URL.len);
    p = put_cd(p, J_TP_6.off, J_TP_6.len);
    p = put_cd(p, M_TP_NO_PROXY.off, M_TP_NO_PROXY.len);
    p = put_cd(p, J_TP_7.off, J_TP_7.len);
    pm[PM_RESP_LEN] = p - PB_RESP;
    pm[PM_RESP_CODE] = 0;
    pm[PM_RESP_HTTP] = 200;
    return 200;
  }

  // Compute maskedProxy & scheme name BEFORE dialing/zeroizing
  let mlen = proxy_mask_into(M_ENV_V, raw_plen, M_TMP3);
  let sch_kind = 0; // 1=http, 2=socks5, 3=socks5h, 4=https
  if (pb_starts_cd(M_ENV_V, raw_plen, S_P_HTTP.off, S_P_HTTP.len) == 1) { sch_kind = 1; }
  else if (pb_starts_cd(M_ENV_V, raw_plen, S_P_SOCKS5.off, S_P_SOCKS5.len) == 1) { sch_kind = 2; }
  else if (pb_starts_cd(M_ENV_V, raw_plen, S_P_SOCKS5H.off, S_P_SOCKS5H.len) == 1) { sch_kind = 3; }
  else if (pb_starts_cd(M_ENV_V, raw_plen, S_P_HTTPS.off, S_P_HTTPS.len) == 1) { sch_kind = 4; }

  // Dial via shared proxy_dial.rul
  pxy::init();
  let t0 = now_ms();
  let i = 0;
  while (i < th_len) { pxy_buf[i] = pb[M_TMP2 + i]; i += 1; }
  pxy::set_target(0, th_len, tport);
  i = 0;
  while (i < raw_plen) { pxy_buf[512 + i] = pb[M_ENV_V + i]; i += 1; }
  pxy::set_proxy(512, raw_plen);
  // Wipe M_ENV_V immediately before dial even finishes
  pb_zero(M_ENV_V, 576);

  let fd = pxy::dial_explicit(0);
  let ec = pxy::last_err_code();
  pxy::zero_secrets();
  let lat = now_ms() - t0;
  if (lat < 0) { lat = 0; }
  if (fd >= 0) { c_close(fd); }

  let p = PB_RESP;
  p = put_cd(p, J_TP_1.off, J_TP_1.len);
  p = put_cd(p, fd >= 0 ? J_TRUE.off : J_FALSE.off, fd >= 0 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_TP_2.off, J_TP_2.len);
  p = put_i64(p, lat);
  p = put_cd(p, J_TP_3.off, J_TP_3.len);
  if (sch_kind == 1) { p = put_cd(p, S_SCH_HTTP_N.off, S_SCH_HTTP_N.len); }
  else if (sch_kind == 2) { p = put_cd(p, S_SCH_S5_N.off, S_SCH_S5_N.len); }
  else if (sch_kind == 3) { p = put_cd(p, S_SCH_S5H_N.off, S_SCH_S5H_N.len); }
  else if (sch_kind == 4) { p = put_cd(p, S_SCH_HTTPS_N.off, S_SCH_HTTPS_N.len); }
  else { p = put_cd(p, S_SCH_DIR_N.off, S_SCH_DIR_N.len); }
  p = put_cd(p, J_TP_4.off, J_TP_4.len);
  p = put_json_esc_pb(p, M_TMP3, mlen);
  p = put_cd(p, J_TP_5.off, J_TP_5.len);
  if (fd >= 0) { p = put_cd(p, C_OK.off, C_OK.len); }
  else if (ec == -1) { p = put_cd(p, C_BAD_URL.off, C_BAD_URL.len); }
  else if (ec == -2) { p = put_cd(p, C_SSRF.off, C_SSRF.len); }
  else if (ec == -3) { p = put_cd(p, C_DNS.off, C_DNS.len); }
  else if (ec == -4) { p = put_cd(p, C_CONNECT.off, C_CONNECT.len); }
  else if (ec == -5) { p = put_cd(p, C_AUTH.off, C_AUTH.len); }
  else if (ec == -7) { p = put_cd(p, C_TIMEOUT.off, C_TIMEOUT.len); }
  else { p = put_cd(p, C_HANDSHAKE.off, C_HANDSHAKE.len); }

  p = put_cd(p, J_TP_6.off, J_TP_6.len);
  if (fd >= 0) {
    if (sch_kind == 2 || sch_kind == 3) {
      p = put_cd(p, M_TP_OK_S5.off, M_TP_OK_S5.len);
    } else {
      p = put_cd(p, M_TP_OK_HTTP.off, M_TP_OK_HTTP.len);
    }
    p = put_i64(p, lat);
    p = put_cd(p, M_TP_OK_END.off, M_TP_OK_END.len);
  } else if (ec == -1) { p = put_cd(p, M_TP_BAD_URL.off, M_TP_BAD_URL.len); }
  else if (ec == -2) { p = put_cd(p, M_TP_SSRF.off, M_TP_SSRF.len); }
  else if (ec == -3) { p = put_cd(p, M_TP_DNS.off, M_TP_DNS.len); }
  else if (ec == -4) { p = put_cd(p, M_TP_CONNECT.off, M_TP_CONNECT.len); }
  else if (ec == -5) { p = put_cd(p, M_TP_AUTH.off, M_TP_AUTH.len); }
  else if (ec == -7) { p = put_cd(p, M_TP_TIMEOUT.off, M_TP_TIMEOUT.len); }
  else { p = put_cd(p, M_TP_HANDSHAKE.off, M_TP_HANDSHAKE.len); }
  p = put_cd(p, J_TP_7.off, J_TP_7.len);

  pm[PM_RESP_LEN] = p - PB_RESP;
  pm[PM_RESP_CODE] = 0;
  pm[PM_RESP_HTTP] = 200;
  return 200;
}

// ---------------- Zalo Multi-Account Outreach Rotation + Circuit Breaker ----------------

func cmp_iso_pb(a_off, a_len, b_off, b_len) {
  let n = a_len < b_len ? a_len : b_len;
  let i = 0;
  while (i < n) {
    let ca = pb[a_off + i];
    let cb = pb[b_off + i];
    if (ca < cb) { return -1; }
    if (ca > cb) { return 1; }
    i += 1;
  }
  if (a_len < b_len) { return -1; }
  if (a_len > b_len) { return 1; }
  return 0;
}

func in_quiet_hours(now_hhmm_off, qs_off, qe_off) {
  // Compare 5-byte "HH:MM" strings
  let c_se = cmp_iso_pb(qs_off, 5, qe_off, 5);
  if (c_se == 0) { return 0; }
  if (c_se < 0) {
    return (cmp_iso_pb(now_hhmm_off, 5, qs_off, 5) >= 0 && cmp_iso_pb(now_hhmm_off, 5, qe_off, 5) < 0) ? 1 : 0;
  }
  return (cmp_iso_pb(now_hhmm_off, 5, qs_off, 5) >= 0 || cmp_iso_pb(now_hhmm_off, 5, qe_off, 5) < 0) ? 1 : 0;
}

// Check if Zalo account `aid` is healthy & under quota for sending to `is_cold` (0/1).
// Returns 1 if healthy, 0 if unhealthy/capped/quiet/paused/circuit-open.
func zalo_account_is_healthy(db, aid, is_cold) {
  let st = prep_cd_sql(db, S_SQL_Z_ACC_CHK.off, S_SQL_Z_ACC_CHK.len);
  if (st == 0) { return 0; }
  sql_bind_i64(st, 1, aid);
  if (sql_step(st) != SQLITE_ROW) { sql_fin(st); return 0; }
  let en = sql_col_i64(st, 0);
  let paused = sql_col_i64(st, 1);
  let rplen = read_col_str(st, 2, Z_RATE_OFF, 2048);
  let hlen  = read_col_str(st, 3, Z_HEALTH_OFF, 2048);
  let out_cnt  = sql_col_i64(st, 5);
  let cold_cnt = sql_col_i64(st, 6);
  let now_iso_l = read_col_str(st, 7, M_TMP1, 48);
  let now_hm_l  = read_col_str(st, 8, M_TMP1 + 64, 16);
  sql_fin(st);

  if (en != 1 || paused != 0) { return 0; }

  // 1. Check health_json circuit breaker
  if (hlen > 2) {
    ensure_jsrc(hlen);
    let i = 0; while (i < hlen) { jsrc[i] = pb[Z_HEALTH_OFF + i]; i += 1; }
    if (json::parse(hlen) > 0 && json::node_kind(0) == 7) {
      let sn = find_key(0, K_CIRC_ST.off, K_CIRC_ST.len);
      if (sn >= 0 && json::node_kind(sn) == 5) {
        let sl = json::unescape_str(sn, 0);
        if (jout_eq_cd(sl, S_OPEN.off, S_OPEN.len) == 1) {
          let cn = find_key(0, K_COOLDOWN.off, K_COOLDOWN.len);
          if (cn >= 0 && json::node_kind(cn) == 5) {
            let cl = json::unescape_str(cn, 0);
            if (cl > 0 && cl < 48) {
              i = 0; while (i < cl) { pb[Z_CD_OFF + i] = jout[i]; i += 1; }
              if (cmp_iso_pb(Z_CD_OFF, cl, M_TMP1, now_iso_l) > 0) {
                return 0; // still in cooldown!
              }
            } else {
              return 0; // open with no parseable cooldown -> stay closed out
            }
          } else {
            return 0; // open with null cooldown (manual reauth required)
          }
        }
      }
    }
  }

  // 2. Check rate_policy_json (camelCase & snake_case)
  if (rplen > 2) {
    ensure_jsrc(rplen);
    let i = 0; while (i < rplen) { jsrc[i] = pb[Z_RATE_OFF + i]; i += 1; }
    if (json::parse(rplen) > 0 && json::node_kind(0) == 7) {
      let dcap = 0;
      let dn = find_key(0, K_RP_DCAP.off, K_RP_DCAP.len);
      if (dn < 0) { dn = find_key(0, K_RP_DLIM.off, K_RP_DLIM.len); }
      if (dn >= 0 && json::node_kind(dn) == 4) {
        let v = json::read_i64(dn);
        if (json::last_status() == 0 && v > 0) { dcap = v; }
      }
      if (dcap > 0 && out_cnt >= dcap) { return 0; }

      let cdcap = 0;
      let cdn = find_key(0, K_RP_CDCAP.off, K_RP_CDCAP.len);
      if (cdn < 0) { cdn = find_key(0, K_RP_CDLIM.off, K_RP_CDLIM.len); }
      if (cdn >= 0 && json::node_kind(cdn) == 4) {
        let v = json::read_i64(cdn);
        if (json::last_status() == 0 && v > 0) { cdcap = v; }
      }
      if (is_cold == 1 && cdcap > 0 && cold_cnt >= cdcap) { return 0; }

      if (now_hm_l >= 5) {
        let qsn = find_key(0, K_RP_QHS.off, K_RP_QHS.len);
        if (qsn < 0) { qsn = find_key(0, K_RP_QHS_S.off, K_RP_QHS_S.len); }
        let qen = find_key(0, K_RP_QHE.off, K_RP_QHE.len);
        if (qen < 0) { qen = find_key(0, K_RP_QHE_S.off, K_RP_QHE_S.len); }
        if (qsn >= 0 && qen >= 0 && json::node_kind(qsn) == 5 && json::node_kind(qen) == 5) {
          let qsl = json::unescape_str(qsn, 0);
          if (qsl == 5) {
            i = 0; while (i < 5) { pb[M_TMP1 + 80 + i] = jout[i]; i += 1; }
            let qel = json::unescape_str(qen, 0);
            if (qel == 5) {
              i = 0; while (i < 5) { pb[M_TMP1 + 96 + i] = jout[i]; i += 1; }
              if (in_quiet_hours(M_TMP1 + 64, M_TMP1 + 80, M_TMP1 + 96) == 1) { return 0; }
            }
          }
        }
      }
    }
  }
  return 1;
}

func zalo_is_cold_lead(db, lid, aid) {
  let st = prep_cd_sql(db, S_SQL_Z_ISCOLD.off, S_SQL_Z_ISCOLD.len);
  if (st == 0) { return 1; }
  sql_bind_i64(st, 1, lid);
  sql_bind_i64(st, 2, aid);
  let r = 1;
  if (sql_step(st) == SQLITE_ROW) { r = sql_col_i64(st, 0); }
  sql_fin(st);
  return r;
}

func zalo_record_counter(db, aid, is_ok, is_cold) {
  if (is_ok == 1) {
    let st = prep_cd_sql(db, S_SQL_CNT_OK.off, S_SQL_CNT_OK.len);
    if (st != 0) {
      sql_bind_i64(st, 1, aid);
      sql_bind_i64(st, 2, is_cold);
      sql_step(st);
      sql_fin(st);
    }
  } else {
    let st = prep_cd_sql(db, S_SQL_CNT_FAIL.off, S_SQL_CNT_FAIL.len);
    if (st != 0) {
      sql_bind_i64(st, 1, aid);
      sql_step(st);
      sql_fin(st);
    }
  }
  return 0;
}

// Classify worker reply in rx[0..rlen):
// Returns: 0 = ok, 1 = zalo_122, 2 = auth_401, 3 = flood_wait, 4 = blocked, 5 = auth_expired, 6 = rate_limit, -1 = non-CB error
func classify_zalo_reply_err(rlen) {
  // Copy up to 8192 bytes of rx into Z_TMP_OFF for pattern scanning
  let n = rlen < 8192 ? rlen : 8192;
  let i = 0;
  while (i < n) { pb[Z_TMP_OFF + i] = rx[i]; i += 1; }
  let has_err = pb_find_cd(Z_TMP_OFF, n, E_PAT_ERR.off, E_PAT_ERR.len) >= 0 ? 1 : 0;
  let has_q0 = pb_find_cd(Z_TMP_OFF, n, E_PAT_QUEUED1.off, E_PAT_QUEUED1.len) >= 0 ? 1 : 0;
  if (has_err == 0 && has_q0 == 0) { return 0; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_Z122.off, E_PAT_Z122.len) >= 0 || pb_find_cd(Z_TMP_OFF, n, E_PAT_122.off, E_PAT_122.len) >= 0) { return 1; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_LGOUT.off, E_PAT_LGOUT.len) >= 0 || pb_find_cd(Z_TMP_OFF, n, E_PAT_401.off, E_PAT_401.len) >= 0) { return 2; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_FLOOD1.off, E_PAT_FLOOD1.len) >= 0 || pb_find_cd(Z_TMP_OFF, n, E_PAT_FLOOD2.off, E_PAT_FLOOD2.len) >= 0 || pb_find_cd(Z_TMP_OFF, n, E_PAT_429.off, E_PAT_429.len) >= 0) { return 3; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_BLOCK.off, E_PAT_BLOCK.len) >= 0 || pb_find_cd(Z_TMP_OFF, n, E_PAT_403.off, E_PAT_403.len) >= 0) { return 4; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_AUTHEXP.off, E_PAT_AUTHEXP.len) >= 0) { return 5; }
  if (pb_find_cd(Z_TMP_OFF, n, E_PAT_RATELIM.off, E_PAT_RATELIM.len) >= 0) { return 6; }
  return has_err == 1 ? -1 : 0;
}

// Trip Circuit Breaker on `aid` in DB & emit `outreach-circuit-breaker` realtime event.
func zalo_trip_circuit_breaker(db, aid, kind, failover_aid) {
  let cd_secs = 1800;
  let rc_off = RC_RATELIM.off; let rc_len = RC_RATELIM.len;
  let rv_off = RV_RATELIM.off; let rv_len = RV_RATELIM.len;
  if (kind == 1) { rc_off = RC_Z122.off; rc_len = RC_Z122.len; rv_off = RV_Z122.off; rv_len = RV_Z122.len; cd_secs = 1800; }
  else if (kind == 2) { rc_off = RC_AUTH401.off; rc_len = RC_AUTH401.len; rv_off = RV_AUTH401.off; rv_len = RV_AUTH401.len; cd_secs = 3600; }
  else if (kind == 3) { rc_off = RC_FLOOD.off; rc_len = RC_FLOOD.len; rv_off = RV_FLOOD.off; rv_len = RV_FLOOD.len; cd_secs = 1800; }
  else if (kind == 4) { rc_off = RC_BLOCKED.off; rc_len = RC_BLOCKED.len; rv_off = RV_BLOCKED.off; rv_len = RV_BLOCKED.len; cd_secs = 3600; }
  else if (kind == 5) { rc_off = RC_AUTHEXP.off; rc_len = RC_AUTHEXP.len; rv_off = RV_AUTHEXP.off; rv_len = RV_AUTHEXP.len; cd_secs = 3600; }

  // Read account label & previous consecutive_failures
  let lbl_len = 0;
  let prev_fail = 0;
  let st = prep_cd_sql(db, S_SQL_Z_ACC_CHK.off, S_SQL_Z_ACC_CHK.len);
  if (st != 0) {
    sql_bind_i64(st, 1, aid);
    if (sql_step(st) == SQLITE_ROW) {
      let hlen = read_col_str(st, 3, Z_HEALTH_OFF, 2048);
      lbl_len = read_col_str(st, 4, Z_LABEL_OFF, 256);
      if (hlen > 2) {
        ensure_jsrc(hlen);
        let i = 0; while (i < hlen) { jsrc[i] = pb[Z_HEALTH_OFF + i]; i += 1; }
        if (json::parse(hlen) > 0 && json::node_kind(0) == 7) {
          let fn = find_key(0, K_CONSEC_F.off, K_CONSEC_F.len);
          if (fn >= 0 && json::node_kind(fn) == 4) {
            let v = json::read_i64(fn);
            if (json::last_status() == 0 && v > 0) { prev_fail = v; }
          }
        }
      }
    }
    sql_fin(st);
  }
  let consec = prev_fail + 1;

  // Compute now_iso and cooldown_until via SQLite UTC clock
  let now_l = 0;
  let cd_l = 0;
  let st2 = prep_cd_sql(db, S_SQL_NOW_PLUS.off, S_SQL_NOW_PLUS.len);
  if (st2 != 0) {
    sql_bind_i64(st2, 1, cd_secs);
    if (sql_step(st2) == SQLITE_ROW) {
      now_l = read_col_str(st2, 0, M_TMP1, 48);
      cd_l  = read_col_str(st2, 1, Z_CD_OFF, 48);
    }
    sql_fin(st2);
  }

  // Format health_json & update DB
  let p = Z_HEALTH_OFF;
  p = put_cd(p, J_CB_HLTH_1.off, J_CB_HLTH_1.len);
  p = put_cd(p, rc_off, rc_len);
  p = put_cd(p, J_CB_HLTH_2.off, J_CB_HLTH_2.len);
  p = put_cd(p, rv_off, rv_len);
  p = put_cd(p, J_CB_HLTH_3.off, J_CB_HLTH_3.len);
  p = put_pb(p, Z_CD_OFF, cd_l);
  p = put_cd(p, J_CB_HLTH_4.off, J_CB_HLTH_4.len);
  p = put_pb(p, M_TMP1, now_l);
  p = put_cd(p, J_CB_HLTH_5.off, J_CB_HLTH_5.len);
  p = put_i64(p, consec);
  p = put_cd(p, J_CB_HLTH_6.off, J_CB_HLTH_6.len);
  let hl = p - Z_HEALTH_OFF;
  pb[Z_HEALTH_OFF + hl] = 0;

  let st3 = prep_cd_sql(db, S_SQL_UPD_HLTH.off, S_SQL_UPD_HLTH.len);
  if (st3 != 0) {
    sql_bind_txt(st3, 1, @pb(Z_HEALTH_OFF, hl + 1), hl, -1);
    sql_bind_i64(st3, 2, aid);
    sql_step(st3);
    sql_fin(st3);
  }

  // Emit realtime event `outreach-circuit-breaker`
  let paused = failover_aid <= 0 ? 1 : 0;
  let ep = PB_EV_SCR;
  ep = put_cd(ep, J_EV_CB_1.off, J_EV_CB_1.len);
  ep = put_i64(ep, aid);
  ep = put_cd(ep, J_EV_CB_2.off, J_EV_CB_2.len);
  ep = put_json_esc_pb(ep, Z_LABEL_OFF, lbl_len);
  ep = put_cd(ep, J_EV_CB_3.off, J_EV_CB_3.len);
  ep = put_cd(ep, rc_off, rc_len);
  ep = put_cd(ep, J_EV_CB_4.off, J_EV_CB_4.len);
  ep = put_cd(ep, rv_off, rv_len);
  ep = put_cd(ep, J_EV_CB_5.off, J_EV_CB_5.len);
  ep = put_pb(ep, Z_CD_OFF, cd_l);
  ep = put_cd(ep, J_EV_CB_6.off, J_EV_CB_6.len);
  if (failover_aid > 0) { ep = put_i64(ep, failover_aid); }
  else { ep = put_cd(ep, J_NULL.off, J_NULL.len); }
  ep = put_cd(ep, J_EV_CB_7.off, J_EV_CB_7.len);
  ep = put_cd(ep, paused == 1 ? J_TRUE.off : J_FALSE.off, paused == 1 ? J_TRUE.len : J_FALSE.len);
  ep = put_cd(ep, J_EV_CB_8.off, J_EV_CB_8.len);
  ep = put_cd(ep, rv_off, rv_len);
  ep = put_cd(ep, J_EV_CB_9.off, J_EV_CB_9.len);
  push_event_pb(PB_EV_SCR, ep - PB_EV_SCR);
  return 0;
}

func zalo_find_healthy_cand(db, lid, start_idx, allow_sticky) {
  let nc = pm[PM_Z_NCANDS];
  if (allow_sticky == 1 && lid > 0) {
    let st = prep_cd_sql(db, S_SQL_Z_STICKY.off, S_SQL_Z_STICKY.len);
    let said = 0;
    if (st != 0) {
      sql_bind_i64(st, 1, lid);
      if (sql_step(st) == SQLITE_ROW) { said = sql_col_i64(st, 0); }
      sql_fin(st);
    }
    if (said > 0) {
      let j = 0;
      while (j < nc) {
        if (pm[PM_Z_CAND_IDS + j] == said && pm[PM_Z_CAND_BAD + j] == 0) {
          let cold = zalo_is_cold_lead(db, lid, said);
          if (zalo_account_is_healthy(db, said, cold) == 1) {
            return j;
          }
        }
        j += 1;
      }
    }
  }
  let k = 0;
  while (k < nc) {
    let idx = (start_idx + k) % nc;
    if (pm[PM_Z_CAND_BAD + idx] == 0) {
      let aid = pm[PM_Z_CAND_IDS + idx];
      let cold = zalo_is_cold_lead(db, lid, aid);
      if (zalo_account_is_healthy(db, aid, cold) == 1) {
        return idx;
      }
    }
    k += 1;
  }
  return -1;
}

// Intercept & orchestrate `campaigns.startZaloOutreach` across multiple Zalo accounts in daemon_pool.
// Input: tx[0..op_len], tx[256..256+args_len]. Output: rx[0..rlen), returns rlen (>0) or <0.
func op_zalo_outreach_orchestrate(op_len, args_len) {
  if (args_len <= 0 || args_len > 260000) { return route_to_pool(2, 0, op_len, args_len); }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
    return route_to_pool(2, 0, op_len, args_len);
  }

  // Parse templateId
  let tpl_id = 0;
  let tn = find_key(0, K_TPL_ID.off, K_TPL_ID.len);
  if (tn < 0) { tn = find_key(0, K_TPL_ID_S.off, K_TPL_ID_S.len); }
  if (tn >= 0 && json::node_kind(tn) == 4) {
    let v = json::read_i64(tn);
    if (json::last_status() == 0 && v > 0) { tpl_id = v; }
  }

  // Parse strategy
  let strat = 0; // 0=round_robin, 1=sticky
  let sn = find_key(0, K_STRATEGY.off, K_STRATEGY.len);
  if (sn >= 0 && json::node_kind(sn) == 5) {
    let sl = json::unescape_str(sn, 0);
    if (jout_eq_cd(sl, S_STICKY.off, S_STICKY.len) == 1) { strat = 1; }
  }

  // Parse pacing (optional, capped safely)
  let delay_s = 0;
  let dln = find_key(0, K_INTER_DEL.off, K_INTER_DEL.len);
  if (dln < 0) { dln = find_key(0, K_INTER_DEL_S.off, K_INTER_DEL_S.len); }
  if (dln >= 0 && json::node_kind(dln) == 4) {
    let v = json::read_i64(dln);
    if (json::last_status() == 0 && v > 0 && v <= 300) { delay_s = v; }
  }
  let burst_max = 0;
  let bmn = find_key(0, K_BURST_MAX.off, K_BURST_MAX.len);
  if (bmn < 0) { bmn = find_key(0, K_BURST_MAX_S.off, K_BURST_MAX_S.len); }
  if (bmn >= 0 && json::node_kind(bmn) == 4) {
    let v = json::read_i64(bmn);
    if (json::last_status() == 0 && v > 0) { burst_max = v; }
  }
  let burst_del = 0;
  let bdn = find_key(0, K_BURST_DEL.off, K_BURST_DEL.len);
  if (bdn < 0) { bdn = find_key(0, K_BURST_DEL_S.off, K_BURST_DEL_S.len); }
  if (bdn >= 0 && json::node_kind(bdn) == 4) {
    let v = json::read_i64(bdn);
    if (json::last_status() == 0 && v > 0 && v <= 600) { burst_del = v; }
  }

  // Parse leadIds
  let ldn = find_key(0, K_LEAD_IDS.off, K_LEAD_IDS.len);
  if (ldn < 0) { ldn = find_key(0, K_LEAD_IDS_S.off, K_LEAD_IDS_S.len); }
  if (tpl_id <= 0 || ldn < 0 || json::node_kind(ldn) != 6) {
    return route_to_pool(2, 0, op_len, args_len);
  }
  let nleads = json::node_size(ldn);
  if (nleads <= 0) { return route_to_pool(2, 0, op_len, args_len); }
  if (nleads > 256) { nleads = 256; }
  i = 0;
  while (i < nleads) {
    let el = json::arr_get(ldn, i);
    let lid = (el >= 0 && json::node_kind(el) == 4) ? json::read_i64(el) : 0;
    st64le(Z_LEADS_OFF + i * 8, lid);
    i += 1;
  }

  // Parse accountIds / account_ids OR imeis
  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return route_to_pool(2, 0, op_len, args_len); }
  exec_cd_sql(db, S_PRAGMA_WAL.off, S_PRAGMA_WAL.len);

  let nc = 0;
  let an = find_key(0, K_ACC_IDS.off, K_ACC_IDS.len);
  if (an < 0) { an = find_key(0, K_ACC_IDS_S.off, K_ACC_IDS_S.len); }
  if (an >= 0 && json::node_kind(an) == 6) {
    let sz = json::node_size(an);
    if (sz > 32) { sz = 32; }
    i = 0;
    while (i < sz) {
      let el = json::arr_get(an, i);
      if (el >= 0 && json::node_kind(el) == 4) {
        let aid = json::read_i64(el);
        if (json::last_status() == 0 && aid > 0) {
          pm[PM_Z_CAND_IDS + nc] = aid;
          pm[PM_Z_CAND_BAD + nc] = 0;
          // Resolve IMEI for this aid (zalo_sessions first if table exists, fallback to channel_accounts.provider_account_key)
          let st = prep_cd_sql(db, S_SQL_AID_IMEI.off, S_SQL_AID_IMEI.len);
          let il = 0;
          if (st != 0) {
            sql_bind_i64(st, 1, aid);
            if (sql_step(st) == SQLITE_ROW) {
              il = read_col_str(st, 0, Z_IMEIS_OFF + nc * 128, 120);
            }
            sql_fin(st);
          }
          if (il <= 0) {
            let st2 = prep_cd_sql(db, S_SQL_AID_IMEI2.off, S_SQL_AID_IMEI2.len);
            if (st2 != 0) {
              sql_bind_i64(st2, 1, aid);
              if (sql_step(st2) == SQLITE_ROW) {
                il = read_col_str(st2, 0, Z_IMEIS_OFF + nc * 128, 120);
              }
              sql_fin(st2);
            }
          }
          st64le(Z_IMEIL_OFF + nc * 8, il > 0 ? il : 0);
          nc += 1;
        }
      }
      i += 1;
    }
  } else {
    let imn = find_key(0, K_IMEIS.off, K_IMEIS.len);
    if (imn >= 0 && json::node_kind(imn) == 6) {
      let sz = json::node_size(imn);
      if (sz > 32) { sz = 32; }
      i = 0;
      while (i < sz) {
        let el = json::arr_get(imn, i);
        if (el >= 0 && json::node_kind(el) == 5) {
          let il = json::unescape_str(el, 0);
          if (il > 0 && il <= 120) {
            let k = 0;
            while (k < il) { pb[Z_IMEIS_OFF + nc * 128 + k] = jout[k]; k += 1; }
            pb[Z_IMEIS_OFF + nc * 128 + il] = 0;
            st64le(Z_IMEIL_OFF + nc * 8, il);
            let st = prep_cd_sql(db, S_SQL_IMEI_AID.off, S_SQL_IMEI_AID.len);
            let aid = 0;
            if (st != 0) {
              sql_bind_txt(st, 1, @pb(Z_IMEIS_OFF + nc * 128, il + 1), il, -1);
              if (sql_step(st) == SQLITE_ROW) { aid = sql_col_i64(st, 0); }
              sql_fin(st);
            }
            if (aid <= 0) {
              let st2 = prep_cd_sql(db, S_SQL_IMEI_AID2.off, S_SQL_IMEI_AID2.len);
              if (st2 != 0) {
                sql_bind_txt(st2, 1, @pb(Z_IMEIS_OFF + nc * 128, il + 1), il, -1);
                if (sql_step(st2) == SQLITE_ROW) { aid = sql_col_i64(st2, 0); }
                sql_fin(st2);
              }
            }
            if (aid > 0) {
              pm[PM_Z_CAND_IDS + nc] = aid;
              pm[PM_Z_CAND_BAD + nc] = 0;
              nc += 1;
            }
          }
        }
        i += 1;
      }
    }
  }

  // Fallback: if 0 candidate accounts resolved from args, pass through to legacy worker
  if (nc == 0) {
    sql_close(db);
    return route_to_pool(2, 0, op_len, args_len);
  }

  pm[PM_Z_NCANDS] = nc;
  pm[PM_Z_NLEADS] = nleads;
  pm[PM_Z_TPL_ID] = tpl_id;
  pm[PM_Z_STRAT]  = strat;
  pm[PM_Z_DELAY_S] = delay_s;
  pm[PM_Z_BURST_MAX] = burst_max;
  pm[PM_Z_BURST_DEL] = burst_del;

  let queued = 0;
  let skipped = 0;
  let paused = 0;
  let rr = 0;
  let asg_p = Z_ASSIGN_OFF;
  let asg_cnt = 0;

  let li = 0;
  while (li < nleads) {
    let lid = ld64le(Z_LEADS_OFF + li * 8);
    let sent_lead = 0;
    let attempts = 0;

    while (sent_lead == 0 && attempts < nc) {
      let cidx = zalo_find_healthy_cand(db, lid, rr, strat == 1 ? 1 : 0);
      if (cidx < 0) {
        paused = 1;
        // Emit campaignPaused circuit breaker event
        let ep = PB_EV_SCR;
        ep = put_cd(ep, J_EV_CB_1.off, J_EV_CB_1.len);
        ep = put_i64(ep, pm[PM_Z_CAND_IDS + 0]);
        ep = put_cd(ep, J_EV_CB_2.off, J_EV_CB_2.len);
        ep = put_cd(ep, J_EV_CB_3.off, J_EV_CB_3.len);
        ep = put_cd(ep, RC_DAILY.off, RC_DAILY.len);
        ep = put_cd(ep, J_EV_CB_4.off, J_EV_CB_4.len);
        ep = put_cd(ep, RV_ALL_PAUSED.off, RV_ALL_PAUSED.len);
        ep = put_cd(ep, J_EV_CB_5.off, J_EV_CB_5.len);
        ep = put_cd(ep, J_EV_CB_6.off, J_EV_CB_6.len);
        ep = put_cd(ep, J_NULL.off, J_NULL.len);
        ep = put_cd(ep, J_EV_CB_7.off, J_EV_CB_7.len);
        ep = put_cd(ep, J_TRUE.off, J_TRUE.len);
        ep = put_cd(ep, J_EV_CB_8.off, J_EV_CB_8.len);
        ep = put_cd(ep, RV_ALL_PAUSED.off, RV_ALL_PAUSED.len);
        ep = put_cd(ep, J_EV_CB_9.off, J_EV_CB_9.len);
        push_event_pb(PB_EV_SCR, ep - PB_EV_SCR);
        break;
      }

      let aid = pm[PM_Z_CAND_IDS + cidx];
      let ilen = ld64le(Z_IMEIL_OFF + cidx * 8);
      let is_cold = zalo_is_cold_lead(db, lid, aid);

      // Build single-lead sub-request args in tx[256..]
      let sub_op_len = OP_ZL_OUTR.len;
      let k = 0;
      while (k < sub_op_len) { tx[k] = cd[OP_ZL_OUTR.off + k]; k += 1; }
      let ap = Z_TMP_OFF;
      ap = put_cd(ap, J_Z_SUB_1.off, J_Z_SUB_1.len);
      ap = put_json_esc_pb(ap, Z_IMEIS_OFF + cidx * 128, ilen);
      ap = put_cd(ap, J_Z_SUB_2.off, J_Z_SUB_2.len);
      ap = put_i64(ap, tpl_id);
      ap = put_cd(ap, J_Z_SUB_3.off, J_Z_SUB_3.len);
      ap = put_i64(ap, lid);
      ap = put_cd(ap, J_Z_SUB_4.off, J_Z_SUB_4.len);
      ap = put_i64(ap, aid);
      ap = put_cd(ap, J_Z_SUB_5.off, J_Z_SUB_5.len);
      let sub_alen = ap - Z_TMP_OFF;
      k = 0;
      while (k < sub_alen) { tx[256 + k] = pb[Z_TMP_OFF + k]; k += 1; }

      let rlen = route_to_pool(2, aid, sub_op_len, sub_alen);
      let err_cls = rlen > 0 ? classify_zalo_reply_err(rlen) : -1;

      if (err_cls == 0) {
        zalo_record_counter(db, aid, 1, is_cold);
        queued += 1;
        sent_lead = 1;
        rr = (cidx + 1) % nc;
        if (asg_p + 64 < Z_ASSIGN_OFF + 65000) {
          if (asg_cnt > 0) { pb[asg_p] = 44; asg_p += 1; }
          asg_p = put_cd(asg_p, J_Z_ASG_1.off, J_Z_ASG_1.len);
          asg_p = put_i64(asg_p, lid);
          asg_p = put_cd(asg_p, J_Z_ASG_2.off, J_Z_ASG_2.len);
          asg_p = put_i64(asg_p, aid);
          pb[asg_p] = 125; asg_p += 1;
          asg_cnt += 1;
        }
      } else {
        zalo_record_counter(db, aid, 0, is_cold);
        if (err_cls >= 1 && err_cls <= 6) {
          pm[PM_Z_CAND_BAD + cidx] = 1;
          let fo_idx = zalo_find_healthy_cand(db, lid, (cidx + 1) % nc, 0);
          let fo_aid = fo_idx >= 0 ? pm[PM_Z_CAND_IDS + fo_idx] : 0;
          zalo_trip_circuit_breaker(db, aid, err_cls, fo_aid);
          rr = (cidx + 1) % nc;
          attempts += 1;
          if (fo_aid <= 0) {
            paused = 1;
            break;
          }
          // Loop immediately retries this exact lead on failover healthy account!
        } else {
          // Non-CB lead-specific failure (e.g. phone not on Zalo): skip this lead, don't trip account
          st64le(Z_SKIP_OFF + skipped * 8, lid);
          skipped += 1;
          rr = (cidx + 1) % nc;
          break;
        }
      }
    }

    if (paused == 1) {
      // Remaining unsent leads (including current if unsent) recorded in skippedLeadIds without spamming workers
      while (li < nleads) {
        if (sent_lead == 0) {
          st64le(Z_SKIP_OFF + skipped * 8, ld64le(Z_LEADS_OFF + li * 8));
          skipped += 1;
        }
        sent_lead = 0;
        li += 1;
      }
      break;
    }

    li += 1;
    if (li < nleads && sent_lead == 1) {
      let did_burst = 0;
      if (burst_max > 0 && burst_del > 0) {
        if ((queued % burst_max) == 0) {
          sleep_ms(burst_del * 1000);
          did_burst = 1;
        }
      }
      if (did_burst == 0 && delay_s > 0) {
        sleep_ms(delay_s * 1000);
      }
    }
  }

  sql_close(db);

  // Build response into PB_RESP then copy to rx[0..rlen)
  let p = PB_RESP;
  p = put_cd(p, J_Z_RES_1.off, J_Z_RES_1.len);
  p = put_i64(p, queued);
  p = put_cd(p, J_Z_RES_2.off, J_Z_RES_2.len);
  p = put_i64(p, skipped);
  p = put_cd(p, J_Z_RES_3.off, J_Z_RES_3.len);
  i = 0;
  while (i < skipped) {
    if (i > 0) { pb[p] = 44; p += 1; }
    p = put_i64(p, ld64le(Z_SKIP_OFF + i * 8));
    i += 1;
  }
  p = put_cd(p, J_Z_RES_4.off, J_Z_RES_4.len);
  p = put_cd(p, strat == 1 ? S_STICKY.off : S_RR.off, strat == 1 ? S_STICKY.len : S_RR.len);
  p = put_cd(p, J_Z_RES_5.off, J_Z_RES_5.len);
  p = put_cd(p, paused == 1 ? J_TRUE.off : J_FALSE.off, paused == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_Z_RES_6.off, J_Z_RES_6.len);
  if (paused == 1) {
    pb[p] = 34; p += 1;
    p = put_cd(p, RV_ALL_PAUSED.off, RV_ALL_PAUSED.len);
    pb[p] = 34; p += 1;
  } else {
    p = put_cd(p, J_NULL.off, J_NULL.len);
  }
  p = put_cd(p, J_Z_RES_7.off, J_Z_RES_7.len);
  p = put_pb(p, Z_ASSIGN_OFF, asg_p - Z_ASSIGN_OFF);
  p = put_cd(p, J_Z_RES_8.off, J_Z_RES_8.len);

  let out_len = p - PB_RESP;
  i = 0;
  while (i < out_len) { rx[i] = pb[PB_RESP + i]; i += 1; }
  return out_len;
}
