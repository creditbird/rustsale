// RS #403: rustsale.db side of the WhatsApp profile-picture fetcher (textually included at the end of wa_db_bridge).
// Candidates = channel_identities (whatsapp, namespace 'phone', digits only) and group channel_conversations whose avatar_url is
// empty. Identities carry their cooldown in the DB (profile_synced_at 24 h TTL + next_profile_retry_at); groups use the worker's
// in-memory ring. Every value is bound; no JID / URL byte is ever interpolated into SQL text.

data Q_AV_PICK str "SELECT jid FROM (SELECT ci.external_id || '@s.whatsapp.net' AS jid FROM channel_identities ci WHERE ci.channel = 'whatsapp' AND ci.channel_account_id = ?1 AND ci.identity_namespace = 'phone' AND (ci.avatar_url IS NULL OR TRIM(ci.avatar_url) = '') AND ci.external_id NOT GLOB '*[^0-9]*' AND LENGTH(ci.external_id) BETWEEN 5 AND 18 AND (ci.profile_synced_at IS NULL OR ci.profile_synced_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')) AND (ci.next_profile_retry_at IS NULL OR ci.next_profile_retry_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) UNION SELECT cc.external_thread_id AS jid FROM channel_conversations cc WHERE cc.channel_account_id = ?1 AND cc.kind = 'group' AND cc.external_thread_id LIKE '%@g.us' AND (cc.avatar_url IS NULL OR TRIM(cc.avatar_url) = '')) WHERE jid > COALESCE(?2, '') AND LENGTH(jid) <= 100 ORDER BY jid LIMIT 1;";
data Q_AV_GRP str "UPDATE channel_conversations SET avatar_url = NULLIF(TRIM(?3), ''), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND external_thread_id = ?2 AND kind = 'group' AND (avatar_url IS NULL OR TRIM(avatar_url) = '') AND NULLIF(TRIM(?3), '') IS NOT NULL;";
data Q_AV_DIR str "UPDATE channel_conversations SET avatar_url = NULLIF(TRIM(?3), ''), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND external_thread_id = ?2 AND kind = 'direct' AND (avatar_url IS NULL OR TRIM(avatar_url) = '') AND NULLIF(TRIM(?3), '') IS NOT NULL;";
data Q_AV_IDN str "UPDATE channel_identities SET avatar_url = NULLIF(TRIM(?3), ''), profile_synced_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), profile_sync_error = NULL, profile_sync_attempts = 0, next_profile_retry_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel = 'whatsapp' AND channel_account_id = ?1 AND identity_namespace = 'phone' AND external_id = substr(?2, 1, instr(?2, '@') - 1) AND (avatar_url IS NULL OR TRIM(avatar_url) = '') AND NULLIF(TRIM(?3), '') IS NOT NULL;";
// hidden / no picture (401, 403, 404, 406, empty or rejected url): synced now, retry in 1 day
data Q_AV_HID str "UPDATE channel_identities SET profile_synced_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), profile_sync_error = 'wa_profile_pic_unavailable', profile_sync_attempts = profile_sync_attempts + 1, next_profile_retry_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 day'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel = 'whatsapp' AND channel_account_id = ?1 AND identity_namespace = 'phone' AND external_id = substr(?2, 1, instr(?2, '@') - 1) AND (avatar_url IS NULL OR TRIM(avatar_url) = '');";
// transient (timeout, 429, 5xx, other errors): retry in 1 hour, profile_synced_at untouched
data Q_AV_TMP str "UPDATE channel_identities SET profile_sync_error = 'wa_profile_pic_error', profile_sync_attempts = profile_sync_attempts + 1, next_profile_retry_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel = 'whatsapp' AND channel_account_id = ?1 AND identity_namespace = 'phone' AND external_id = substr(?2, 1, instr(?2, '@') - 1) AND (avatar_url IS NULL OR TRIM(avatar_url) = '');";
data S_AV_GUS str "@g.us";
// RS #437: rows really changed by the last UPDATE + the conversation id behind a jid (for the profile invalidation event)
data Q_AV_CHG str "SELECT changes();";
data Q_AV_CID str "SELECT id FROM channel_conversations WHERE channel_account_id = ?1 AND external_thread_id = ?2;";

func av_is_group(o, n) {
  if (n < 5) { return 0; }
  let i = 0;
  while (i < 5) { if (mem[o + n - 5 + i] != cd[S_AV_GUS.off + i]) { return 0; } i += 1; }
  return 1;
}

