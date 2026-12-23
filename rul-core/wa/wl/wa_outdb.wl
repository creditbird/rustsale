// RS #385 M4a step 5: outbound message_outbox_jobs persistence (textually included at the end of wa_db_bridge).
// Parity: crates/rustsale-core/src/conversation/repository.rs (claim_next_outbox_job, complete_outbox_job, schedule_outbox_retry,
// fail_outbox_job, mark_running_jobs_delivery_unknown, recalculate_send_batch_status).
// The claimed job lives at OB_REC (u64 slots, strings are spans into the OB_STR arena, 0 = NULL / absent). Every value is bound.

data QO_PEEK str "SELECT oj.id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.channel_account_id = ?1 AND (ca.connection_status IS NULL OR ca.connection_status IN ('connected', 'synced')) AND (oj.status = 'pending' OR (oj.status = 'retry_wait' AND (oj.next_attempt_at IS NULL OR oj.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) LIMIT 1;";
data QO_CLAIM str "SELECT oj.id, oj.message_id, m.conversation_id, cc.external_thread_id, cc.kind, m.content_type, m.text_content, m.content_json, m.provider_client_message_id, m.send_batch_id, oj.attempt_count FROM message_outbox_jobs oj JOIN messages m ON m.id = oj.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.channel_account_id = ?1 AND (ca.connection_status IS NULL OR ca.connection_status IN ('connected', 'synced')) AND (oj.status = 'pending' OR (oj.status = 'retry_wait' AND (oj.next_attempt_at IS NULL OR oj.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) ORDER BY COALESCE((SELECT b.created_at FROM message_send_batches b WHERE b.id = m.send_batch_id), m.ingested_at), COALESCE((SELECT b.rowid FROM message_send_batches b WHERE b.id = m.send_batch_id), 0), COALESCE(m.batch_index, 0), oj.created_at, m.id LIMIT 1;";
data QO_UJOB str "UPDATE message_outbox_jobs SET status = 'running', attempt_count = attempt_count + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_UMSG str "UPDATE messages SET status = 'sending' WHERE id = ?1;";
data QO_UBATCH str "UPDATE message_send_batches SET status = 'sending', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status = 'queued';";
data QO_ATT str "SELECT attachment_type, mime_type, file_name, size_bytes, local_path FROM message_attachments WHERE message_id = ?1 ORDER BY id LIMIT 1;";
data QO_ATTEMPT str "SELECT attempt_count FROM message_outbox_jobs WHERE id = ?1;";

