// RS #499 M4: Telegram inbound/peer/dialog/delete/read-receipt/reaction persistence into rustsale.db
// (textually included into tgw_db.wl). All message-derived values travel through bound parameters into TEMP table `tg_in`;
// zero SQL string interpolation. Never creates permanent tables.

data QT_INIT str "CREATE TEMP TABLE IF NOT EXISTS tg_in (acct INTEGER, did INTEGER, ckind INTEGER, chat TEXT, sender TEXT, name TEXT, uname TEXT, phone TEXT, pmid TEXT, ts INTEGER, fl INTEGER, qid TEXT, edate INTEGER, txt TEXT, ctype TEXT, atype TEXT, mime TEXT, fname TEXT, fsize INTEGER, lpath TEXT, meta TEXT, emoji TEXT, title TEXT, mute_u INTEGER, cid INTEGER, sid INTEGER, mid INTEGER, lead_id INTEGER, iso TEXT, nowiso TEXT, eiso TEXT, rto INTEGER, rsid INTEGER, seq INTEGER); DELETE FROM tg_in;";
data QT_INS str "INSERT INTO tg_in (acct, did, ckind, chat, sender, name, uname, phone, pmid, ts, fl, qid, edate, txt, ctype, atype, mime, fname, fsize, lpath, meta, emoji, title, mute_u) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24);";

// Peer upsert: users -> channel_identities (+ lead phone match if unique) + direct conversation title fill;
// groups/supergroups/channels -> channel_conversations title upsert.
data QT_PEER str "UPDATE tg_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'); UPDATE tg_in SET lead_id = (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(x.id) END FROM (SELECT id, CASE WHEN substr(d, 1, 2) = '00' THEN substr(d, 3) WHEN substr(d, 1, 1) = '0' THEN '84' || substr(d, 2) ELSE d END AS dn FROM (SELECT id, REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone), ' ', ''), '+', ''), '-', ''), '.', ''), '(', ''), ')', '') AS d FROM leads WHERE phone IS NOT NULL)) x WHERE x.dn = tg_in.phone) WHERE phone IS NOT NULL AND phone <> '' AND ckind = 0; INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) SELECT lead_id, 'telegram', acct, 'telegram_user', sender, COALESCE(NULLIF(phone, ''), NULLIF(uname, '')), COALESCE(NULLIF(TRIM(name), ''), CASE WHEN uname IS NOT NULL AND uname <> '' THEN '@' || uname ELSE sender END), CASE WHEN lead_id IS NOT NULL THEN 'phone_match' ELSE 'unlinked' END, nowiso, nowiso FROM tg_in WHERE ckind = 0 AND sender IS NOT NULL AND sender <> '' ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO UPDATE SET lead_id = COALESCE(excluded.lead_id, channel_identities.lead_id), normalized_address = COALESCE(excluded.normalized_address, channel_identities.normalized_address), display_name = CASE WHEN excluded.display_name IS NOT NULL AND TRIM(excluded.display_name) <> '' THEN excluded.display_name ELSE channel_identities.display_name END, link_source = CASE WHEN excluded.lead_id IS NOT NULL THEN excluded.link_source ELSE channel_identities.link_source END, updated_at = excluded.updated_at; UPDATE channel_conversations SET title = (SELECT COALESCE(NULLIF(TRIM(name), ''), CASE WHEN uname IS NOT NULL AND uname <> '' THEN '@' || uname END) FROM tg_in), updated_at = (SELECT nowiso FROM tg_in) WHERE channel_account_id = (SELECT acct FROM tg_in) AND external_thread_id = (SELECT chat FROM tg_in) AND kind = 'direct' AND (SELECT ckind FROM tg_in) = 0 AND (SELECT COALESCE(NULLIF(TRIM(name), ''), NULLIF(TRIM(uname), '')) FROM tg_in) IS NOT NULL; INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, status, last_message_at, last_synced_at, created_at, updated_at) SELECT acct, chat, CASE ckind WHEN 2 THEN 'newsletter' ELSE 'group' END, COALESCE(NULLIF(TRIM(title), ''), 'Telegram Group'), NULL, 'active', NULL, nowiso, nowiso, nowiso FROM tg_in WHERE ckind IN (1, 2) AND chat IS NOT NULL AND chat <> '' ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET title = CASE WHEN excluded.title IS NOT NULL AND excluded.title <> 'Telegram Group' THEN excluded.title ELSE channel_conversations.title END, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at;";

