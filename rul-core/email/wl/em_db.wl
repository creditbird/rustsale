module em_db;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: SQLite schema/migration, email.* CRUD, RFC 5322 inbound ingest & threading,
// outbox claim/complete/fail, and conversationNetwork/conversationActions DB operations.

region mem "em.mem" 0 u8 33554432 import;
region io "em.io" 1 u8 50331648 import;
region aux "em.aux" 2 u8 65536 import;
region st "em.st" 3 i64 8192 import;
region sql_h "sqlitx.handles" 4 i64 64 import;
region sql_s "sqlitx.sql" 5 u8 1048576 import;
region sql_b "sqlitx.buf" 6 u8 67108864 import;
region sql_n "sqlitx.null" 7 u8 16 import;
region sv_cfg "sv.cfg" 8 u8 16384 import;
region sv_name "sv.name" 9 u8 256 import;
region sv_val "sv.val" 10 u8 131072 import;
region sv_meta "sv.meta" 11 i64 64 import;
region b64_in "base64.in" 12 u8 67108864 import;
region b64_out "base64.out" 13 u8 67108864 import;
region j_src "json.src" 14 u8 4194304 import;
region j_tape "json.tape" 15 i64 4194304 import;
region j_stk "json.stack" 16 i64 256 import;
region j_out "json.out" 17 u8 4194304 import;
region sha_msg "sha256.msg" 18 u8 67108864 import;
region sha_key "sha256.key" 19 u8 65536 import;
region sha_out "sha256.out" 20 u8 4096 import;
region sha_st "sha256.state" 21 i64 256 import;
region tls_slots "tls.slots" 22 i64 256 import;
region tls_cipher "tls.cipher" 23 u8 1048576 import;
region tls_plain "tls.plain" 24 u8 1048576 import;
region tls_str "tls.str" 25 u8 8192 import;
region pxy_buf "pxy.buf" 26 u8 32768 import;
region pxy_st "pxy.st" 27 i64 256 import;

import sqlitx::init(0) @sql_h,sql_s,sql_b,sql_n;
import sqlitx::open(1) @sql_h,sql_s,sql_n;
import sqlitx::close(0) @sql_h;
import sqlitx::exec(1) @sql_h,sql_s,sql_n;
import sqlitx::wal_enable(0) @sql_h,sql_s,sql_n;
import sqlitx::prepare(2) @sql_h,sql_s,sql_n;
import sqlitx::bind_text(3) @sql_h,sql_b;
import sqlitx::bind_int64(3) @sql_h;
import sqlitx::bind_null(2) @sql_h;
import sqlitx::step(1) @sql_h;
import sqlitx::finalize(1) @sql_h;
import sqlitx::column_text(2) @sql_h,sql_b;
import sqlitx::column_int64(2) @sql_h;
import sqlitx::column_type(2) @sql_h;
import sqlitx::busy_timeout(1) @sql_h;
import em_vault::store_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::store_proxy_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::has_secret(1) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::delete_secret(1) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_oauth::peek_expiry(1) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::format_epoch_iso(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;

ffi c_last_rowid "libsqlite3.so.0" "sqlite3_last_insert_rowid" (i) -> i64;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;

data Q_BEGIN str "BEGIN IMMEDIATE;";
data Q_COMMIT str "COMMIT;";
data Q_ROLLBACK str "ROLLBACK;";
data Q_SEC_DEL str "PRAGMA secure_delete = ON;";
data Q_DDL_EMAIL str "CREATE TABLE IF NOT EXISTS email_accounts (channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT, legacy_smtp_server_id INTEGER UNIQUE, auth_type TEXT NOT NULL DEFAULT 'app_password' CHECK (auth_type IN ('app_password','oauth2_google','oauth2_microsoft')), from_email TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL DEFAULT 587, smtp_security TEXT NOT NULL DEFAULT 'STARTTLS', smtp_username TEXT NOT NULL DEFAULT '', imap_enabled INTEGER NOT NULL DEFAULT 0 CHECK (imap_enabled IN (0,1)), imap_host TEXT, imap_port INTEGER DEFAULT 993, imap_security TEXT DEFAULT 'TLS', imap_username TEXT, sync_folders_json TEXT NOT NULL DEFAULT '[\"INBOX\"]', last_uidvalidity INTEGER, last_uid INTEGER DEFAULT 0, signature_text TEXT DEFAULT '', secret_ref TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);";
data Q_DDL_ADC str "CREATE TABLE IF NOT EXISTS account_daily_counters (channel_account_id INTEGER NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE, day_utc TEXT NOT NULL, outbound_count INTEGER NOT NULL DEFAULT 0, cold_outbound_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, last_sent_at TEXT, PRIMARY KEY (channel_account_id, day_utc));";
data Q_CHK_COL_LBL str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'label';";
data Q_CHK_COL_CLR str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'color_tag';";
data Q_CHK_COL_DEF str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'is_default';";
data Q_CHK_COL_PSD str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'paused_at';";
data Q_CHK_COL_PXY str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'proxy_url';";
data Q_CHK_COL_RP str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'rate_policy_json';";
data Q_CHK_COL_HLT str "SELECT COUNT(*) FROM pragma_table_info('channel_accounts') WHERE name = 'health_json';";
data Q_ALT_LBL str "ALTER TABLE channel_accounts ADD COLUMN label TEXT;";
data Q_ALT_CLR str "ALTER TABLE channel_accounts ADD COLUMN color_tag TEXT NOT NULL DEFAULT 'slate';";
data Q_ALT_DEF str "ALTER TABLE channel_accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1));";
data Q_ALT_PSD str "ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT;";
data Q_ALT_PXY str "ALTER TABLE channel_accounts ADD COLUMN proxy_url TEXT;";
data Q_ALT_RP str "ALTER TABLE channel_accounts ADD COLUMN rate_policy_json TEXT NOT NULL DEFAULT '{}';";
data Q_ALT_HLT str "ALTER TABLE channel_accounts ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}';";
data Q_CHK_SMTP_TBL str "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'smtp_servers';";
data Q_MIG_PICK str "SELECT id, name, host, port, username, password, from_email, from_name, security, created_at FROM smtp_servers WHERE id NOT IN (SELECT legacy_smtp_server_id FROM email_accounts WHERE legacy_smtp_server_id IS NOT NULL) ORDER BY id ASC LIMIT 1;";
data Q_MIG_STALE_PW str "SELECT s.id, ea.channel_account_id, s.password FROM smtp_servers s JOIN email_accounts ea ON ea.legacy_smtp_server_id = s.id WHERE s.password IS NOT NULL AND s.password <> '' LIMIT 1;";
data Q_CLR_SMTP_PW str "UPDATE smtp_servers SET password = '' WHERE id = ?1;";

data Q_UPS_CA str "INSERT INTO channel_accounts (channel, provider_account_key, display_name, label, color_tag, enabled, connection_status, capabilities_json, self_external_id, created_at, updated_at) VALUES ('email', ?1, ?2, ?3, ?4, 1, 'connected', '{\"supportsSubject\":true,\"supportsCc\":true,\"maxFileSizeBytes\":26214400}', ?5, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel, provider_account_key) DO UPDATE SET display_name = COALESCE(NULLIF(excluded.display_name, ''), channel_accounts.display_name), label = COALESCE(excluded.label, channel_accounts.label), color_tag = COALESCE(NULLIF(excluded.color_tag, ''), channel_accounts.color_tag), enabled = 1, paused_at = NULL, connection_status = 'connected', self_external_id = excluded.self_external_id, updated_at = excluded.updated_at;";
data Q_UPD_CA_BY_ID str "UPDATE channel_accounts SET provider_account_key = ?2, display_name = ?3, label = ?4, color_tag = ?5, self_external_id = ?6, enabled = 1, paused_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'email';";
data Q_SEL_CA_BY_KEY str "SELECT id FROM channel_accounts WHERE channel = 'email' AND provider_account_key = ?1 LIMIT 1;";
data Q_UPS_EA str "INSERT INTO email_accounts (channel_account_id, legacy_smtp_server_id, auth_type, from_email, from_name, smtp_host, smtp_port, smtp_security, smtp_username, imap_enabled, imap_host, imap_port, imap_security, imap_username, sync_folders_json, signature_text, secret_ref, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id) DO UPDATE SET legacy_smtp_server_id = COALESCE(excluded.legacy_smtp_server_id, email_accounts.legacy_smtp_server_id), auth_type = excluded.auth_type, from_email = excluded.from_email, from_name = excluded.from_name, smtp_host = excluded.smtp_host, smtp_port = excluded.smtp_port, smtp_security = excluded.smtp_security, smtp_username = excluded.smtp_username, imap_enabled = excluded.imap_enabled, imap_host = excluded.imap_host, imap_port = excluded.imap_port, imap_security = excluded.imap_security, imap_username = excluded.imap_username, sync_folders_json = excluded.sync_folders_json, signature_text = excluded.signature_text, secret_ref = excluded.secret_ref, updated_at = excluded.updated_at;";
data Q_INS_SMTP str "INSERT INTO smtp_servers (name, host, port, username, password, from_email, from_name, security, created_at) VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, ?7, strftime('%Y-%m-%dT%H:%M:%fZ','now'));";
data Q_UPD_SMTP str "UPDATE smtp_servers SET name = ?2, host = ?3, port = ?4, username = ?5, password = '', from_email = ?6, from_name = ?7, security = ?8 WHERE id = ?1;";
data Q_GET_LEGACY_ID str "SELECT COALESCE(legacy_smtp_server_id, 0) FROM email_accounts WHERE channel_account_id = ?1 LIMIT 1;";

data Q_LIST_EMAIL str "SELECT ea.channel_account_id, COALESCE(ea.legacy_smtp_server_id, 0), COALESCE(ca.display_name, ''), COALESCE(ca.label, ''), COALESCE(ca.color_tag, 'slate'), COALESCE(ca.is_default, 0), COALESCE(ca.enabled, 0), COALESCE(ca.paused_at, ''), ea.auth_type, ea.from_email, COALESCE(ea.from_name, ''), ea.smtp_host, ea.smtp_port, ea.smtp_security, COALESCE(ea.smtp_username, ''), ea.imap_enabled, COALESCE(ea.imap_host, ''), COALESCE(ea.imap_port, 993), COALESCE(ea.imap_security, 'TLS'), COALESCE(ea.imap_username, ''), COALESCE(ea.sync_folders_json, '[\"INBOX\"]'), COALESCE(ea.signature_text, ''), COALESCE(ca.connection_status, 'disconnected'), COALESCE(ca.last_error, ''), COALESCE(ea.last_uidvalidity, 0), COALESCE(ea.last_uid, 0), COALESCE(ca.proxy_url, ''), COALESCE(ca.rate_policy_json, '{}'), COALESCE(ca.health_json, '{}') FROM email_accounts ea JOIN channel_accounts ca ON ca.id = ea.channel_account_id WHERE (?1 = 1 OR ca.enabled = 1) ORDER BY ca.is_default DESC, ea.channel_account_id ASC;";
data Q_GET_ONE_EMAIL str "SELECT ea.channel_account_id, COALESCE(ea.legacy_smtp_server_id, 0), COALESCE(ca.display_name, ''), COALESCE(ca.label, ''), COALESCE(ca.color_tag, 'slate'), COALESCE(ca.is_default, 0), COALESCE(ca.enabled, 0), COALESCE(ca.paused_at, ''), ea.auth_type, ea.from_email, COALESCE(ea.from_name, ''), ea.smtp_host, ea.smtp_port, ea.smtp_security, COALESCE(ea.smtp_username, ''), ea.imap_enabled, COALESCE(ea.imap_host, ''), COALESCE(ea.imap_port, 993), COALESCE(ea.imap_security, 'TLS'), COALESCE(ea.imap_username, ''), COALESCE(ea.sync_folders_json, '[\"INBOX\"]'), COALESCE(ea.signature_text, ''), COALESCE(ca.connection_status, 'disconnected'), COALESCE(ca.last_error, ''), COALESCE(ea.last_uidvalidity, 0), COALESCE(ea.last_uid, 0), COALESCE(ca.proxy_url, ''), COALESCE(ca.rate_policy_json, '{}'), COALESCE(ca.health_json, '{}') FROM email_accounts ea JOIN channel_accounts ca ON ca.id = ea.channel_account_id WHERE ea.channel_account_id = ?1 LIMIT 1;";
data Q_SET_CA_PROXY str "UPDATE channel_accounts SET proxy_url = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_SET_CA_CB str "UPDATE channel_accounts SET health_json = json_object('circuit_open',json('true'),'circuit_state','open','reason_code',?2,'reason_vi',?3,'reply_code',CASE WHEN ?4 > 0 THEN ?4 ELSE NULL END,'tripped_at',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'cooldown_until',CASE WHEN ?5 > 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?5 || ' seconds') ELSE NULL END,'consecutive_failures',COALESCE(CAST(json_extract(COALESCE(NULLIF(health_json,''),'{}'),'$.consecutive_failures') AS INTEGER),0)+1), connection_status = 'error', last_error = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_CLR_CA_CB str "UPDATE channel_accounts SET health_json = '{}', connection_status = 'connected', last_connected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_NOW_CLOCK str "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%H:%M','now','localtime');";
data S_OA_EXP_RC str "oauth_expired";
data S_AUTH_FAIL_RC str "smtp_auth_failed";
data S_PXY_MASK str "***";
data Q_RES_ACC_ID str "SELECT channel_account_id FROM email_accounts WHERE channel_account_id = ?1 OR legacy_smtp_server_id = ?1 LIMIT 1;";
data Q_ADC_GET str "SELECT outbound_count, cold_outbound_count, failed_count FROM account_daily_counters WHERE channel_account_id = ?1 AND day_utc = ?2 LIMIT 1;";
data Q_ADC_BUMP_OK str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, ?2, 1, ?3, 0, ?4) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET outbound_count = outbound_count + 1, cold_outbound_count = cold_outbound_count + ?3, last_sent_at = ?4;";
data Q_ADC_BUMP_FAIL str "INSERT INTO account_daily_counters (channel_account_id, day_utc, outbound_count, cold_outbound_count, failed_count, last_sent_at) VALUES (?1, ?2, 0, 0, 1, ?3) ON CONFLICT(channel_account_id, day_utc) DO UPDATE SET failed_count = failed_count + 1, last_sent_at = ?3;";
data Q_STICKY_LEAD str "SELECT cc.channel_account_id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE ca.channel = 'email' AND ci.lead_id = ?1 ORDER BY cc.last_message_at DESC, cc.id DESC LIMIT 1;";
data Q_HAS_PRIOR_CONV str "SELECT 1 FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cc.channel_account_id = ?1 AND ci.lead_id = ?2 LIMIT 1;";
data Q_GET_TPL str "SELECT COALESCE(name, ''), COALESCE(subject, ''), COALESCE(content, '') FROM email_templates WHERE id = ?1 LIMIT 1;";
data Q_GET_LEAD str "SELECT COALESCE(name, ''), COALESCE(company, ''), COALESCE(email, ''), COALESCE(phone, '') FROM leads WHERE id = ?1 LIMIT 1;";
data Q_INS_EOH str "INSERT INTO email_outreach_history (lead_id, template_id, smtp_id, status, error_message, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6);";
data Q_INS_ACT str "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, 'Email Outreach', ?2, ?3, 'System');";
data Q_UPD_LEAD_ACT str "UPDATE leads SET last_activity = ?1 WHERE id = ?2;";
data Q_FIND_DEL str "SELECT channel_account_id, COALESCE(legacy_smtp_server_id, 0) FROM email_accounts WHERE channel_account_id = ?1 OR legacy_smtp_server_id = ?1 LIMIT 1;";
data Q_DEL_EA str "DELETE FROM email_accounts WHERE channel_account_id = ?1;";
data Q_DEL_SMTP str "DELETE FROM smtp_servers WHERE id = ?1;";
data Q_DEACT_CA str "UPDATE channel_accounts SET enabled = 0, paused_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), connection_status = 'disconnected', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";

data Q_IMAP_ACCS str "SELECT ea.channel_account_id FROM email_accounts ea JOIN channel_accounts ca ON ca.id = ea.channel_account_id WHERE ea.imap_enabled = 1 AND ca.enabled = 1 AND ca.paused_at IS NULL AND ea.imap_host IS NOT NULL AND ea.imap_host <> '' ORDER BY ea.channel_account_id ASC LIMIT 15;";
data Q_UPD_CURSOR str "UPDATE email_accounts SET last_uidvalidity = ?2, last_uid = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel_account_id = ?1;";
data Q_SET_CA_OK str "UPDATE channel_accounts SET connection_status = 'connected', last_connected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_SET_CA_ERR str "UPDATE channel_accounts SET connection_status = 'error', last_error = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_GET_CURSOR str "SELECT COALESCE(last_uidvalidity, 0), COALESCE(last_uid, 0) FROM email_accounts WHERE channel_account_id = ?1 LIMIT 1;";

