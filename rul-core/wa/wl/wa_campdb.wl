// RS #385 M4a step 6: WhatsApp campaign persistence (textually included at the end of wa_db_bridge, after wa_outdb.wl).
// Parity: crates/rustsale-core/src/conversation/whatsapp/campaign.rs (start_campaign, claim_next_recipients, suppression skip,
// refresh_campaign_counters, recover_interrupted_campaigns_all). One recipient is turned into conversation + identity + participant +
// queued message + outbox job per step; the outbox drain does the sending and updates the recipient via message_id.

data QC_PICK str "SELECT c.id, c.status, c.rate_limit_min_delay_secs, c.rate_limit_max_delay_secs, c.burst_limit_per_batch, c.burst_pause_secs, CASE WHEN c.quiet_hours_enabled = 1 AND c.quiet_hours_start <> c.quiet_hours_end AND (CASE WHEN c.quiet_hours_start < c.quiet_hours_end THEN strftime('%H:%M', 'now', 'localtime') >= c.quiet_hours_start AND strftime('%H:%M', 'now', 'localtime') < c.quiet_hours_end ELSE strftime('%H:%M', 'now', 'localtime') >= c.quiet_hours_start OR strftime('%H:%M', 'now', 'localtime') < c.quiet_hours_end END) THEN 1 ELSE 0 END, CASE WHEN COALESCE(c.rotation_strategy, 'round_robin') = 'sticky' THEN 1 ELSE 0 END, COALESCE(c.rr_cursor, 0) FROM whatsapp_outreach_campaigns c WHERE c.status IN ('queued', 'running') AND EXISTS (SELECT 1 FROM json_each(c.assigned_account_ids_json) j WHERE j.value = ?1) ORDER BY c.id LIMIT 1;";
data QC_HEALTHY str "SELECT ca.id FROM json_each((SELECT assigned_account_ids_json FROM whatsapp_outreach_campaigns WHERE id = ?1)) j JOIN channel_accounts ca ON ca.id = CAST(j.value AS INTEGER) LEFT JOIN account_daily_counters dc ON dc.channel_account_id = ca.id AND dc.day_utc = strftime('%Y-%m-%d','now') WHERE ca.channel = 'whatsapp' AND ca.enabled = 1 AND ca.paused_at IS NULL AND ca.connection_status IN ('connected','synced') AND NOT (COALESCE(json_extract(COALESCE(NULLIF(ca.health_json,''),'{}'), '$.circuit_state'), '') = 'open' AND (json_extract(COALESCE(NULLIF(ca.health_json,''),'{}'), '$.cooldown_until') IS NULL OR json_extract(COALESCE(NULLIF(ca.health_json,''),'{}'), '$.cooldown_until') > strftime('%Y-%m-%dT%H:%M:%fZ','now'))) AND (COALESCE(CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.dailyCap') AS INTEGER), CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.daily_limit') AS INTEGER), 0) <= 0 OR COALESCE(dc.outbound_count, 0) < COALESCE(CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.dailyCap') AS INTEGER), CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.daily_limit') AS INTEGER))) AND (COALESCE(CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.coldDailyCap') AS INTEGER), CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.cold_daily_limit') AS INTEGER), 0) <= 0 OR COALESCE(dc.cold_outbound_count, 0) < COALESCE(CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.coldDailyCap') AS INTEGER), CAST(json_extract(COALESCE(NULLIF(ca.rate_policy_json,''),'{}'), '$.cold_daily_limit') AS INTEGER))) ORDER BY ca.id ASC LIMIT 32;";
data QC_STICKY str "SELECT cc.channel_account_id FROM whatsapp_campaign_recipients r JOIN channel_conversations cc ON cc.kind = 'direct' AND (cc.external_thread_id = r.recipient_jid OR EXISTS (SELECT 1 FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = cc.id AND ((r.lead_id IS NOT NULL AND ci.lead_id = r.lead_id) OR ci.external_id = r.recipient_phone_e164))) WHERE r.id = ?1 AND cc.channel_account_id IN (SELECT CAST(j.value AS INTEGER) FROM json_each((SELECT assigned_account_ids_json FROM whatsapp_outreach_campaigns WHERE id = ?2)) j) ORDER BY COALESCE(cc.last_message_at, cc.updated_at) DESC, cc.id DESC LIMIT 1;";
data QC_ADV_RR str "UPDATE whatsapp_outreach_campaigns SET rr_cursor = COALESCE(rr_cursor, 0) + 1, last_heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data QC_AUTOPAUSE str "UPDATE whatsapp_outreach_campaigns SET status = 'paused', pause_reason = 'Tất cả tài khoản WhatsApp đã chạm hạn mức hoặc đang tạm khóa chống chặn (Circuit Breaker)', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND status IN ('queued','running');";
data QC_DDL_DAILY str "CREATE TABLE IF NOT EXISTS account_daily_counters (channel_account_id INTEGER NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE, day_utc TEXT NOT NULL, outbound_count INTEGER NOT NULL DEFAULT 0, cold_outbound_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, last_sent_at TEXT, PRIMARY KEY (channel_account_id, day_utc));";
data QC_DDL_ROT str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN rotation_strategy TEXT NOT NULL DEFAULT 'round_robin';";
data QC_DDL_RRC str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN rr_cursor INTEGER NOT NULL DEFAULT 0;";
data QC_DDL_PRS str "ALTER TABLE whatsapp_outreach_campaigns ADD COLUMN pause_reason TEXT;";
data QC_DDL_PAU str "ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT;";
data QC_DDL_RP str "ALTER TABLE channel_accounts ADD COLUMN rate_policy_json TEXT NOT NULL DEFAULT '{}';";
data QC_DDL_HL str "ALTER TABLE channel_accounts ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}';";