// Dialog metadata upsert (ensures 0-message dialogs appear, respects Telegram folder_id=1 archived, keeps CRM local pins untouched).
data QT_DLG str "UPDATE tg_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'); INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, status, last_message_at, last_synced_at, is_pinned, pinned_at, is_muted, muted_until, created_at, updated_at) SELECT acct, chat, CASE ckind WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END, COALESCE((SELECT i.display_name FROM channel_identities i WHERE i.channel = 'telegram' AND i.channel_account_id = tg_in.acct AND i.identity_namespace = 'telegram_user' AND i.external_id = tg_in.chat LIMIT 1), COALESCE(NULLIF(TRIM(title), ''), CASE WHEN ckind = 0 THEN 'Telegram ' || chat ELSE 'Telegram Group' END)), NULL, CASE WHEN (fl & 16) <> 0 THEN 'archived' ELSE 'active' END, NULL, nowiso, 0, NULL, CASE WHEN (fl & 8) <> 0 THEN 1 ELSE 0 END, CASE WHEN mute_u > 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', mute_u, 'unixepoch') ELSE NULL END, nowiso, nowiso FROM tg_in WHERE chat IS NOT NULL AND chat <> '' ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET status = CASE WHEN excluded.status = 'archived' THEN 'archived' ELSE channel_conversations.status END, is_muted = excluded.is_muted, muted_until = excluded.muted_until, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at;";

// Message A: conversation, sender identity, participant, reply resolution.
data QT_MA str "UPDATE tg_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), iso = strftime('%Y-%m-%dT%H:%M:%fZ', CASE WHEN ts > 0 THEN ts ELSE CAST(strftime('%s','now') AS INTEGER) END, 'unixepoch'), eiso = CASE WHEN edate > 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', edate, 'unixepoch') ELSE NULL END; UPDATE tg_in SET title = COALESCE(NULLIF(TRIM(title), ''), (SELECT i.display_name FROM channel_identities i WHERE i.channel = 'telegram' AND i.channel_account_id = tg_in.acct AND i.identity_namespace = 'telegram_user' AND i.external_id = tg_in.chat LIMIT 1), CASE WHEN ckind = 0 THEN 'Telegram ' || chat WHEN ckind = 2 THEN 'Telegram Channel' ELSE 'Telegram Group' END); INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, status, last_message_at, last_synced_at, created_at, updated_at) SELECT acct, chat, CASE ckind WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END, title, NULL, 'active', iso, nowiso, nowiso, nowiso FROM tg_in WHERE chat IS NOT NULL AND chat <> '' ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET title = CASE WHEN channel_conversations.title IS NULL OR TRIM(channel_conversations.title) = '' OR channel_conversations.title LIKE 'Telegram %' THEN excluded.title ELSE channel_conversations.title END, last_message_at = CASE WHEN excluded.last_message_at IS NOT NULL AND (channel_conversations.last_message_at IS NULL OR excluded.last_message_at > channel_conversations.last_message_at) THEN excluded.last_message_at ELSE channel_conversations.last_message_at END, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at; UPDATE tg_in SET cid = (SELECT c.id FROM channel_conversations c WHERE c.channel_account_id = tg_in.acct AND c.external_thread_id = tg_in.chat AND c.kind = CASE tg_in.ckind WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END LIMIT 1); INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) SELECT NULL, 'telegram', acct, 'telegram_user', sender, NULL, COALESCE(NULLIF(TRIM(name), ''), 'Telegram ' || sender), 'unlinked', nowiso, nowiso FROM tg_in WHERE ckind <> 2 AND sender IS NOT NULL AND sender <> '' AND (fl & 1) = 0 ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO NOTHING; UPDATE tg_in SET sid = (SELECT i.id FROM channel_identities i WHERE i.channel = 'telegram' AND i.channel_account_id = tg_in.acct AND i.identity_namespace = 'telegram_user' AND i.external_id = tg_in.sender LIMIT 1) WHERE sender IS NOT NULL AND sender <> ''; INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) SELECT cid, sid, 'member', nowiso FROM tg_in WHERE cid IS NOT NULL AND sid IS NOT NULL AND (fl & 1) = 0 ON CONFLICT(conversation_id, identity_id) DO NOTHING; UPDATE tg_in SET rto = (SELECT m.id FROM messages m WHERE m.conversation_id = tg_in.cid AND m.provider_message_id = tg_in.qid LIMIT 1) WHERE qid IS NOT NULL AND qid <> '' AND cid IS NOT NULL; UPDATE tg_in SET rsid = (SELECT m.sender_identity_id FROM messages m WHERE m.id = tg_in.rto) WHERE rto IS NOT NULL;";

