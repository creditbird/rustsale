// RS #499 M4: Telegram outbound message_outbox_jobs persistence + attachment lookup
// (textually included into tgw_db.wl). Mirrors wa_outdb.wl, scoped strictly to channel = 'telegram'.

data QO_PEEK str "SELECT oj.id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.channel_account_id = ?1 AND ca.channel = 'telegram' AND (ca.connection_status IS NULL OR ca.connection_status IN ('connected', 'synced')) AND (oj.status = 'pending' OR (oj.status = 'retry_wait' AND (oj.next_attempt_at IS NULL OR oj.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) LIMIT 1;";
data QO_CLAIM str "SELECT oj.id, oj.message_id, m.conversation_id, cc.external_thread_id, cc.kind, m.content_type, m.text_content, m.send_batch_id, oj.attempt_count, COALESCE((SELECT CAST(rm.provider_message_id AS INTEGER) FROM messages rm WHERE rm.id = m.reply_to_message_id LIMIT 1), 0) FROM message_outbox_jobs oj JOIN messages m ON m.id = oj.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.channel_account_id = ?1 AND ca.channel = 'telegram' AND (ca.connection_status IS NULL OR ca.connection_status IN ('connected', 'synced')) AND (oj.status = 'pending' OR (oj.status = 'retry_wait' AND (oj.next_attempt_at IS NULL OR oj.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) ORDER BY COALESCE((SELECT b.created_at FROM message_send_batches b WHERE b.id = m.send_batch_id), m.ingested_at), COALESCE((SELECT b.rowid FROM message_send_batches b WHERE b.id = m.send_batch_id), 0), COALESCE(m.batch_index, 0), oj.created_at, m.id LIMIT 1;";
data QO_UJOB str "UPDATE message_outbox_jobs SET status = 'running', attempt_count = attempt_count + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_UMSG str "UPDATE messages SET status = 'sending' WHERE id = ?1;";
data QO_UBATCH str "UPDATE message_send_batches SET status = 'sending', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status = 'queued';";
data QO_ATT str "SELECT attachment_type, mime_type, file_name, size_bytes, local_path FROM message_attachments WHERE message_id = ?1 ORDER BY id LIMIT 1;";