// Runs the prepared UPDATE of `slot` with ?1 account, ?2 jid, ?3 url (only when url_sp != 0). 0 ok / WADB_ERR_SQL.
func av_run(slot, acc, jid_sp, url_sp) {
  let r = sqlitx::bind_int64(slot, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = bind_span(slot, 2, sp_off(jid_sp), sp_len(jid_sp)); }
  if (r >= 0 && url_sp != 0) { r = bind_span(slot, 3, sp_off(url_sp), sp_len(url_sp)); }
  if (r >= 0) { r = sqlitx::step(slot) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(slot);
  return r;
}

// Next candidate jid strictly after the cursor (lexical order). Writes the jid bytes at out. Returns its length, 0 when the pass is over, <0 on error.
export func db_av_pick(acc, cur_sp, out) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_AV_PICK.off, Q_AV_PICK.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(1, 2, sp_off(cur_sp), sp_len(cur_sp)); }
  if (r < 0) { sqlitx::finalize(1); return r; }
  let n = 0;
  let sr = sqlitx::step(1);
  if (sr == SQLITE_ROW) {
    let fl = sqlitx::column_text(1, 0);
    if (fl > 0 && fl <= 100) { cpy_sqlb(out, fl); n = fl; }
    else { if (fl > 0) { sqlb_wipe(fl); } r = WADB_ERR_SQL; }
  } else if (sr != SQLITE_DONE) { r = WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return n;
}

// RS #437: rows changed by the statement that just ran (0 when the avatar was already set / nothing matched)
func av_changes() {
  if (prep_cd(Q_AV_CHG.off, Q_AV_CHG.len, 2) < 0) { return 0; }
  let n = 0;
  if (sqlitx::step(2) == SQLITE_ROW) { n = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  return n;
}

// RS #437: id of the conversation (direct or group) of a jid, 0 when it does not exist yet
func av_cid(acc, jid_sp) {
  if (prep_cd(Q_AV_CID.off, Q_AV_CID.len, 2) < 0) { return 0; }
  let cid = 0;
  let r = sqlitx::bind_int64(2, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = bind_span(2, 2, sp_off(jid_sp), sp_len(jid_sp)); }
  if (r >= 0 && sqlitx::step(2) == SQLITE_ROW) { cid = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  return cid;
}

// Stores a validated https url: group -> channel_conversations.avatar_url; contact -> channel_identities (+ its direct conversation). 0 / <0.
// RS #437: when an avatar was really written (rows changed) ONE conversation-invalidated(reason "profile") is emitted after COMMIT, so the UI
// refreshes the new picture; no event on no-change / error.
export func db_av_store(acc, jid_sp, url_sp) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = 0;
  let ch = 0;
  if (av_is_group(sp_off(jid_sp), sp_len(jid_sp))) {
    r = prep_cd(Q_AV_GRP.off, Q_AV_GRP.len, 1);
    if (r >= 0) { r = av_run(1, acc, jid_sp, url_sp); }
    if (r >= 0) { ch += av_changes(); }
  } else {
    r = prep_cd(Q_AV_IDN.off, Q_AV_IDN.len, 1);
    if (r >= 0) { r = av_run(1, acc, jid_sp, url_sp); }
    if (r >= 0) { ch += av_changes(); }
    if (r >= 0) { r = prep_cd(Q_AV_DIR.off, Q_AV_DIR.len, 1); }
    if (r >= 0) { r = av_run(1, acc, jid_sp, url_sp); }
    if (r >= 0) { ch += av_changes(); }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  let cr = exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  if (cr >= 0 && ch > 0) { ing_emit_inv(av_cid(acc, jid_sp), XI_R_PROF.off, XI_R_PROF.len); }
  return cr;
}

// Cooldown mark of a contact whose picture could not be fetched (kind 1 hidden / 2 transient). Groups are tracked in memory only.
export func db_av_mark(acc, jid_sp, kind) {
  if (av_is_group(sp_off(jid_sp), sp_len(jid_sp))) { return 0; }
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = 0;
  if (kind == 1) { r = prep_cd(Q_AV_HID.off, Q_AV_HID.len, 1); }
  else { r = prep_cd(Q_AV_TMP.off, Q_AV_TMP.len, 1); }
  if (r >= 0) { r = av_run(1, acc, jid_sp, 0); }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  return exec_cd(Q_COMMIT.off, Q_COMMIT.len);
}
