// RS #385 M4a step 4: inbound message / receipt ingest into rustsale.db (textually included at the end of wa_db_bridge).
// The normalized record lives at M_REC (RC_* u64 slots, strings are spans into the M_STR arena, 0 = NULL).
// All values travel through ONE bound INSERT into the TEMP table wa_in (23 params); every later statement is static SQL
// that only reads wa_in, so no message-derived byte is ever interpolated into SQL text.
// Parity: crates/rustsale-core/src/conversation/whatsapp/normalizer.rs (conversation/identity/participant/message/attachment
// upserts, reaction + pending reaction, revoke, receipt state machine, conversation_deltas payload).

data QI_INIT str "CREATE TEMP TABLE IF NOT EXISTS wa_in (acct INTEGER, chat TEXT, grp INTEGER, sender TEXT, phone TEXT, pmid TEXT, name TEXT, ts INTEGER, kind INTEGER, txt TEXT, qid TEXT, qpart TEXT, atype TEXT, ctype TEXT, mime TEXT, fname TEXT, size INTEGER, url TEXT, thumb TEXT, meta TEXT, emoji TEXT, tgt TEXT, rcpt TEXT, fl INTEGER, gname TEXT, cid INTEGER, sid INTEGER, mid INTEGER, lead_id INTEGER, ctitle TEXT, ext TEXT, iso TEXT, nowiso TEXT, rto INTEGER, rsid INTEGER, seq INTEGER, mj TEXT); DELETE FROM wa_in;";
data QI_INS str "INSERT INTO wa_in (acct, chat, grp, sender, phone, pmid, name, ts, kind, txt, qid, qpart, atype, ctype, mime, fname, size, url, thumb, meta, emoji, tgt, rcpt, fl, gname, mj) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26);";

// A: derived columns, conversation / identity / participant upserts, reply resolution.
data QI_A str "UPDATE wa_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), iso = strftime('%Y-%m-%dT%H:%M:%fZ', ts, 'unixepoch'); UPDATE wa_in SET phone = (SELECT REPLACE(m.phone_e164, '+', '') FROM whatsapp_lid_pn_mappings m WHERE m.lid = wa_in.sender OR m.lid = substr(wa_in.sender, 1, instr(wa_in.sender, '@') - 1) LIMIT 1) WHERE phone IS NULL AND sender LIKE '%@lid'; UPDATE wa_in SET chat = phone || '@s.whatsapp.net' WHERE grp = 0 AND phone IS NOT NULL AND chat LIKE '%@lid'; INSERT INTO whatsapp_pushnames (channel_account_id, external_id, name, updated_at) SELECT acct, COALESCE(phone, sender), TRIM(name), nowiso FROM wa_in WHERE kind IN (0, 1) AND COALESCE(phone, sender) IS NOT NULL AND name IS NOT NULL AND TRIM(name) <> '' AND name <> 'Member' AND name NOT LIKE '+%' ON CONFLICT(channel_account_id, external_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at; UPDATE wa_in SET name = (SELECT p.name FROM whatsapp_pushnames p WHERE p.channel_account_id = wa_in.acct AND p.external_id = COALESCE(wa_in.phone, wa_in.sender)) WHERE kind IN (0, 1) AND name IS NULL AND NOT EXISTS (SELECT 1 FROM channel_identities i WHERE i.channel = 'whatsapp' AND i.channel_account_id = wa_in.acct AND i.identity_namespace = 'phone' AND i.external_id = COALESCE(wa_in.phone, wa_in.sender) AND i.display_name IS NOT NULL AND TRIM(i.display_name) <> '' AND i.display_name NOT LIKE '+%' AND i.display_name NOT LIKE 'Unknown (%' AND i.display_name <> i.external_id) AND NOT EXISTS (SELECT 1 FROM channel_conversations c WHERE wa_in.grp = 0 AND c.channel_account_id = wa_in.acct AND c.kind = 'direct' AND c.external_thread_id = wa_in.chat AND c.title IS NOT NULL AND TRIM(c.title) <> '' AND c.title NOT LIKE '+%' AND c.title NOT LIKE 'Unknown (%' AND c.title <> c.external_thread_id); UPDATE wa_in SET ext = COALESCE(phone, sender), ctitle = CASE WHEN grp = 1 THEN COALESCE(gname, 'WhatsApp Group') WHEN grp = 2 THEN COALESCE(gname, 'WhatsApp Channel') ELSE COALESCE(name, CASE WHEN phone IS NOT NULL THEN '+' || phone ELSE chat END) END; UPDATE wa_in SET lead_id = (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(x.id) END FROM (SELECT id, CASE WHEN substr(d, 1, 2) = '00' THEN substr(d, 3) WHEN substr(d, 1, 1) = '0' THEN '84' || substr(d, 2) ELSE d END AS dn FROM (SELECT id, REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone), ' ', ''), '+', ''), '-', ''), '.', ''), '(', ''), ')', '') AS d FROM leads WHERE phone IS NOT NULL)) x WHERE x.dn = wa_in.phone) WHERE phone IS NOT NULL AND kind IN (0, 1); INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, status, last_message_at, last_synced_at, created_at, updated_at) SELECT acct, chat, CASE grp WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END, ctitle, NULL, 'active', iso, nowiso, nowiso, nowiso FROM wa_in WHERE kind IN (0, 1) ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET title = CASE WHEN excluded.title IS NULL OR excluded.title IN ('WhatsApp Group', 'WhatsApp Channel') THEN channel_conversations.title WHEN channel_conversations.title IS NULL OR TRIM(channel_conversations.title) = '' OR channel_conversations.title = channel_conversations.external_thread_id OR channel_conversations.title LIKE 'Unknown (%' THEN excluded.title WHEN (excluded.title LIKE '+%' OR excluded.title = excluded.external_thread_id) AND channel_conversations.title NOT LIKE '+%' THEN channel_conversations.title ELSE excluded.title END, last_message_at = CASE WHEN excluded.last_message_at IS NOT NULL AND (channel_conversations.last_message_at IS NULL OR excluded.last_message_at > channel_conversations.last_message_at) THEN excluded.last_message_at ELSE channel_conversations.last_message_at END, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at; UPDATE wa_in SET cid = (SELECT c.id FROM channel_conversations c WHERE c.channel_account_id = wa_in.acct AND c.external_thread_id = wa_in.chat AND c.kind = CASE wa_in.grp WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END); INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) SELECT lead_id, 'whatsapp', acct, 'phone', ext, phone, name, CASE WHEN lead_id IS NOT NULL THEN 'phone_match' ELSE 'unlinked' END, nowiso, nowiso FROM wa_in WHERE kind IN (0, 1) AND grp <> 2 AND ext IS NOT NULL ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO UPDATE SET lead_id = COALESCE(excluded.lead_id, channel_identities.lead_id), display_name = CASE WHEN excluded.display_name IS NOT NULL AND excluded.display_name <> 'Member' THEN excluded.display_name ELSE channel_identities.display_name END, link_source = CASE WHEN excluded.lead_id IS NOT NULL THEN excluded.link_source ELSE channel_identities.link_source END, updated_at = excluded.updated_at; UPDATE channel_identities SET display_name = '+' || normalized_address WHERE display_name IS NULL AND normalized_address IS NOT NULL AND channel = 'whatsapp' AND channel_account_id = (SELECT acct FROM wa_in WHERE kind IN (0, 1)) AND identity_namespace = 'phone' AND external_id = (SELECT ext FROM wa_in WHERE kind IN (0, 1)); UPDATE wa_in SET sid = (SELECT i.id FROM channel_identities i WHERE i.channel = 'whatsapp' AND i.channel_account_id = wa_in.acct AND i.identity_namespace = 'phone' AND i.external_id = wa_in.ext) WHERE kind IN (0, 1) AND grp <> 2; INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) SELECT cid, sid, 'member', nowiso FROM wa_in WHERE kind IN (0, 1) AND cid IS NOT NULL AND sid IS NOT NULL ON CONFLICT(conversation_id, identity_id) DO NOTHING; UPDATE wa_in SET rto = (SELECT m.id FROM messages m WHERE m.conversation_id = wa_in.cid AND m.provider_message_id = wa_in.qid) WHERE qid IS NOT NULL AND kind IN (0, 1); UPDATE wa_in SET rsid = (SELECT m.sender_identity_id FROM messages m WHERE m.id = wa_in.rto) WHERE rto IS NOT NULL;";