data QO_CJOB str "UPDATE message_outbox_jobs SET status = 'completed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_CMSG str "UPDATE messages SET status = CASE WHEN status IN ('delivered', 'read') THEN status ELSE 'sent' END, provider_message_id = ?2, sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_CCONV str "UPDATE channel_conversations SET last_message_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_RJOB str "UPDATE message_outbox_jobs SET status = 'retry_wait', next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ?2 || ' seconds'), last_error = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_RMSG str "UPDATE messages SET status = 'queued', error_code = 'provider_failure', error_message = ?2 WHERE id = ?1;";
data QO_FJOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = ?2, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_FMSG str "UPDATE messages SET status = 'failed', error_code = ?2, error_message = ?3 WHERE id = ?1;";
data QO_BAT1 str "UPDATE message_send_batches SET status = (SELECT CASE WHEN t.total > 0 AND t.sent = t.total THEN 'sent' WHEN t.total > 0 AND t.failed = t.total THEN 'failed' WHEN t.sent > 0 AND t.sent + t.failed = t.total THEN 'partial' WHEN t.active > 0 AND t.sent > 0 THEN 'sending' ELSE 'queued' END FROM (SELECT COUNT(*) AS total, SUM(status IN ('sent', 'delivered', 'read')) AS sent, SUM(status = 'failed') AS failed, SUM(status IN ('queued', 'sending')) AS active FROM messages WHERE send_batch_id = ?1) t), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QO_BAT2 str "UPDATE message_send_batches SET completed_at = CASE WHEN status IN ('sent', 'failed', 'partial') THEN COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ELSE NULL END WHERE id = ?1;";
data QO_DUK_MSG str "UPDATE messages SET status = 'failed', error_code = 'delivery_unknown', error_message = 'Delivery state unknown after restart; manual retry required.' WHERE id IN (SELECT oj.message_id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.status = 'running' AND ca.channel = 'telegram');";
data QO_DUK_JOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'Delivery state unknown after restart; manual retry required.', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND channel_account_id IN (SELECT id FROM channel_accounts WHERE channel = 'telegram');";
data QO_DUK_MSG_ACC str "UPDATE messages SET status = 'failed', error_code = 'delivery_unknown', error_message = 'Delivery state unknown after restart; manual retry required.' WHERE id IN (SELECT oj.message_id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.status = 'running' AND oj.channel_account_id = ?1 AND ca.channel = 'telegram');";
data QO_DUK_JOB_ACC str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'Delivery state unknown after restart; manual retry required.', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND channel_account_id = ?1;";
data QO_ATT_GET str "SELECT a.id, a.attachment_type, a.mime_type, a.file_name, a.local_path, json_extract(a.metadata_json, '$.tg_locator'), json_extract(a.metadata_json, '$.tg_thumb_locator'), cc.external_thread_id, m.provider_message_id, COALESCE(a.size_bytes, 0) FROM message_attachments a JOIN messages m ON m.id = a.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE a.id = ?1 AND ca.channel = 'telegram' LIMIT 1;";
data QO_ATT_LP str "UPDATE message_attachments SET local_path = ?2 WHERE id = ?1;";
data QO_CNT_OK str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 1, CASE WHEN (SELECT COUNT(*) FROM messages m2 WHERE m2.conversation_id = ?2 AND m2.direction = 'inbound') = 0 THEN 1 ELSE 0 END, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET outbound_count = outbound_count + 1, cold_outbound_count = cold_outbound_count + excluded.cold_outbound_count, last_sent_at = excluded.last_sent_at;";
data QO_CNT_FAIL str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, strftime('%Y-%m-%d','now'), 0, 0, 1, NULL) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET failed_count = failed_count + 1;";
data QO_CB_UPD str "UPDATE channel_accounts SET health_json = json_object('circuit_state','open','reason_code',?2,'reason_vi',?3,'cooldown_until',strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?4 || ' seconds'),'tripped_at',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'consecutive_failures',COALESCE(CAST(json_extract(COALESCE(NULLIF(health_json,''),'{}'),'$.consecutive_failures') AS INTEGER),0)+1), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data S_TGCB_RC_FL str "flood_wait";
data S_TGCB_RV_FL str "Telegram giới hạn tốc độ gửi tin (FLOOD_WAIT) — tự động tạm ngưng";
data S_TGCB_RC_401 str "auth_401";
data S_TGCB_RV_401 str "Phiên Telegram bị thu hồi hoặc hết hạn (401 AUTH_KEY_UNREGISTERED) — cần đăng nhập lại";

func ob_alloc(n) {
  let p = ld64le(OB_SP);
  if (n < 0 || p + n > L_OB_STR_END) { return 0; }
  st64le(OB_SP, p + n);
  return p;
}

func ob_col(slot, col) {
  let n = sqlitx::column_text(slot, col);
  if (n <= 0) { return 0; }
  let d = ob_alloc(n + 1);
  if (d == 0) { sqlb_wipe(n); return 0; }
  cpy_sqlb(d, n);
  mem[d + n] = 0;
  return sp_mk(d, n);
}

func ob_run_s(o, n, off, len) {
  if (prep_cd(o, n, 2) < 0) { return TGDB_ERR_SQL; }
  let r = bind_span(2, 1, off, len);
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}

func ob_run_i(o, n, v) {
  if (prep_cd(o, n, 2) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, v) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}