// Inbound ingest & RFC 5322 threading queries + RS #580 v2 backfill queries
data Q_DDL_META str "CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
data Q_GET_META str "SELECT value FROM app_metadata WHERE key = ?1 LIMIT 1;";
data Q_SET_META str "INSERT INTO app_metadata (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value;";
data Q_HAS_LEGACY_HTML str "SELECT 1 FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = ?1 AND m.direction = 'inbound' AND (m.content_json IS NULL OR instr(m.content_json, '\"htmlVersion\":2') = 0) LIMIT 1;";
data Q_DEDUP_MSG_V2 str "SELECT m.id, m.conversation_id, CASE WHEN instr(COALESCE(m.content_json, ''), '\"htmlVersion\":2') > 0 THEN 1 ELSE 0 END FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = ?1 AND m.provider_message_id = ?2 LIMIT 1;";
data Q_UPD_MSG_BF str "UPDATE messages SET text_content = ?2, content_json = ?3, provider_timestamp = COALESCE(NULLIF(?4, ''), provider_timestamp) WHERE id = ?1;";
data Q_HAS_ATT_PATH str "SELECT 1 FROM message_attachments WHERE message_id = ?1 AND local_path = ?2 LIMIT 1;";
data Q_UPD_ATT_META str "UPDATE message_attachments SET metadata_json = ?3 WHERE message_id = ?1 AND local_path = ?2 AND (metadata_json IS NULL OR instr(metadata_json, 'inlineCid') = 0);";
data Q_FIND_CONV_MID str "SELECT m.conversation_id FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = ?1 AND m.provider_message_id = ?2 ORDER BY m.id DESC LIMIT 1;";
data Q_FIND_CONV_EXT str "SELECT id FROM channel_conversations WHERE channel_account_id = ?1 AND kind = 'email_thread' AND (external_thread_id = ?2 OR external_thread_id = ?3) ORDER BY id DESC LIMIT 1;";
data Q_INS_CONV str "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?1, ?2, 'email_thread', ?3, 'active', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));";
data Q_INS_CONV_TS str "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?1, ?2, 'email_thread', ?3, 'active', COALESCE(NULLIF(?4, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now')), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));";
data Q_UPD_CONV_TS str "UPDATE channel_conversations SET last_message_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_UPD_CONV_TS_MAX str "UPDATE channel_conversations SET last_message_at = CASE WHEN last_message_at IS NULL OR last_message_at < COALESCE(NULLIF(?2, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now')) THEN COALESCE(NULLIF(?2, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ELSE last_message_at END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_RECOMP_CONV_TS str "UPDATE channel_conversations SET last_message_at = COALESCE((SELECT MAX(COALESCE(provider_timestamp, ingested_at)) FROM messages WHERE conversation_id = ?1), last_message_at), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_UPS_IDENT str "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) VALUES ((SELECT CASE WHEN COUNT(*) = 1 THEN MIN(id) END FROM leads WHERE LOWER(TRIM(email)) = ?2), 'email', ?1, 'email', ?2, ?2, ?3, CASE WHEN (SELECT COUNT(*) FROM leads WHERE LOWER(TRIM(email)) = ?2) = 1 THEN 'email_match' ELSE 'unlinked' END, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO UPDATE SET display_name = COALESCE(NULLIF(excluded.display_name, ''), channel_identities.display_name), updated_at = excluded.updated_at;";
data Q_SEL_IDENT str "SELECT id FROM channel_identities WHERE channel = 'email' AND channel_account_id = ?1 AND identity_namespace = 'email' AND external_id = ?2 LIMIT 1;";
data Q_INS_PART str "INSERT OR IGNORE INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?1, ?2, 'member', strftime('%Y-%m-%dT%H:%M:%fZ','now'));";
data Q_INS_MSG_IN str "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (?1, ?2, 'inbound', ?3, ?4, ?5, ?6, COALESCE(NULLIF(?7, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now')), strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'received');";
data Q_INS_ATT str "INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, metadata_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, strftime('%Y-%m-%dT%H:%M:%fZ','now'));";

// Outbox & Conversation RPC queries
data Q_REC_MSG str "UPDATE messages SET status = 'failed', error_code = 'delivery_unknown', error_message = 'Delivery state unknown after restart; manual retry required.' WHERE id IN (SELECT oj.message_id FROM message_outbox_jobs oj JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE oj.status = 'running' AND ca.channel = 'email');";
data Q_REC_JOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = 'Delivery state unknown after restart; manual retry required.', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status = 'running' AND channel_account_id IN (SELECT id FROM channel_accounts WHERE channel = 'email');";
data Q_OB_CLAIM str "SELECT oj.id, oj.message_id, m.conversation_id, oj.channel_account_id, cc.external_thread_id, COALESCE(cc.title, ''), COALESCE(m.text_content, ''), COALESCE(m.content_json, '{}'), COALESCE(m.send_batch_id, ''), oj.attempt_count, COALESCE((SELECT rm.provider_message_id FROM messages rm WHERE rm.id = m.reply_to_message_id LIMIT 1), COALESCE((SELECT pm.provider_message_id FROM messages pm WHERE pm.conversation_id = m.conversation_id AND pm.provider_message_id IS NOT NULL AND pm.provider_message_id <> '' AND pm.id < m.id ORDER BY pm.id DESC LIMIT 1), '')) FROM message_outbox_jobs oj JOIN messages m ON m.id = oj.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = oj.channel_account_id WHERE ca.channel = 'email' AND ca.enabled = 1 AND ca.paused_at IS NULL AND (oj.status = 'pending' OR (oj.status = 'retry_wait' AND (oj.next_attempt_at IS NULL OR oj.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')))) ORDER BY oj.created_at ASC, m.id ASC LIMIT 1;";
data Q_OB_RUN_JOB str "UPDATE message_outbox_jobs SET status = 'running', attempt_count = attempt_count + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_OB_RUN_MSG str "UPDATE messages SET status = 'sending' WHERE id = ?1;";
data Q_OB_ATT str "SELECT COALESCE(local_path, ''), COALESCE(file_name, ''), COALESCE(mime_type, '') FROM message_attachments WHERE message_id = ?1 ORDER BY id ASC LIMIT 16;";
data Q_OB_DONE_JOB str "UPDATE message_outbox_jobs SET status = 'completed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_OB_DONE_MSG str "UPDATE messages SET status = 'sent', provider_message_id = ?2, content_json = COALESCE(NULLIF(?3, ''), content_json), sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_OB_FAIL_JOB str "UPDATE message_outbox_jobs SET status = 'failed', last_error = ?2, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1;";
data Q_OB_FAIL_MSG str "UPDATE messages SET status = 'failed', error_code = 'smtp_error', error_message = ?2 WHERE id = ?1;";
data Q_OB_REFS str "SELECT COALESCE(group_concat(provider_message_id, ' '), '') FROM (SELECT provider_message_id FROM messages WHERE conversation_id = ?1 AND provider_message_id IS NOT NULL AND provider_message_id <> '' AND id < ?2 ORDER BY id ASC LIMIT 12);";

data Q_CONV_INFO str "SELECT cc.id, cc.channel_account_id, cc.external_thread_id, COALESCE(cc.title, ''), ca.channel, ca.enabled, COALESCE(ca.paused_at, '') FROM channel_conversations cc JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE cc.id = ?1 LIMIT 1;";
data Q_DEF_EMAIL_ACC str "SELECT ea.channel_account_id FROM email_accounts ea JOIN channel_accounts ca ON ca.id = ea.channel_account_id WHERE ca.enabled = 1 AND ca.paused_at IS NULL ORDER BY ca.is_default DESC, ea.channel_account_id ASC LIMIT 1;";
data Q_INS_MSG_OUT str "INSERT INTO messages (conversation_id, direction, content_type, text_content, content_json, ingested_at, status, reply_to_message_id, send_batch_id, batch_index) VALUES (?1, 'outbound', ?2, ?3, ?4, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'queued', ?5, ?6, ?7);";
data Q_INS_OB_JOB str "INSERT INTO message_outbox_jobs (id, message_id, channel_account_id, status, attempt_count, next_attempt_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));";
data Q_STAGED_GET str "SELECT media_type, mime_type, file_name, file_size_bytes, local_path, status FROM conversation_staged_attachments WHERE staged_attachment_id = ?1 AND conversation_id = ?2 LIMIT 1;";
data Q_STAGED_CLAIM str "UPDATE conversation_staged_attachments SET status = 'claimed', claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE staged_attachment_id = ?1 AND conversation_id = ?2 AND status = 'staged';";
data Q_ATT_BY_ID str "SELECT a.id, COALESCE(a.local_path, ''), COALESCE(a.file_name, ''), COALESCE(a.mime_type, ''), COALESCE(a.size_bytes, 0), a.attachment_type FROM message_attachments a JOIN messages m ON m.id = a.message_id JOIN channel_conversations cc ON cc.id = m.conversation_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE a.id = ?1 AND ca.channel = 'email' LIMIT 1;";

data S_EMAIL_PFX str "email:";
data S_SREF_PFX str "email_acc_";
data S_DEF_FOLDERS str "[\"INBOX\"]";
data S_APP_PW str "app_password";
data S_SLATE str "slate";
data S_STARTTLS str "STARTTLS";
data S_TLS str "TLS";
data S_NONE str "NONE";
data S_TEXT str "text";
data S_JOB_PFX str "emjob-";
data S_RE str "re:";
data S_FWD str "fwd:";
data S_FW str "fw:";
data S_NULL str "null";
data S_TRUE str "true";
data S_FALSE str "false";
data S_DEL_1 str "{\"ok\":true,\"id\":";
data S_DEL_2 str ",\"historyPreserved\":true}";
data S_J_ID str "{\"id\":";
data S_J_CAID str ",\"channelAccountId\":";
data S_J_LSID str ",\"legacySmtpServerId\":";
data S_J_NAME str ",\"name\":";
data S_J_LBL str ",\"label\":";
data S_J_CLR str ",\"colorTag\":";
data S_J_DEF str ",\"isDefault\":";
data S_J_EN str ",\"enabled\":";
data S_J_PSD str ",\"pausedAt\":";
data S_J_AT str ",\"authType\":";
data S_J_FE str ",\"fromEmail\":";
data S_J_FN str ",\"fromName\":";
data S_J_SH str ",\"smtpHost\":";
data S_J_SP str ",\"smtpPort\":";
data S_J_SS str ",\"smtpSecurity\":";
data S_J_SU str ",\"smtpUsername\":";
data S_J_IE str ",\"imapEnabled\":";
data S_J_IH str ",\"imapHost\":";
data S_J_IP str ",\"imapPort\":";
data S_J_IS str ",\"imapSecurity\":";
data S_J_IU str ",\"imapUsername\":";
data S_J_SF str ",\"syncFolders\":";
data S_J_SIG str ",\"signatureText\":";
data S_J_HPW str ",\"hasPassword\":";
data S_J_CS str ",\"connectionStatus\":";
data S_J_LE str ",\"lastError\":";
data S_J_UV str ",\"lastUidValidity\":";
data S_J_LU str ",\"lastUid\":";
data S_J_OAC str ",\"oauthConnected\":";
data S_J_OAE str ",\"oauthExpiresAt\":";
data S_OA_G str "oauth2_google";
data S_OA_M str "oauth2_microsoft";
data S_GM_SMTP str "smtp.gmail.com";
data S_GM_IMAP str "imap.gmail.com";
data S_MS_SMTP str "smtp.office365.com";
data S_MS_IMAP str "outlook.office365.com";
data S_CB_1 str "{\"circuit_state\":\"open\",\"circuit_open\":true,\"reason_code\":";
data S_CB_2 str ",\"reason_vi\":";
data S_CB_3 str ",\"reply_code\":";
data S_ST_OK str "SUCCESS";
data S_ST_FAIL str "FAILED";
data S_ST_SKIP str "SKIPPED";
data S_CJ_SUBJ str "{\"subject\":";
data S_CJ_CC str ",\"cc\":";
data S_CJ_FROM str ",\"from\":";
data S_CJ_TO str ",\"to\":";
data S_CJ_RT str ",\"replyTo\":";
data S_CJ_MID str ",\"messageId\":";
data S_CJ_IRT str ",\"inReplyTo\":";
data S_CJ_REFS str ",\"references\":";
data S_CJ_NO_THREAD str ",\"disableThreading\":true";
data S_STAGED str "staged";
data S_CJ_FNAME str ",\"fromName\":";
data S_CJ_DHDR str ",\"dateHeader\":";
data S_CJ_HPATH str ",\"htmlSpoolPath\":";
data S_CJ_HHTML str ",\"hasHtml\":";
data S_CJ_RICH str ",\"isRichHtml\":";
data S_CJ_RIMG str ",\"hasRemoteImages\":";
data S_CJ_CIDM str ",\"cidMap\":{";
data S_CJ_LUNS str "},\"listUnsubscribe\":";
data S_CJ_AUTH str ",\"authSummary\":";
data S_CJ_HVER str ",\"htmlVersion\":2}";
data S_META_SHA1 str "{\"sha256\":";
data S_META_CID str ",\"inlineCid\":";
data S_BF_KEY_PFX str "email.html_v2_backfilled.";
data S_ONE str "1";
data S_ATT_1 str "{\"attachmentId\":";
data S_ATT_2 str ",\"localPath\":";
data S_ATT_3 str ",\"fileName\":";
data S_ATT_4 str ",\"mimeType\":";
data S_ATT_5 str ",\"sizeBytes\":";
data S_ATT_6 str ",\"downloaded\":true}";

include "em_layout.wl";

const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_NULL = 5;

// Result slots for ingest_inbound / start_direct / enqueue_send_message
const ST_ING_CID = 48;
const ST_ING_MID = 49;
const ST_ARG_CC_SP = 50;
const ST_ARG_DNAME_SP = 51;
const ST_ARG_SUBJ_SP = 52;
const ST_ARG_ATT_SP = 53;
const ST_ARG_BATCH_SP = 54;
const ST_ARG_BIDX = 55;
const ST_OUT_CONV_ID = 56;
const ST_OUT_MSG_ID = 57;
const ST_OUT_ACC_ID = 58;

func cd2sql(o, n) { let i = 0; while (i < n) { sql_s[i] = cd[o + i]; i += 1; } return n; }
func mem2sqlb(o, n) {
  let cur = region_len(sql_b);
  if (cur < n + 16) { region_grow(sql_b, (n + 16) - cur); }
  let i = 0;
  while (i < n) { sql_b[i] = mem[o + i]; i += 1; }
  return n;
}
func sqlb_wipe(n) { let i = 0; while (i < n) { sql_b[i] = 0; i += 1; } return 0; }
func cpy_sqlb(dst, n) { let i = 0; while (i < n) { mem[dst + i] = sql_b[i]; i += 1; } sqlb_wipe(n); return n; }
func exec_cd(o, n) { cd2sql(o, n); return sqlitx::exec(n) == SQLITE_OK ? 0 : -1; }
func prep_cd(o, n, slot) { cd2sql(o, n); return sqlitx::prepare(n, slot) == SQLITE_OK ? 0 : -1; }

func bind_mem(slot, idx, off, len) {
  if (len <= 0) {
    sql_b[0] = 0;
    return sqlitx::bind_text(slot, idx, 0) == SQLITE_OK ? 0 : -1;
  }
  let sp = utf8_gate(off, len);
  let n = sp >> 32;
  mem2sqlb(sp & 0xFFFFFFFF, n);
  let r = sqlitx::bind_text(slot, idx, n) == SQLITE_OK ? 0 : -1;
  sqlb_wipe(n);
  return r;
}

func bind_mem_opt(slot, idx, off, len) {
  if (off == 0 || len <= 0) { return sqlitx::bind_null(slot, idx) == SQLITE_OK ? 0 : -1; }
  return bind_mem(slot, idx, off, len);
}

func col_to_mem(slot, col, dst, cap) {
  let n = sqlitx::column_text(slot, col);
  if (n <= 0) { mem[dst] = 0; return 0; }
  let c = n < cap ? n : cap;
  cpy_sqlb(dst, c);
  if (n > c) { sqlb_wipe(n); }
  mem[dst + c] = 0;
  return c;
}

func scalar_cd(o, n) {
  if (prep_cd(o, n, 1) < 0) { return -1; }
  let v = -1;
  if (sqlitx::step(1) == SQLITE_ROW) { v = sqlitx::column_int64(1, 0); }
  sqlitx::finalize(1);
  return v;
}

func db_open() {
  if (st[ST_DB_OPEN] != 0) { return 0; }
  let n = st[ST_DB_LEN];
  if (n <= 0 || n > 3800) { return -1; }
  if (st[ST_SQL_INIT] == 0) { sqlitx::init(); st[ST_SQL_INIT] = 1; }
  let i = 0;
  while (i < n) { sql_s[i] = mem[M_DB_PATH + i]; i += 1; }
  if (sqlitx::open(n) != SQLITE_OK) { return -2; }
  sqlitx::busy_timeout(5000);
  if (sqlitx::wal_enable() != SQLITE_OK) { sqlitx::close(); return -3; }
  exec_cd(Q_SEC_DEL.off, Q_SEC_DEL.len);
  st[ST_DB_OPEN] = 1;
  return 0;
}

export func db_close() {
  if (st[ST_DB_OPEN] != 0) { sqlitx::close(); }
  st[ST_DB_OPEN] = 0;
  return 0;
}

// Local subject normalizer (strips repeated Re:/Fwd:/Fw: + whitespace)
func local_norm_subj(src, slen, dst, dcap) {
  let s = 0; let e = slen;
  while (s < e && mem[src + s] <= 32) { s += 1; }
  while (e > s && mem[src + e - 1] <= 32) { e -= 1; }
  let chg = 1;
  while (chg) {
    chg = 0;
    let r = e - s;
    if (r >= 3 && m_eq_ci_cd(src + s, 3, S_RE.off, S_RE.len)) { s += 3; chg = 1; }
    else if (r >= 4 && m_eq_ci_cd(src + s, 4, S_FWD.off, S_FWD.len)) { s += 4; chg = 1; }
    else if (r >= 3 && m_eq_ci_cd(src + s, 3, S_FW.off, S_FW.len)) { s += 3; chg = 1; }
    while (s < e && (mem[src + s] == 32 || mem[src + s] == 9)) { s += 1; }
  }
  let n = e - s;
  if (n > dcap) { n = dcap; }
  m_cpy(dst, src + s, n);
  return n;
}

func parse_sec_code(off, len) {
  if (len == 4 && m_eq_ci_cd(off, 4, S_NONE.off, S_NONE.len)) { return 2; }
  if (len == 3 && (to_lo(mem[off]) == 116 || to_lo(mem[off]) == 115)) { return 1; }
  if (len == 7 && to_lo(mem[off]) == 115 && to_lo(mem[off + 1]) == 115) { return 1; }
  return 0;
}

func sec_code_cd_off(mode) {
  if (mode == 2) { return S_NONE.off; }
  if (mode == 1) { return S_TLS.off; }
  return S_STARTTLS.off;
}

func sec_code_cd_len(mode) {
  if (mode == 2) { return S_NONE.len; }
  if (mode == 1) { return S_TLS.len; }
  return S_STARTTLS.len;
}

// Idempotent DDL + legacy smtp_servers migration to email_accounts + AES-256-GCM secret_vault.
export func init_and_migrate() {
  if (db_open() < 0) { return -1; }
  // 1. Ensure email_accounts & account_daily_counters tables exist (RFC §3)
  if (exec_cd(Q_DDL_EMAIL.off, Q_DDL_EMAIL.len) < 0) { return -2; }
  exec_cd(Q_DDL_ADC.off, Q_DDL_ADC.len);
  // 2. Ensure Wave 1 & Wave 4 multi-account columns on channel_accounts exist (idempotent)
  if (scalar_cd(Q_CHK_COL_LBL.off, Q_CHK_COL_LBL.len) == 0) { exec_cd(Q_ALT_LBL.off, Q_ALT_LBL.len); }
  if (scalar_cd(Q_CHK_COL_CLR.off, Q_CHK_COL_CLR.len) == 0) { exec_cd(Q_ALT_CLR.off, Q_ALT_CLR.len); }
  if (scalar_cd(Q_CHK_COL_DEF.off, Q_CHK_COL_DEF.len) == 0) { exec_cd(Q_ALT_DEF.off, Q_ALT_DEF.len); }
  if (scalar_cd(Q_CHK_COL_PSD.off, Q_CHK_COL_PSD.len) == 0) { exec_cd(Q_ALT_PSD.off, Q_ALT_PSD.len); }
  if (scalar_cd(Q_CHK_COL_PXY.off, Q_CHK_COL_PXY.len) == 0) { exec_cd(Q_ALT_PXY.off, Q_ALT_PXY.len); }
  if (scalar_cd(Q_CHK_COL_RP.off, Q_CHK_COL_RP.len) == 0) { exec_cd(Q_ALT_RP.off, Q_ALT_RP.len); }
  if (scalar_cd(Q_CHK_COL_HLT.off, Q_CHK_COL_HLT.len) == 0) { exec_cd(Q_ALT_HLT.off, Q_ALT_HLT.len); }

  // 3. Migrate all unmigrated smtp_servers rows -> channel_accounts + email_accounts + secret_vault
  if (scalar_cd(Q_CHK_SMTP_TBL.off, Q_CHK_SMTP_TBL.len) == 1) {
    let iter = 0;
    while (iter < 256) {
      if (prep_cd(Q_MIG_PICK.off, Q_MIG_PICK.len, 1) < 0) { break; }
      let has = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
      if (!has) { sqlitx::finalize(1); break; }
      let sid = sqlitx::column_int64(1, 0);
      let name_l = col_to_mem(1, 1, M_TMP1, 256);
      let host_l = col_to_mem(1, 2, M_TMP1 + 256, 256);
      let port = sqlitx::column_int64(1, 3);
      let user_l = col_to_mem(1, 4, M_TMP1 + 512, 256);
      let pass_l = col_to_mem(1, 5, M_PASS, 2048);
      let fe_l = col_to_mem(1, 6, M_TMP1 + 768, 320);
      let fn_l = col_to_mem(1, 7, M_TMP1 + 1120, 256);
      let sec_l = col_to_mem(1, 8, M_TMP1 + 1400, 64);
      sqlitx::finalize(1);

      if (port < 1 || port > 65535) { port = 587; }
      if (sec_l <= 0) { m_ap_cd(M_TMP1 + 1400, S_STARTTLS.off, S_STARTTLS.len); sec_l = S_STARTTLS.len; }
      // Build lowercase email + provider_account_key = "email:<lower_email>"
      let i = 0;
      while (i < fe_l) { mem[M_TMP2 + i] = to_lo(mem[M_TMP1 + 768 + i]); i += 1; }
      let kp = m_ap_cd(M_TMP2 + 512, S_EMAIL_PFX.off, S_EMAIL_PFX.len);
      kp = m_cpy(kp, M_TMP2, fe_l);
      let klen = kp - (M_TMP2 + 512);
      // Display name fallback: from_name -> name -> from_email
      let dno = M_TMP1 + 1120; let dnl = fn_l;
      if (dnl <= 0) { dno = M_TMP1; dnl = name_l; }
      if (dnl <= 0) { dno = M_TMP2; dnl = fe_l; }

      if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { m_zero(M_PASS, 2048); return -3; }
      let ok = 1;
      if (prep_cd(Q_UPS_CA.off, Q_UPS_CA.len, 2) == 0) {
        bind_mem(2, 1, M_TMP2 + 512, klen);
        bind_mem(2, 2, dno, dnl);
        bind_mem_opt(2, 3, M_TMP1, name_l);
        m_ap_cd(M_TMP3, S_SLATE.off, S_SLATE.len);
        bind_mem(2, 4, M_TMP3, S_SLATE.len);
        bind_mem(2, 5, M_TMP2, fe_l);
        if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
        sqlitx::finalize(2);
      } else { ok = 0; }

      let acc_id = 0;
      if (ok && prep_cd(Q_SEL_CA_BY_KEY.off, Q_SEL_CA_BY_KEY.len, 2) == 0) {
        bind_mem(2, 1, M_TMP2 + 512, klen);
        if (sqlitx::step(2) == SQLITE_ROW) { acc_id = sqlitx::column_int64(2, 0); }
        sqlitx::finalize(2);
      }
      if (acc_id <= 0) { ok = 0; }

      if (ok) {
        // secret_ref = "email_acc_<acc_id>"
        let sp = m_ap_cd(M_TMP2 + 1024, S_SREF_PFX.off, S_SREF_PFX.len);
        sp = m_ap_i(sp, acc_id);
        let sref_l = sp - (M_TMP2 + 1024);
        if (prep_cd(Q_UPS_EA.off, Q_UPS_EA.len, 2) == 0) {
          sqlitx::bind_int64(2, 1, acc_id);
          sqlitx::bind_int64(2, 2, sid);
          m_ap_cd(M_TMP3, S_APP_PW.off, S_APP_PW.len);
          bind_mem(2, 3, M_TMP3, S_APP_PW.len);
          bind_mem(2, 4, M_TMP2, fe_l);
          bind_mem(2, 5, M_TMP1 + 1120, fn_l);
          bind_mem(2, 6, M_TMP1 + 256, host_l);
          sqlitx::bind_int64(2, 7, port);
          bind_mem(2, 8, M_TMP1 + 1400, sec_l);
          bind_mem(2, 9, M_TMP1 + 512, user_l);
          sqlitx::bind_int64(2, 10, 0);
          sqlitx::bind_null(2, 11);
          sqlitx::bind_int64(2, 12, 993);
          m_ap_cd(M_TMP3 + 64, S_TLS.off, S_TLS.len);
          bind_mem(2, 13, M_TMP3 + 64, S_TLS.len);
          sqlitx::bind_null(2, 14);
          m_ap_cd(M_TMP3 + 128, S_DEF_FOLDERS.off, S_DEF_FOLDERS.len);
          bind_mem(2, 15, M_TMP3 + 128, S_DEF_FOLDERS.len);
          bind_mem(2, 16, M_TMP3, 0);
          bind_mem(2, 17, M_TMP2 + 1024, sref_l);
          if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
          sqlitx::finalize(2);
        } else { ok = 0; }
      }

      // Encrypt password into secret_vault BEFORE clearing plaintext in smtp_servers!
      if (ok && pass_l > 0) {
        if (em_vault::store_secret(acc_id, M_PASS, pass_l) < 0) { ok = 0; }
      }
      m_zero(M_PASS, 2048);

      if (ok && prep_cd(Q_CLR_SMTP_PW.off, Q_CLR_SMTP_PW.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, sid);
        if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
        sqlitx::finalize(2);
      }

      if (ok) { exec_cd(Q_COMMIT.off, Q_COMMIT.len); }
      else { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); break; }
      iter += 1;
    }

    // Also scrub any already-linked smtp_servers rows that still had plaintext password
    let sit = 0;
    while (sit < 256) {
      if (prep_cd(Q_MIG_STALE_PW.off, Q_MIG_STALE_PW.len, 1) < 0) { break; }
      if (sqlitx::step(1) != SQLITE_ROW) { sqlitx::finalize(1); break; }
      let sid = sqlitx::column_int64(1, 0);
      let acc_id = sqlitx::column_int64(1, 1);
      let pass_l = col_to_mem(1, 2, M_PASS, 2048);
      sqlitx::finalize(1);
      let ok = 1;
      if (pass_l > 0) {
        if (em_vault::has_secret(acc_id) == 0) {
          if (em_vault::store_secret(acc_id, M_PASS, pass_l) < 0) { ok = 0; }
        }
      }
      m_zero(M_PASS, 2048);
      if (ok && prep_cd(Q_CLR_SMTP_PW.off, Q_CLR_SMTP_PW.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, sid);
        sqlitx::step(2);
        sqlitx::finalize(2);
      } else { break; }
      sit += 1;
    }
  }
  return 0;
}

// Appends one email account JSON object from statement slot 1 into mem[pos..]. Returns new pos.
func emit_email_row_json(pos) {
  let acc_id = sqlitx::column_int64(1, 0);
  let leg_id = sqlitx::column_int64(1, 1);
  let has_pw = em_vault::has_secret(acc_id);

  pos = m_ap_cd(pos, S_J_ID.off, S_J_ID.len);
  pos = m_ap_i(pos, acc_id);
  pos = m_ap_cd(pos, S_J_CAID.off, S_J_CAID.len);
  pos = m_ap_i(pos, acc_id);
  pos = m_ap_cd(pos, S_J_LSID.off, S_J_LSID.len);
  if (leg_id > 0) { pos = m_ap_i(pos, leg_id); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  let l = col_to_mem(1, 2, M_TMP1, 512);
  pos = m_ap_cd(pos, S_J_NAME.off, S_J_NAME.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 3, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_LBL.off, S_J_LBL.len);
  if (l > 0) { pos = m_ap_jstr(pos, M_TMP1, l); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  l = col_to_mem(1, 4, M_TMP1, 64);
  pos = m_ap_cd(pos, S_J_CLR.off, S_J_CLR.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  let is_def = sqlitx::column_int64(1, 5);
  pos = m_ap_cd(pos, S_J_DEF.off, S_J_DEF.len);
  pos = is_def ? m_ap_cd(pos, S_TRUE.off, S_TRUE.len) : m_ap_cd(pos, S_FALSE.off, S_FALSE.len);

  let en = sqlitx::column_int64(1, 6);
  pos = m_ap_cd(pos, S_J_EN.off, S_J_EN.len);
  pos = en ? m_ap_cd(pos, S_TRUE.off, S_TRUE.len) : m_ap_cd(pos, S_FALSE.off, S_FALSE.len);

  l = col_to_mem(1, 7, M_TMP1, 64);
  pos = m_ap_cd(pos, S_J_PSD.off, S_J_PSD.len);
  if (l > 0) { pos = m_ap_jstr(pos, M_TMP1, l); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  l = col_to_mem(1, 8, M_TMP1, 64);
  let is_oauth = (m_eq_cd(M_TMP1, l, S_OA_G.off, S_OA_G.len) || m_eq_cd(M_TMP1, l, S_OA_M.off, S_OA_M.len)) ? 1 : 0;
  pos = m_ap_cd(pos, S_J_AT.off, S_J_AT.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 9, M_TMP1, 320);
  pos = m_ap_cd(pos, S_J_FE.off, S_J_FE.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 10, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_FN.off, S_J_FN.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 11, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_SH.off, S_J_SH.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  pos = m_ap_cd(pos, S_J_SP.off, S_J_SP.len);
  pos = m_ap_i(pos, sqlitx::column_int64(1, 12));

  l = col_to_mem(1, 13, M_TMP1, 64);
  pos = m_ap_cd(pos, S_J_SS.off, S_J_SS.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 14, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_SU.off, S_J_SU.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  let ie = sqlitx::column_int64(1, 15);
  pos = m_ap_cd(pos, S_J_IE.off, S_J_IE.len);
  pos = ie ? m_ap_cd(pos, S_TRUE.off, S_TRUE.len) : m_ap_cd(pos, S_FALSE.off, S_FALSE.len);

  l = col_to_mem(1, 16, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_IH.off, S_J_IH.len);
  if (l > 0) { pos = m_ap_jstr(pos, M_TMP1, l); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  pos = m_ap_cd(pos, S_J_IP.off, S_J_IP.len);
  pos = m_ap_i(pos, sqlitx::column_int64(1, 17));

  l = col_to_mem(1, 18, M_TMP1, 64);
  pos = m_ap_cd(pos, S_J_IS.off, S_J_IS.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 19, M_TMP1, 256);
  pos = m_ap_cd(pos, S_J_IU.off, S_J_IU.len);
  if (l > 0) { pos = m_ap_jstr(pos, M_TMP1, l); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  l = col_to_mem(1, 20, M_TMP1, 1024);
  pos = m_ap_cd(pos, S_J_SF.off, S_J_SF.len);
  if (l >= 2 && mem[M_TMP1] == 91) { pos = m_cpy(pos, M_TMP1, l); }
  else { pos = m_ap_cd(pos, S_DEF_FOLDERS.off, S_DEF_FOLDERS.len); }

  l = col_to_mem(1, 21, M_TMP1, 2048);
  pos = m_ap_cd(pos, S_J_SIG.off, S_J_SIG.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  pos = m_ap_cd(pos, S_J_HPW.off, S_J_HPW.len);
  pos = has_pw ? m_ap_cd(pos, S_TRUE.off, S_TRUE.len) : m_ap_cd(pos, S_FALSE.off, S_FALSE.len);

  l = col_to_mem(1, 22, M_TMP1, 64);
  pos = m_ap_cd(pos, S_J_CS.off, S_J_CS.len);
  pos = m_ap_jstr(pos, M_TMP1, l);

  l = col_to_mem(1, 23, M_TMP1, 512);
  pos = m_ap_cd(pos, S_J_LE.off, S_J_LE.len);
  if (l > 0) { pos = m_ap_jstr(pos, M_TMP1, l); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  let uv = sqlitx::column_int64(1, 24);
  pos = m_ap_cd(pos, S_J_UV.off, S_J_UV.len);
  if (uv > 0) { pos = m_ap_i(pos, uv); } else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  pos = m_ap_cd(pos, S_J_LU.off, S_J_LU.len);
  pos = m_ap_i(pos, sqlitx::column_int64(1, 25));

  // Wave 4: OAuth2 connection metadata (NEVER returns access_token or refresh_token!)
  let oa_conn = 0;
  let oa_exp_l = 0;
  if (is_oauth) {
    oa_conn = em_oauth::peek_expiry(acc_id);
    if (oa_conn && st[OA_PEEK_EXP_AT] > 0) {
      oa_exp_l = em_oauth::format_epoch_iso(st[OA_PEEK_EXP_AT], M_TMP1);
    }
  }
  pos = m_ap_cd(pos, S_J_OAC.off, S_J_OAC.len);
  pos = oa_conn ? m_ap_cd(pos, S_TRUE.off, S_TRUE.len) : m_ap_cd(pos, S_FALSE.off, S_FALSE.len);
  pos = m_ap_cd(pos, S_J_OAE.off, S_J_OAE.len);
  if (oa_exp_l > 0) { pos = m_ap_jstr(pos, M_TMP1, oa_exp_l); }
  else { pos = m_ap_cd(pos, S_NULL.off, S_NULL.len); }

  mem[pos] = 125; pos += 1;
  return pos;
}

export func list_accounts(include_disabled) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_LIST_EMAIL.off, Q_LIST_EMAIL.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, include_disabled ? 1 : 0);
  let pos = M_JSON_RESP;
  mem[pos] = 91; pos += 1;
  let first = 1;
  while (sqlitx::step(1) == SQLITE_ROW) {
    if (pos > M_JSON_RESP + 480000) { break; }
    if (!first) { mem[pos] = 44; pos += 1; }
    first = 0;
    pos = emit_email_row_json(pos);
  }
  sqlitx::finalize(1);
  mem[pos] = 93; pos += 1;
  st[ST_RESP_LEN] = pos - M_JSON_RESP;
  return pos - M_JSON_RESP;
}

export func get_account_json(acc_id) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_GET_ONE_EMAIL.off, Q_GET_ONE_EMAIL.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, acc_id);
  let pos = M_JSON_RESP;
  let found = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    pos = emit_email_row_json(pos);
    found = 1;
  }
  sqlitx::finalize(1);
  if (!found) { return -3; }
  st[ST_RESP_LEN] = pos - M_JSON_RESP;
  return pos - M_JSON_RESP;
}

// Loads account config into CFG_* & M_TEST_CFG for SMTP/IMAP operations. Returns 0 or <0.
export func load_account_cfg(acc_id) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_GET_ONE_EMAIL.off, Q_GET_ONE_EMAIL.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, acc_id);
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return -3; }
  let sp = M_TEST_CFG;
  st[CFG_ID] = acc_id;
  st[CFG_LEGACY_SMTP_ID] = sqlitx::column_int64(1, 1);
  st[CFG_ENABLED] = sqlitx::column_int64(1, 6);
  let psd_l = col_to_mem(1, 7, sp, 64);
  st[CFG_PAUSED] = psd_l > 0 ? 1 : 0;
  // auth_type (col 8)
  let l = col_to_mem(1, 8, sp, 64); st[CFG_AUTH_TYPE_SP] = sp_mk(sp, l); sp += l + 1;
  // from_email (col 9)
  l = col_to_mem(1, 9, sp, 320); st[CFG_FROM_EMAIL_SP] = sp_mk(sp, l); sp += l + 1;
  // from_name (col 10)
  l = col_to_mem(1, 10, sp, 256); st[CFG_FROM_NAME_SP] = sp_mk(sp, l); sp += l + 1;
  // smtp_host (col 11), port (12), security (13), username (14)
  l = col_to_mem(1, 11, sp, 256); st[CFG_HOST_SP] = sp_mk(sp, l); sp += l + 1;
  st[CFG_SMTP_PORT] = sqlitx::column_int64(1, 12);
  l = col_to_mem(1, 13, sp, 32); st[CFG_SMTP_SEC] = parse_sec_code(sp, l); sp += l + 1;
  l = col_to_mem(1, 14, sp, 256); st[CFG_USER_SP] = sp_mk(sp, l); sp += l + 1;
  // imap_enabled (15), imap_host (16), imap_port (17), imap_security (18), imap_username (19)
  st[CFG_IMAP_EN] = sqlitx::column_int64(1, 15);
  l = col_to_mem(1, 16, sp, 256); st[CFG_IMAP_HOST_SP] = sp_mk(sp, l); sp += l + 1;
  st[CFG_IMAP_PORT] = sqlitx::column_int64(1, 17);
  l = col_to_mem(1, 18, sp, 32); st[CFG_IMAP_SEC] = parse_sec_code(sp, l); sp += l + 1;
  l = col_to_mem(1, 19, sp, 256); st[CFG_IMAP_USER_SP] = sp_mk(sp, l); sp += l + 1;
  // sync_folders_json (20), signature_text (21)
  l = col_to_mem(1, 20, sp, 1024); st[CFG_FOLDERS_SP] = sp_mk(sp, l); sp += l + 1;
  l = col_to_mem(1, 21, sp, 2048); st[CFG_SIG_SP] = sp_mk(sp, l); sp += l + 1;
  // Wave 4: proxy_url (26), rate_policy_json (27), health_json (28)
  l = col_to_mem(1, 26, sp, 512); st[CFG_PROXY_SP] = sp_mk(sp, l); sp += l + 1;
  l = col_to_mem(1, 27, sp, 1024); st[CFG_RATE_SP] = sp_mk(sp, l); sp += l + 1;
  l = col_to_mem(1, 28, sp, 1024); st[CFG_HEALTH_SP] = sp_mk(sp, l); sp += l + 1;
  st[ST_IMAP_UIDVAL] = sqlitx::column_int64(1, 24);
  st[ST_IMAP_LAST_UID] = sqlitx::column_int64(1, 25);
  st[CFG_STR_POS] = sp;
  sqlitx::finalize(1);
  return 0;
}

// Saves/upserts email account from CFG_* & M_TEST_CFG (+ optional M_PASS if CFG_HAS_PASS_ARG==1).
export func save_account(pass_len) {
  if (db_open() < 0) { if (pass_len > 0) { m_zero(M_PASS, pass_len); } return -1; }
  let fe_sp = st[CFG_FROM_EMAIL_SP];
  let fe_o = sp_off(fe_sp); let fe_l = sp_len(fe_sp);
  // Lowercase from_email into M_TMP2, key "email:<lower>" into M_TMP2+512
  let i = 0;
  while (i < fe_l) { mem[M_TMP2 + i] = to_lo(mem[fe_o + i]); i += 1; }
  let kp = m_ap_cd(M_TMP2 + 512, S_EMAIL_PFX.off, S_EMAIL_PFX.len);
  kp = m_cpy(kp, M_TMP2, fe_l);
  let klen = kp - (M_TMP2 + 512);

  let name_sp = st[CFG_NAME_SP];
  let fn_sp = st[CFG_FROM_NAME_SP];
  let dno = sp_off(name_sp); let dnl = sp_len(name_sp);
  if (dnl <= 0) { dno = sp_off(fn_sp); dnl = sp_len(fn_sp); }
  if (dnl <= 0) { dno = M_TMP2; dnl = fe_l; }
  let lbl_sp = st[CFG_LABEL_SP];
  let clr_sp = st[CFG_COLOR_SP];
  if (sp_len(clr_sp) <= 0) {
    m_ap_cd(M_TMP3, S_SLATE.off, S_SLATE.len);
    clr_sp = sp_mk(M_TMP3, S_SLATE.len);
  }

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { if (pass_len > 0) { m_zero(M_PASS, pass_len); } return -2; }
  let acc_id = st[CFG_ID];
  let ok = 1;
  if (acc_id > 0) {
    if (prep_cd(Q_UPD_CA_BY_ID.off, Q_UPD_CA_BY_ID.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, M_TMP2 + 512, klen);
      bind_mem(2, 3, dno, dnl);
      bind_mem_opt(2, 4, sp_off(lbl_sp), sp_len(lbl_sp));
      bind_mem(2, 5, sp_off(clr_sp), sp_len(clr_sp));
      bind_mem(2, 6, M_TMP2, fe_l);
      if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
  } else {
    if (prep_cd(Q_UPS_CA.off, Q_UPS_CA.len, 2) == 0) {
      bind_mem(2, 1, M_TMP2 + 512, klen);
      bind_mem(2, 2, dno, dnl);
      bind_mem_opt(2, 3, sp_off(lbl_sp), sp_len(lbl_sp));
      bind_mem(2, 4, sp_off(clr_sp), sp_len(clr_sp));
      bind_mem(2, 5, M_TMP2, fe_l);
      if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
    if (ok && prep_cd(Q_SEL_CA_BY_KEY.off, Q_SEL_CA_BY_KEY.len, 2) == 0) {
      bind_mem(2, 1, M_TMP2 + 512, klen);
      if (sqlitx::step(2) == SQLITE_ROW) { acc_id = sqlitx::column_int64(2, 0); }
      sqlitx::finalize(2);
    }
  }
  if (acc_id <= 0) { ok = 0; }

  // Sync metadata to smtp_servers with password = '' (keeps EmailOutreachScreen compatible!)
  let leg_id = 0;
  if (ok && scalar_cd(Q_CHK_SMTP_TBL.off, Q_CHK_SMTP_TBL.len) == 1) {
    if (prep_cd(Q_GET_LEGACY_ID.off, Q_GET_LEGACY_ID.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      if (sqlitx::step(2) == SQLITE_ROW) { leg_id = sqlitx::column_int64(2, 0); }
      sqlitx::finalize(2);
    }
    let sh_sp = st[CFG_HOST_SP];
    let su_sp = st[CFG_USER_SP];
    let ssec_o = sec_code_cd_off(st[CFG_SMTP_SEC]);
    let ssec_l = sec_code_cd_len(st[CFG_SMTP_SEC]);
    m_ap_cd(M_TMP3 + 64, ssec_o, ssec_l);
    if (leg_id > 0) {
      if (prep_cd(Q_UPD_SMTP.off, Q_UPD_SMTP.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, leg_id);
        bind_mem(2, 2, dno, dnl);
        bind_mem(2, 3, sp_off(sh_sp), sp_len(sh_sp));
        sqlitx::bind_int64(2, 4, st[CFG_SMTP_PORT]);
        bind_mem(2, 5, sp_off(su_sp), sp_len(su_sp));
        bind_mem(2, 6, M_TMP2, fe_l);
        bind_mem(2, 7, sp_off(fn_sp), sp_len(fn_sp));
        bind_mem(2, 8, M_TMP3 + 64, ssec_l);
        sqlitx::step(2);
        sqlitx::finalize(2);
      }
    } else {
      if (prep_cd(Q_INS_SMTP.off, Q_INS_SMTP.len, 2) == 0) {
        bind_mem(2, 1, dno, dnl);
        bind_mem(2, 2, sp_off(sh_sp), sp_len(sh_sp));
        sqlitx::bind_int64(2, 3, st[CFG_SMTP_PORT]);
        bind_mem(2, 4, sp_off(su_sp), sp_len(su_sp));
        bind_mem(2, 5, M_TMP2, fe_l);
        bind_mem(2, 6, sp_off(fn_sp), sp_len(fn_sp));
        bind_mem(2, 7, M_TMP3 + 64, ssec_l);
        if (sqlitx::step(2) == SQLITE_DONE) { leg_id = c_last_rowid(sql_h[0]); }
        sqlitx::finalize(2);
      }
    }
  }

  // Upsert email_accounts
  if (ok) {
    let sp = m_ap_cd(M_TMP2 + 1024, S_SREF_PFX.off, S_SREF_PFX.len);
    sp = m_ap_i(sp, acc_id);
    let sref_l = sp - (M_TMP2 + 1024);

    let at_sp = st[CFG_AUTH_TYPE_SP];
    if (sp_len(at_sp) <= 0) { m_ap_cd(M_TMP3 + 128, S_APP_PW.off, S_APP_PW.len); at_sp = sp_mk(M_TMP3 + 128, S_APP_PW.len); }
    let f_sp = st[CFG_FOLDERS_SP];
    if (sp_len(f_sp) <= 0) { m_ap_cd(M_TMP3 + 256, S_DEF_FOLDERS.off, S_DEF_FOLDERS.len); f_sp = sp_mk(M_TMP3 + 256, S_DEF_FOLDERS.len); }
    let ssec_l = sec_code_cd_len(st[CFG_SMTP_SEC]);
    m_ap_cd(M_TMP3 + 64, sec_code_cd_off(st[CFG_SMTP_SEC]), ssec_l);
    let isec_l = sec_code_cd_len(st[CFG_IMAP_SEC]);
    m_ap_cd(M_TMP3 + 96, sec_code_cd_off(st[CFG_IMAP_SEC]), isec_l);

    if (prep_cd(Q_UPS_EA.off, Q_UPS_EA.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      if (leg_id > 0) { sqlitx::bind_int64(2, 2, leg_id); } else { sqlitx::bind_null(2, 2); }
      bind_mem(2, 3, sp_off(at_sp), sp_len(at_sp));
      bind_mem(2, 4, M_TMP2, fe_l);
      bind_mem(2, 5, sp_off(fn_sp), sp_len(fn_sp));
      bind_mem(2, 6, sp_off(st[CFG_HOST_SP]), sp_len(st[CFG_HOST_SP]));
      sqlitx::bind_int64(2, 7, st[CFG_SMTP_PORT]);
      bind_mem(2, 8, M_TMP3 + 64, ssec_l);
      bind_mem(2, 9, sp_off(st[CFG_USER_SP]), sp_len(st[CFG_USER_SP]));
      sqlitx::bind_int64(2, 10, st[CFG_IMAP_EN] ? 1 : 0);
      bind_mem_opt(2, 11, sp_off(st[CFG_IMAP_HOST_SP]), sp_len(st[CFG_IMAP_HOST_SP]));
      sqlitx::bind_int64(2, 12, st[CFG_IMAP_PORT] > 0 ? st[CFG_IMAP_PORT] : 993);
      bind_mem(2, 13, M_TMP3 + 96, isec_l);
      bind_mem_opt(2, 14, sp_off(st[CFG_IMAP_USER_SP]), sp_len(st[CFG_IMAP_USER_SP]));
      bind_mem(2, 15, sp_off(f_sp), sp_len(f_sp));
      bind_mem(2, 16, sp_off(st[CFG_SIG_SP]), sp_len(st[CFG_SIG_SP]));
      bind_mem(2, 17, M_TMP2 + 1024, sref_l);
      if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
  }

  // Encrypt & store secret if password was provided and non-empty
  if (ok && st[CFG_HAS_PASS_ARG] == 1 && pass_len > 0) {
    if (em_vault::store_secret(acc_id, M_PASS, pass_len) < 0) { ok = 0; }
  }
  if (pass_len > 0) { m_zero(M_PASS, pass_len); }

  if (!ok) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -3; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -4; }
  return get_account_json(acc_id);
}

export func delete_account(id) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_FIND_DEL.off, Q_FIND_DEL.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, id);
  let acc_id = 0;
  let leg_id = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    acc_id = sqlitx::column_int64(1, 0);
    leg_id = sqlitx::column_int64(1, 1);
  }
  sqlitx::finalize(1);
  if (acc_id <= 0) { return -3; }

  em_vault::delete_secret(acc_id);
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -4; }
  if (prep_cd(Q_DEL_EA.off, Q_DEL_EA.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id); sqlitx::step(2); sqlitx::finalize(2);
  }
  if (leg_id > 0 && scalar_cd(Q_CHK_SMTP_TBL.off, Q_CHK_SMTP_TBL.len) == 1) {
    if (prep_cd(Q_DEL_SMTP.off, Q_DEL_SMTP.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, leg_id); sqlitx::step(2); sqlitx::finalize(2);
    }
  }
  if (prep_cd(Q_DEACT_CA.off, Q_DEACT_CA.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id); sqlitx::step(2); sqlitx::finalize(2);
  }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -5; }

  let pos = m_ap_cd(M_JSON_RESP, S_DEL_1.off, S_DEL_1.len);
  pos = m_ap_i(pos, acc_id);
  pos = m_ap_cd(pos, S_DEL_2.off, S_DEL_2.len);
  st[ST_RESP_LEN] = pos - M_JSON_RESP;
  return pos - M_JSON_RESP;
}

export func list_imap_accounts(out_st_off) {
  if (db_open() < 0) { return 0; }
  if (prep_cd(Q_IMAP_ACCS.off, Q_IMAP_ACCS.len, 1) < 0) { return 0; }
  let cnt = 0;
  while (sqlitx::step(1) == SQLITE_ROW && cnt < 15) {
    st[out_st_off + cnt] = sqlitx::column_int64(1, 0);
    cnt += 1;
  }
  sqlitx::finalize(1);
  return cnt;
}

export func get_imap_cursor(acc_id) {
  st[ST_IMAP_UIDVAL] = 0;
  st[ST_IMAP_LAST_UID] = 0;
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_GET_CURSOR.off, Q_GET_CURSOR.len, 1) < 0) { return -1; }
  sqlitx::bind_int64(1, 1, acc_id);
  if (sqlitx::step(1) == SQLITE_ROW) {
    st[ST_IMAP_UIDVAL] = sqlitx::column_int64(1, 0);
    st[ST_IMAP_LAST_UID] = sqlitx::column_int64(1, 1);
  }
  sqlitx::finalize(1);
  return 0;
}