// Message B: message upsert + attachment upsert.
data QT_MB str "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp, ingested_at, status, sent_at, edited_at, reply_to_message_id, reply_sender_identity_id) SELECT cid, CASE WHEN fl & 1 THEN NULL ELSE sid END, CASE WHEN fl & 1 THEN 'outbound' ELSE 'inbound' END, pmid, COALESCE(NULLIF(ctype, ''), 'text'), COALESCE(txt, ''), '{}', '{}', iso, nowiso, CASE WHEN fl & 1 THEN 'sent' ELSE 'received' END, CASE WHEN fl & 1 THEN iso ELSE NULL END, eiso, rto, rsid FROM tg_in WHERE cid IS NOT NULL AND pmid IS NOT NULL AND pmid <> '' ON CONFLICT(conversation_id, provider_message_id) WHERE provider_message_id IS NOT NULL DO UPDATE SET provider_timestamp = COALESCE(messages.provider_timestamp, excluded.provider_timestamp), text_content = CASE WHEN excluded.edited_at IS NOT NULL OR excluded.text_content <> '' THEN excluded.text_content ELSE messages.text_content END, edited_at = COALESCE(excluded.edited_at, messages.edited_at), reply_to_message_id = COALESCE(messages.reply_to_message_id, excluded.reply_to_message_id), reply_sender_identity_id = COALESCE(messages.reply_sender_identity_id, excluded.reply_sender_identity_id); UPDATE tg_in SET mid = (SELECT m.id FROM messages m WHERE m.conversation_id = tg_in.cid AND m.provider_message_id = tg_in.pmid LIMIT 1) WHERE cid IS NOT NULL; UPDATE message_attachments SET file_name = COALESCE((SELECT fname FROM tg_in), file_name), mime_type = COALESCE((SELECT mime FROM tg_in), mime_type), size_bytes = COALESCE((SELECT NULLIF(fsize, 0) FROM tg_in), size_bytes), local_path = COALESCE((SELECT lpath FROM tg_in), local_path), metadata_json = json_patch(COALESCE(NULLIF(metadata_json, ''), '{}'), COALESCE((SELECT meta FROM tg_in), '{}')) WHERE message_id = (SELECT mid FROM tg_in WHERE atype IS NOT NULL AND atype <> '') AND attachment_type = (SELECT atype FROM tg_in); INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) SELECT mid, atype, fname, mime, NULLIF(fsize, 0), lpath, COALESCE(meta, '{}'), nowiso FROM tg_in WHERE atype IS NOT NULL AND atype <> '' AND mid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = tg_in.mid AND a.attachment_type = tg_in.atype);";