data QO_META str "UPDATE message_attachments SET remote_url = COALESCE(remote_url, ?2), metadata_json = json_patch(COALESCE(NULLIF(metadata_json, ''), '{}'), ?3) WHERE message_id = ?1;";
data QO_CJOB str "UPDATE message_outbox_jobs SET status = 'completed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_CMSG str "UPDATE messages SET status = CASE WHEN status IN ('delivered', 'read') THEN status ELSE 'sent' END, provider_message_id = ?2, provider_client_message_id = COALESCE(NULLIF(?3, ''), provider_client_message_id), sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_CCONV str "UPDATE channel_conversations SET last_message_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_RJOB str "UPDATE message_outbox_jobs SET status = 'retry_wait', next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ?2 || ' seconds'), last_error = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_RMSG str "UPDATE messages SET status = 'queued', error_code = 'provider_failure', error_message = ?2 WHERE id = ?1;";
data QO_FJOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = ?2, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_FMSG str "UPDATE messages SET status = 'failed', error_code = ?2, error_message = ?3 WHERE id = ?1;";
data QO_BAT1 str "UPDATE message_send_batches SET status = (SELECT CASE WHEN t.total > 0 AND t.sent = t.total THEN 'sent' WHEN t.total > 0 AND t.failed = t.total THEN 'failed' WHEN t.sent > 0 AND t.sent + t.failed = t.total THEN 'partial' WHEN t.active > 0 AND t.sent > 0 THEN 'sending' ELSE 'queued' END FROM (SELECT COUNT(*) AS total, SUM(status IN ('sent', 'delivered', 'read')) AS sent, SUM(status = 'failed') AS failed, SUM(status IN ('queued', 'sending')) AS active FROM messages WHERE send_batch_id = ?1) t), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_BAT2 str "UPDATE message_send_batches SET completed_at = CASE WHEN status IN ('sent', 'failed', 'partial') THEN COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ELSE NULL END WHERE id = ?1;";
data QO_CAMP_OK str "UPDATE whatsapp_campaign_recipients SET status = 'sent', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE message_id = ?1 AND status IN ('running', 'pending', 'queued');";
data QO_CAMP_FAIL str "UPDATE whatsapp_campaign_recipients SET status = ?2, last_error = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE message_id = ?1 AND status IN ('running', 'pending', 'queued');";
data QO_CAMP_CNT str "UPDATE whatsapp_outreach_campaigns SET sent_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status IN ('sent', 'delivered', 'read')), delivered_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status IN ('delivered', 'read')), read_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status = 'read'), failed_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status IN ('failed', 'blocked', 'delivery_unknown')), skipped_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status = 'skipped'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = (SELECT campaign_id FROM whatsapp_campaign_recipients WHERE message_id = ?1 LIMIT 1);";
data QO_CAMP_DONE str "UPDATE whatsapp_outreach_campaigns SET status = 'completed', completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = (SELECT campaign_id FROM whatsapp_campaign_recipients WHERE message_id = ?1 LIMIT 1) AND status IN ('running', 'queued') AND total_recipients > 0 AND NOT EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r WHERE r.campaign_id = whatsapp_outreach_campaigns.id AND r.status IN ('pending', 'running'));";
data S_BLOCKED str "blocked";
data S_FAILED str "failed";
data QO_AUTH_CA str "UPDATE channel_accounts SET connection_status = 'invalid', last_error = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND channel = 'whatsapp';";
data QO_AUTH_WS str "UPDATE whatsapp_sessions SET is_valid = 0, last_error = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1;";
data QO_SUPP str "INSERT OR IGNORE INTO contact_suppression_list (channel, phone_or_email, reason, source, created_at) VALUES ('whatsapp', ?1, 'invalid_number', 'dispatch_error', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));";
data QO_DUK_MSG str "UPDATE messages SET status = 'failed', error_code = 'delivery_unknown', error_message = 'Delivery state unknown after application restart; manual retry required.' WHERE id IN (SELECT oj.message_id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.status = 'running' AND ca.channel = 'whatsapp');";
data QO_DUK_JOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'Delivery state unknown after application restart; manual retry required.', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND channel_account_id IN (SELECT id FROM channel_accounts WHERE channel = 'whatsapp');";
data QO_DUK_MSG_ACC str "UPDATE messages SET status = 'failed', error_code = 'delivery_unknown', error_message = 'Delivery state unknown after application restart; manual retry required.' WHERE id IN (SELECT message_id FROM message_outbox_jobs WHERE status = 'running' AND channel_account_id = ?1);";
data QO_DUK_JOB_ACC str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'Delivery state unknown after application restart; manual retry required.', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND channel_account_id = ?1;";
data QO_CNT_OK str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 1, CASE WHEN (SELECT COUNT(*) FROM messages m2 WHERE m2.conversation_id = ?2 AND m2.direction = 'inbound') = 0 THEN 1 ELSE 0 END, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET outbound_count = outbound_count + 1, cold_outbound_count = cold_outbound_count + excluded.cold_outbound_count, last_sent_at = excluded.last_sent_at;";
data QO_CNT_FAIL str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 0, 0, 1, NULL) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET failed_count = failed_count + 1;";
data QO_CB_UPD str "UPDATE channel_accounts SET health_json = json_object('circuit_state','open','reason_code',?2,'reason_vi',?3,'cooldown_until',strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?4 || ' seconds'),'tripped_at',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'consecutive_failures',COALESCE(CAST(json_extract(COALESCE(NULLIF(health_json,''),'{}'),'$.consecutive_failures') AS INTEGER),0)+1), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data QO_CB_REQ_JOBS str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'circuit_breaker_failover', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel_account_id = ?1 AND status IN ('pending','running','retry_wait') AND message_id IN (SELECT message_id FROM whatsapp_campaign_recipients WHERE assigned_channel_account_id = ?1 AND status = 'running' AND message_id IS NOT NULL);";
data QO_CB_REQUEUE str "UPDATE whatsapp_campaign_recipients SET status = 'pending', assigned_channel_account_id = NULL, message_id = NULL, outbox_job_id = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE assigned_channel_account_id = ?1 AND status = 'running';";
data S_CB_RC_401 str "auth_401";
data S_CB_RV_401 str "Tài khoản WhatsApp bị đăng xuất hoặc lỗi xác thực (401) — kích hoạt Circuit Breaker";
data S_CB_RC_429 str "flood_wait";
data S_CB_RV_429 str "WhatsApp giới hạn tốc độ gửi tin (429/FloodWait) — tự động hạ nhiệt";
data S_CB_RC_403 str "blocked";
data S_CB_RV_403 str "Tài khoản WhatsApp bị chặn gửi tin (403) — kích hoạt Circuit Breaker";
data S_CB_RC_RL str "rate_limit";
data S_CB_RV_RL str "WhatsApp chạm giới hạn tần suất gửi tin — tự động tạm ngưng";