export func update_imap_cursor(acc_id, uidval, last_uid) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_UPD_CURSOR.off, Q_UPD_CURSOR.len, 2) < 0) { return -1; }
  sqlitx::bind_int64(2, 1, acc_id);
  sqlitx::bind_int64(2, 2, uidval);
  sqlitx::bind_int64(2, 3, last_uid);
  sqlitx::step(2);
  sqlitx::finalize(2);
  return 0;
}

export func set_account_status(acc_id, is_ok, err_off, err_len) {
  if (db_open() < 0) { return -1; }
  if (is_ok) {
    if (prep_cd(Q_SET_CA_OK.off, Q_SET_CA_OK.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id); sqlitx::step(2); sqlitx::finalize(2);
    }
  } else {
    if (prep_cd(Q_SET_CA_ERR.off, Q_SET_CA_ERR.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem_opt(2, 2, err_off, err_len);
      sqlitx::step(2); sqlitx::finalize(2);
    }
  }
  return 0;
}

// Lookup conversation_id by matching a single Message-ID token in mem[off..off+len)
func find_conv_by_mid(acc_id, off, len) {
  if (len <= 0) { return 0; }
  if (prep_cd(Q_FIND_CONV_MID.off, Q_FIND_CONV_MID.len, 2) < 0) { return 0; }
  sqlitx::bind_int64(2, 1, acc_id);
  bind_mem(2, 2, off, len);
  let cid = 0;
  if (sqlitx::step(2) == SQLITE_ROW) { cid = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  return cid;
}

// Builds RS #580 v2 content_json (8 legacy keys + 10 enterprise keys + htmlVersion:2) into mem[dst..], returns length.
func build_content_json_from_pm(dst) {
  let p = dst;
  let sp = st[PM_SUBJECT];
  p = m_ap_cd(p, S_CJ_SUBJ.off, S_CJ_SUBJ.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_CC];
  p = m_ap_cd(p, S_CJ_CC.off, S_CJ_CC.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_FROM_EMAIL];
  p = m_ap_cd(p, S_CJ_FROM.off, S_CJ_FROM.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_TO];
  p = m_ap_cd(p, S_CJ_TO.off, S_CJ_TO.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_REPLY_TO];
  p = m_ap_cd(p, S_CJ_RT.off, S_CJ_RT.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_MSG_ID];
  p = m_ap_cd(p, S_CJ_MID.off, S_CJ_MID.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_IN_REPLY_TO];
  p = m_ap_cd(p, S_CJ_IRT.off, S_CJ_IRT.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_REFERENCES];
  p = m_ap_cd(p, S_CJ_REFS.off, S_CJ_REFS.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));

  // New RS #580 fields (100% contract with FE Ishar)
  sp = st[PM_FROM_NAME];
  p = m_ap_cd(p, S_CJ_FNAME.off, S_CJ_FNAME.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_DATE];
  p = m_ap_cd(p, S_CJ_DHDR.off, S_CJ_DHDR.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_HTML_PATH];
  p = m_ap_cd(p, S_CJ_HPATH.off, S_CJ_HPATH.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  p = m_ap_cd(p, S_CJ_HHTML.off, S_CJ_HHTML.len);
  p = st[PM_HAS_HTML] ? m_ap_cd(p, S_TRUE.off, S_TRUE.len) : m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  p = m_ap_cd(p, S_CJ_RICH.off, S_CJ_RICH.len);
  p = st[PM_IS_RICH_HTML] ? m_ap_cd(p, S_TRUE.off, S_TRUE.len) : m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  p = m_ap_cd(p, S_CJ_RIMG.off, S_CJ_RIMG.len);
  p = st[PM_HAS_REMOTE_IMG] ? m_ap_cd(p, S_TRUE.off, S_TRUE.len) : m_ap_cd(p, S_FALSE.off, S_FALSE.len);

  // cidMap: {"<cid>":"attachments-spool/<sha256>.<ext>",...}
  p = m_ap_cd(p, S_CJ_CIDM.off, S_CJ_CIDM.len);
  let ac = st[PM_ATT_COUNT];
  let ai = 0;
  let first_cid = 1;
  while (ai < ac) {
    let ab = PM_ATT_BASE + ai * PM_ATT_STRIDE;
    let cid_s = st[ab + 6];
    let rp_s = st[ab + 3];
    if (sp_len(cid_s) > 0 && sp_len(rp_s) > 0) {
      if (!first_cid) { mem[p] = 44; p += 1; }
      first_cid = 0;
      p = m_ap_jstr(p, sp_off(cid_s), sp_len(cid_s));
      mem[p] = 58; p += 1;
      p = m_ap_jstr(p, sp_off(rp_s), sp_len(rp_s));
    }
    ai += 1;
  }
  sp = st[PM_LIST_UNSUB];
  p = m_ap_cd(p, S_CJ_LUNS.off, S_CJ_LUNS.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  sp = st[PM_AUTH_SUMMARY];
  p = m_ap_cd(p, S_CJ_AUTH.off, S_CJ_AUTH.len);
  p = m_ap_jstr(p, sp_off(sp), sp_len(sp));
  p = m_ap_cd(p, S_CJ_HVER.off, S_CJ_HVER.len);
  return p - dst;
}

// Helper: builds attachment metadata_json into mem[dst..] with sha256 (+ optional inlineCid).
func build_att_meta_json(dst, sha_sp, cid_sp) {
  let mp = m_ap_cd(dst, S_META_SHA1.off, S_META_SHA1.len);
  mp = m_ap_jstr(mp, sp_off(sha_sp), sp_len(sha_sp));
  if (sp_len(cid_sp) > 0) {
    mp = m_ap_cd(mp, S_META_CID.off, S_META_CID.len);
    mp = m_ap_jstr(mp, sp_off(cid_sp), sp_len(cid_sp));
  }
  mem[mp] = 125; mp += 1;
  return mp - dst;
}

// Helper: inserts missing attachments for msg_id (deduped by (message_id, local_path) when check_dup!=0).
func insert_pm_attachments(msg_id, check_dup) {
  let ac = st[PM_ATT_COUNT];
  let ai = 0;
  while (ai < ac) {
    let ab = PM_ATT_BASE + ai * PM_ATT_STRIDE;
    let fn_s = st[ab + 0];
    let mi_s = st[ab + 1];
    let ty_s = st[ab + 2];
    let rp_s = st[ab + 3];
    let sz = st[ab + 4];
    let sh_s = st[ab + 5];
    let cid_s = st[ab + 6];
    let ml = build_att_meta_json(M_TMP3 + 64, sh_s, cid_s);

    let exists = 0;
    if (check_dup && prep_cd(Q_HAS_ATT_PATH.off, Q_HAS_ATT_PATH.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, msg_id);
      bind_mem(2, 2, sp_off(rp_s), sp_len(rp_s));
      if (sqlitx::step(2) == SQLITE_ROW) { exists = 1; }
      sqlitx::finalize(2);
    }
    if (exists) {
      if (sp_len(cid_s) > 0 && prep_cd(Q_UPD_ATT_META.off, Q_UPD_ATT_META.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, msg_id);
        bind_mem(2, 2, sp_off(rp_s), sp_len(rp_s));
        bind_mem(2, 3, M_TMP3 + 64, ml);
        sqlitx::step(2);
        sqlitx::finalize(2);
      }
    } else if (prep_cd(Q_INS_ATT.off, Q_INS_ATT.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, msg_id);
      bind_mem(2, 2, sp_off(ty_s), sp_len(ty_s));
      bind_mem(2, 3, sp_off(fn_s), sp_len(fn_s));
      bind_mem(2, 4, sp_off(mi_s), sp_len(mi_s));
      sqlitx::bind_int64(2, 5, sz);
      bind_mem(2, 6, sp_off(rp_s), sp_len(rp_s));
      bind_mem(2, 7, M_TMP3 + 64, ml);
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
    ai += 1;
  }
  return 0;
}

// RS #580: Returns 1 if account has NOT been marked backfilled in app_metadata AND has legacy inbound messages missing htmlVersion:2.
export func needs_html_v2_backfill(acc_id) {
  if (db_open() < 0 || acc_id <= 0) { return 0; }
  exec_cd(Q_DDL_META.off, Q_DDL_META.len);
  let kp = m_ap_cd(M_TMP1, S_BF_KEY_PFX.off, S_BF_KEY_PFX.len);
  kp = m_ap_i(kp, acc_id);
  let klen = kp - M_TMP1;
  if (prep_cd(Q_GET_META.off, Q_GET_META.len, 1) == 0) {
    bind_mem(1, 1, M_TMP1, klen);
    let has_key = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
    sqlitx::finalize(1);
    if (has_key) { return 0; }
  }
  let has_leg = 0;
  if (prep_cd(Q_HAS_LEGACY_HTML.off, Q_HAS_LEGACY_HTML.len, 1) == 0) {
    sqlitx::bind_int64(1, 1, acc_id);
    if (sqlitx::step(1) == SQLITE_ROW) { has_leg = 1; }
    sqlitx::finalize(1);
  }
  return has_leg;
}

// Marks app_metadata['email.html_v2_backfilled.<acc_id>'] = '1'.
export func mark_html_v2_backfilled(acc_id) {
  if (db_open() < 0 || acc_id <= 0) { return -1; }
  exec_cd(Q_DDL_META.off, Q_DDL_META.len);
  let kp = m_ap_cd(M_TMP1, S_BF_KEY_PFX.off, S_BF_KEY_PFX.len);
  kp = m_ap_i(kp, acc_id);
  let klen = kp - M_TMP1;
  m_ap_cd(M_TMP2, S_ONE.off, S_ONE.len);
  if (prep_cd(Q_SET_META.off, Q_SET_META.len, 2) == 0) {
    bind_mem(2, 1, M_TMP1, klen);
    bind_mem(2, 2, M_TMP2, S_ONE.len);
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  return 0;
}

// Ingests parsed email (from em_mime::parse_raw_email in PM_*) into SQLite with RFC 5322 threading.
// Returns:
//   1 if new message inserted (st[ST_ING_CID], st[ST_ING_MID] set)
//   2 if existing legacy message (missing htmlVersion:2) was backfilled in-place (0 duplicates!)
//   0 if already ingested with htmlVersion:2 (or invalid from)
//  <0 on error.
export func ingest_inbound(acc_id) {
  if (db_open() < 0) { return -1; }
  let fe_sp = st[PM_FROM_EMAIL];
  if (sp_len(fe_sp) <= 0) { return 0; }
  let mid_sp = st[PM_MSG_ID];
  let date_iso_sp = st[PM_DATE_ISO];

  // Build v2 content_json in M_DYNAMIC (64 KiB cap; handles 32 cidMap entries + long headers safely!)
  if (em_ensure_mem(M_DYNAMIC + 65536) < 0) { return -1; }
  let cj_len = build_content_json_from_pm(M_DYNAMIC);

  // 1. Dedup / Idempotent In-Place Backfill check by (channel_account_id, provider_message_id)
  if (sp_len(mid_sp) > 0) {
    let ex_mid = 0;
    let ex_cid = 0;
    let has_v2 = 0;
    if (prep_cd(Q_DEDUP_MSG_V2.off, Q_DEDUP_MSG_V2.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, sp_off(mid_sp), sp_len(mid_sp));
      if (sqlitx::step(2) == SQLITE_ROW) {
        ex_mid = sqlitx::column_int64(2, 0);
        ex_cid = sqlitx::column_int64(2, 1);
        has_v2 = sqlitx::column_int64(2, 2);
      }
      sqlitx::finalize(2);
    }
    if (ex_mid > 0) {
      if (has_v2 != 0) { return 0; }
      // Legacy message missing htmlVersion:2 -> in-place UPDATE + deduped attachment insert + MAX last_message_at recompute!
      if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -2; }
      let ok_bf = 1;
      if (prep_cd(Q_UPD_MSG_BF.off, Q_UPD_MSG_BF.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, ex_mid);
        bind_mem(2, 2, st[PM_BODY_OFF], st[PM_BODY_LEN]);
        bind_mem(2, 3, M_DYNAMIC, cj_len);
        bind_mem(2, 4, sp_off(date_iso_sp), sp_len(date_iso_sp));
        if (sqlitx::step(2) != SQLITE_DONE) { ok_bf = 0; }
        sqlitx::finalize(2);
      } else { ok_bf = 0; }
      if (ok_bf) {
        insert_pm_attachments(ex_mid, 1);
        if (prep_cd(Q_RECOMP_CONV_TS.off, Q_RECOMP_CONV_TS.len, 2) == 0) {
          sqlitx::bind_int64(2, 1, ex_cid);
          sqlitx::step(2);
          sqlitx::finalize(2);
        }
      }
      if (!ok_bf) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -3; }
      if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -4; }
      st[ST_ING_CID] = ex_cid;
      st[ST_ING_MID] = ex_mid;
      return 2;
    }
  }

  // 2. Thread resolution: In-Reply-To -> References tokens -> fallback (peer_email|lower_norm_subject)
  let cid = 0;
  let irt_sp = st[PM_IN_REPLY_TO];
  if (sp_len(irt_sp) > 0) {
    cid = find_conv_by_mid(acc_id, sp_off(irt_sp), sp_len(irt_sp));
  }
  if (cid == 0 && sp_len(st[PM_REFERENCES]) > 0) {
    let ro = sp_off(st[PM_REFERENCES]);
    let rl = sp_len(st[PM_REFERENCES]);
    let i = 0;
    while (i < rl && cid == 0) {
      while (i < rl && mem[ro + i] <= 32) { i += 1; }
      let ts = i;
      while (i < rl && mem[ro + i] > 32) { i += 1; }
      if (i > ts) { cid = find_conv_by_mid(acc_id, ro + ts, i - ts); }
    }
  }

  // Build fallback external_thread_id: "<lower_peer_email>|<lower_norm_subject>" at M_TMP1
  // Accepted (RS #666): a key stored with wrongly decoded subject bytes, before #661/#666, does not match the
  // correct key, so a reply without In-Reply-To/References starts a second thread. Old rows are not rewritten.
  let nsubj_sp = st[PM_NORM_SUBJ];
  let tp = m_cpy(M_TMP1, sp_off(fe_sp), sp_len(fe_sp));
  mem[tp] = 124; tp += 1;
  let nso = sp_off(nsubj_sp); let nsl = sp_len(nsubj_sp);
  let i = 0;
  while (i < nsl && i < 200) { mem[tp + i] = to_lo(mem[nso + i]); i += 1; }
  // RS #657: never cut inside a UTF-8 character.
  while (i > 0 && i < nsl && (mem[nso + i] & 0xC0) == 0x80) { i -= 1; }
  tp += i;
  let ext_len = tp - M_TMP1;

  if (cid == 0) {
    if (prep_cd(Q_FIND_CONV_EXT.off, Q_FIND_CONV_EXT.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, M_TMP1, ext_len);
      bind_mem(2, 3, sp_off(fe_sp), sp_len(fe_sp));
      if (sqlitx::step(2) == SQLITE_ROW) { cid = sqlitx::column_int64(2, 0); }
      sqlitx::finalize(2);
    }
  }

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -2; }
  let ok = 1;

  if (cid == 0) {
    if (prep_cd(Q_INS_CONV_TS.off, Q_INS_CONV_TS.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, M_TMP1, ext_len);
      if (nsl > 0) { bind_mem(2, 3, nso, nsl); } else { bind_mem(2, 3, sp_off(fe_sp), sp_len(fe_sp)); }
      bind_mem(2, 4, sp_off(date_iso_sp), sp_len(date_iso_sp));
      if (sqlitx::step(2) == SQLITE_DONE) { cid = c_last_rowid(sql_h[0]); } else { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
  } else {
    // Update last_message_at using MAX (never moves backwards when ingesting an older email!)
    if (prep_cd(Q_UPD_CONV_TS_MAX.off, Q_UPD_CONV_TS_MAX.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, cid);
      bind_mem(2, 2, sp_off(date_iso_sp), sp_len(date_iso_sp));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }

  // Upsert sender identity & participant
  let ident_id = 0;
  if (ok && prep_cd(Q_UPS_IDENT.off, Q_UPS_IDENT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, sp_off(fe_sp), sp_len(fe_sp));
    let fn_sp = st[PM_FROM_NAME];
    if (sp_len(fn_sp) > 0) { bind_mem(2, 3, sp_off(fn_sp), sp_len(fn_sp)); }
    else { bind_mem(2, 3, sp_off(fe_sp), sp_len(fe_sp)); }
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  if (ok && prep_cd(Q_SEL_IDENT.off, Q_SEL_IDENT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, sp_off(fe_sp), sp_len(fe_sp));
    if (sqlitx::step(2) == SQLITE_ROW) { ident_id = sqlitx::column_int64(2, 0); }
    sqlitx::finalize(2);
  }
  if (ok && ident_id > 0 && prep_cd(Q_INS_PART.off, Q_INS_PART.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, cid);
    sqlitx::bind_int64(2, 2, ident_id);
    sqlitx::step(2);
    sqlitx::finalize(2);
  }

  // Determine content_type: first non-inline attachment type if any, else "text"
  let ct_o = M_TMP3;
  let ct_l = S_TEXT.len;
  m_ap_cd(ct_o, S_TEXT.off, S_TEXT.len);
  let ac_ct = st[PM_ATT_COUNT];
  let ai_ct = 0;
  while (ai_ct < ac_ct) {
    let ab = PM_ATT_BASE + ai_ct * PM_ATT_STRIDE;
    if (st[ab + 7] == 0) {
      let at0 = st[ab + 2];
      ct_o = sp_off(at0); ct_l = sp_len(at0);
      break;
    }
    ai_ct += 1;
  }

  let msg_id = 0;
  if (ok && prep_cd(Q_INS_MSG_IN.off, Q_INS_MSG_IN.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, cid);
    if (ident_id > 0) { sqlitx::bind_int64(2, 2, ident_id); } else { sqlitx::bind_null(2, 2); }
    bind_mem_opt(2, 3, sp_off(mid_sp), sp_len(mid_sp));
    bind_mem(2, 4, ct_o, ct_l);
    bind_mem(2, 5, st[PM_BODY_OFF], st[PM_BODY_LEN]);
    bind_mem(2, 6, M_DYNAMIC, cj_len);
    bind_mem(2, 7, sp_off(date_iso_sp), sp_len(date_iso_sp));
    if (sqlitx::step(2) == SQLITE_DONE) { msg_id = c_last_rowid(sql_h[0]); } else { ok = 0; }
    sqlitx::finalize(2);
  } else { ok = 0; }

  if (ok && msg_id > 0) {
    insert_pm_attachments(msg_id, 0);
  }

  if (!ok) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -3; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -4; }
  st[ST_ING_CID] = cid;
  st[ST_ING_MID] = msg_id;
  return 1;
}

// ---------------- Outbox claim/complete/fail/recover ----------------

export func recover_outbox() {
  if (db_open() < 0) { return -1; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -1; }
  exec_cd(Q_REC_MSG.off, Q_REC_MSG.len);
  exec_cd(Q_REC_JOB.off, Q_REC_JOB.len);
  exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  return 0;
}

func ob_alloc_str(n) {
  let p = st[OB_STR_POS];
  if (n < 0 || p + n + 1 > M_OUTBOX + 32768) { return 0; }
  st[OB_STR_POS] = p + n + 1;
  return p;
}

// Tiny JSON string extractor for flat content_json keys ("subject", "cc", "to", "inReplyTo", "references").
func extract_flat_json_str(j_sp, k_sp, dst, dcap) {
  let joff = sp_off(j_sp); let jlen = sp_len(j_sp);
  let key_off = sp_off(k_sp); let key_len = sp_len(k_sp);
  let i = 0;
  while (i + key_len + 3 < jlen) {
    if (mem[joff + i] == 34 && m_eq_cd(joff + i + 1, key_len, key_off, key_len) && mem[joff + i + 1 + key_len] == 34) {
      let k = i + 2 + key_len;
      while (k < jlen && (mem[joff + k] == 32 || mem[joff + k] == 58)) { k += 1; }
      if (k < jlen && mem[joff + k] == 34) {
        k += 1;
        let op = 0;
        while (k < jlen && mem[joff + k] != 34 && op < dcap) {
          let c = mem[joff + k];
          if (c == 92 && k + 1 < jlen) {
            k += 1;
            let e = mem[joff + k];
            if (e == 110) { c = 10; } else if (e == 114) { c = 13; } else if (e == 116) { c = 9; } else { c = e; }
          }
          mem[dst + op] = c; op += 1; k += 1;
        }
        return op;
      }
    }
    i += 1;
  }
  return 0;
}

data JK_SUBJ str "subject";
data JK_CC str "cc";
data JK_TO str "to";
data JK_IRT str "inReplyTo";
data JK_REFS str "references";
data JK_NO_THREAD str "disableThreading";

// Safely extracts a top-level boolean key from flat JSON object (skips string contents & escapes).
// Returns 1 iff top-level key's value is literal `true`, 0 otherwise.
func extract_flat_json_bool(j_sp, k_sp) {
  let joff = sp_off(j_sp); let jlen = sp_len(j_sp);
  let key_off = sp_off(k_sp); let key_len = sp_len(k_sp);
  let i = 0;
  while (i < jlen && mem[joff + i] <= 32) { i += 1; }
  if (i >= jlen || mem[joff + i] != 123) { return 0; }
  i += 1;
  let depth = 1;
  while (i < jlen && depth > 0) {
    while (i < jlen && (mem[joff + i] <= 32 || mem[joff + i] == 44)) { i += 1; }
    if (i >= jlen) { break; }
    let c = mem[joff + i];
    if (c == 125) {
      depth -= 1; i += 1;
    } else if (depth == 1 && c == 34) {
      let ks = i + 1;
      i += 1;
      while (i < jlen && mem[joff + i] != 34) {
        if (mem[joff + i] == 92 && i + 1 < jlen) { i += 2; } else { i += 1; }
      }
      let ke = i;
      if (i < jlen) { i += 1; }
      let is_match = (ke - ks == key_len && m_eq_cd(joff + ks, key_len, key_off, key_len)) ? 1 : 0;
      while (i < jlen && mem[joff + i] <= 32) { i += 1; }
      if (i < jlen && mem[joff + i] == 58) { i += 1; }
      while (i < jlen && mem[joff + i] <= 32) { i += 1; }
      if (is_match) {
        if (i + 4 <= jlen && m_eq_cd(joff + i, 4, S_TRUE.off, S_TRUE.len)) {
          if (i + 4 == jlen) { return 1; }
          let nc = mem[joff + i + 4];
          if (nc <= 32 || nc == 44 || nc == 125) { return 1; }
        }
        return 0;
      }
      if (i < jlen && mem[joff + i] == 34) {
        i += 1;
        while (i < jlen && mem[joff + i] != 34) {
          if (mem[joff + i] == 92 && i + 1 < jlen) { i += 2; } else { i += 1; }
        }
        if (i < jlen) { i += 1; }
      } else if (i < jlen && (mem[joff + i] == 123 || mem[joff + i] == 91)) {
        let d2 = 1; i += 1;
        while (i < jlen && d2 > 0) {
          let vc = mem[joff + i];
          if (vc == 34) {
            i += 1;
            while (i < jlen && mem[joff + i] != 34) {
              if (mem[joff + i] == 92 && i + 1 < jlen) { i += 2; } else { i += 1; }
            }
            if (i < jlen) { i += 1; }
          } else {
            if (vc == 123 || vc == 91) { d2 += 1; }
            else if (vc == 125 || vc == 93) { d2 -= 1; }
            i += 1;
          }
        }
      } else {
        while (i < jlen && mem[joff + i] != 44 && mem[joff + i] != 125) { i += 1; }
      }
    } else {
      i += 1;
    }
  }
  return 0;
}

// Claims 1 pending email outbox job. Returns 1 if claimed, 0 if none, <0 on error.
export func claim_outbox() {
  if (db_open() < 0) { return -1; }
  st[OB_STR_POS] = M_OUTBOX;
  st[OB_HAS_ATT] = 0;
  st[OB_ATT_COUNT] = 0;
  st[OB_NO_THREAD] = 0;
  st[OB_ATT_PATH_SP] = 0;
  st[OB_ATT_FNAME_SP] = 0;
  st[OB_ATT_MIME_SP] = 0;
  let zi = 0;
  while (zi < OB_ATTS_MAX * OB_ATTS_STRIDE) {
    st[OB_ATTS_BASE + zi] = 0;
    zi += 1;
  }
  if (prep_cd(Q_OB_CLAIM.off, Q_OB_CLAIM.len, 1) < 0) { return -2; }
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return 0; }

  let jl = col_to_mem(1, 0, M_TMP1, 128);
  let jp = ob_alloc_str(jl); m_cpy(jp, M_TMP1, jl); st[OB_JOB_SP] = sp_mk(jp, jl);
  st[OB_MSG_ID] = sqlitx::column_int64(1, 1);
  st[OB_CONV_ID] = sqlitx::column_int64(1, 2);
  st[OB_ACC_ID] = sqlitx::column_int64(1, 3);
  let ext_l = col_to_mem(1, 4, M_TMP1, 512);
  let title_l = col_to_mem(1, 5, M_TMP1 + 512, 512);
  let txt_l = col_to_mem(1, 6, M_MIME_TEXT, 500000);
  st[OB_TEXT_SP] = sp_mk(M_MIME_TEXT, txt_l);
  let cj_l = col_to_mem(1, 7, M_TMP2, 16000);
  let bat_l = col_to_mem(1, 8, M_TMP3, 128);
  if (bat_l > 0) { let bp = ob_alloc_str(bat_l); m_cpy(bp, M_TMP3, bat_l); st[OB_BATCH_SP] = sp_mk(bp, bat_l); }
  else { st[OB_BATCH_SP] = 0; }
  st[OB_ATTEMPT] = sqlitx::column_int64(1, 9) + 1;
  let irt_l = col_to_mem(1, 10, M_TMP3 + 256, 512);
  sqlitx::finalize(1);

  // Extract peer email (to): content_json.to -> external_thread_id before '|'
  let cj_sp = sp_mk(M_TMP2, cj_l);
  let to_l = extract_flat_json_str(cj_sp, sp_mk(JK_TO.off, JK_TO.len), M_TMP3 + 1024, 320);
  if (to_l <= 0) {
    let bar = 0;
    while (bar < ext_l && mem[M_TMP1 + bar] != 124) { bar += 1; }
    to_l = bar;
    m_cpy(M_TMP3 + 1024, M_TMP1, to_l);
  }
  let top = ob_alloc_str(to_l); m_cpy(top, M_TMP3 + 1024, to_l); st[OB_TO_SP] = sp_mk(top, to_l);

  // Subject: content_json.subject -> conv.title
  let sub_l = extract_flat_json_str(cj_sp, sp_mk(JK_SUBJ.off, JK_SUBJ.len), M_TMP3 + 1536, 1024);
  if (sub_l <= 0 && title_l > 0) { sub_l = title_l; m_cpy(M_TMP3 + 1536, M_TMP1 + 512, sub_l); }
  let subp = ob_alloc_str(sub_l); m_cpy(subp, M_TMP3 + 1536, sub_l); st[OB_SUBJ_SP] = sp_mk(subp, sub_l);

  // Cc: content_json.cc
  let cc_l = extract_flat_json_str(cj_sp, sp_mk(JK_CC.off, JK_CC.len), M_TMP3 + 2600, 1024);
  if (cc_l > 0) { let ccp = ob_alloc_str(cc_l); m_cpy(ccp, M_TMP3 + 2600, cc_l); st[OB_CC_SP] = sp_mk(ccp, cc_l); }
  else { st[OB_CC_SP] = 0; }

  // RS #609: disableThreading forces OB_IRT_SP = 0 and OB_REFS_SP = 0 (skip Q_OB_REFS & ignore content_json/DB threading)
  let no_thread = extract_flat_json_bool(cj_sp, sp_mk(JK_NO_THREAD.off, JK_NO_THREAD.len));
  st[OB_NO_THREAD] = no_thread;
  if (no_thread != 0) {
    st[OB_IRT_SP] = 0;
    st[OB_REFS_SP] = 0;
  } else {
    // In-Reply-To: content_json.inReplyTo -> DB previous message_id
    let cj_irt = extract_flat_json_str(cj_sp, sp_mk(JK_IRT.off, JK_IRT.len), M_TMP3 + 3800, 512);
    if (cj_irt > 0) { irt_l = cj_irt; m_cpy(M_TMP3 + 256, M_TMP3 + 3800, irt_l); }
    if (irt_l > 0) { let ip = ob_alloc_str(irt_l); if (ip > 0) { m_cpy(ip, M_TMP3 + 256, irt_l); st[OB_IRT_SP] = sp_mk(ip, irt_l); } else { st[OB_IRT_SP] = 0; } }
    else { st[OB_IRT_SP] = 0; }

    // References: content_json.references -> DB prior Message-IDs in thread
    let ref_l = extract_flat_json_str(cj_sp, sp_mk(JK_REFS.off, JK_REFS.len), M_TMP3 + 4400, 2048);
    if (ref_l <= 0 && prep_cd(Q_OB_REFS.off, Q_OB_REFS.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, st[OB_CONV_ID]);
      sqlitx::bind_int64(2, 2, st[OB_MSG_ID]);
      if (sqlitx::step(2) == SQLITE_ROW) { ref_l = col_to_mem(2, 0, M_TMP3 + 4400, 2048); }
      sqlitx::finalize(2);
    }
    if (ref_l > 0) { let rp = ob_alloc_str(ref_l); if (rp > 0) { m_cpy(rp, M_TMP3 + 4400, ref_l); st[OB_REFS_SP] = sp_mk(rp, ref_l); } else { st[OB_REFS_SP] = 0; } }
    else { st[OB_REFS_SP] = 0; }
  }

  // Transition job->running, msg->sending + load up to 16 attachments into OB_ATTS_BASE
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -3; }
  if (prep_cd(Q_OB_RUN_JOB.off, Q_OB_RUN_JOB.len, 2) == 0) {
    bind_mem(2, 1, sp_off(st[OB_JOB_SP]), sp_len(st[OB_JOB_SP]));
    sqlitx::step(2); sqlitx::finalize(2);
  }
  if (prep_cd(Q_OB_RUN_MSG.off, Q_OB_RUN_MSG.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, st[OB_MSG_ID]);
    sqlitx::step(2); sqlitx::finalize(2);
  }
  if (prep_cd(Q_OB_ATT.off, Q_OB_ATT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, st[OB_MSG_ID]);
    let acnt = 0;
    let att_ovf = 0;
    while (sqlitx::step(2) == SQLITE_ROW && acnt < OB_ATTS_MAX) {
      let apl = col_to_mem(2, 0, M_TMP1, 2048);
      let afl = col_to_mem(2, 1, M_TMP1 + 2048, 256);
      let aml = col_to_mem(2, 2, M_TMP1 + 2560, 128);
      if (apl > 0) {
        let pp = ob_alloc_str(apl);
        let fp = ob_alloc_str(afl);
        let mp = ob_alloc_str(aml);
        if (pp == 0 || fp == 0 || mp == 0) {
          att_ovf = 1;
          break;
        }
        m_cpy(pp, M_TMP1, apl);
        if (afl > 0) { m_cpy(fp, M_TMP1 + 2048, afl); }
        if (aml > 0) { m_cpy(mp, M_TMP1 + 2560, aml); }
        let ab = OB_ATTS_BASE + acnt * OB_ATTS_STRIDE;
        st[ab + 0] = sp_mk(pp, apl);
        st[ab + 1] = sp_mk(fp, afl);
        st[ab + 2] = sp_mk(mp, aml);
        if (acnt == 0) {
          st[OB_ATT_PATH_SP] = st[ab + 0];
          st[OB_ATT_FNAME_SP] = st[ab + 1];
          st[OB_ATT_MIME_SP] = st[ab + 2];
        }
        acnt += 1;
      }
    }
    sqlitx::finalize(2);
    if (att_ovf != 0) {
      st[OB_HAS_ATT] = 1;
      st[OB_ATT_COUNT] = -1;
    } else {
      st[OB_ATT_COUNT] = acnt;
      st[OB_HAS_ATT] = acnt > 0 ? 1 : 0;
    }
  }
  exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  return 1;
}

export func complete_outbox(pmid_off, pmid_len, cjson_off, cjson_len) {
  if (db_open() < 0) { return -1; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -1; }
  if (prep_cd(Q_OB_DONE_JOB.off, Q_OB_DONE_JOB.len, 2) == 0) {
    bind_mem(2, 1, sp_off(st[OB_JOB_SP]), sp_len(st[OB_JOB_SP]));
    sqlitx::step(2); sqlitx::finalize(2);
  }
  if (prep_cd(Q_OB_DONE_MSG.off, Q_OB_DONE_MSG.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, st[OB_MSG_ID]);
    bind_mem_opt(2, 2, pmid_off, pmid_len);
    bind_mem_opt(2, 3, cjson_off, cjson_len);
    sqlitx::step(2); sqlitx::finalize(2);
  }
  if (prep_cd(Q_UPD_CONV_TS.off, Q_UPD_CONV_TS.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, st[OB_CONV_ID]);
    sqlitx::step(2); sqlitx::finalize(2);
  }
  exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  return 0;
}

export func fail_outbox(err_off, err_len) {
  if (db_open() < 0) { return -1; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -1; }
  if (prep_cd(Q_OB_FAIL_JOB.off, Q_OB_FAIL_JOB.len, 2) == 0) {
    bind_mem(2, 1, sp_off(st[OB_JOB_SP]), sp_len(st[OB_JOB_SP]));
    bind_mem_opt(2, 2, err_off, err_len);
    sqlitx::step(2); sqlitx::finalize(2);
  }
  if (prep_cd(Q_OB_FAIL_MSG.off, Q_OB_FAIL_MSG.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, st[OB_MSG_ID]);
    bind_mem_opt(2, 2, err_off, err_len);
    sqlitx::step(2); sqlitx::finalize(2);
  }
  exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  return 0;
}

// ---------------- Conversation RPC DB helpers ----------------

export func default_email_account() {
  if (db_open() < 0) { return 0; }
  let id = 0;
  if (prep_cd(Q_DEF_EMAIL_ACC.off, Q_DEF_EMAIL_ACC.len, 1) == 0) {
    if (sqlitx::step(1) == SQLITE_ROW) { id = sqlitx::column_int64(1, 0); }
    sqlitx::finalize(1);
  }
  return id;
}

// Resolves effective staged attachment count from ST_ARG_ATT_COUNT (or legacy ST_ARG_ATT_SP).
func resolve_arg_att_count() {
  let c = st[ST_ARG_ATT_COUNT];
  if (c == 0 && sp_len(st[ST_ARG_ATT_SP]) > 0) {
    st[ST_ARG_ATTS_BASE] = st[ST_ARG_ATT_SP];
    c = 1;
  }
  return c;
}

// Validates all `att_cnt` staged attachment IDs belong to `conv_id` and have status='staged'.
// Must be called inside BEGIN IMMEDIATE. Populates ST_STG_BASE descriptors & strings in M_DYNAMIC.
// Fail-closed: returns 0 on full success, <0 if ANY ID is missing/claimed/wrong-conversation/overflow.
func validate_staged_atts_tx(conv_id, att_cnt) {
  if (att_cnt <= 0) { return 0; }
  if (att_cnt > ST_ARG_ATTS_MAX) { return -1; }
  if (em_ensure_mem(M_DYNAMIC + 65536) < 0) { return -2; }
  let dyn_p = M_DYNAMIC;
  let dyn_end = M_DYNAMIC + 65536;
  let ai = 0;
  while (ai < att_cnt) {
    let aid_sp = st[ST_ARG_ATTS_BASE + ai];
    if (sp_len(aid_sp) <= 0) { return -3; }
    if (prep_cd(Q_STAGED_GET.off, Q_STAGED_GET.len, 2) < 0) { return -4; }
    bind_mem(2, 1, sp_off(aid_sp), sp_len(aid_sp));
    sqlitx::bind_int64(2, 2, conv_id);
    let found = sqlitx::step(2) == SQLITE_ROW ? 1 : 0;
    if (!found) { sqlitx::finalize(2); return -5; }
    let mt_l = col_to_mem(2, 0, M_TMP3 + 256, 32);
    let mi_l = col_to_mem(2, 1, M_TMP3 + 320, 128);
    let fn_l = col_to_mem(2, 2, M_TMP3 + 512, 256);
    let sz = sqlitx::column_int64(2, 3);
    let lp_l = col_to_mem(2, 4, M_TMP3 + 1024, 2048);
    let st_l = col_to_mem(2, 5, M_TMP3 + 3200, 32);
    sqlitx::finalize(2);

    if (!m_eq_cd(M_TMP3 + 3200, st_l, S_STAGED.off, S_STAGED.len)) { return -6; }
    if (lp_l <= 0 || sz < 0) { return -7; }
    if (dyn_p + mt_l + mi_l + fn_l + lp_l + 8 > dyn_end) { return -8; }

    let sb = ST_STG_BASE + ai * ST_STG_STRIDE;
    m_cpy(dyn_p, M_TMP3 + 256, mt_l); st[sb + 0] = sp_mk(dyn_p, mt_l); dyn_p += mt_l + 1;
    m_cpy(dyn_p, M_TMP3 + 320, mi_l); st[sb + 1] = sp_mk(dyn_p, mi_l); dyn_p += mi_l + 1;
    m_cpy(dyn_p, M_TMP3 + 512, fn_l); st[sb + 2] = sp_mk(dyn_p, fn_l); dyn_p += fn_l + 1;
    m_cpy(dyn_p, M_TMP3 + 1024, lp_l); st[sb + 3] = sp_mk(dyn_p, lp_l); dyn_p += lp_l + 1;
    st[sb + 4] = sz;
    ai += 1;
  }
  return 0;
}

// Claims all validated staged rows and inserts all N message_attachments rows in the current transaction.
func claim_insert_staged_atts_tx(conv_id, msg_id, att_cnt) {
  let ai = 0;
  while (ai < att_cnt) {
    let aid_sp = st[ST_ARG_ATTS_BASE + ai];
    let sb = ST_STG_BASE + ai * ST_STG_STRIDE;
    if (prep_cd(Q_STAGED_CLAIM.off, Q_STAGED_CLAIM.len, 2) < 0) { return -1; }
    bind_mem(2, 1, sp_off(aid_sp), sp_len(aid_sp));
    sqlitx::bind_int64(2, 2, conv_id);
    if (sqlitx::step(2) != SQLITE_DONE) { sqlitx::finalize(2); return -2; }
    sqlitx::finalize(2);

    if (prep_cd(Q_INS_ATT.off, Q_INS_ATT.len, 2) < 0) { return -3; }
    sqlitx::bind_int64(2, 1, msg_id);
    let mt_sp = st[sb + 0];
    let mi_sp = st[sb + 1];
    let fn_sp = st[sb + 2];
    let lp_sp = st[sb + 3];
    bind_mem(2, 2, sp_off(mt_sp), sp_len(mt_sp));
    bind_mem(2, 3, sp_off(fn_sp), sp_len(fn_sp));
    bind_mem(2, 4, sp_off(mi_sp), sp_len(mi_sp));
    sqlitx::bind_int64(2, 5, st[sb + 4]);
    bind_mem(2, 6, sp_off(lp_sp), sp_len(lp_sp));
    mem[M_TMP3 + 4000] = 123; mem[M_TMP3 + 4001] = 125;
    bind_mem(2, 7, M_TMP3 + 4000, 2);
    if (sqlitx::step(2) != SQLITE_DONE) { sqlitx::finalize(2); return -4; }
    sqlitx::finalize(2);
    ai += 1;
  }
  return 0;
}

// Starts (or reuses) an email_thread conversation and optionally queues initialMessage (+ optional stagedAttachmentIds).
// Reads optional cc from ST_ARG_CC_SP, displayName from ST_ARG_DNAME_SP, disableThreading from ST_ARG_NO_THREAD.
// Populates ST_OUT_CONV_ID, ST_OUT_MSG_ID, ST_OUT_ACC_ID. Returns 0 or <0.
export func op_start_direct_db(acc_id, to_sp, subj_sp, text_sp) {
  if (db_open() < 0) { return -1; }
  if (acc_id <= 0) { acc_id = default_email_account(); }
  if (acc_id <= 0) { return -2; }
  if (load_account_cfg(acc_id) < 0) { return -3; }

  let att_cnt = resolve_arg_att_count();
  if (att_cnt < 0 || att_cnt > ST_ARG_ATTS_MAX) { return -10; }

  // Lowercase peer email into M_TMP1
  let to_o = sp_off(to_sp); let to_l = sp_len(to_sp);
  if (to_l <= 0 || to_l > 320) { return -4; }
  let i = 0;
  while (i < to_l) { mem[M_TMP1 + i] = to_lo(mem[to_o + i]); i += 1; }
  let nsl = local_norm_subj(sp_off(subj_sp), sp_len(subj_sp), M_TMP1 + 512, 200);
  // external_thread_id = "<lower_to>|<lower_norm_subj>"
  let ep = m_cpy(M_TMP1 + 1024, M_TMP1, to_l);
  mem[ep] = 124; ep += 1;
  i = 0; while (i < nsl) { mem[ep + i] = to_lo(mem[M_TMP1 + 512 + i]); i += 1; } ep += nsl;
  let ext_l = ep - (M_TMP1 + 1024);

  let cid = 0;
  if (prep_cd(Q_FIND_CONV_EXT.off, Q_FIND_CONV_EXT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, M_TMP1 + 1024, ext_l);
    bind_mem(2, 3, M_TMP1 + 1024, ext_l);
    if (sqlitx::step(2) == SQLITE_ROW) { cid = sqlitx::column_int64(2, 0); }
    sqlitx::finalize(2);
  }

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -5; }
  let ok = 1;
  if (cid == 0) {
    if (prep_cd(Q_INS_CONV.off, Q_INS_CONV.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, M_TMP1 + 1024, ext_l);
      if (nsl > 0) { bind_mem(2, 3, M_TMP1 + 512, nsl); } else { bind_mem(2, 3, M_TMP1, to_l); }
      if (sqlitx::step(2) == SQLITE_DONE) { cid = c_last_rowid(sql_h[0]); } else { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
  }

  // Upsert peer identity + participant
  let dn_sp = st[ST_ARG_DNAME_SP];
  if (ok && prep_cd(Q_UPS_IDENT.off, Q_UPS_IDENT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, M_TMP1, to_l);
    if (sp_len(dn_sp) > 0) { bind_mem(2, 3, sp_off(dn_sp), sp_len(dn_sp)); }
    else { bind_mem(2, 3, M_TMP1, to_l); }
    sqlitx::step(2); sqlitx::finalize(2);
  }
  let ident_id = 0;
  if (ok && prep_cd(Q_SEL_IDENT.off, Q_SEL_IDENT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, M_TMP1, to_l);
    if (sqlitx::step(2) == SQLITE_ROW) { ident_id = sqlitx::column_int64(2, 0); }
    sqlitx::finalize(2);
  }
  if (ok && ident_id > 0 && prep_cd(Q_INS_PART.off, Q_INS_PART.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, cid); sqlitx::bind_int64(2, 2, ident_id);
    sqlitx::step(2); sqlitx::finalize(2);
  }

  let msg_id = 0;
  let want_msg = (sp_len(text_sp) > 0 || att_cnt > 0) ? 1 : 0;
  if (ok && want_msg) {
    if (att_cnt > 0 && validate_staged_atts_tx(cid, att_cnt) < 0) {
      ok = 0;
    }
    if (ok) {
      // Build content_json in M_TMP2
      let p = m_ap_cd(M_TMP2, S_CJ_SUBJ.off, S_CJ_SUBJ.len);
      p = m_ap_jstr(p, sp_off(subj_sp), sp_len(subj_sp));
      p = m_ap_cd(p, S_CJ_CC.off, S_CJ_CC.len);
      p = m_ap_jstr(p, sp_off(st[ST_ARG_CC_SP]), sp_len(st[ST_ARG_CC_SP]));
      p = m_ap_cd(p, S_CJ_FROM.off, S_CJ_FROM.len);
      p = m_ap_jstr(p, sp_off(st[CFG_FROM_EMAIL_SP]), sp_len(st[CFG_FROM_EMAIL_SP]));
      p = m_ap_cd(p, S_CJ_TO.off, S_CJ_TO.len);
      p = m_ap_jstr(p, M_TMP1, to_l);
      p = m_ap_cd(p, S_CJ_RT.off, S_CJ_RT.len); p = m_ap_jstr(p, M_TMP1, 0);
      p = m_ap_cd(p, S_CJ_MID.off, S_CJ_MID.len); p = m_ap_jstr(p, M_TMP1, 0);
      p = m_ap_cd(p, S_CJ_IRT.off, S_CJ_IRT.len); p = m_ap_jstr(p, M_TMP1, 0);
      p = m_ap_cd(p, S_CJ_REFS.off, S_CJ_REFS.len); p = m_ap_jstr(p, M_TMP1, 0);
      if (st[ST_ARG_NO_THREAD] != 0) {
        p = m_ap_cd(p, S_CJ_NO_THREAD.off, S_CJ_NO_THREAD.len);
      }
      mem[p] = 125; p += 1;

      if (prep_cd(Q_INS_MSG_OUT.off, Q_INS_MSG_OUT.len, 2) == 0) {
        sqlitx::bind_int64(2, 1, cid);
        if (att_cnt > 0 && sp_len(st[ST_STG_BASE + 0]) > 0) {
          let mt0 = st[ST_STG_BASE + 0];
          bind_mem(2, 2, sp_off(mt0), sp_len(mt0));
        } else {
          m_ap_cd(M_TMP3, S_TEXT.off, S_TEXT.len);
          bind_mem(2, 2, M_TMP3, S_TEXT.len);
        }
        bind_mem(2, 3, sp_off(text_sp), sp_len(text_sp));
        bind_mem(2, 4, M_TMP2, p - M_TMP2);
        sqlitx::bind_null(2, 5);
        sqlitx::bind_null(2, 6);
        sqlitx::bind_null(2, 7);
        if (sqlitx::step(2) == SQLITE_DONE) { msg_id = c_last_rowid(sql_h[0]); } else { ok = 0; }
        sqlitx::finalize(2);
      } else { ok = 0; }
    }

    if (ok && att_cnt > 0 && msg_id > 0) {
      if (claim_insert_staged_atts_tx(cid, msg_id, att_cnt) < 0) { ok = 0; }
    }

    if (ok && msg_id > 0) {
      let seq = st[ST_MSG_SEQ] + 1; st[ST_MSG_SEQ] = seq;
      let jp = m_ap_cd(M_TMP3 + 64, S_JOB_PFX.off, S_JOB_PFX.len);
      jp = m_ap_i(jp, st[ST_PID]); mem[jp] = 45; jp += 1;
      jp = m_ap_i(jp, msg_id); mem[jp] = 45; jp += 1; jp = m_ap_i(jp, seq);
      if (prep_cd(Q_INS_OB_JOB.off, Q_INS_OB_JOB.len, 2) == 0) {
        bind_mem(2, 1, M_TMP3 + 64, jp - (M_TMP3 + 64));
        sqlitx::bind_int64(2, 2, msg_id);
        sqlitx::bind_int64(2, 3, acc_id);
        if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
        sqlitx::finalize(2);
      } else { ok = 0; }
    }
  }

  if (!ok) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -6; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -7; }
  st[ST_OUT_CONV_ID] = cid;
  st[ST_OUT_MSG_ID] = msg_id;
  st[ST_OUT_ACC_ID] = acc_id;
  return 0;
}

// Enqueues an outbound email message into an existing email_thread conversation.
// Optional args via ST_ARG_SUBJ_SP, ST_ARG_CC_SP, ST_ARG_NO_THREAD, ST_ARG_ATT_COUNT/ST_ARG_ATTS_BASE (0..16), ST_ARG_BATCH_SP, ST_ARG_BIDX.
export func op_enqueue_msg_db(conv_id, text_sp, rto_mid, req_acc_id) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_CONV_INFO.off, Q_CONV_INFO.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, conv_id);
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return -3; }
  let acc_id = sqlitx::column_int64(1, 1);
  let ext_l = col_to_mem(1, 2, M_TMP1, 512);
  let title_l = col_to_mem(1, 3, M_TMP1 + 512, 512);
  let en = sqlitx::column_int64(1, 5);
  let psd_l = col_to_mem(1, 6, M_TMP1 + 1024, 64);
  sqlitx::finalize(1);

  if (req_acc_id > 0 && req_acc_id != acc_id) { return -4; }
  if (en == 0 || psd_l > 0) { return -5; }
  if (load_account_cfg(acc_id) < 0) { return -6; }

  let att_cnt = resolve_arg_att_count();
  if (att_cnt < 0 || att_cnt > ST_ARG_ATTS_MAX) { return -10; }

  // Extract peer email from external_thread_id before '|'
  let bar = 0;
  while (bar < ext_l && mem[M_TMP1 + bar] != 124) { bar += 1; }
  let to_l = bar;

  let subj_sp = st[ST_ARG_SUBJ_SP];
  let so = sp_off(subj_sp); let sl = sp_len(subj_sp);
  if (sl <= 0 && title_l > 0) { so = M_TMP1 + 512; sl = title_l; }

  // Build content_json in M_TMP2
  let p = m_ap_cd(M_TMP2, S_CJ_SUBJ.off, S_CJ_SUBJ.len);
  p = m_ap_jstr(p, so, sl);
  p = m_ap_cd(p, S_CJ_CC.off, S_CJ_CC.len);
  p = m_ap_jstr(p, sp_off(st[ST_ARG_CC_SP]), sp_len(st[ST_ARG_CC_SP]));
  p = m_ap_cd(p, S_CJ_FROM.off, S_CJ_FROM.len);
  p = m_ap_jstr(p, sp_off(st[CFG_FROM_EMAIL_SP]), sp_len(st[CFG_FROM_EMAIL_SP]));
  p = m_ap_cd(p, S_CJ_TO.off, S_CJ_TO.len);
  p = m_ap_jstr(p, M_TMP1, to_l);
  p = m_ap_cd(p, S_CJ_RT.off, S_CJ_RT.len); p = m_ap_jstr(p, M_TMP1, 0);
  p = m_ap_cd(p, S_CJ_MID.off, S_CJ_MID.len); p = m_ap_jstr(p, M_TMP1, 0);
  p = m_ap_cd(p, S_CJ_IRT.off, S_CJ_IRT.len); p = m_ap_jstr(p, M_TMP1, 0);
  p = m_ap_cd(p, S_CJ_REFS.off, S_CJ_REFS.len); p = m_ap_jstr(p, M_TMP1, 0);
  if (st[ST_ARG_NO_THREAD] != 0) {
    p = m_ap_cd(p, S_CJ_NO_THREAD.off, S_CJ_NO_THREAD.len);
  }
  mem[p] = 125; p += 1;
  let cj_l = p - M_TMP2;

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return -7; }
  let ok = 1;
  if (att_cnt > 0 && validate_staged_atts_tx(conv_id, att_cnt) < 0) {
    exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len);
    return -10;
  }

  let msg_id = 0;
  if (prep_cd(Q_INS_MSG_OUT.off, Q_INS_MSG_OUT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, conv_id);
    if (att_cnt > 0 && sp_len(st[ST_STG_BASE + 0]) > 0) {
      let mt0 = st[ST_STG_BASE + 0];
      bind_mem(2, 2, sp_off(mt0), sp_len(mt0));
    } else {
      m_ap_cd(M_TMP3, S_TEXT.off, S_TEXT.len);
      bind_mem(2, 2, M_TMP3, S_TEXT.len);
    }
    bind_mem(2, 3, sp_off(text_sp), sp_len(text_sp));
    bind_mem(2, 4, M_TMP2, cj_l);
    if (rto_mid > 0 && st[ST_ARG_NO_THREAD] == 0) { sqlitx::bind_int64(2, 5, rto_mid); } else { sqlitx::bind_null(2, 5); }
    let bat_sp = st[ST_ARG_BATCH_SP];
    bind_mem_opt(2, 6, sp_off(bat_sp), sp_len(bat_sp));
    if (sp_len(bat_sp) > 0) { sqlitx::bind_int64(2, 7, st[ST_ARG_BIDX]); } else { sqlitx::bind_null(2, 7); }
    if (sqlitx::step(2) == SQLITE_DONE) { msg_id = c_last_rowid(sql_h[0]); } else { ok = 0; }
    sqlitx::finalize(2);
  } else { ok = 0; }

  if (ok && att_cnt > 0 && msg_id > 0) {
    if (claim_insert_staged_atts_tx(conv_id, msg_id, att_cnt) < 0) { ok = 0; }
  }

  if (ok && msg_id > 0) {
    let seq = st[ST_MSG_SEQ] + 1; st[ST_MSG_SEQ] = seq;
    let jp = m_ap_cd(M_TMP3 + 64, S_JOB_PFX.off, S_JOB_PFX.len);
    jp = m_ap_i(jp, st[ST_PID]); mem[jp] = 45; jp += 1;
    jp = m_ap_i(jp, msg_id); mem[jp] = 45; jp += 1; jp = m_ap_i(jp, seq);
    if (prep_cd(Q_INS_OB_JOB.off, Q_INS_OB_JOB.len, 2) == 0) {
      bind_mem(2, 1, M_TMP3 + 64, jp - (M_TMP3 + 64));
      sqlitx::bind_int64(2, 2, msg_id);
      sqlitx::bind_int64(2, 3, acc_id);
      if (sqlitx::step(2) != SQLITE_DONE) { ok = 0; }
      sqlitx::finalize(2);
    } else { ok = 0; }
  }

  if (!ok) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -8; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return -9; }
  st[ST_OUT_CONV_ID] = conv_id;
  st[ST_OUT_MSG_ID] = msg_id;
  st[ST_OUT_ACC_ID] = acc_id;
  return 0;
}