// Message C: conversation_deltas row + camelCase payload_json (exact ConversationMessageDeltaEvent shape + top-level channelAccountId).
data QT_DELTA str "UPDATE tg_in SET lead_id = COALESCE(lead_id, (SELECT ci.lead_id FROM channel_identities ci JOIN conversation_participants cp ON cp.identity_id = ci.id WHERE cp.conversation_id = tg_in.cid AND ci.lead_id IS NOT NULL LIMIT 1)); INSERT INTO conversation_deltas (conversation_id, lead_id, channel, message_id, event_type, payload_json, created_at_ms) SELECT cid, lead_id, 'telegram', mid, 'message', '{}', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) FROM tg_in WHERE mid IS NOT NULL AND cid IS NOT NULL ON CONFLICT(message_id, event_type) DO UPDATE SET created_at_ms = excluded.created_at_ms; UPDATE tg_in SET seq = (SELECT d.sequence FROM conversation_deltas d WHERE d.message_id = tg_in.mid AND d.event_type = 'message') WHERE mid IS NOT NULL; UPDATE conversation_deltas SET payload_json = (SELECT json_object('sequence', w.seq, 'conversationId', w.cid, 'channelAccountId', c.channel_account_id, 'leadId', w.lead_id, 'channel', 'telegram', 'message', json_object('id', m.id, 'providerMessageId', m.provider_message_id, 'conversationId', m.conversation_id, 'channelAccountId', c.channel_account_id, 'channel', 'telegram', 'accountDisplayName', ca.display_name, 'senderIdentityId', m.sender_identity_id, 'senderExternalId', ci.external_id, 'senderDisplayName', ci.display_name, 'senderAvatarUrl', NULLIF(TRIM(ci.avatar_url), ''), 'direction', m.direction, 'contentType', m.content_type, 'textContent', m.text_content, 'content', json('{}'), 'occurredAt', COALESCE(m.provider_timestamp, m.ingested_at), 'status', m.status, 'removedAt', m.removed_at, 'errorMessage', m.error_message, 'replyToMessageId', m.reply_to_message_id, 'attachments', json(COALESCE((SELECT json_group_array(json_object('id', a.id, 'mediaType', a.attachment_type, 'mimeType', a.mime_type, 'fileName', a.file_name, 'sizeBytes', a.size_bytes, 'remoteUrl', a.remote_url, 'thumbnailUrl', a.thumbnail_url, 'localPath', NULLIF(TRIM(a.local_path), ''), 'width', json_extract(a.metadata_json, '$.width'), 'height', json_extract(a.metadata_json, '$.height'), 'durationSeconds', json_extract(a.metadata_json, '$.duration'))) FROM message_attachments a WHERE a.message_id = m.id), '[]')), 'replyTarget', NULL, 'reactions', json('[]'), 'batchIndex', m.batch_index, 'sendBatch', NULL, 'mentions', json('[]')), 'emittedAtMs', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) FROM tg_in w JOIN messages m ON m.id = w.mid JOIN channel_conversations c ON c.id = m.conversation_id JOIN channel_accounts ca ON ca.id = c.channel_account_id LEFT JOIN channel_identities ci ON ci.id = m.sender_identity_id) WHERE sequence = (SELECT seq FROM tg_in WHERE seq IS NOT NULL);";

// Delete/recall message by provider_message_id (preserve original text_content for CRM audit/history).
data QT_DEL str "UPDATE tg_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'); UPDATE tg_in SET mid = (SELECT m.id FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = tg_in.acct AND (tg_in.chat IS NULL OR tg_in.chat = '' OR c.external_thread_id = tg_in.chat) AND m.provider_message_id = tg_in.pmid LIMIT 1); UPDATE tg_in SET cid = (SELECT conversation_id FROM messages WHERE id = tg_in.mid) WHERE mid IS NOT NULL; UPDATE messages SET status = 'removed', removed_at = COALESCE(removed_at, (SELECT nowiso FROM tg_in)) WHERE id = (SELECT mid FROM tg_in);";

// Read outbox receipt: mark outbound messages <= max_id as 'read'.
data QT_READO str "UPDATE tg_in SET cid = (SELECT c.id FROM channel_conversations c WHERE c.channel_account_id = tg_in.acct AND c.external_thread_id = tg_in.chat LIMIT 1); UPDATE messages SET status = 'read' WHERE conversation_id = (SELECT cid FROM tg_in) AND direction = 'outbound' AND status IN ('sending', 'queued', 'pending', 'sent', 'delivered') AND CAST(provider_message_id AS INTEGER) > 0 AND CAST(provider_message_id AS INTEGER) <= (SELECT CAST(pmid AS INTEGER) FROM tg_in);";

data QT_IDS str "SELECT COALESCE(cid, 0), COALESCE(mid, 0) FROM tg_in;";
data QT_SELP str "SELECT payload_json FROM conversation_deltas WHERE sequence = (SELECT seq FROM tg_in);";
data QT_NLK str "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'channel_conversations' AND sql LIKE '%''newsletter''%';";