data XO_R_ACCT str "account_status";
data S_E_AUTH str "provider_auth";
data S_E_PROV str "provider_failure";
data S_E_DUK str "delivery_unknown";
data S_DUKS str "delivery_unknown";

func ob_alloc(n) {
  let p = ld64le(OB_SP);
  if (n < 0 || p + n > OB_STR_END) { return 0; }
  st64le(OB_SP, p + n);
  return p;
}

// column text of `slot` -> arena span (0 when NULL / empty / no room)
func ob_col(slot, col) {
  let n = sqlitx::column_text(slot, col);
  if (n <= 0) { return 0; }
  let d = ob_alloc(n + 1);
  if (d == 0) { sqlb_wipe(n); return 0; }
  cpy_sqlb(d, n);
  mem[d + n] = 0;
  return sp_mk(d, n);
}

// prepared static SQL with one text parameter; runs to completion. 0 / WADB_ERR_SQL
func ob_run_s(o, n, off, len) {
  if (prep_cd(o, n, 2) < 0) { return WADB_ERR_SQL; }
  let r = bind_span(2, 1, off, len);
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}
// ... with one integer parameter
func ob_run_i(o, n, v) {
  if (prep_cd(o, n, 2) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, v) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}
// ... (id text ?1, text ?2, text ?3 optional; len 0 -> NULL)
func ob_run_sss(q, a_sp, b_sp, c_sp) {
  if (prep_cd(sp_off(q), sp_len(q), 2) < 0) { return WADB_ERR_SQL; }
  let r = bind_span(2, 1, sp_off(a_sp), sp_len(a_sp));
  if (r >= 0 && b_sp != 0) { r = bind_span(2, 2, sp_off(b_sp), sp_len(b_sp)); }
  if (r >= 0 && c_sp != 0) { r = bind_span(2, 3, sp_off(c_sp), sp_len(c_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}
// message id ?1 + text ?2 + text ?3
func ob_run_ist(q, v, b_sp, c_sp) {
  if (prep_cd(sp_off(q), sp_len(q), 2) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, v) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0 && b_sp != 0) { r = bind_span(2, 2, sp_off(b_sp), sp_len(b_sp)); }
  if (r >= 0 && c_sp != 0) { r = bind_span(2, 3, sp_off(c_sp), sp_len(c_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}


// refresh the counters of the campaign owning message `mid` and complete it when nothing is left to send. 0 / <0
func ob_camp_progress(mid) {
  let r = ob_run_i(QO_CAMP_CNT.off, QO_CAMP_CNT.len, mid);
  if (r >= 0) { r = ob_run_i(QO_CAMP_DONE.off, QO_CAMP_DONE.len, mid); }
  return r;
}

// digits of the thread jid (before '@') as an arena span or 0
func ob_phone() {
  let t = ld64le(OB_THREAD);
  if (t == 0) { return 0; }
  let o = sp_off(t); let n = sp_len(t);
  let i = 0;
  while (i < n && mem[o + i] >= 48 && mem[o + i] <= 57) { i += 1; }
  if (i < 5 || i > 20 || mem[o + i] != 64) { return 0; }
  return sp_mk(o, i);
}

// copy a cd literal into the arena -> span (0 when full)
func ob_lit(d, n) {
  let a = ob_alloc(n + 1);
  if (a == 0) { return 0; }
  ap_cd(a, d, n);
  return sp_mk(a, n);
}

func ob_batch_recalc() {
  let b = ld64le(OB_BATCH);
  if (b == 0) { return 0; }
  let r = ob_run_s(QO_BAT1.off, QO_BAT1.len, sp_off(b), sp_len(b));
  if (r >= 0) { r = ob_run_s(QO_BAT2.off, QO_BAT2.len, sp_off(b), sp_len(b)); }
  return r;
}

// --- exports ---

// true when a claimable job exists for the account (read only, no write lock). 1 / 0 / <0
export func db_ob_peek(acc) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (prep_cd(QO_PEEK.off, QO_PEEK.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  let found = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) { found = 1; }
    else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return found;
}

// Claims the oldest runnable job of the account: status pending|retry_wait -> running (attempt_count + 1), message -> sending.
// Fills OB_REC. 1 claimed / 0 none / <0 error.
export func db_ob_claim(acc) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  st64le(OB_SP, OB_STR);
  zero(OB_REC, 0xB0);
  st64le(OB_ACC, acc);
  if (prep_cd(QO_CLAIM.off, QO_CLAIM.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  let found = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) {
      found = 1;
      st64le(OB_JOB, ob_col(1, 0));
      st64le(OB_MID, sqlitx::column_int64(1, 1));
      st64le(OB_CID, sqlitx::column_int64(1, 2));
      st64le(OB_THREAD, ob_col(1, 3));
      st64le(OB_KIND, ob_col(1, 4));
      st64le(OB_CTYPE, ob_col(1, 5));
      st64le(OB_TEXT, ob_col(1, 6));
      st64le(OB_CJSON, ob_col(1, 7));
      st64le(OB_CLIENT, ob_col(1, 8));
      st64le(OB_BATCH, ob_col(1, 9));
      st64le(OB_ATTEMPT, sqlitx::column_int64(1, 10) + 1);
    } else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (found == 0) { return 0; }
  if (ld64le(OB_JOB) == 0 || ld64le(OB_THREAD) == 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  r = ob_run_s(QO_UJOB.off, QO_UJOB.len, sp_off(job), sp_len(job));
  if (r >= 0) { r = ob_run_i(QO_UMSG.off, QO_UMSG.len, ld64le(OB_MID)); }
  if (r >= 0 && ld64le(OB_BATCH) != 0) { r = ob_run_s(QO_UBATCH.off, QO_UBATCH.len, sp_off(ld64le(OB_BATCH)), sp_len(ld64le(OB_BATCH))); }
  if (r >= 0) {
    if (prep_cd(QO_ATT.off, QO_ATT.len, 1) < 0) { r = WADB_ERR_SQL; }
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, ld64le(OB_MID)) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
    if (r >= 0 && sqlitx::step(1) == SQLITE_ROW) {
      st64le(OB_HASATT, 1);
      st64le(OB_ATYPE, ob_col(1, 0));
      st64le(OB_AMIME, ob_col(1, 1));
      st64le(OB_AFNAME, ob_col(1, 2));
      st64le(OB_ASIZE, sqlitx::column_int64(1, 3));
      st64le(OB_APATH, ob_col(1, 4));
    }
    sqlitx::finalize(1);
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 1;
}

// Successful send: job completed, message sent (+ provider ids), batch recalculation, conversation touch, campaign recipient, media metadata.
// Inputs: OB_REC (job, message, conversation, batch, client id, MURL/MMETA) and the provider id span `pmid`. 0 / <0
export func db_ob_complete(pmid) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = 0;
  let mid = ld64le(OB_MID);
  let job = ld64le(OB_JOB);
  let mm = ld64le(OB_MMETA);
  if (mm != 0) {
    if (prep_cd(QO_META.off, QO_META.len, 2) < 0) { r = WADB_ERR_SQL; }
    if (r >= 0) { r = sqlitx::bind_int64(2, 1, mid) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
    if (r >= 0) { r = bind_span(2, 2, sp_off(ld64le(OB_MURL)), sp_len(ld64le(OB_MURL))); }
    if (r >= 0) { r = bind_span(2, 3, sp_off(mm), sp_len(mm)); }
    if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
    sqlitx::finalize(2);
  }
  if (r >= 0) { r = ob_run_s(QO_CJOB.off, QO_CJOB.len, sp_off(job), sp_len(job)); }
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_CMSG.off, QO_CMSG.len), mid, pmid, ld64le(OB_CLIENT)); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0) { r = ob_run_i(QO_CCONV.off, QO_CCONV.len, ld64le(OB_CID)); }
  if (r >= 0) { r = ob_run_i(QO_CAMP_OK.off, QO_CAMP_OK.len, mid); }
  if (r >= 0) { r = ob_camp_progress(mid); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_OK.off, QO_CNT_OK.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::bind_int64(2, 2, ld64le(OB_CID));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  ing_emit_inv(ld64le(OB_CID), XI_R_MSG.off, XI_R_MSG.len);
  return 0;
}

// Retryable failure: job retry_wait (+delay_s), message back to queued. 0 / <0
export func db_ob_retry(err, delay_s) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  let r = 0;
  if (prep_cd(QO_RJOB.off, QO_RJOB.len, 2) < 0) { r = WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(2, 1, sp_off(job), sp_len(job)); }
  if (r >= 0) { r = sqlitx::bind_int64(2, 2, delay_s) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(2, 3, sp_off(err), sp_len(err)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_RMSG.off, QO_RMSG.len), ld64le(OB_MID), err, 0); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_FAIL.off, QO_CNT_FAIL.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  ing_emit_inv(ld64le(OB_CID), XI_R_MSG.off, XI_R_MSG.len);
  return 0;
}

// Permanent failure: job failed, message failed (error_code by kind: 0 provider_failure / 1 delivery_unknown / 2 provider_auth),
// batch recalculation, campaign recipient. blocked=1 marks the campaign recipient 'blocked' (invalid number) and adds the number
// to contact_suppression_list. 0 / <0
export func db_ob_fail(kind, err, blocked) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let code = ob_lit(S_E_PROV.off, S_E_PROV.len);
  if (kind == 1) { code = ob_lit(S_E_DUK.off, S_E_DUK.len); }
  if (kind == 2) { code = ob_lit(S_E_AUTH.off, S_E_AUTH.len); }
  let st = ob_lit(S_FAILED.off, S_FAILED.len);
  if (blocked != 0) { st = ob_lit(S_BLOCKED.off, S_BLOCKED.len); }
  if (kind == 1) { st = ob_lit(S_DUKS.off, S_DUKS.len); }
  if (code == 0 || st == 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  let mid = ld64le(OB_MID);
  let r = ob_run_sss(sp_mk(QO_FJOB.off, QO_FJOB.len), job, err, 0);
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_FMSG.off, QO_FMSG.len), mid, code, err); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_CAMP_FAIL.off, QO_CAMP_FAIL.len), mid, st, err); }
  if (r >= 0 && blocked != 0) {
    let ph = ob_phone();
    if (ph != 0) { r = ob_run_s(QO_SUPP.off, QO_SUPP.len, sp_off(ph), sp_len(ph)); }
  }
  if (r >= 0) { r = ob_camp_progress(mid); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_FAIL.off, QO_CNT_FAIL.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  ing_emit_inv(ld64le(OB_CID), XI_R_MSG.off, XI_R_MSG.len);
  return 0;
}

