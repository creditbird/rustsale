// RS #724: read-only rustsale.db lookup for incoming <receipt type="retry"> resends (textually included at the end of wa_db_bridge).
// Loads an outbound non-removed message (scoped to channel_account_id) and any stored CDN media reference into OB_REC / RR_* buffers.
// Never mutates messages, message_outbox_jobs, or message_attachments. Every parameter is bound.

data QRR_MSG str "SELECT m.id, m.conversation_id, cc.external_thread_id, cc.kind, m.content_type, m.text_content, m.content_json FROM messages m JOIN channel_conversations cc ON cc.id = m.conversation_id WHERE cc.channel_account_id = ?1 AND m.provider_message_id = ?2 AND m.direction = 'outbound' AND m.status <> 'removed' AND m.removed_at IS NULL AND m.content_type NOT IN ('system', 'call', 'recalled') ORDER BY m.id DESC LIMIT 1;";
data QRR_ATT str "SELECT a.attachment_type, a.mime_type, a.file_name, a.size_bytes, a.local_path, a.remote_url, json_extract(a.mj, '$.direct_path'), json_extract(a.mj, '$.media_key'), json_extract(a.mj, '$.file_sha256'), json_extract(a.mj, '$.file_enc_sha256'), CAST(COALESCE(json_extract(a.mj, '$.file_length'), a.size_bytes, 0) AS INTEGER) FROM (SELECT id, attachment_type, mime_type, file_name, size_bytes, local_path, remote_url, CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END AS mj FROM message_attachments WHERE message_id = ?1 AND remote_url IS NOT NULL ORDER BY id LIMIT 1) a;";
data QRR_LID str "SELECT 1 FROM whatsapp_lid_pn_mappings m WHERE (m.lid = ?1 OR m.lid = substr(?1, 1, instr(?1, '@') - 1)) AND (REPLACE(m.phone_e164, '+', '') || '@s.whatsapp.net') = ?2 LIMIT 1;";
data QRR_GPART str "SELECT 1 FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = ?1 AND cp.left_at IS NULL AND (ci.external_id = ?2 OR (ci.normalized_address IS NOT NULL AND (ci.normalized_address || '@s.whatsapp.net') = ?2) OR (?2 LIKE '%@lid' AND ci.normalized_address = (SELECT REPLACE(m.phone_e164, '+', '') FROM whatsapp_lid_pn_mappings m WHERE m.lid = ?2 OR m.lid = substr(?2, 1, instr(?2, '@') - 1) LIMIT 1))) LIMIT 1;";

// Read-only lookup of outbound message `pmid_sp` for account `acc`.
// Optional `from_sp` (bare @lid of 1:1 requester) checks whatsapp_lid_pn_mappings -> RR_LIDMAP.
// Optional `part_sp` (bare participant of group requester) checks conversation_participants -> RR_GPART.
// Fills OB_REC + RR_MK_B/RR_SH_B/RR_ES_B/RR_DP_B/RR_MFLEN. Returns 1 found / 0 not found / <0 SQL error.
export func db_rr_load(acc, pmid_sp, from_sp, part_sp) {
  if (acc <= 0 || pmid_sp == 0 || sp_len(pmid_sp) == 0) { return 0; }
  if (db_open() < 0) { return WADB_ERR_SQL; }
  st64le(OB_SP, OB_STR);
  zero(OB_REC, 0xB0);
  st64le(OB_ACC, acc);
  zero(RR_MK_B, 128);
  zero(RR_SH_B, 128);
  zero(RR_ES_B, 128);
  st64le(RR_MKL, 0);
  st64le(RR_SHL, 0);
  st64le(RR_ESL, 0);
  st64le(RR_DPL, 0);
  st64le(RR_MFLEN, 0);
  st64le(RR_LIDMAP, 0);
  st64le(RR_GPART, 0);
  if (prep_cd(QRR_MSG.off, QRR_MSG.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = bind_span(1, 2, sp_off(pmid_sp), sp_len(pmid_sp)); }
  let found = 0;
  if (r >= 0) {
    let s = sqlitx::step(1);
    if (s == SQLITE_ROW) {
      found = 1;
      st64le(OB_MID, sqlitx::column_int64(1, 0));
      st64le(OB_CID, sqlitx::column_int64(1, 1));
      st64le(OB_THREAD, ob_col(1, 2));
      st64le(OB_KIND, ob_col(1, 3));
      st64le(OB_CTYPE, ob_col(1, 4));
      st64le(OB_TEXT, ob_col(1, 5));
      st64le(OB_CJSON, ob_col(1, 6));
    } else if (s != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (found == 0 || ld64le(OB_THREAD) == 0) { return 0; }
  // Attachment + stored CDN media reference (if any)
  if (prep_cd(QRR_ATT.off, QRR_ATT.len, 1) < 0) { return WADB_ERR_SQL; }
  r = sqlitx::bind_int64(1, 1, ld64le(OB_MID)) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0 && sqlitx::step(1) == SQLITE_ROW) {
    st64le(OB_HASATT, 1);
    st64le(OB_ATYPE, ob_col(1, 0));
    st64le(OB_AMIME, ob_col(1, 1));
    st64le(OB_AFNAME, ob_col(1, 2));
    st64le(OB_ASIZE, sqlitx::column_int64(1, 3));
    st64le(OB_APATH, ob_col(1, 4));
    st64le(OB_MURL, ob_col(1, 5));
    let dl = mw_col(1, 6, RR_DP_B, 2000);
    if (dl > 0) { st64le(RR_DPL, dl); }
    let kl = mw_col(1, 7, RR_MK_B, 120);
    if (kl > 0) { st64le(RR_MKL, kl); }
    let sl = mw_col(1, 8, RR_SH_B, 120);
    if (sl > 0) { st64le(RR_SHL, sl); }
    let el = mw_col(1, 9, RR_ES_B, 120);
    if (el > 0) { st64le(RR_ESL, el); }
    st64le(RR_MFLEN, sqlitx::column_int64(1, 10));
  }
  sqlitx::finalize(1);
  if (r < 0) { zero(RR_MK_B, 128); return r; }
  // Optional LID -> PN mapping authorization check (direct chats)
  if (from_sp != 0 && sp_len(from_sp) > 0) {
    let th = ld64le(OB_THREAD);
    if (prep_cd(QRR_LID.off, QRR_LID.len, 1) == 0) {
      let lr = bind_span(1, 1, sp_off(from_sp), sp_len(from_sp));
      if (lr >= 0) { lr = bind_span(1, 2, sp_off(th), sp_len(th)); }
      if (lr >= 0 && sqlitx::step(1) == SQLITE_ROW) { st64le(RR_LIDMAP, 1); }
      sqlitx::finalize(1);
    }
  }
  // Optional group participant authorization check (group chats)
  if (part_sp != 0 && sp_len(part_sp) > 0) {
    if (prep_cd(QRR_GPART.off, QRR_GPART.len, 1) == 0) {
      let gr = sqlitx::bind_int64(1, 1, ld64le(OB_CID)) == SQLITE_OK ? 0 : WADB_ERR_SQL;
      if (gr >= 0) { gr = bind_span(1, 2, sp_off(part_sp), sp_len(part_sp)); }
      if (gr >= 0 && sqlitx::step(1) == SQLITE_ROW) { st64le(RR_GPART, 1); }
      sqlitx::finalize(1);
    }
  }
  return 1;
}