// B: message upsert, attachment merge/insert, pending reactions.
data QI_MSG str "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp, ingested_at, status, sent_at, reply_to_message_id, reply_sender_identity_id) SELECT cid, CASE WHEN fl & 1 THEN NULL ELSE sid END, CASE WHEN fl & 1 THEN 'outbound' ELSE 'inbound' END, pmid, ctype, COALESCE(txt, ''), '{}', '{}', iso, nowiso, CASE WHEN fl & 1 THEN 'sent' WHEN fl & 2 THEN 'read' ELSE 'received' END, CASE WHEN fl & 1 THEN iso END, rto, rsid FROM wa_in WHERE kind IN (0, 1) AND cid IS NOT NULL ON CONFLICT(conversation_id, provider_message_id) WHERE provider_message_id IS NOT NULL DO UPDATE SET provider_timestamp = COALESCE(messages.provider_timestamp, excluded.provider_timestamp), reply_to_message_id = COALESCE(messages.reply_to_message_id, excluded.reply_to_message_id), reply_sender_identity_id = COALESCE(messages.reply_sender_identity_id, excluded.reply_sender_identity_id), text_content = CASE WHEN excluded.text_content <> '' THEN excluded.text_content ELSE messages.text_content END; UPDATE wa_in SET mid = (SELECT m.id FROM messages m WHERE m.conversation_id = wa_in.cid AND m.provider_message_id = wa_in.pmid) WHERE kind IN (0, 1); UPDATE message_attachments SET file_name = COALESCE((SELECT fname FROM wa_in), file_name), mime_type = COALESCE((SELECT mime FROM wa_in), mime_type), size_bytes = COALESCE((SELECT NULLIF(size, 0) FROM wa_in), size_bytes), remote_url = COALESCE((SELECT url FROM wa_in), remote_url), thumbnail_url = COALESCE((SELECT thumb FROM wa_in), thumbnail_url), metadata_json = json_patch(COALESCE(NULLIF(metadata_json, ''), '{}'), COALESCE((SELECT meta FROM wa_in), '{}')) WHERE message_id = (SELECT mid FROM wa_in WHERE kind = 1) AND attachment_type = (SELECT atype FROM wa_in WHERE kind = 1); INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, thumbnail_url, metadata_json, created_at) SELECT mid, atype, fname, mime, NULLIF(size, 0), url, thumb, COALESCE(meta, '{}'), nowiso FROM wa_in WHERE kind = 1 AND mid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = wa_in.mid AND a.attachment_type = wa_in.atype); INSERT OR IGNORE INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) SELECT w.mid, p.actor_external_id, p.reaction, 1, p.occurred_at, NULL FROM pending_message_reactions p, wa_in w WHERE w.kind IN (0, 1) AND w.mid IS NOT NULL AND p.channel_account_id = w.acct AND p.external_thread_id = w.chat AND p.provider_message_id = w.pmid AND p.removed = 0; DELETE FROM pending_message_reactions WHERE id IN (SELECT p.id FROM pending_message_reactions p, wa_in w WHERE w.kind IN (0, 1) AND p.channel_account_id = w.acct AND p.external_thread_id = w.chat AND p.provider_message_id = w.pmid);";