export func op_download_attachment_db(att_id) {
  if (db_open() < 0) { return -1; }
  if (prep_cd(Q_ATT_BY_ID.off, Q_ATT_BY_ID.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, att_id);
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return -3; }
  let lp_l = col_to_mem(1, 1, M_TMP1, 2048);
  let fn_l = col_to_mem(1, 2, M_TMP1 + 2048, 256);
  let mi_l = col_to_mem(1, 3, M_TMP1 + 2560, 128);
  let sz = sqlitx::column_int64(1, 4);
  sqlitx::finalize(1);

  let pos = m_ap_cd(M_JSON_RESP, S_ATT_1.off, S_ATT_1.len);
  pos = m_ap_i(pos, att_id);
  pos = m_ap_cd(pos, S_ATT_2.off, S_ATT_2.len);
  pos = m_ap_jstr(pos, M_TMP1, lp_l);
  pos = m_ap_cd(pos, S_ATT_3.off, S_ATT_3.len);
  pos = m_ap_jstr(pos, M_TMP1 + 2048, fn_l);
  pos = m_ap_cd(pos, S_ATT_4.off, S_ATT_4.len);
  pos = m_ap_jstr(pos, M_TMP1 + 2560, mi_l);
  pos = m_ap_cd(pos, S_ATT_5.off, S_ATT_5.len);
  pos = m_ap_i(pos, sz);
  pos = m_ap_cd(pos, S_ATT_6.off, S_ATT_6.len);
  st[ST_RESP_LEN] = pos - M_JSON_RESP;
  return pos - M_JSON_RESP;
}