func cp_ensure_schema() {
  exec_cd(QC_DDL_DAILY.off, QC_DDL_DAILY.len);
  exec_cd(QC_DDL_ROT.off, QC_DDL_ROT.len);
  exec_cd(QC_DDL_RRC.off, QC_DDL_RRC.len);
  exec_cd(QC_DDL_PRS.off, QC_DDL_PRS.len);
  exec_cd(QC_DDL_PAU.off, QC_DDL_PAU.len);
  exec_cd(QC_DDL_RP.off, QC_DDL_RP.len);
  exec_cd(QC_DDL_HL.off, QC_DDL_HL.len);
  return 0;
}
data QC_RUN str "UPDATE whatsapp_outreach_campaigns SET status = 'running', started_at = COALESCE(started_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), last_heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status = 'queued';";
data QC_BUSY str "SELECT 1 FROM whatsapp_campaign_recipients r JOIN message_outbox_jobs j ON j.id = r.outbox_job_id WHERE r.campaign_id = ?1 AND r.status = 'running' AND j.status IN ('pending', 'running', 'retry_wait') LIMIT 1;";
data QC_NEXT str "SELECT r.id, EXISTS (SELECT 1 FROM contact_suppression_list s WHERE s.channel = 'whatsapp' AND s.phone_or_email IN (r.recipient_phone_e164, '+' || r.recipient_phone_e164)) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status = 'pending' ORDER BY r.id LIMIT 1;";
data QC_SKIP str "UPDATE whatsapp_campaign_recipients SET status = 'skipped', skip_reason = 'opt_out_suppressed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QC_CNT str "UPDATE whatsapp_outreach_campaigns SET sent_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status IN ('sent', 'delivered', 'read')), delivered_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status IN ('delivered', 'read')), read_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status = 'read'), failed_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status IN ('failed', 'blocked', 'delivery_unknown')), skipped_count = (SELECT COUNT(*) FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status = 'skipped'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QC_DONE str "UPDATE whatsapp_outreach_campaigns SET status = 'completed', completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status IN ('running', 'queued') AND total_recipients > 0 AND NOT EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r WHERE r.campaign_id = ?1 AND r.status IN ('pending', 'running'));";
data QE_CONV str "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, created_at, updated_at) SELECT ?2, r.recipient_jid, 'direct', COALESCE((SELECT l.name FROM leads l WHERE l.id = r.lead_id), '+' || r.recipient_phone_e164), 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM whatsapp_campaign_recipients r WHERE r.id = ?1 ON CONFLICT(channel_account_id, external_thread_id, kind) DO NOTHING;";
data QE_IDENT str "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) SELECT r.lead_id, 'whatsapp', ?2, 'phone', r.recipient_phone_e164, r.recipient_phone_e164, COALESCE((SELECT l.name FROM leads l WHERE l.id = r.lead_id), '+' || r.recipient_phone_e164), 'campaign', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM whatsapp_campaign_recipients r WHERE r.id = ?1 ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO UPDATE SET lead_id = COALESCE(excluded.lead_id, channel_identities.lead_id), updated_at = excluded.updated_at;";
data QE_PART str "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) SELECT c.id, i.id, 'member', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM whatsapp_campaign_recipients r JOIN channel_conversations c ON c.channel_account_id = ?2 AND c.external_thread_id = r.recipient_jid AND c.kind = 'direct' JOIN channel_identities i ON i.channel = 'whatsapp' AND i.channel_account_id = ?2 AND i.identity_namespace = 'phone' AND i.external_id = r.recipient_phone_e164 WHERE r.id = ?1 ON CONFLICT(conversation_id, identity_id) DO NOTHING;";
data QE_MSG str "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status) SELECT c.id, 'outbound', 'text', r.rendered_text, '{}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'queued' FROM whatsapp_campaign_recipients r JOIN channel_conversations c ON c.channel_account_id = ?2 AND c.external_thread_id = r.recipient_jid AND c.kind = 'direct' WHERE r.id = ?1;";
data QE_LINK str "UPDATE whatsapp_campaign_recipients SET status = 'running', assigned_channel_account_id = ?2, message_id = last_insert_rowid(), attempt_count = attempt_count + 1, last_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1;";
data QE_JOB str "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, created_at, updated_at) SELECT 'camp-' || lower(hex(randomblob(8))), r.message_id, ?2, 'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM whatsapp_campaign_recipients r WHERE r.id = ?1 AND r.message_id IS NOT NULL;";
data QE_JLINK str "UPDATE whatsapp_campaign_recipients SET outbox_job_id = (SELECT j.id FROM message_outbox_jobs j WHERE j.message_id = whatsapp_campaign_recipients.message_id ORDER BY j.created_at DESC LIMIT 1) WHERE id = ?1;";
data QE_CID str "SELECT m.conversation_id FROM whatsapp_campaign_recipients r JOIN messages m ON m.id = r.message_id WHERE r.id = ?1;";
data QC_OK str "SELECT 1 FROM whatsapp_outreach_campaigns WHERE id = ?1 AND status IN ('draft', 'paused', 'queued') AND json_array_length(assigned_account_ids_json) > 0;";
data QC_START str "UPDATE whatsapp_outreach_campaigns SET status = 'queued', started_at = COALESCE(started_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status IN ('draft', 'paused', 'queued');";
data QC_REC str "UPDATE whatsapp_campaign_recipients SET status = 'pending', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND message_id IS NULL AND outbox_job_id IS NULL AND campaign_id IN (SELECT id FROM whatsapp_outreach_campaigns WHERE status IN ('running', 'queued', 'pausing'));";
data QC_REC_ACC str "UPDATE whatsapp_campaign_recipients SET status = 'pending', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND message_id IS NULL AND outbox_job_id IS NULL AND assigned_channel_account_id = ?1 AND campaign_id IN (SELECT id FROM whatsapp_outreach_campaigns WHERE status IN ('running', 'queued', 'pausing'));";

func cp_run_i(q_o, q_n, a) { return ob_run_i(q_o, q_n, a); }
// two integer parameters ?1 ?2
func cp_run_ii(q_o, q_n, a, b) {
  if (prep_cd(q_o, q_n, 2) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, a) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = sqlitx::bind_int64(2, 2, b) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}
// 1 when the prepared one-integer query returns a row, 0 none, <0 error
func cp_exists_i(q_o, q_n, a) {
  if (prep_cd(q_o, q_n, 2) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, a) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) {
    let s = sqlitx::step(2);
    if (s == SQLITE_ROW) { r = 1; } else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(2);
  return r;
}
func cp_refresh(cid) {
  let r = cp_run_i(QC_CNT.off, QC_CNT.len, cid);
  if (r >= 0) { r = cp_run_i(QC_DONE.off, QC_DONE.len, cid); }
  return r;
}

// Validates and queues a campaign (draft|paused|queued with assigned accounts). 1 queued / 0 not startable / <0 error
export func db_camp_start(cid) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let ok = cp_exists_i(QC_OK.off, QC_OK.len, cid);
  if (ok <= 0) { return ok; }
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = cp_run_i(QC_START.off, QC_START.len, cid);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 1;
}