// RS #442: message_mentions (DDL idempotent; rows from the mentionedJid list of wa_in.mj, resolved to the phone identity).
data QI_MND str "CREATE TABLE IF NOT EXISTS message_mentions (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL, identity_id INTEGER, external_id TEXT, display_text TEXT NOT NULL, start_utf16 INTEGER NOT NULL, length_utf16 INTEGER NOT NULL CHECK (length_utf16 > 0), created_at TEXT NOT NULL, UNIQUE(message_id, start_utf16, length_utf16), FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE, FOREIGN KEY(identity_id) REFERENCES channel_identities(id) ON DELETE SET NULL); CREATE INDEX IF NOT EXISTS idx_message_mentions_message ON message_mentions(message_id);";
data QI_MN str "INSERT INTO message_mentions (message_id, identity_id, external_id, display_text, start_utf16, length_utf16, created_at) SELECT g.mid, (SELECT ci.id FROM channel_identities ci WHERE ci.channel = 'whatsapp' AND ci.channel_account_id = g.acct AND ci.identity_namespace = 'phone' AND ci.external_id = g.ext LIMIT 1), g.ext, '@' || g.u, g.p, g.l, g.nowiso FROM (SELECT f.mid AS mid, f.acct AS acct, f.nowiso AS nowiso, f.u AS u, f.p AS p, f.l AS l, CASE WHEN f.j LIKE '%@lid' THEN COALESCE((SELECT REPLACE(mp.phone_e164, '+', '') FROM whatsapp_lid_pn_mappings mp WHERE mp.lid = f.u OR mp.lid = f.j LIMIT 1), f.j) ELSE f.u END AS ext FROM (SELECT w.mid AS mid, w.acct AS acct, w.nowiso AS nowiso, CAST(json_extract(je.value, '$.j') AS TEXT) AS j, CAST(json_extract(je.value, '$.u') AS TEXT) AS u, CAST(json_extract(je.value, '$.p') AS INTEGER) AS p, CAST(json_extract(je.value, '$.l') AS INTEGER) AS l FROM wa_in w, json_each(w.mj) je WHERE w.mj IS NOT NULL AND json_valid(w.mj) AND w.mid IS NOT NULL AND je.type = 'object') f WHERE f.u IS NOT NULL AND f.p >= 0 AND f.l > 0) g ORDER BY g.p, g.l LIMIT 50 ON CONFLICT(message_id, start_utf16, length_utf16) DO UPDATE SET identity_id = COALESCE(excluded.identity_id, message_mentions.identity_id), external_id = excluded.external_id, display_text = excluded.display_text;";

// C: revoke (RS #542: preserve original text_content; only mark status='removed' and removed_at).
data QI_REV str "UPDATE wa_in SET mid = (SELECT m.id FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = wa_in.acct AND c.external_thread_id = wa_in.chat AND m.provider_message_id = wa_in.tgt LIMIT 1) WHERE kind = 3 AND tgt IS NOT NULL; UPDATE wa_in SET cid = (SELECT conversation_id FROM messages WHERE id = wa_in.mid) WHERE kind = 3 AND mid IS NOT NULL; UPDATE messages SET status = 'removed', removed_at = COALESCE(removed_at, (SELECT nowiso FROM wa_in)) WHERE id = (SELECT mid FROM wa_in WHERE kind = 3);";