// ---------------- Wave 4: OAuth2 Upsert, Circuit Breaker & Multi-Account Outreach DB Helpers ----------------

// Upserts channel_accounts + email_accounts (+ smtp_servers) after OAuth2 token exchange.
// Uses MO_EMAIL, MO_NAME, MO_LABEL, MO_COLOR, MO_PROXY. Returns channel_account_id (>0) or <0.
export func upsert_oauth_account(prov) {
  if (db_open() < 0) { m_zero(MO_PROXY, 512); st[OA_PROXY_LEN] = 0; return -1; }
  let el = st[OA_EMAIL_LEN];
  if (el <= 0 || el > 320) { m_zero(MO_PROXY, 512); st[OA_PROXY_LEN] = 0; return -2; }
  let sp = M_TEST_CFG;
  st[CFG_ID] = 0;
  st[CFG_HAS_PASS_ARG] = 0;

  m_cpy(sp, MO_EMAIL, el); st[CFG_FROM_EMAIL_SP] = sp_mk(sp, el); sp += el + 1;
  let nl = st[OA_NAME_LEN];
  if (nl > 0) { m_cpy(sp, MO_NAME, nl); st[CFG_FROM_NAME_SP] = sp_mk(sp, nl); st[CFG_NAME_SP] = sp_mk(sp, nl); sp += nl + 1; }
  else { st[CFG_FROM_NAME_SP] = 0; st[CFG_NAME_SP] = st[CFG_FROM_EMAIL_SP]; }

  let ll = st[OA_LABEL_LEN];
  if (ll > 0) { m_cpy(sp, MO_LABEL, ll); st[CFG_LABEL_SP] = sp_mk(sp, ll); sp += ll + 1; }
  else { st[CFG_LABEL_SP] = 0; }

  let cl = st[OA_COLOR_LEN];
  if (cl > 0) { m_cpy(sp, MO_COLOR, cl); st[CFG_COLOR_SP] = sp_mk(sp, cl); sp += cl + 1; }
  else { st[CFG_COLOR_SP] = 0; }

  if (prov == 1) {
    m_ap_cd(sp, S_OA_G.off, S_OA_G.len); st[CFG_AUTH_TYPE_SP] = sp_mk(sp, S_OA_G.len); sp += S_OA_G.len + 1;
    m_ap_cd(sp, S_GM_SMTP.off, S_GM_SMTP.len); st[CFG_HOST_SP] = sp_mk(sp, S_GM_SMTP.len); sp += S_GM_SMTP.len + 1;
    m_ap_cd(sp, S_GM_IMAP.off, S_GM_IMAP.len); st[CFG_IMAP_HOST_SP] = sp_mk(sp, S_GM_IMAP.len); sp += S_GM_IMAP.len + 1;
  } else {
    m_ap_cd(sp, S_OA_M.off, S_OA_M.len); st[CFG_AUTH_TYPE_SP] = sp_mk(sp, S_OA_M.len); sp += S_OA_M.len + 1;
    m_ap_cd(sp, S_MS_SMTP.off, S_MS_SMTP.len); st[CFG_HOST_SP] = sp_mk(sp, S_MS_SMTP.len); sp += S_MS_SMTP.len + 1;
    m_ap_cd(sp, S_MS_IMAP.off, S_MS_IMAP.len); st[CFG_IMAP_HOST_SP] = sp_mk(sp, S_MS_IMAP.len); sp += S_MS_IMAP.len + 1;
  }
  st[CFG_SMTP_PORT] = 587;
  st[CFG_SMTP_SEC] = 0; // STARTTLS
  st[CFG_USER_SP] = st[CFG_FROM_EMAIL_SP];
  st[CFG_IMAP_EN] = 1;
  st[CFG_IMAP_PORT] = 993;
  st[CFG_IMAP_SEC] = 1; // TLS
  st[CFG_IMAP_USER_SP] = st[CFG_FROM_EMAIL_SP];
  st[CFG_FOLDERS_SP] = 0;
  st[CFG_SIG_SP] = 0;
  st[CFG_STR_POS] = sp;

  if (save_account(0) < 0) { m_zero(MO_PROXY, 512); st[OA_PROXY_LEN] = 0; return -3; }

  // Find saved channel_account_id
  let i = 0; while (i < el) { mem[M_TMP2 + i] = to_lo(mem[MO_EMAIL + i]); i += 1; }
  let kp = m_ap_cd(M_TMP2 + 512, S_EMAIL_PFX.off, S_EMAIL_PFX.len);
  kp = m_cpy(kp, M_TMP2, el);
  let klen = kp - (M_TMP2 + 512);
  let acc_id = 0;
  if (prep_cd(Q_SEL_CA_BY_KEY.off, Q_SEL_CA_BY_KEY.len, 2) == 0) {
    bind_mem(2, 1, M_TMP2 + 512, klen);
    if (sqlitx::step(2) == SQLITE_ROW) { acc_id = sqlitx::column_int64(2, 0); }
    sqlitx::finalize(2);
  }
  let pxy_fail = 0;
  let plen = st[OA_PROXY_LEN];
  if (acc_id > 0 && plen > 0 && plen <= 500) {
    // B2 Security: split scheme://[userinfo@]host[:port]; encrypt userinfo into proxy_acc_<id> vault (0600)
    // and store ONLY masked scheme://***@host:port in DB! Fail-closed on vault error!
    let s_end = -1;
    let k = 0;
    while (k + 2 < plen) {
      if (mem[MO_PROXY + k] == 58 && mem[MO_PROXY + k + 1] == 47 && mem[MO_PROXY + k + 2] == 47) {
        s_end = k + 3;
        break;
      }
      k += 1;
    }
    if (s_end <= 3) {
      pxy_fail = 1;
    } else {
      let auth_end = plen;
      k = s_end;
      while (k < plen) {
        if (mem[MO_PROXY + k] == 47) { auth_end = k; break; }
        k += 1;
      }
      let at = -1;
      k = s_end;
      while (k < auth_end) {
        if (mem[MO_PROXY + k] == 64) { at = k; }
        k += 1;
      }
      if (at >= 0) {
        let ulen = at - s_end;
        if (ulen <= 0 || ulen > 480) {
          pxy_fail = 1;
        } else {
          m_cpy(M_TMP1, MO_PROXY + s_end, ulen);
          // store_proxy_secret encrypts user:pass under proxy_acc_<id> and wipes M_TMP1!
          if (em_vault::store_proxy_secret(acc_id, M_TMP1, ulen) < 0) {
            m_zero(M_TMP1, 512);
            pxy_fail = 1;
          } else {
            // Assemble masked URL: scheme:// + "***" + @host:port...
            let mp = m_cpy(M_TMP1, MO_PROXY, s_end);
            mp = m_ap_cd(mp, S_PXY_MASK.off, S_PXY_MASK.len);
            mp = m_cpy(mp, MO_PROXY + at, plen - at);
            let mlen = mp - M_TMP1;
            if (prep_cd(Q_SET_CA_PROXY.off, Q_SET_CA_PROXY.len, 2) == 0) {
              sqlitx::bind_int64(2, 1, acc_id);
              bind_mem(2, 2, M_TMP1, mlen);
              sqlitx::step(2);
              sqlitx::finalize(2);
            }
            m_zero(M_TMP1, 512);
          }
        }
      } else {
        // No userinfo credentials -> safe to store host-only proxy URL
        if (prep_cd(Q_SET_CA_PROXY.off, Q_SET_CA_PROXY.len, 2) == 0) {
          sqlitx::bind_int64(2, 1, acc_id);
          bind_mem(2, 2, MO_PROXY, plen);
          sqlitx::step(2);
          sqlitx::finalize(2);
        }
      }
    }
  }
  // Always zeroize MO_PROXY immediately after handling!
  m_zero(MO_PROXY, 512);
  st[OA_PROXY_LEN] = 0;
  if (pxy_fail != 0) { return -4; }
  st[OA_LAST_ACC_ID] = acc_id;
  return acc_id;
}