// Boot: recipients left 'running' without any message/job by an interrupted run go back to 'pending'. 0 / <0
export func db_camp_recover() {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  cp_ensure_schema();
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let pin = ld64le(ST_PIN_ACC);
  let r = 0;
  if (pin > 0) { r = cp_run_i(QC_REC_ACC.off, QC_REC_ACC.len, pin); }
  else { r = exec_cd(QC_REC.off, QC_REC.len); }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 0;
}

// Enqueues one pending recipient of `rid` for the account and advances rr_cursor in one transaction. 0 / <0
func cp_enqueue(rid, acc, cid) {
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = cp_run_ii(QE_CONV.off, QE_CONV.len, rid, acc);
  if (r >= 0) { r = cp_run_ii(QE_IDENT.off, QE_IDENT.len, rid, acc); }
  if (r >= 0) { r = cp_run_ii(QE_PART.off, QE_PART.len, rid, acc); }
  if (r >= 0) { r = cp_run_ii(QE_MSG.off, QE_MSG.len, rid, acc); }
  if (r >= 0) { r = cp_run_ii(QE_LINK.off, QE_LINK.len, rid, acc); }
  if (r >= 0) { r = cp_run_ii(QE_JOB.off, QE_JOB.len, rid, acc); }
  if (r >= 0) { r = cp_run_i(QE_JLINK.off, QE_JLINK.len, rid); }
  if (r >= 0) { r = cp_run_i(QC_ADV_RR.off, QC_ADV_RR.len, cid); }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 0;
}