// D: reaction (1 active reaction per actor) or pending reaction when the target message is not stored yet.
data QI_REACT str "UPDATE wa_in SET ext = COALESCE((SELECT NULLIF(ca.self_external_id, '') FROM channel_accounts ca WHERE ca.id = wa_in.acct), 'self') WHERE kind = 2 AND (fl & 1) = 1; UPDATE wa_in SET mid = (SELECT m.id FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = wa_in.acct AND c.external_thread_id = wa_in.chat AND m.provider_message_id = wa_in.tgt LIMIT 1) WHERE kind = 2 AND tgt IS NOT NULL; UPDATE wa_in SET cid = (SELECT conversation_id FROM messages WHERE id = wa_in.mid) WHERE kind = 2 AND mid IS NOT NULL; DELETE FROM message_reactions WHERE message_id = (SELECT mid FROM wa_in WHERE kind = 2) AND actor_external_id = (SELECT ext FROM wa_in WHERE kind = 2); INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) SELECT mid, ext, emoji, 1, iso, NULL FROM wa_in WHERE kind = 2 AND mid IS NOT NULL AND emoji IS NOT NULL AND emoji <> '' ON CONFLICT(message_id, actor_external_id, reaction) DO UPDATE SET count = 1, reacted_at = excluded.reacted_at, removed_at = NULL; INSERT OR IGNORE INTO pending_message_reactions (channel_account_id, external_thread_id, conversation_kind, provider_message_id, actor_external_id, reaction, removed, occurred_at, created_at, updated_at) SELECT acct, chat, CASE grp WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END, tgt, ext, COALESCE(emoji, ''), CASE WHEN emoji IS NULL OR emoji = '' THEN 1 ELSE 0 END, iso, nowiso, nowiso FROM wa_in WHERE kind = 2 AND mid IS NULL AND tgt IS NOT NULL;";

// E: conversation_deltas row + payload (ConversationMessageDeltaEvent, camelCase).
data QI_DELTA str "UPDATE wa_in SET lead_id = COALESCE(lead_id, (SELECT ci.lead_id FROM channel_identities ci JOIN conversation_participants cp ON cp.identity_id = ci.id WHERE cp.conversation_id = wa_in.cid AND ci.lead_id IS NOT NULL LIMIT 1)) WHERE kind IN (0, 1, 3); INSERT INTO conversation_deltas (conversation_id, lead_id, channel, message_id, event_type, payload_json, created_at_ms) SELECT cid, lead_id, 'whatsapp', mid, 'message', '{}', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) FROM wa_in WHERE kind IN (0, 1, 3) AND mid IS NOT NULL AND cid IS NOT NULL ON CONFLICT(message_id, event_type) DO UPDATE SET created_at_ms = excluded.created_at_ms; UPDATE wa_in SET seq = (SELECT d.sequence FROM conversation_deltas d WHERE d.message_id = wa_in.mid AND d.event_type = 'message') WHERE kind IN (0, 1, 3) AND mid IS NOT NULL; UPDATE conversation_deltas SET payload_json = (SELECT json_object('sequence', w.seq, 'conversationId', w.cid, 'leadId', w.lead_id, 'channel', 'whatsapp', 'channelAccountId', c.channel_account_id, 'message', json_object('id', m.id, 'providerMessageId', m.provider_message_id, 'conversationId', m.conversation_id, 'channelAccountId', c.channel_account_id, 'channel', 'whatsapp', 'accountDisplayName', ca.display_name, 'senderIdentityId', m.sender_identity_id, 'senderExternalId', ci.external_id, 'senderDisplayName', ci.display_name, 'senderAvatarUrl', NULLIF(TRIM(ci.avatar_url), ''), 'direction', m.direction, 'contentType', m.content_type, 'textContent', m.text_content, 'content', json('{}'), 'occurredAt', COALESCE(m.provider_timestamp, m.ingested_at), 'status', m.status, 'removedAt', m.removed_at, 'errorMessage', m.error_message, 'replyToMessageId', m.reply_to_message_id, 'attachments', json(COALESCE((SELECT json_group_array(json_object('id', a.id, 'mediaType', a.attachment_type, 'mimeType', a.mime_type, 'fileName', a.file_name, 'sizeBytes', a.size_bytes, 'remoteUrl', a.remote_url, 'thumbnailUrl', a.thumbnail_url, 'localPath', NULLIF(TRIM(a.local_path), ''), 'width', json_extract(a.metadata_json, '$.width'), 'height', json_extract(a.metadata_json, '$.height'), 'durationSeconds', NULL)) FROM message_attachments a WHERE a.message_id = m.id), '[]')), 'replyTarget', NULL, 'reactions', json('[]'), 'batchIndex', m.batch_index, 'sendBatch', NULL, 'mentions', json(COALESCE((SELECT json_group_array(json(x)) FROM (SELECT json_object('pos', mm.start_utf16, 'len', mm.length_utf16, 'identityId', mm.identity_id, 'externalId', mm.external_id, 'targetIdentityId', mm.identity_id, 'targetExternalId', mm.external_id, 'displayName', substr(COALESCE(mci.display_name, mm.display_text), 1, 64), 'isAll', json('false')) AS x FROM message_mentions mm LEFT JOIN channel_identities mci ON mci.id = mm.identity_id WHERE mm.message_id = m.id ORDER BY mm.start_utf16, mm.length_utf16 LIMIT 20)), '[]'))), 'emittedAtMs', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) FROM wa_in w JOIN messages m ON m.id = w.mid JOIN channel_conversations c ON c.id = m.conversation_id JOIN channel_accounts ca ON ca.id = c.channel_account_id LEFT JOIN channel_identities ci ON ci.id = m.sender_identity_id) WHERE sequence = (SELECT seq FROM wa_in WHERE seq IS NOT NULL);";