// Opens Circuit Breaker on channel_accounts.health_json (RFC schema: circuit_state, reason_code,
// reason_vi, reply_code, tripped_at, cooldown_until, consecutive_failures) + sets connection_status='error'.
export func open_circuit_breaker(acc_id, rc_sp, rvi_sp, reply_code) {
  if (db_open() < 0 || acc_id <= 0) { return -1; }
  // Determine cooldown seconds: 0 (NULL, requires re-auth) for oauth_expired, 3600s for 535/auth, 1800s for 421/rate
  let cd_secs = 1800;
  if (m_eq_cd(sp_off(rc_sp), sp_len(rc_sp), S_OA_EXP_RC.off, S_OA_EXP_RC.len)) {
    cd_secs = 0;
  } else if (reply_code == 535 || m_eq_cd(sp_off(rc_sp), sp_len(rc_sp), S_AUTH_FAIL_RC.off, S_AUTH_FAIL_RC.len)) {
    cd_secs = 3600;
  }
  if (prep_cd(Q_SET_CA_CB.off, Q_SET_CA_CB.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    bind_mem(2, 2, sp_off(rc_sp), sp_len(rc_sp));
    bind_mem(2, 3, sp_off(rvi_sp), sp_len(rvi_sp));
    sqlitx::bind_int64(2, 4, reply_code);
    sqlitx::bind_int64(2, 5, cd_secs);
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  return 0;
}

// Resets health_json to '{}' and connection_status to 'connected' after successful delivery / cooldown recovery.
export func clear_circuit_breaker(acc_id) {
  if (db_open() < 0 || acc_id <= 0) { return -1; }
  if (prep_cd(Q_CLR_CA_CB.off, Q_CLR_CA_CB.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, acc_id);
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  return 0;
}

// Reads current UTC ISO timestamp into mem[iso_off..] and localtime "HH:MM" into mem[hm_off..].
// Returns packed sp_mk(iso_len, hm_len).
export func get_now_clock(iso_off, hm_off) {
  if (db_open() < 0) { return 0; }
  let il = 0; let hl = 0;
  if (prep_cd(Q_NOW_CLOCK.off, Q_NOW_CLOCK.len, 1) == 0) {
    if (sqlitx::step(1) == SQLITE_ROW) {
      il = col_to_mem(1, 0, iso_off, 48);
      hl = col_to_mem(1, 1, hm_off, 16);
    }
    sqlitx::finalize(1);
  }
  return sp_mk(il, hl);
}

export func resolve_email_account_id(any_id) {
  if (db_open() < 0 || any_id <= 0) { return 0; }
  let out = 0;
  if (prep_cd(Q_RES_ACC_ID.off, Q_RES_ACC_ID.len, 1) == 0) {
    sqlitx::bind_int64(1, 1, any_id);
    if (sqlitx::step(1) == SQLITE_ROW) { out = sqlitx::column_int64(1, 0); }
    sqlitx::finalize(1);
  }
  return out;
}

export func get_daily_counters(acc_id, day_off, day_len) {
  st[OR_DAY_OUT] = 0;
  st[OR_DAY_COLD] = 0;
  st[OR_DAY_FAIL] = 0;
  if (db_open() < 0 || acc_id <= 0) { return -1; }
  if (prep_cd(Q_ADC_GET.off, Q_ADC_GET.len, 1) == 0) {
    sqlitx::bind_int64(1, 1, acc_id);
    bind_mem(1, 2, day_off, day_len);
    if (sqlitx::step(1) == SQLITE_ROW) {
      st[OR_DAY_OUT] = sqlitx::column_int64(1, 0);
      st[OR_DAY_COLD] = sqlitx::column_int64(1, 1);
      st[OR_DAY_FAIL] = sqlitx::column_int64(1, 2);
    }
    sqlitx::finalize(1);
  }
  return 0;
}

export func bump_daily_counters(acc_id, day_sp, flags, iso_sp) {
  if (db_open() < 0 || acc_id <= 0) { return -1; }
  let is_ok = flags & 1;
  let is_cold = (flags >> 1) & 1;
  if (is_ok) {
    if (prep_cd(Q_ADC_BUMP_OK.off, Q_ADC_BUMP_OK.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, sp_off(day_sp), sp_len(day_sp));
      sqlitx::bind_int64(2, 3, is_cold ? 1 : 0);
      bind_mem(2, 4, sp_off(iso_sp), sp_len(iso_sp));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  } else {
    if (prep_cd(Q_ADC_BUMP_FAIL.off, Q_ADC_BUMP_FAIL.len, 2) == 0) {
      sqlitx::bind_int64(2, 1, acc_id);
      bind_mem(2, 2, sp_off(day_sp), sp_len(day_sp));
      bind_mem(2, 3, sp_off(iso_sp), sp_len(iso_sp));
      sqlitx::step(2);
      sqlitx::finalize(2);
    }
  }
  return 0;
}

export func find_sticky_account_for_lead(lead_id) {
  if (db_open() < 0 || lead_id <= 0) { return 0; }
  let aid = 0;
  if (prep_cd(Q_STICKY_LEAD.off, Q_STICKY_LEAD.len, 1) == 0) {
    sqlitx::bind_int64(1, 1, lead_id);
    if (sqlitx::step(1) == SQLITE_ROW) { aid = sqlitx::column_int64(1, 0); }
    sqlitx::finalize(1);
  }
  return aid;
}

export func has_prior_conv_for_lead(acc_id, lead_id) {
  if (db_open() < 0 || acc_id <= 0 || lead_id <= 0) { return 0; }
  let has = 0;
  if (prep_cd(Q_HAS_PRIOR_CONV.off, Q_HAS_PRIOR_CONV.len, 1) == 0) {
    sqlitx::bind_int64(1, 1, acc_id);
    sqlitx::bind_int64(1, 2, lead_id);
    if (sqlitx::step(1) == SQLITE_ROW) { has = 1; }
    sqlitx::finalize(1);
  }
  return has;
}

export func load_email_template(tpl_id) {
  if (db_open() < 0 || tpl_id <= 0) { return -1; }
  if (prep_cd(Q_GET_TPL.off, Q_GET_TPL.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, tpl_id);
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return -3; }
  let nl = col_to_mem(1, 0, M_OUTREACH, 512);
  let sl = col_to_mem(1, 1, M_OUTREACH + 512, 4096);
  let cl = col_to_mem(1, 2, M_MIME_TEXT, 200000);
  sqlitx::finalize(1);
  st[OR_TPL_NAME_SP] = sp_mk(M_OUTREACH, nl);
  st[OR_TPL_SUBJ_SP] = sp_mk(M_OUTREACH + 512, sl);
  st[OR_TPL_CONT_SP] = sp_mk(M_MIME_TEXT, cl);
  return 0;
}

export func load_lead_row(lead_id) {
  if (db_open() < 0 || lead_id <= 0) { return -1; }
  if (prep_cd(Q_GET_LEAD.off, Q_GET_LEAD.len, 1) < 0) { return -2; }
  sqlitx::bind_int64(1, 1, lead_id);
  let found = sqlitx::step(1) == SQLITE_ROW ? 1 : 0;
  if (!found) { sqlitx::finalize(1); return -3; }
  let nl = col_to_mem(1, 0, M_OUTREACH + 5120, 512);
  let cl = col_to_mem(1, 1, M_OUTREACH + 5632, 512);
  let el = col_to_mem(1, 2, M_OUTREACH + 6144, 512);
  let pl = col_to_mem(1, 3, M_OUTREACH + 6656, 256);
  sqlitx::finalize(1);
  st[OR_LEAD_NAME_SP] = sp_mk(M_OUTREACH + 5120, nl);
  st[OR_LEAD_COMP_SP] = sp_mk(M_OUTREACH + 5632, cl);
  st[OR_LEAD_EMAIL_SP] = sp_mk(M_OUTREACH + 6144, el);
  st[OR_LEAD_PHONE_SP] = sp_mk(M_OUTREACH + 6656, pl);
  return 0;
}

// Records email_outreach_history + activities + leads.last_activity.
// tpl_acc_st packs: tpl_id (bits 0..23) | (smtp_or_acc << 24) (bits 24..47) | (status_code << 48) (0=FAILED,1=OK,2=SKIP).
// Timestamp span is passed in st[OR_ISO_SP].
export func record_outreach_result(lead_id, tpl_acc_st, err_sp, act_sp) {
  if (db_open() < 0) { return -1; }
  let tpl_id = tpl_acc_st & 0xFFFFFF;
  let smtp_or_acc = (tpl_acc_st >> 24) & 0xFFFFFF;
  let status_code = (tpl_acc_st >> 48) & 255;
  let iso_sp = st[OR_ISO_SP];
  let st_o = S_ST_FAIL.off; let st_l = S_ST_FAIL.len;
  if (status_code == 1) { st_o = S_ST_OK.off; st_l = S_ST_OK.len; }
  else if (status_code == 2) { st_o = S_ST_SKIP.off; st_l = S_ST_SKIP.len; }
  m_ap_cd(M_TMP3, st_o, st_l);
  if (prep_cd(Q_INS_EOH.off, Q_INS_EOH.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, lead_id);
    sqlitx::bind_int64(2, 2, tpl_id);
    sqlitx::bind_int64(2, 3, smtp_or_acc);
    bind_mem(2, 4, M_TMP3, st_l);
    bind_mem_opt(2, 5, sp_off(err_sp), sp_len(err_sp));
    bind_mem(2, 6, sp_off(iso_sp), sp_len(iso_sp));
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  if (sp_len(act_sp) > 0 && prep_cd(Q_INS_ACT.off, Q_INS_ACT.len, 2) == 0) {
    sqlitx::bind_int64(2, 1, lead_id);
    bind_mem(2, 2, sp_off(act_sp), sp_len(act_sp));
    bind_mem(2, 3, sp_off(iso_sp), sp_len(iso_sp));
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  if (status_code == 1 && prep_cd(Q_UPD_LEAD_ACT.off, Q_UPD_LEAD_ACT.len, 2) == 0) {
    bind_mem(2, 1, sp_off(iso_sp), sp_len(iso_sp));
    sqlitx::bind_int64(2, 2, lead_id);
    sqlitx::step(2);
    sqlitx::finalize(2);
  }
  return 0;
}