func ob_run_ist(q_sp, v, b_sp, c_sp) {
  if (prep_cd(sp_off(q_sp), sp_len(q_sp), 2) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, v) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  if (r >= 0 && b_sp != 0) { r = bind_span(2, 2, sp_off(b_sp), sp_len(b_sp)); }
  if (r >= 0 && c_sp != 0) { r = bind_span(2, 3, sp_off(c_sp), sp_len(c_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}

func ob_batch_recalc() {
  let b = ld64le(OB_BATCH);
  if (b == 0) { return 0; }
  let r = ob_run_s(QO_BAT1.off, QO_BAT1.len, sp_off(b), sp_len(b));
  if (r >= 0) { r = ob_run_s(QO_BAT2.off, QO_BAT2.len, sp_off(b), sp_len(b)); }
  return r;
}

// Recover stale 'running' Telegram outbox jobs on boot.
// RS #569: strictly scoped to channel_account_id = N when --account-id N is set (never touches other running workers!).
export func db_ob_recover() {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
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
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

// Read-only check for runnable Telegram outbox job: 1 found / 0 none / <0 error.
export func db_ob_peek(acc) {
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0 && acc != pin) { return 0; }
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (prep_cd(QO_PEEK.off, QO_PEEK.len, 1) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  let found = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) { found = 1; }
    else if (s != SQLITE_DONE) { r = TGDB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return found;
}

// Claims the oldest runnable job for `acc`, populating L_OB_REC / L_OB_STR. 1 claimed / 0 none / <0 error.
export func db_ob_claim(acc) {
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0 && acc != pin) { return 0; }
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  zero(L_OB_REC, 0xA8);
  st64le(OB_SP, L_OB_STR);
  st64le(OB_ACC, acc);
  if (prep_cd(QO_CLAIM.off, QO_CLAIM.len, 1) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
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
      st64le(OB_BATCH, ob_col(1, 7));
      st64le(OB_ATTEMPT, sqlitx::column_int64(1, 8) + 1);
      st64le(OB_RTO_ID, sqlitx::column_int64(1, 9));
    } else if (s != SQLITE_DONE) { r = TGDB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (found == 0) { return 0; }
  if (ld64le(OB_JOB) == 0 || ld64le(OB_THREAD) == 0) { return TGDB_ERR_SQL; }

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  r = ob_run_s(QO_UJOB.off, QO_UJOB.len, sp_off(job), sp_len(job));
  if (r >= 0) { r = ob_run_i(QO_UMSG.off, QO_UMSG.len, ld64le(OB_MID)); }
  if (r >= 0 && ld64le(OB_BATCH) != 0) { r = ob_run_s(QO_UBATCH.off, QO_UBATCH.len, sp_off(ld64le(OB_BATCH)), sp_len(ld64le(OB_BATCH))); }
  if (r >= 0) {
    if (prep_cd(QO_ATT.off, QO_ATT.len, 1) < 0) { r = TGDB_ERR_SQL; }
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, ld64le(OB_MID)) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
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
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 1;
}

export func db_ob_complete(pmid_sp) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  let r = ob_run_s(QO_CJOB.off, QO_CJOB.len, sp_off(job), sp_len(job));
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_CMSG.off, QO_CMSG.len), ld64le(OB_MID), pmid_sp, 0); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0) { r = ob_run_i(QO_CCONV.off, QO_CCONV.len, ld64le(OB_CID)); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_OK.off, QO_CNT_OK.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::bind_int64(2, 2, ld64le(OB_CID));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  tg_emit_inv_acc(ld64le(OB_CID), ld64le(OB_ACC), XT_R_MSG.off, XT_R_MSG.len);
  return 0;
}

export func db_ob_retry(err_sp, delay_s) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (delay_s < 1) { delay_s = 1; }
  if (delay_s > 86400) { delay_s = 86400; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  let r = prep_cd(QO_RJOB.off, QO_RJOB.len, 2);
  if (r >= 0) { r = bind_span(2, 1, sp_off(job), sp_len(job)); }
  if (r >= 0) { r = sqlitx::bind_int64(2, 2, delay_s) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
  if (r >= 0) { r = bind_span(2, 3, sp_off(err_sp), sp_len(err_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_RMSG.off, QO_RMSG.len), ld64le(OB_MID), err_sp, 0); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_FAIL.off, QO_CNT_FAIL.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

export func db_ob_fail(code_sp, err_sp) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let job = ld64le(OB_JOB);
  let r = prep_cd(QO_FJOB.off, QO_FJOB.len, 2);
  if (r >= 0) { r = bind_span(2, 1, sp_off(job), sp_len(job)); }
  if (r >= 0) { r = bind_span(2, 2, sp_off(err_sp), sp_len(err_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r >= 0) { r = ob_run_ist(sp_mk(QO_FMSG.off, QO_FMSG.len), ld64le(OB_MID), code_sp, err_sp); }
  if (r >= 0) { r = ob_batch_recalc(); }
  if (r >= 0 && ld64le(OB_ACC) > 0) {
    if (prep_cd(QO_CNT_FAIL.off, QO_CNT_FAIL.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, ld64le(OB_ACC));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  tg_emit_inv_acc(ld64le(OB_CID), ld64le(OB_ACC), XT_R_MSG.off, XT_R_MSG.len);
  return 0;
}

// Loads a Telegram attachment row into OB_ATT_* / OB_APATH / OB_AFNAME / OB_AMIME / OB_ATT_LOC / OB_ATT_TLOC / OB_ATT_DID / OB_ATT_PMID / OB_ASIZE. 1 found / 0 none / <0 error.
export func db_att_get(att_id) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  st64le(OB_SP, L_OB_STR);
  st64le(OB_ATT_ID, att_id);
  st64le(OB_ATYPE, 0); st64le(OB_AMIME, 0); st64le(OB_AFNAME, 0); st64le(OB_APATH, 0);
  st64le(OB_ATT_LOC, 0); st64le(OB_ATT_TLOC, 0); st64le(OB_ATT_DID, 0); st64le(OB_ATT_PMID, 0); st64le(OB_ASIZE, 0);
  if (prep_cd(QO_ATT_GET.off, QO_ATT_GET.len, 1) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, att_id) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  let found = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) {
      found = 1;
      st64le(OB_ATYPE, ob_col(1, 1));
      st64le(OB_AMIME, ob_col(1, 2));
      st64le(OB_AFNAME, ob_col(1, 3));
      st64le(OB_APATH, ob_col(1, 4));
      st64le(OB_ATT_LOC, ob_col(1, 5));
      st64le(OB_ATT_TLOC, ob_col(1, 6));
      st64le(OB_ATT_DID, ob_col(1, 7));
      st64le(OB_ATT_PMID, ob_col(1, 8));
      st64le(OB_ASIZE, sqlitx::column_int64(1, 9));
    } else if (s != SQLITE_DONE) { r = TGDB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return found;
}

export func db_att_set_local(att_id, path_sp) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let r = ob_run_ist(sp_mk(QO_ATT_LP.off, QO_ATT_LP.len), att_id, path_sp, 0);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

// RS #572 Wave 4: Open Circuit Breaker in channel_accounts.health_json for Telegram FLOOD_WAIT_X (kind=1) or 401 AUTH (kind=2).
export func db_cb_trip(acc, kind, wait_secs) {
  if (acc <= 0) { return 0; }
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (wait_secs < 1) { wait_secs = 1; }
  if (wait_secs > 86400) { wait_secs = 86400; }
  let rc_o = kind == 2 ? S_TGCB_RC_401.off : S_TGCB_RC_FL.off;
  let rc_n = kind == 2 ? S_TGCB_RC_401.len : S_TGCB_RC_FL.len;
  let rv_o = kind == 2 ? S_TGCB_RV_401.off : S_TGCB_RV_FL.off;
  let rv_n = kind == 2 ? S_TGCB_RV_401.len : S_TGCB_RV_FL.len;
  let d1 = L_TMP2 + 1024;
  let i = 0; while (i < rc_n) { mem[d1 + i] = cd[rc_o + i]; i += 1; }
  let d2 = L_TMP2 + 1280;
  i = 0; while (i < rv_n) { mem[d2 + i] = cd[rv_o + i]; i += 1; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  if (prep_cd(QO_CB_UPD.off, QO_CB_UPD.len, 2) == 0) {
    if (sqlitx::bind_int64(2, 1, acc) == SQLITE_OK &&
        bind_span(2, 2, d1, rc_n) >= 0 &&
        bind_span(2, 3, d2, rv_n) >= 0 &&
        sqlitx::bind_int64(2, 4, wait_secs) == SQLITE_OK) {
      sqlitx::step(2);
    }
    sqlitx::finalize(2);
  }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}