// R: delivery receipt state machine (outbound messages only; never downgrades).
data QI_RCPT str "UPDATE wa_in SET iso = strftime('%Y-%m-%dT%H:%M:%fZ', ts, 'unixepoch'), ext = COALESCE(phone, sender), rcpt = CASE WHEN rcpt IN ('read', 'read-self', 'played') THEN 'read' WHEN rcpt IS NULL OR rcpt IN ('delivery', 'delivered') THEN 'delivered' WHEN rcpt IN ('sent', 'accepted') THEN 'sent' WHEN rcpt = 'failed' THEN 'failed' ELSE NULL END; UPDATE wa_in SET mid = (SELECT m.id FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id WHERE c.channel_account_id = wa_in.acct AND m.provider_message_id = wa_in.pmid AND m.direction = 'outbound' LIMIT 1) WHERE rcpt IS NOT NULL; UPDATE wa_in SET cid = (SELECT conversation_id FROM messages WHERE id = wa_in.mid) WHERE mid IS NOT NULL; UPDATE messages SET status = (SELECT rcpt FROM wa_in) WHERE id = (SELECT mid FROM wa_in) AND CASE (SELECT rcpt FROM wa_in) WHEN 'read' THEN status NOT IN ('read', 'failed', 'removed') WHEN 'delivered' THEN status IN ('sending', 'queued', 'pending', 'sent') WHEN 'sent' THEN status IN ('sending', 'queued', 'pending') WHEN 'failed' THEN status IN ('sending', 'queued', 'pending', 'sent') ELSE 0 END; INSERT INTO message_receipts (message_id, recipient_external_id, receipt_type, occurred_at, raw_payload_json) SELECT mid, COALESCE(ext, ''), rcpt, iso, '{}' FROM wa_in WHERE mid IS NOT NULL AND rcpt IS NOT NULL ON CONFLICT(message_id, recipient_external_id, receipt_type) DO UPDATE SET occurred_at = excluded.occurred_at;";

// RS #480: push names of numbers that have no identity yet (history PUSH_NAME / live notify of someone not in the address book). A SIDE table:
// it never creates a contact, conversation or lead. QI_PN (history PUSH_NAME) and QI_A (live notify) write it; QI_A / QI_GP read it ONLY while the number has no real name yet (no identity, or a placeholder name / title), so a real or newer name is never replaced by an older stored one.
data QI_PND str "CREATE TABLE IF NOT EXISTS whatsapp_pushnames (channel_account_id INTEGER NOT NULL, external_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (channel_account_id, external_id)) WITHOUT ROWID;";

// P: history PUSH_NAME entry (record kind 5: RC_CHAT = RC_SENDER = jid, RC_NAME). Fills the display name of an existing, still unnamed contact only.
data QI_PN str "UPDATE wa_in SET ext = COALESCE(phone, sender); INSERT INTO whatsapp_pushnames (channel_account_id, external_id, name, updated_at) SELECT acct, ext, TRIM(name), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM wa_in WHERE ext IS NOT NULL AND name IS NOT NULL AND TRIM(name) <> '' AND name NOT LIKE '+%' ON CONFLICT(channel_account_id, external_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at; UPDATE channel_identities SET display_name = (SELECT name FROM wa_in), updated_at = (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE channel = 'whatsapp' AND channel_account_id = (SELECT acct FROM wa_in) AND identity_namespace = 'phone' AND external_id = (SELECT ext FROM wa_in) AND (display_name IS NULL OR TRIM(display_name) = '' OR display_name LIKE '+%' OR display_name LIKE 'Unknown (%' OR display_name = external_id) AND (SELECT name FROM wa_in) IS NOT NULL AND TRIM((SELECT name FROM wa_in)) <> ''; UPDATE channel_conversations SET title = (SELECT name FROM wa_in) WHERE channel_account_id = (SELECT acct FROM wa_in) AND kind = 'direct' AND external_thread_id = (SELECT chat FROM wa_in) AND (title IS NULL OR TRIM(title) = '' OR title LIKE '+%' OR title LIKE 'Unknown (%' OR title = external_thread_id) AND (SELECT name FROM wa_in) IS NOT NULL AND TRIM((SELECT name FROM wa_in)) <> '';";

// RS #437: before QI_PN (live, not history): [number of identity/conversation rows QI_PN will really fill, id of that direct conversation]
data QI_PNP str "SELECT (SELECT COUNT(*) FROM channel_identities WHERE channel = 'whatsapp' AND channel_account_id = (SELECT acct FROM wa_in) AND identity_namespace = 'phone' AND external_id = COALESCE((SELECT phone FROM wa_in), (SELECT sender FROM wa_in)) AND (display_name IS NULL OR TRIM(display_name) = '' OR display_name LIKE '+%' OR display_name LIKE 'Unknown (%' OR display_name = external_id) AND (SELECT TRIM(COALESCE(name, '')) FROM wa_in) <> '' AND COALESCE(display_name, '') <> (SELECT name FROM wa_in)) + (SELECT COUNT(*) FROM channel_conversations WHERE channel_account_id = (SELECT acct FROM wa_in) AND kind = 'direct' AND external_thread_id = (SELECT chat FROM wa_in) AND (title IS NULL OR TRIM(title) = '' OR title LIKE '+%' OR title LIKE 'Unknown (%' OR title = external_thread_id) AND (SELECT TRIM(COALESCE(name, '')) FROM wa_in) <> '' AND COALESCE(title, '') <> (SELECT name FROM wa_in)), COALESCE((SELECT id FROM channel_conversations WHERE channel_account_id = (SELECT acct FROM wa_in) AND kind = 'direct' AND external_thread_id = (SELECT chat FROM wa_in)), 0);";