data XT_DELTA str "{\"event\":\"conversation-message-delta\",\"data\":";
data XT_INV1 str "{\"event\":\"conversation-invalidated\",\"data\":{\"conversationId\":";
data XT_INV_ACC str ",\"channelAccountId\":";
data XT_INV2 str ",\"channel\":\"telegram\",\"reason\":\"";
data XT_INV3 str "\"}}";
data XT_R_MSG str "message";
data XT_R_HIST str "history_sync";
data XT_R_RCPT str "receipt";
data XT_R_ACCT str "account_status";

func exec_script(o, n) {
  let st = o; let i = o; let e = o + n;
  while (i < e) {
    if (cd[i] == 59) {
      if (exec_cd(st, i - st + 1) < 0) { return TGDB_ERR_SQL; }
      st = i + 1;
    }
    i += 1;
  }
  return 0;
}

func tg_emit_inv_acc(cid, acc, rd, rn) {
  let p = ap_cd(L_EVT, XT_INV1.off, XT_INV1.len);
  p = ap_i(p, cid);
  if (acc > 0) {
    p = ap_cd(p, XT_INV_ACC.off, XT_INV_ACC.len);
    p = ap_i(p, acc);
  }
  p = ap_cd(p, XT_INV2.off, XT_INV2.len);
  p = ap_cd(p, rd, rn);
  p = ap_cd(p, XT_INV3.off, XT_INV3.len);
  return emit_line(L_EVT, p - L_EVT);
}

func tg_emit_inv(cid, rd, rn) {
  let acc = ld64le(SUP_ACC);
  if (acc <= 0) { acc = ld64le(ST_PIN_ACC); }
  return tg_emit_inv_acc(cid, acc, rd, rn);
}

func tg_emit_delta() {
  if (prep_cd(QT_SELP.off, QT_SELP.len, 3) < 0) { return 0; }
  let sent = 0;
  if (sqlitx::step(3) == SQLITE_ROW) {
    let n = sqlitx::column_text(3, 0);
    if (n > 0 && n < EVT_CAP - 200) {
      let p = ap_cd(L_EVT, XT_DELTA.off, XT_DELTA.len);
      cpy_sqlb(p, n);
      p += n;
      mem[p] = 125;
      p += 1;
      emit_line(L_EVT, p - L_EVT);
      sent = 1;
    } else if (n > 0) {
      sqlb_wipe(n);
    }
  }
  sqlitx::finalize(3);
  return sent;
}

func tg_in_ids(out) {
  st64le(out, 0); st64le(out + 8, 0);
  if (prep_cd(QT_IDS.off, QT_IDS.len, 2) < 0) { return 0; }
  if (sqlitx::step(2) == SQLITE_ROW) {
    st64le(out, sqlitx::column_int64(2, 0));
    st64le(out + 8, sqlitx::column_int64(2, 1));
  }
  sqlitx::finalize(2);
  return 0;
}

func in_sp(idx, slotaddr) {
  let s = ld64le(slotaddr);
  return bind_span(1, idx, sp_off(s), sp_len(s));
}
func in_i(idx, slotaddr) { return sqlitx::bind_int64(1, idx, ld64le(slotaddr)) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }

func tg_in_stage() {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_script(QT_INIT.off, QT_INIT.len) < 0) { return TGDB_ERR_SQL; }
  let r = prep_cd(QT_INS.off, QT_INS.len, 1);
  if (r >= 0) { r = in_i(1, IN_ACC); }
  if (r >= 0) { r = in_i(2, IN_DID); }
  if (r >= 0) { r = in_i(3, IN_KIND); }
  if (r >= 0) { r = in_sp(4, IN_CHAT); }
  if (r >= 0) { r = in_sp(5, IN_SENDER); }
  if (r >= 0) { r = in_sp(6, IN_NAME); }
  if (r >= 0) { r = in_sp(7, IN_USER); }
  if (r >= 0) { r = in_sp(8, IN_PHONE); }
  if (r >= 0) { r = in_sp(9, IN_PMID); }
  if (r >= 0) { r = in_i(10, IN_DATE); }
  if (r >= 0) { r = in_i(11, IN_FLAGS); }
  if (r >= 0) { r = in_sp(12, IN_QID); }
  if (r >= 0) { r = in_i(13, IN_EDATE); }
  if (r >= 0) { r = in_sp(14, IN_TEXT); }
  if (r >= 0) { r = in_sp(15, IN_CTYPE); }
  if (r >= 0) { r = in_sp(16, IN_ATYPE); }
  if (r >= 0) { r = in_sp(17, IN_MIME); }
  if (r >= 0) { r = in_sp(18, IN_FNAME); }
  if (r >= 0) { r = in_i(19, IN_SIZE); }
  if (r >= 0) { r = in_sp(20, IN_LPATH); }
  if (r >= 0) { r = in_sp(21, IN_META); }
  if (r >= 0) { r = in_sp(22, IN_EMOJI); }
  if (r >= 0) { r = in_sp(23, IN_TITLE); }
  if (r >= 0) { r = in_i(24, IN_MUTE); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(1);
  return r;
}

// Fallback newsletter -> group when the DB schema predates 'newsletter' in channel_conversations.kind CHECK.
func nl_fallback() {
  if (ld64le(IN_KIND) != 2) { return 0; }
  if (prep_cd(QT_NLK.off, QT_NLK.len, 3) < 0) { return 0; }
  let miss = 0;
  if (sqlitx::step(3) == SQLITE_ROW && sqlitx::column_int64(3, 0) == 0) { miss = 1; }
  sqlitx::finalize(3);
  if (miss) { st64le(IN_KIND, 1); }
  return miss;
}

export func db_ingest_peer() {
  nl_fallback();
  let r = tg_in_stage();
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  r = exec_script(QT_PEER.off, QT_PEER.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

export func db_ingest_dialog() {
  nl_fallback();
  let r = tg_in_stage();
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  r = exec_script(QT_DLG.off, QT_DLG.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

// Ingests a Telegram message (or edit) from L_IN_REC. emit_ev != 0 writes conversation_deltas and emits NDJSON events.
export func db_ingest_msg(emit_ev) {
  nl_fallback();
  let r = tg_in_stage();
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  r = exec_script(QT_MA.off, QT_MA.len);
  if (r >= 0) { r = exec_script(QT_MB.off, QT_MB.len); }
  if (r >= 0 && emit_ev != 0) { r = exec_script(QT_DELTA.off, QT_DELTA.len); }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  let ids = L_TMP2 + 3500;
  tg_in_ids(ids);
  let cid = ld64le(ids);
  let mid = ld64le(ids + 8);
  st64le(IN_OUT_CID, cid);
  st64le(IN_OUT_MID, mid);
  if (emit_ev != 0 && mid > 0) {
    tg_emit_delta();
    tg_emit_inv_acc(cid, ld64le(IN_ACC), XT_R_MSG.off, XT_R_MSG.len);
  }
  return 0;
}

export func db_ingest_del() {
  let r = tg_in_stage();
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  r = exec_script(QT_DEL.off, QT_DEL.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  let ids = L_TMP2 + 3500;
  tg_in_ids(ids);
  if (ld64le(ids + 8) > 0) { tg_emit_inv_acc(ld64le(ids), ld64le(IN_ACC), XT_R_MSG.off, XT_R_MSG.len); }
  return 0;
}

export func db_ingest_read_out() {
  let r = tg_in_stage();
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  r = exec_script(QT_READO.off, QT_READO.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  let ids = L_TMP2 + 3500;
  tg_in_ids(ids);
  if (ld64le(ids) > 0) { tg_emit_inv_acc(ld64le(ids), ld64le(IN_ACC), XT_R_RCPT.off, XT_R_RCPT.len); }
  return 0;
}

export func db_emit_hist_inv() { return tg_emit_inv(0, XT_R_HIST.off, XT_R_HIST.len); }
export func db_emit_acct_inv() { return tg_emit_inv(0, XT_R_ACCT.off, XT_R_ACCT.len); }
export func db_emit_acct_inv_acc(acc) { return tg_emit_inv_acc(0, acc, XT_R_ACCT.off, XT_R_ACCT.len); }