// WhatsApp rejected the credentials: account -> invalid, session invalid, account_status invalidation. 0 / <0
export func db_ob_auth_invalid(acc, err) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = 0;
  if (prep_cd(QO_AUTH_CA.off, QO_AUTH_CA.len, 2) < 0) { r = WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::bind_int64(2, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(2, 2, sp_off(err), sp_len(err)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r >= 0) {
    if (prep_cd(QO_AUTH_WS.off, QO_AUTH_WS.len, 2) < 0) { r = WADB_ERR_SQL; }
    if (r >= 0) { r = sqlitx::bind_int64(2, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
    if (r >= 0) { r = bind_span(2, 2, sp_off(err), sp_len(err)); }
    if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
    sqlitx::finalize(2);
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  ing_emit_inv_acc(0, acc, XO_R_ACCT.off, XO_R_ACCT.len);
  return 0;
}

// RS #572 Wave 4: Open Circuit Breaker in channel_accounts.health_json and requeue any in-flight campaign recipients
// for `acc` back to pending (assigned_channel_account_id = NULL) so another healthy WA account can take over immediately.
// kind: 1=auth_401, 2=flood_wait/429, 3=blocked/403, 4=rate_limit.
export func db_cb_trip(acc, kind, wait_secs) {
  if (acc <= 0) { return 0; }
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (wait_secs < 60) { wait_secs = 60; }
  if (wait_secs > 86400) { wait_secs = 86400; }
  let rc_o = S_CB_RC_RL.off; let rc_n = S_CB_RC_RL.len;
  let rv_o = S_CB_RV_RL.off; let rv_n = S_CB_RV_RL.len;
  if (kind == 1) { rc_o = S_CB_RC_401.off; rc_n = S_CB_RC_401.len; rv_o = S_CB_RV_401.off; rv_n = S_CB_RV_401.len; }
  else if (kind == 2) { rc_o = S_CB_RC_429.off; rc_n = S_CB_RC_429.len; rv_o = S_CB_RV_429.off; rv_n = S_CB_RV_429.len; }
  else if (kind == 3) { rc_o = S_CB_RC_403.off; rc_n = S_CB_RC_403.len; rv_o = S_CB_RV_403.off; rv_n = S_CB_RV_403.len; }
  let d1 = OB_STR_END - 512;
  let d2 = OB_STR_END - 256;
  ap_cd(d1, rc_o, rc_n);
  ap_cd(d2, rv_o, rv_n);
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = 0;
  if (prep_cd(QO_CB_UPD.off, QO_CB_UPD.len, 2) == 0) {
    if (sqlitx::bind_int64(2, 1, acc) == SQLITE_OK &&
        bind_span(2, 2, d1, rc_n) >= 0 &&
        bind_span(2, 3, d2, rv_n) >= 0 &&
        sqlitx::bind_int64(2, 4, wait_secs) == SQLITE_OK) {
      sqlitx::step(2);
    }
    sqlitx::finalize(2);
  }
  ob_run_i(QO_CB_REQ_JOBS.off, QO_CB_REQ_JOBS.len, acc);
  ob_run_i(QO_CB_REQUEUE.off, QO_CB_REQUEUE.len, acc);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  ing_emit_inv_acc(0, acc, XO_R_ACCT.off, XO_R_ACCT.len);
  return 0;
}

// Boot recovery: jobs left 'running' by a previous process may or may not have reached WhatsApp -> never auto-resend. 0 / <0
// RS #569: strictly scoped to channel_account_id = N when --account-id N is set (never touches other running workers!).
export func db_ob_recover() {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let pin = ld64le(ST_PIN_ACC);
  let r = 0;
  if (pin > 0) {
    r = ob_run_i(QO_DUK_MSG_ACC.off, QO_DUK_MSG_ACC.len, pin);
    if (r >= 0) { r = ob_run_i(QO_DUK_JOB_ACC.off, QO_DUK_JOB_ACC.len, pin); }
  } else {
    r = exec_cd(QO_DUK_MSG.off, QO_DUK_MSG.len);
    if (r >= 0) { r = exec_cd(QO_DUK_JOB.off, QO_DUK_JOB.len); }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 0;
}

// attempt_count of the claimed job (re-read; 0 if unavailable)
export func db_ob_attempts() { return ld64le(OB_ATTEMPT); }

// ======================= RS #432: outbound reaction (conversationNetwork.setReaction) =======================
// Target message lookup, scoped to the account (?2): thread jid, provider id, fromMe, group flag, system/call/removed flag, conversation id.
data QR_SEL str "SELECT cc.external_thread_id, COALESCE(m.provider_message_id, ''), CASE WHEN m.direction = 'outbound' THEN 1 ELSE 0 END, CASE WHEN cc.kind = 'group' THEN 1 ELSE 0 END, CASE WHEN m.direction = 'system' OR m.content_type IN ('system', 'call', 'recalled') OR m.removed_at IS NOT NULL OR m.status = 'removed' THEN 1 ELSE 0 END, m.conversation_id FROM messages m JOIN channel_conversations cc ON cc.id = m.conversation_id WHERE m.id = ?1 AND cc.channel_account_id = ?2;";
data QR_DEL str "DELETE FROM message_reactions WHERE message_id = ?1 AND actor_external_id = COALESCE((SELECT NULLIF(self_external_id, '') FROM channel_accounts WHERE id = ?2), 'self');";
data QR_INS str "INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) VALUES (?1, COALESCE((SELECT NULLIF(self_external_id, '') FROM channel_accounts WHERE id = ?2), 'self'), ?3, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL) ON CONFLICT(message_id, actor_external_id, reaction) DO UPDATE SET count = 1, reacted_at = excluded.reacted_at, removed_at = NULL;";
data QR_REM str "UPDATE message_reactions SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE message_id = ?1 AND actor_external_id = COALESCE((SELECT NULLIF(self_external_id, '') FROM channel_accounts WHERE id = ?2), 'self') AND removed_at IS NULL;";
data QR_JSON str "SELECT COALESCE((SELECT json_group_array(json_object('reactionIcon', g.reaction, 'count', g.cnt, 'includesMe', json(CASE WHEN g.me = 1 THEN 'true' ELSE 'false' END), 'actors', json(g.actors))) FROM (SELECT r.reaction AS reaction, COUNT(*) AS cnt, MAX(r.actor_external_id = COALESCE((SELECT NULLIF(self_external_id, '') FROM channel_accounts WHERE id = ?2), 'self')) AS me, (SELECT json_group_array(json_object('externalId', r2.actor_external_id)) FROM message_reactions r2 WHERE r2.message_id = r.message_id AND r2.reaction = r.reaction AND r2.removed_at IS NULL) AS actors FROM message_reactions r WHERE r.message_id = ?1 AND r.removed_at IS NULL GROUP BY r.reaction ORDER BY MIN(r.reacted_at), r.reaction LIMIT 24) g), '[]');";

// prepared static SQL with ?1 message id, ?2 account id (+ ?3 text span `em` when np >= 3); runs to completion. 0 / WADB_ERR_SQL
func rx_run(q, np, mid, em) {
  if (prep_cd(sp_off(q), sp_len(q), 2) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, mid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = sqlitx::bind_int64(2, 2, ld64le(RX_ACC)) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0 && np >= 3) { r = bind_span(2, 3, sp_off(em), sp_len(em)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}

// aggregated reactions of message `mid` (JSON array) -> RX_OUT / RX_OUTL (0 when it does not fit)
func rx_json(mid) {
  st64le(RX_OUTL, 0);
  if (prep_cd(QR_JSON.off, QR_JSON.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, mid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = sqlitx::bind_int64(1, 2, ld64le(RX_ACC)) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) {
    if (sqlitx::step(1) == SQLITE_ROW) {
      let n = sqlitx::column_text(1, 0);
      if (n > 0 && n <= RX_OUT_CAP) { cpy_sqlb(RX_OUT, n); st64le(RX_OUTL, n); }
      else if (n > 0) { sqlb_wipe(n); }
    }
  }
  sqlitx::finalize(1);
  return r;
}

// Looks the target message up (account SUP_ACC), records the reaction of our own actor in message_reactions (active: replaces our previous
// reaction, inactive: removed_at) in one transaction, copies the send target into the reserved ring slot `sl` (thread, provider id,
// fromMe, emoji `em` = span in mem, empty on removal) and marks it pending. Emits conversation-invalidated(reaction).
// 1 ok / 0 message not found / -2 not reactable (system, call, removed, bad thread) / -3 no provider message id / -4 group chat / -82 SQL
export func db_rx_set(mid, active, sl, em) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let acc = ld64le(RX_ACC);
  if (acc <= 0) { return WADB_ERR_SQL; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  if (prep_cd(QR_SEL.off, QR_SEL.len, 1) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, mid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = sqlitx::bind_int64(1, 2, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  let found = 0; let bad = 0; let grp = 0; let cid = 0; let tl = 0; let pl = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) {
      found = 1;
      tl = sqlitx::column_text(1, 0);
      if (tl > 0 && tl <= 127) { cpy_sqlb(sl + 128, tl); }
      else { if (tl > 0) { sqlb_wipe(tl); } tl = 0; }
      pl = sqlitx::column_text(1, 1);
      if (pl > 0 && pl <= 127) { cpy_sqlb(sl + 256, pl); }
      else { if (pl > 0) { sqlb_wipe(pl); } pl = 0; }
      st64le(sl + 16, sqlitx::column_int64(1, 2));
      grp = sqlitx::column_int64(1, 3);
      bad = sqlitx::column_int64(1, 4);
      cid = sqlitx::column_int64(1, 5);
    } else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (found == 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0; }
  if (bad != 0 || tl == 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0 - 2; }
  if (pl == 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0 - 3; }
  if (grp != 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0 - 4; }
  if (active != 0) {
    r = rx_run(sp_mk(QR_DEL.off, QR_DEL.len), 2, mid, 0);
    if (r >= 0) { r = rx_run(sp_mk(QR_INS.off, QR_INS.len), 3, mid, em); }
  } else {
    r = rx_run(sp_mk(QR_REM.off, QR_REM.len), 2, mid, 0);
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  rx_json(mid);
  ing_emit_inv(cid, XI_R_REACT.off, XI_R_REACT.len);
  st64le(sl + 32, tl);
  st64le(sl + 40, pl);
  st64le(sl + 48, sp_len(em));
  if (sp_len(em) > 0) { cpy(sl + 384, sp_off(em), sp_len(em)); }
  st64le(sl + 8, 0);
  st64le(sl + 56, 0);
  st64le(sl, 1);
  return 1;
}