// RS #465: record kind 6 = a group and its subject without a message (group list answer, w:gp2 subject change, history conversation without messages). A real subject always replaces the stored title; last_message_at stays NULL for a new row.
data QI_CV str "UPDATE wa_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ctitle = TRIM(gname); INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, status, last_message_at, last_synced_at, created_at, updated_at) SELECT acct, chat, 'group', ctitle, NULL, 'active', NULL, nowiso, nowiso, nowiso FROM wa_in WHERE kind = 6 AND ctitle IS NOT NULL AND ctitle <> '' ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET title = excluded.title, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at;";
// RS #465: record kind 7 = a member of a group (phone number only; a LID member without a mapped phone is skipped). Never overwrites a name or a role.
data QI_GP str "UPDATE wa_in SET nowiso = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'); UPDATE wa_in SET phone = (SELECT REPLACE(m.phone_e164, '+', '') FROM whatsapp_lid_pn_mappings m WHERE m.lid = wa_in.sender OR m.lid = substr(wa_in.sender, 1, instr(wa_in.sender, '@') - 1) LIMIT 1) WHERE phone IS NULL AND sender LIKE '%@lid'; UPDATE wa_in SET ext = phone, cid = (SELECT c.id FROM channel_conversations c WHERE c.channel_account_id = wa_in.acct AND c.external_thread_id = wa_in.chat AND c.kind = 'group'); INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, created_at, updated_at) SELECT NULL, 'whatsapp', acct, 'phone', ext, phone, COALESCE((SELECT p.name FROM whatsapp_pushnames p WHERE p.channel_account_id = wa_in.acct AND p.external_id = wa_in.ext), '+' || phone), 'unlinked', nowiso, nowiso FROM wa_in WHERE kind = 7 AND phone IS NOT NULL AND cid IS NOT NULL ON CONFLICT(channel, channel_account_id, identity_namespace, external_id) WHERE channel_account_id IS NOT NULL DO NOTHING; UPDATE wa_in SET sid = (SELECT i.id FROM channel_identities i WHERE i.channel = 'whatsapp' AND i.channel_account_id = wa_in.acct AND i.identity_namespace = 'phone' AND i.external_id = wa_in.ext) WHERE kind = 7 AND ext IS NOT NULL; INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) SELECT cid, sid, CASE WHEN fl & 4 THEN 'admin' ELSE 'member' END, nowiso FROM wa_in WHERE kind = 7 AND cid IS NOT NULL AND sid IS NOT NULL ON CONFLICT(conversation_id, identity_id) DO NOTHING;";
data QI_IDS str "SELECT COALESCE(cid, 0), COALESCE(mid, 0) FROM wa_in;";
data QI_SELP str "SELECT payload_json FROM conversation_deltas WHERE sequence = (SELECT seq FROM wa_in);";

data XI_DELTA str "{\"event\":\"conversation-message-delta\",\"data\":";
data XI_INV1 str "{\"event\":\"conversation-invalidated\",\"data\":{\"conversationId\":";
data XI_INV2 str ",\"channel\":\"whatsapp\",\"reason\":\"";
data XI_INV_ACC str "\",\"channelAccountId\":";
data XI_INV3 str "\"}}";
data XI_INV3_ACC str "}}";
data XI_R_MSG str "message";
data XI_R_REACT str "reaction";
data XI_R_RCPT str "receipt";
data XI_R_HIST str "history_sync";
data XI_R_PROF str "profile";

// Runs a multi-statement script one statement at a time (split on ';' - the scripts contain no ';' inside literals).
func exec_script(o, n) {
  let st = o; let i = o; let e = o + n;
  while (i < e) {
    if (cd[i] == 59) {
      if (exec_cd(st, i - st + 1) < 0) { return WADB_ERR_SQL; }
      st = i + 1;
    }
    i += 1;
  }
  return 0;
}

// Short write-coalescing pause before touching rustsale.db: lets a concurrent writer that is already mid-statement (UI / tests with
// busy_timeout=0) finish first instead of colliding with our write transaction. Fixed 15 ms.
ffi c_poll_w "libc.so.6" "poll" (mut, i, i) -> i32;
func ing_settle() { c_poll_w(@mem(L_TMP2 + 3600, 16), 0, 15); return 0; }

func ing_sp(idx, slotaddr) {
  let s = ld64le(slotaddr);
  return bind_span(1, idx, sp_off(s), sp_len(s));
}
func ing_i(idx, slotaddr) { return sqlitx::bind_int64(1, idx, ld64le(slotaddr)) == SQLITE_OK ? 0 : WADB_ERR_SQL; }

