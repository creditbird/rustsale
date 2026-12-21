// RS #529: rustsale.db side of conversationNetwork.downloadWhatsappMedia (textually included at the end of wa_db_bridge).
// Reads the E2E media descriptor of ONE WhatsApp attachment (the JSON the ingest wrote into message_attachments.metadata_json: media_key,
// direct_path, file_sha256, file_enc_sha256, all base64 / path text) and records the decrypted spool file. The attachment id is bound; no
// attachment byte is ever interpolated into SQL. Rows of other channels are never returned (join on a WhatsApp channel account).

data Q_MW_GET str "SELECT json_extract(a.mj, '$.media_key'), json_extract(a.mj, '$.direct_path'), json_extract(a.mj, '$.file_sha256'), json_extract(a.mj, '$.file_enc_sha256'), a.attachment_type, a.mime_type, a.local_path, a.size_bytes FROM (SELECT id, message_id, attachment_type, mime_type, local_path, size_bytes, CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END AS mj FROM message_attachments WHERE id = ?1) a JOIN messages m ON m.id = a.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id AND ca.channel = 'whatsapp';";
data Q_MW_SET str "UPDATE message_attachments SET local_path = ?2, mime_type = COALESCE(NULLIF(mime_type, ''), NULLIF(?3, '')) WHERE id = ?1;";

// column text of `slot` -> mem[dst..) (NUL-terminated), at most cap bytes. Returns its length, 0 when NULL / empty, -1 when it does not fit.
func mw_col(slot, col, dst, cap) {
  let n = sqlitx::column_text(slot, col);
  if (n <= 0) { return 0; }
  if (n >= cap) { sqlb_wipe(n); return 0 - 1; }
  cpy_sqlb(dst, n);
  mem[dst + n] = 0;
  return n;
}

// Loads the descriptor of attachment `aid` into the MW_* buffers. 1 found, 0 not a WhatsApp attachment / unknown, WADB_ERR_SQL on error,
// -2 when a text column does not fit its buffer. The media key text is wiped from the SQL buffer as soon as it was copied.
export func db_media_get(aid) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  zero(MW_KB, 128); zero(MW_SB, 128); zero(MW_EB, 128);
  zero(MW_MIME, 256); zero(MW_TYPE, 64); zero(MW_LP, 2048);
  st64le(MW_LPL, 0); st64le(MW_MIL, 0); st64le(MW_TYL, 0); st64le(MW_SZ, 0);
  st64le(MW_KBL, 0); st64le(MW_SBL, 0); st64le(MW_EBL, 0);
  st64le(HS_DPL, 0);
  if (prep_cd(Q_MW_GET.off, Q_MW_GET.len, 1) < 0) { return WADB_ERR_SQL; }
  let r = sqlitx::bind_int64(1, 1, aid) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r < 0) { sqlitx::finalize(1); return r; }
  let sr = sqlitx::step(1);
  if (sr == SQLITE_DONE) { sqlitx::finalize(1); return 0; }
  if (sr != SQLITE_ROW) { sqlitx::finalize(1); return WADB_ERR_SQL; }
  let bad = 0;
  let kl = mw_col(1, 0, MW_KB, 120);
  if (kl < 0) { bad = 1; kl = 0; }
  st64le(MW_KBL, kl);
  let dl = mw_col(1, 1, HS_ADP, 2001);
  if (dl < 0) { bad = 1; dl = 0; }
  st64le(HS_DPL, dl);
  let sl = mw_col(1, 2, MW_SB, 120);
  if (sl < 0) { bad = 1; sl = 0; }
  st64le(MW_SBL, sl);
  let el = mw_col(1, 3, MW_EB, 120);
  if (el < 0) { bad = 1; el = 0; }
  st64le(MW_EBL, el);
  let tl = mw_col(1, 4, MW_TYPE, 60);
  if (tl < 0) { bad = 1; tl = 0; }
  st64le(MW_TYL, tl);
  let ml = mw_col(1, 5, MW_MIME, 200);
  if (ml < 0) { bad = 1; ml = 0; }
  st64le(MW_MIL, ml);
  let ll = mw_col(1, 6, MW_LP, 2000);
  if (ll < 0) { bad = 1; ll = 0; }
  st64le(MW_LPL, ll);
  st64le(MW_SZ, sqlitx::column_int64(1, 7));
  sqlitx::finalize(1);
  if (bad != 0) { zero(MW_KB, 128); return 0 - 2; }
  return 1;
}

// Records the decrypted file: local_path (+ mime type when the row has none). 0 / WADB_ERR_SQL.
export func db_media_set(aid, path_sp, mime_sp) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_MW_SET.off, Q_MW_SET.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, aid) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(1, 2, sp_off(path_sp), sp_len(path_sp)); }
  if (r >= 0) { r = bind_span(1, 3, sp_off(mime_sp), sp_len(mime_sp)); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  return exec_cd(Q_COMMIT.off, Q_COMMIT.len);
}