// conversation id of the message created for recipient `rid` (0 when unknown)
func cp_conv_of(rid) {
  if (prep_cd(QE_CID.off, QE_CID.len, 2) < 0) { return 0; }
  let c = 0;
  if (sqlitx::bind_int64(2, 1, rid) == SQLITE_OK && sqlitx::step(2) == SQLITE_ROW) { c = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  return c;
}

// One step of the campaign engine for the account: 0 nothing to do / 1 a recipient was queued (pacing values in CP_*) /
// 2 a recipient was skipped (suppression) / 3 waiting (quiet hours or a send in flight) / <0 error
export func db_camp_step(acc) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (ld64le(CP_CID) == 0) { cp_ensure_schema(); }
  if (prep_cd(QC_PICK.off, QC_PICK.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  let cid = 0;
  let queued = 0;
  let quiet = 0;
  let is_sticky = 0;
  let rr_cur = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) {
      cid = sqlitx::column_int64(1, 0);
      let st = sqlitx::column_int64(1, 1);
      st64le(CP_MIN, sqlitx::column_int64(1, 2));
      st64le(CP_MAX, sqlitx::column_int64(1, 3));
      st64le(CP_BURST, sqlitx::column_int64(1, 4));
      st64le(CP_PAUSE, sqlitx::column_int64(1, 5));
      quiet = sqlitx::column_int64(1, 6);
      is_sticky = sqlitx::column_int64(1, 7);
      rr_cur = sqlitx::column_int64(1, 8);
      queued = 0;
    } else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (cid == 0) { return 0; }
  if (ld64le(CP_CID) != cid) { st64le(CP_CID, cid); st64le(CP_CNT, 0); }
  // queued -> running
  ing_settle();
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  r = cp_run_i(QC_RUN.off, QC_RUN.len, cid);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  if (quiet != 0) { return 3; }
  let busy = cp_exists_i(QC_BUSY.off, QC_BUSY.len, cid);
  if (busy < 0) { return busy; }
  if (busy > 0) { return 3; }
  // next pending recipient
  let rid = 0;
  let supp = 0;
  if (prep_cd(QC_NEXT.off, QC_NEXT.len, 1) < 0) { return WADB_ERR_SQL; }
  r = sqlitx::bind_int64(1, 1, cid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) { rid = sqlitx::column_int64(1, 0); supp = sqlitx::column_int64(1, 1); }
    else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (rid == 0) {
    ing_settle();
    if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
    r = cp_refresh(cid);
    if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
    if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
    return 0;
  }
  if (supp != 0) {
    ing_settle();
    if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
    r = cp_run_i(QC_SKIP.off, QC_SKIP.len, rid);
    if (r >= 0) { r = cp_refresh(cid); }
    if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
    if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
    return 2;
  }

  // RS #572 Wave 4: Collect healthy assigned accounts for `cid` into L_TMP2 (up to 32 x 8 B)
  let h_cnt = 0;
  if (prep_cd(QC_HEALTHY.off, QC_HEALTHY.len, 1) < 0) { return WADB_ERR_SQL; }
  r = sqlitx::bind_int64(1, 1, cid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) {
    while (h_cnt < 32) {
      let hs = sqlitx::step(1);
      if (hs == SQLITE_ROW) {
        st64le(L_TMP2 + h_cnt * 8, sqlitx::column_int64(1, 0));
        h_cnt += 1;
      } else {
        if (hs != SQLITE_DONE) { r = WADB_ERR_SQL; }
        break;
      }
    }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }

  // If 0 healthy assigned accounts remain -> safely auto-pause campaign!
  if (h_cnt == 0) {
    ing_settle();
    if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) == 0) {
      cp_run_i(QC_AUTOPAUSE.off, QC_AUTOPAUSE.len, cid);
      exec_cd(Q_COMMIT.off, Q_COMMIT.len);
    }
    return 0;
  }

  // Choose target account: sticky (prior conversation if healthy) -> fallback round_robin
  let chosen = 0;
  if (is_sticky == 1) {
    let st_acc = 0;
    if (prep_cd(QC_STICKY.off, QC_STICKY.len, 1) == 0) {
      if (sqlitx::bind_int64(1, 1, rid) == SQLITE_OK && sqlitx::bind_int64(1, 2, cid) == SQLITE_OK) {
        if (sqlitx::step(1) == SQLITE_ROW) { st_acc = sqlitx::column_int64(1, 0); }
      }
      sqlitx::finalize(1);
    }
    if (st_acc > 0) {
      let hi = 0;
      while (hi < h_cnt) {
        if (ld64le(L_TMP2 + hi * 8) == st_acc) { chosen = st_acc; break; }
        hi += 1;
      }
    }
  }
  if (chosen == 0) {
    let ridx = rr_cur >= 0 ? (rr_cur % h_cnt) : 0;
    chosen = ld64le(L_TMP2 + ridx * 8);
  }

  // Only claim & enqueue when `acc` is the selected account for this recipient!
  if (chosen != acc) { return 3; }

  r = cp_enqueue(rid, acc, cid);
  if (r < 0) { return r; }
  ing_emit_inv(cp_conv_of(rid), XI_R_MSG.off, XI_R_MSG.len);
  return 1;
}