// Opens a transaction, clears wa_in and stores the normalized record in it. 0 ok / <0 (transaction rolled back).
func ing_begin() {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(QI_INIT.off, QI_INIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  if (exec_cd(QI_PND.off, QI_PND.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  let r = prep_cd(QI_INS.off, QI_INS.len, 1);
  if (r >= 0) { r = ing_i(1, RC_ACC); }
  if (r >= 0) { r = ing_sp(2, RC_CHAT); }
  if (r >= 0) { r = ing_i(3, RC_GRP); }
  if (r >= 0) { r = ing_sp(4, RC_SENDER); }
  if (r >= 0) { r = ing_sp(5, RC_PHONE); }
  if (r >= 0) { r = ing_sp(6, RC_PMID); }
  if (r >= 0) { r = ing_sp(7, RC_NAME); }
  if (r >= 0) { r = ing_i(8, RC_TS); }
  if (r >= 0) { r = ing_i(9, RC_KIND); }
  if (r >= 0) { r = ing_sp(10, RC_TEXT); }
  if (r >= 0) { r = ing_sp(11, RC_QID); }
  if (r >= 0) { r = ing_sp(12, RC_QPART); }
  if (r >= 0) { r = ing_sp(13, RC_ATYPE); }
  if (r >= 0) { r = ing_sp(14, RC_CTYPE); }
  if (r >= 0) { r = ing_sp(15, RC_MIME); }
  if (r >= 0) { r = ing_sp(16, RC_FNAME); }
  if (r >= 0) { r = ing_i(17, RC_SIZE); }
  if (r >= 0) { r = ing_sp(18, RC_URL); }
  if (r >= 0) { r = ing_sp(19, RC_THUMB); }
  if (r >= 0) { r = ing_sp(20, RC_META); }
  if (r >= 0) { r = ing_sp(21, RC_EMOJI); }
  if (r >= 0) { r = ing_sp(22, RC_TGT); }
  if (r >= 0) { r = ing_sp(23, RC_RCPT); }
  if (r >= 0) { r = ing_i(24, RC_FME); }
  if (r >= 0) { r = ing_sp(25, RC_GNAME); }
  if (r >= 0) { r = ing_sp(26, RC_MJ); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  // the write transaction starts only now (the TEMP table work above never needs the main-db write lock), so the lock is held for the
  // upserts + COMMIT only
  // history sync batches several records into one write transaction (HS_TX), committed by db_hist_commit()
  if (r >= 0 && ld64le(HS_TX) == 0) {
    if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { r = WADB_ERR_SQL; }
    else if (ld64le(G_HIST) != 0) { st64le(HS_TX, 1); st64le(HS_NB, 0); }
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); st64le(HS_TX, 0); return r; }
  return 0;
}

func ing_emit_inv_acc(cid, acc, rd, rn) {
  let p = ap_cd(L_EVT, XI_INV1.off, XI_INV1.len);
  p = ap_i(p, cid);
  p = ap_cd(p, XI_INV2.off, XI_INV2.len);
  p = ap_cd(p, rd, rn);
  if (acc <= 0) { acc = ld64le(ST_CUR_ACC); }
  if (acc <= 0) { acc = ld64le(ST_PIN_ACC); }
  if (acc > 0) {
    p = ap_cd(p, XI_INV_ACC.off, XI_INV_ACC.len);
    p = ap_i(p, acc);
    p = ap_cd(p, XI_INV3_ACC.off, XI_INV3_ACC.len);
  } else {
    p = ap_cd(p, XI_INV3.off, XI_INV3.len);
  }
  return emit_line(L_EVT, p - L_EVT);
}

func ing_emit_inv(cid, rd, rn) {
  return ing_emit_inv_acc(cid, 0, rd, rn);
}

// payload_json of the delta row of wa_in -> NDJSON event (skipped when it would not fit in one event line).
func ing_emit_delta() {
  if (prep_cd(QI_SELP.off, QI_SELP.len, 3) < 0) { return 0; }
  let sent = 0;
  if (sqlitx::step(3) == SQLITE_ROW) {
    let n = sqlitx::column_text(3, 0);
    if (n > 0 && n < EVT_CAP - 200) {
      let p = ap_cd(L_EVT, XI_DELTA.off, XI_DELTA.len);
      cpy_sqlb(p, n);
      p += n;
      mem[p] = 125;
      p += 1;
      emit_line(L_EVT, p - L_EVT);
      sent = 1;
    } else {
      if (n > 0) { sqlb_wipe(n); }
    }
  }
  sqlitx::finalize(3);
  return sent;
}

// reads (conversation id, message id) of wa_in into out (mem, 16 B)
func ing_ids(out) {
  st64le(out, 0); st64le(out + 8, 0);
  if (prep_cd(QI_IDS.off, QI_IDS.len, 2) < 0) { return 0; }
  if (sqlitx::step(2) == SQLITE_ROW) {
    st64le(out, sqlitx::column_int64(2, 0));
    st64le(out + 8, sqlitx::column_int64(2, 1));
  }
  sqlitx::finalize(2);
  return 0;
}

// RS #478: true when channel_conversations was created by a schema whose kind CHECK does not know 'newsletter' (checked after a failed write).
data QI_NLK str "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'channel_conversations' AND sql LIKE '%''newsletter''%';";
func nl_kind_missing() {
  if (prep_cd(QI_NLK.off, QI_NLK.len, 3) < 0) { return 0; }
  let miss = 0;
  if (sqlitx::step(3) == SQLITE_ROW) {
    if (sqlitx::column_int64(3, 0) == 0) { miss = 1; }
  }
  sqlitx::finalize(3);
  return miss;
}

// Ingests the record at M_REC (kind 0 text, 1 media, 2 reaction, 3 revoke). 0 ok / <0. Leaves rustsale.db open.
export func db_ingest_msg() {
  let hist = ld64le(G_HIST);
  if (hist == 0) { ing_settle(); }
  let r = ing_begin();
  if (r < 0) { return r; }
  let k = ld64le(RC_KIND);
  let pn_fill = 0;
  let pn_cid = 0;
  if (k == 5) {
    // RS #437: a live push name that really fills an empty / placeholder name is announced to the UI (history batches are announced by db_hist_invalidate)
    if (hist == 0) {
      if (prep_cd(QI_PNP.off, QI_PNP.len, 3) >= 0) {
        if (sqlitx::step(3) == SQLITE_ROW) { pn_fill = sqlitx::column_int64(3, 0); pn_cid = sqlitx::column_int64(3, 1); }
        sqlitx::finalize(3);
      }
    }
    r = exec_script(QI_PN.off, QI_PN.len);
  }
  else if (k == 6) { r = exec_script(QI_CV.off, QI_CV.len); }
  else if (k == 7) { r = exec_script(QI_GP.off, QI_GP.len); }
  else { r = exec_script(QI_A.off, QI_A.len); }
  if (r >= 0 && (k == 0 || k == 1)) { r = exec_script(QI_MSG.off, QI_MSG.len); }
  if (r >= 0 && (k == 0 || k == 1 || k == 3)) { r = exec_script(QI_MND.off, QI_MND.len); }
  if (r >= 0 && (k == 0 || k == 1)) { r = exec_script(QI_MN.off, QI_MN.len); }
  if (r >= 0 && k == 3) { r = exec_script(QI_REV.off, QI_REV.len); }
  if (r >= 0 && k == 2) { r = exec_script(QI_REACT.off, QI_REACT.len); }
  if (r >= 0 && hist == 0 && (k == 0 || k == 1 || k == 3)) { r = exec_script(QI_DELTA.off, QI_DELTA.len); }
  if (r < 0) {
    exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); st64le(HS_TX, 0);
    // RS #478: a channel (RC_GRP = 2) message that the database refuses because its channel_conversations.kind CHECK predates 'newsletter'
    // is skipped (the caller counts / logs it), never an error. Any other failure of a channel record stays an error.
    if (ld64le(RC_GRP) == 2 && nl_kind_missing() != 0) { return NLS_RC; }
    return r;
  }
  if (hist != 0) { st64le(HS_NB, ld64le(HS_NB) + 1); return 0; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  let ids = L_TMP2 + 3500;
  ing_ids(ids);
  let cid = ld64le(ids);
  let mid = ld64le(ids + 8);
  if (k == 5 && pn_fill > 0) { ing_emit_inv_acc(pn_cid, ld64le(RC_ACC), XI_R_PROF.off, XI_R_PROF.len); }
  if (mid > 0) {
    if (k == 2) { ing_emit_inv_acc(cid, ld64le(RC_ACC), XI_R_REACT.off, XI_R_REACT.len); }
    else {
      ing_emit_delta();
      ing_emit_inv_acc(cid, ld64le(RC_ACC), XI_R_MSG.off, XI_R_MSG.len);
    }
  }
  return 0;
}

// Ingests a delivery receipt (record kind 4: RC_ACC, RC_SENDER/RC_PHONE, RC_PMID, RC_TS, RC_RCPT). 0 ok / <0.
export func db_ingest_receipt() {
  ing_settle();
  let r = ing_begin();
  if (r < 0) { return r; }
  r = exec_script(QI_RCPT.off, QI_RCPT.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  let ids = L_TMP2 + 3500;
  ing_ids(ids);
  if (ld64le(ids + 8) > 0) { ing_emit_inv_acc(ld64le(ids), ld64le(RC_ACC), XI_R_RCPT.off, XI_R_RCPT.len); }
  return 0;
}

// History sync: commits / rolls back the batch transaction opened by the history records (no-op when none is open). 0 / <0.
export func db_hist_commit() {
  if (ld64le(HS_TX) == 0) { return 0; }
  st64le(HS_TX, 0);
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return 0;
}
export func db_hist_abort() {
  if (ld64le(HS_TX) == 0) { return 0; }
  st64le(HS_TX, 0);
  exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len);
  return 0;
}
// History sync: one conversation-invalidated event for the whole batch (cid 0 = all).
export func db_hist_invalidate() {
  return ing_emit_inv(0, XI_R_HIST.off, XI_R_HIST.len);
}
