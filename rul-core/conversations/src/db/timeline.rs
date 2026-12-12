//! RS-V4 #172 (W2-rul), batch B part 1: the three message timelines on top of the `db` module —
//! `conversations.timeline`, `conversationActions.contactTimeline` and
//! `conversationActions.identityTimeline`.
//!
//! Each operation is one SQL statement that answers the whole v3 `TimelinePage` as JSON text:
//! the page is read newest first (`occurredAt DESC, id DESC`, `limit` clamped to `1..=100`),
//! `nextCursor` is the oldest row of a full page and the items are returned oldest first, exactly
//! like v3 `collect_timeline_page`. The rows carry the v3 `map_conversation_message` fields plus
//! the parts of `projection::hydrate_messages` that are plain table reads: attachments, the reply
//! target by id, the send batch and the mentions.
//!
//! NOT PORTED YET (PR 2 of #172; the items carry no `reactions` / `actions` keys at all, and the
//! ops are kept out of `RUL_PARITY` / `RUL_HANDLERS` until it lands):
//!
//! * reaction groups (`reactions`) and the per-message `actions` (account capabilities, recall
//!   window on the wall clock);
//! * the quote parsed from `raw_payload_json` when a message has no `reply_to_message_id`;
//! * the sticker URL / `contentType = "sticker"` rewrite;
//! * the WhatsApp sender resolution (`sender_jid`, LID to phone, name / avatar lookup);
//! * the `invalid_utf8` error message of rows with broken UTF-8.
//!
//! See `docs/v4/rul-core-db.md` §11.

use super::crm::{bi, bopt, bt_opt, one_json_row, prep_with};
use super::*;
use crate::rt::{eq_lit, for_each, key, kind, str_of};

/// The channels `contactTimeline` accepts, in the order of its `?5..?8` flags.
const CHANNELS: [&str; 4] = ["zalo", "whatsapp", "messenger", "email"];

/// Whitespace `trim()` removes in the sender-name rule (Rust trims Unicode whitespace; the
/// ASCII set covers every name seen in practice).
const WS: &str = "' ' || char(9, 10, 11, 12, 13)";

/// v3 `MESSAGE_SELECT_COLUMNS` `sender_display_name` (provider names from the raw payload, then
/// the identity name; group titles and `12036…` group ids are never a sender name).
const SENDER_NAME: &str = "CASE \
 WHEN m.direction = 'inbound' AND json_valid(m.raw_payload_json) AND NULLIF(TRIM(json_extract(m.raw_payload_json, '$.dName')), '') IS NOT NULL AND (cc.kind != 'group' OR (json_extract(m.raw_payload_json, '$.dName') != cc.title AND json_extract(m.raw_payload_json, '$.dName') != 'WhatsApp Group')) THEN json_extract(m.raw_payload_json, '$.dName') \
 WHEN m.direction = 'inbound' AND json_valid(m.raw_payload_json) AND NULLIF(TRIM(json_extract(m.raw_payload_json, '$.sender_name')), '') IS NOT NULL AND (cc.kind != 'group' OR (json_extract(m.raw_payload_json, '$.sender_name') != cc.title AND json_extract(m.raw_payload_json, '$.sender_name') != 'WhatsApp Group')) AND json_extract(m.raw_payload_json, '$.sender_name') NOT LIKE '+12036%' AND json_extract(m.raw_payload_json, '$.sender_name') NOT LIKE '12036%' THEN json_extract(m.raw_payload_json, '$.sender_name') \
 WHEN m.direction = 'inbound' AND json_valid(m.raw_payload_json) AND NULLIF(TRIM(json_extract(m.raw_payload_json, '$.push_name')), '') IS NOT NULL AND (cc.kind != 'group' OR (json_extract(m.raw_payload_json, '$.push_name') != cc.title AND json_extract(m.raw_payload_json, '$.push_name') != 'WhatsApp Group')) AND json_extract(m.raw_payload_json, '$.push_name') NOT LIKE '+12036%' AND json_extract(m.raw_payload_json, '$.push_name') NOT LIKE '12036%' THEN json_extract(m.raw_payload_json, '$.push_name') \
 WHEN ci.display_name IS NOT NULL AND (cc.kind != 'group' OR (ci.display_name != cc.title AND ci.display_name != 'WhatsApp Group')) AND ci.display_name NOT LIKE '+12036%' AND ci.display_name NOT LIKE '12036%' AND ci.display_name != 'Member' THEN ci.display_name \
 ELSE NULL END";

/// v3 `occurred_at`.
const OCC: &str = "COALESCE(m.provider_timestamp, m.ingested_at)";

/// v3 `limit.clamp(1, 100)` of the host number `?4` (native `limit()`: absent, `null` or `<= 0`
/// is `0`, a fraction is truncated).
const LIM: &str = "max(1, min(100, COALESCE(CAST(CAST(?4 AS REAL) AS INTEGER), 0)))";

/// v3 `SELECT COALESCE(MAX(sequence), 0) FROM conversation_deltas`.
const SNAPSHOT: &str = "(SELECT COALESCE(MAX(sequence), 0) FROM conversation_deltas)";

/// Rows v3 `map_conversation_message` cannot read (unknown channel / direction / status, a
/// non-text `occurred_at`, a `batch_index` outside `u32`) are skipped but still count for the
/// page size and the cursor, like v3 `collect_timeline_page`.
const READABLE: &str = "r.channel IN ('zalo', 'whatsapp', 'messenger', 'email') \
 AND r.dir IN ('inbound', 'outbound', 'system') \
 AND r.status IN ('queued', 'sending', 'sent', 'delivered', 'read', 'received', 'failed', 'removed') \
 AND typeof(r.occ) = 'text' \
 AND (r.bidx IS NULL OR r.bidx BETWEEN 0 AND 4294967295)";

/// `hydrate_messages` attachments, `ORDER BY id` (`localPath` is not serialized; `width` /
/// `height` are non-negative integers of `metadata_json`, `durationSeconds` any number).
fn attachments() -> String {
    let dim = |k: &str| {
        format!(
            "CASE WHEN json_valid(ma.metadata_json) AND json_type(ma.metadata_json, '$.{k}') = 'integer' AND json_extract(ma.metadata_json, '$.{k}') >= 0 THEN json_extract(ma.metadata_json, '$.{k}') END"
        )
    };
    let (w, h) = (dim("width"), dim("height"));
    format!(
        "json((SELECT json_group_array(json(a)) FROM (SELECT json_object(\
 'id', ma.id, 'mediaType', ma.attachment_type, \
 'mimeType', CASE WHEN trim(COALESCE(ma.mime_type, ''), {WS}) <> '' THEN trim(ma.mime_type, {WS}) \
 ELSE CASE lower(trim(ma.attachment_type, {WS})) WHEN 'image' THEN 'image/jpeg' WHEN 'video' THEN 'video/mp4' WHEN 'audio' THEN 'audio/mpeg' ELSE 'application/octet-stream' END END, \
 'fileName', ma.file_name, 'sizeBytes', ma.size_bytes, 'remoteUrl', ma.remote_url, 'thumbnailUrl', ma.thumbnail_url, \
 'width', {w}, 'height', {h}, \
 'durationSeconds', CASE WHEN json_valid(ma.metadata_json) AND json_type(ma.metadata_json, '$.duration_seconds') IN ('integer', 'real') THEN CAST(json_extract(ma.metadata_json, '$.duration_seconds') AS REAL) END\
) AS a FROM message_attachments ma WHERE ma.message_id = r.id ORDER BY ma.id)))"
    )
}

/// `hydrate_messages` reply target by id; a missing target keeps the
/// `map_conversation_message` placeholder.
const REPLY_TARGET: &str = "json(CASE WHEN r.reply_to IS NULL THEN NULL ELSE COALESCE(\
(SELECT json_object('messageId', t.id, 'senderDisplayName', tci.display_name, 'contentType', COALESCE(t.content_type, 'text'), 'textContent', t.text_content, 'mediaType', NULL, 'occurredAt', t.provider_timestamp) \
 FROM messages t LEFT JOIN channel_identities tci ON tci.id = t.sender_identity_id WHERE t.id = r.reply_to), \
json_object('messageId', r.reply_to, 'senderDisplayName', NULL, 'contentType', 'text', 'textContent', NULL, 'mediaType', NULL, 'occurredAt', NULL)) END)";

/// `hydrate_messages` send batch summary.
const SEND_BATCH: &str = "json((SELECT json_object('sendBatchId', mb.id, \
 'status', CASE mb.status WHEN 'sending' THEN 'sending' WHEN 'sent' THEN 'sent' WHEN 'partial' THEN 'partial' WHEN 'failed' THEN 'failed' ELSE 'queued' END, \
 'totalParts', mb.part_count, \
 'sentParts', (SELECT count(*) FROM messages bm WHERE bm.send_batch_id = mb.id AND bm.status = 'sent'), \
 'failedParts', (SELECT count(*) FROM messages bm WHERE bm.send_batch_id = mb.id AND bm.status = 'failed')) \
 FROM message_send_batches mb WHERE mb.id = r.sbid))";

/// `hydrate_messages` mentions, by `start_utf16`.
const MENTIONS: &str = "json((SELECT json_group_array(json(x)) FROM (SELECT json_object(\
 'pos', mm.start_utf16, 'len', mm.length_utf16, 'targetIdentityId', mm.identity_id, 'targetExternalId', mm.external_id, \
 'displayName', COALESCE(mci.display_name, mm.display_text), \
 'isAll', json(CASE WHEN mm.external_id = 'all' OR (mm.identity_id IS NULL AND mm.external_id IS NULL AND COALESCE(mci.display_name, mm.display_text) = 'all') THEN 'true' ELSE 'false' END)\
) AS x FROM message_mentions mm LEFT JOIN channel_identities mci ON mci.id = mm.identity_id \
 WHERE mm.message_id = r.id ORDER BY mm.start_utf16, mm.length_utf16)))";

/// Bytes of message JSON one page may carry. A worker reply is capped at 1 MB (`WORKER_PROTOCOL.md`)
/// and a message has no size limit (e-mail bodies, `content_json`), so 100 large messages would not
/// fit: the page stops once the items reach this budget (the newest row is always kept) and
/// `nextCursor` points at the oldest row it kept, so the next page carries on from there. The rest of
/// the 1 MB is left for the reply envelope and JSON escaping. One message larger than the cap on its
/// own is still `-102` (#261).
pub const PAGE_BYTE_BUDGET: i64 = 700_000;

/// The columns of a page row, read from `m` (messages), `cc`, `ca` and `ci` (sender identity).
fn row_columns() -> String {
    format!(
        "m.id AS id, m.conversation_id AS conv, cc.channel_account_id AS acc, \
 ca.channel AS channel, ca.display_name AS acc_name, m.sender_identity_id AS sid, {SENDER_NAME} AS sname, \
 m.direction AS dir, m.content_type AS ctype, m.text_content AS body, m.content_json AS cjson, {OCC} AS occ, \
 m.status AS status, m.removed_at AS removed, m.error_message AS emsg, m.reply_to_message_id AS reply_to, \
 m.batch_index AS bidx, m.send_batch_id AS sbid, ci.external_id AS sext, ci.avatar_url AS savatar \
 FROM messages m \
 JOIN channel_conversations cc ON cc.id = m.conversation_id \
 JOIN channel_accounts ca ON ca.id = cc.channel_account_id \
 LEFT JOIN channel_identities ci ON ci.id = m.sender_identity_id"
    )
}

/// The keyset condition of the `before` cursor (`?2` / `?3`) on the messages alias `a`.
fn before(a: &str) -> String {
    let occ = format!("COALESCE({a}.provider_timestamp, {a}.ingested_at)");
    format!("(?2 IS NULL OR {occ} < ?2 OR ({occ} = ?2 AND {a}.id < ?3))")
}

/// Which messages a page reads.
enum Source<'a> {
    /// One conversation (`?1`): `idx_messages_conv_occurred` walks it newest first.
    Conversation,
    /// The conversations a condition on `cc` / `ca` selects (`?1` is the identity or the lead).
    ///
    /// Read in three steps (#261): `c`, the conversations; `k`, for each of them its newest `limit`
    /// message ids after the cursor (`idx_messages_conv_occurred`, covering, so at most `limit` index
    /// entries per conversation), then the newest `limit` of those; `r`, the full rows of `k` only.
    /// The global newest `limit` are always among the per-conversation newest `limit`, so the page is
    /// the one a filter over all messages gives. The single-statement filter it replaces made SQLite
    /// walk every message of the database (or of every conversation) and test the condition per row:
    /// 200-325 ms p99 on 2,000 conversations / 200k messages (QA of #172).
    Conversations(&'a str),
}

/// One page of `source` (`?2` / `?3` the cursor, `?4` the limit); `snapshot` is the
/// `snapshotSequence` expression.
fn sql_page(source: &Source<'_>, snapshot: &str) -> String {
    let att = attachments();
    let cols = row_columns();
    let rows = match source {
        Source::Conversation => format!(
            "r AS MATERIALIZED (SELECT {cols} WHERE m.conversation_id = ?1 AND {} \
 ORDER BY occ DESC, m.id DESC LIMIT {LIM})",
            before("m")
        ),
        Source::Conversations(cond) => format!(
            "c AS MATERIALIZED (SELECT cc.id AS cid FROM channel_conversations cc \
 JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE {cond}), \
k AS MATERIALIZED (SELECT m3.id AS id FROM c CROSS JOIN messages m3 WHERE m3.id IN (\
SELECT m2.id FROM messages m2 WHERE m2.conversation_id = c.cid AND {} \
 ORDER BY COALESCE(m2.provider_timestamp, m2.ingested_at) DESC, m2.id DESC LIMIT {LIM}) \
 ORDER BY COALESCE(m3.provider_timestamp, m3.ingested_at) DESC, m3.id DESC LIMIT {LIM}), \
r AS MATERIALIZED (SELECT {cols} WHERE m.id IN (SELECT id FROM k) ORDER BY occ DESC, m.id DESC)",
            before("m2")
        ),
    };
    format!(
        "WITH {rows}, \
p AS (SELECT r.id AS id, r.occ AS occ, ({READABLE}) AS ok, json_object(\
'id', r.id, 'conversationId', r.conv, 'channelAccountId', r.acc, 'channel', r.channel, \
'accountDisplayName', r.acc_name, 'senderIdentityId', r.sid, 'senderExternalId', r.sext, \
'senderDisplayName', CASE WHEN r.dir = 'inbound' AND r.sname IS NOT NULL AND r.acc_name IS NOT NULL \
 AND lower(trim(r.sname, {WS})) = lower(trim(r.acc_name, {WS})) THEN NULL ELSE r.sname END, \
'senderAvatarUrl', r.savatar, 'direction', r.dir, 'contentType', COALESCE(r.ctype, 'text'), \
'textContent', r.body, 'content', json(CASE WHEN json_valid(r.cjson) THEN r.cjson ELSE '{{}}' END), \
'occurredAt', r.occ, 'status', r.status, 'removedAt', r.removed, 'errorMessage', r.emsg, \
'replyToMessageId', r.reply_to, 'attachments', {att}, 'replyTarget', {REPLY_TARGET}, \
'batchIndex', r.bidx, 'sendBatch', {SEND_BATCH}, 'mentions', {MENTIONS}) AS msg FROM r), \
q AS MATERIALIZED (SELECT id, occ, ok, msg, row_number() OVER w AS rn, \
 sum(CASE WHEN ok THEN length(CAST(msg AS BLOB)) + 1 ELSE 0 END) OVER w AS bytes FROM p \
 WINDOW w AS (ORDER BY occ DESC, id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)), \
b AS (SELECT id, occ, ok, msg FROM q WHERE rn = 1 OR bytes <= {PAGE_BYTE_BUDGET}) \
SELECT json_object(\
'items', json((SELECT json_group_array(json(msg)) FROM (SELECT msg FROM b WHERE ok ORDER BY occ, id))), \
'nextCursor', json(CASE WHEN (SELECT count(*) FROM r) = {LIM} OR (SELECT count(*) FROM b) < (SELECT count(*) FROM r) THEN \
 (SELECT json_object('occurredAt', occ, 'messageId', id) FROM b ORDER BY occ, id LIMIT 1) END), \
'snapshotSequence', {snapshot})"
    )
}

/// v3 `get_conversation_timeline`.
fn sql_conversation() -> String {
    sql_page(&Source::Conversation, SNAPSHOT)
}

/// v3 `get_contact_timeline`: `?5..?8` flag the requested channels (see [`CHANNELS`]); no
/// channel at all is the empty page with `snapshotSequence` `0`.
fn sql_contact() -> String {
    sql_page(
        &Source::Conversations(
            "cc.id IN (SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_identities participant ON participant.id = cp.identity_id WHERE participant.lead_id = ?1) \
 AND cc.kind IN ('direct', 'email_thread') \
 AND ca.channel IN (CASE WHEN ?5 THEN 'zalo' END, CASE WHEN ?6 THEN 'whatsapp' END, CASE WHEN ?7 THEN 'messenger' END, CASE WHEN ?8 THEN 'email' END)",
        ),
        &format!("CASE WHEN ?5 + ?6 + ?7 + ?8 = 0 THEN 0 ELSE {SNAPSHOT} END"),
    )
}

/// v3 `get_identity_timeline`.
fn sql_identity() -> String {
    sql_page(
        &Source::Conversations(
            "cc.id IN (SELECT cp.conversation_id FROM conversation_participants cp WHERE cp.identity_id = ?1) \
 AND cc.kind IN ('direct', 'email_thread')",
        ),
        SNAPSHOT,
    )
}

/// The statement of a timeline op (`conversations.timeline`, `conversationActions.identityTimeline`,
/// `conversationActions.contactTimeline`), for a test to ask SQLite for its plan; `None` otherwise.
pub fn timeline_sql(op: &str) -> Option<String> {
    match op {
        "conversations.timeline" => Some(sql_conversation()),
        "conversationActions.identityTimeline" => Some(sql_identity()),
        "conversationActions.contactTimeline" => Some(sql_contact()),
        _ => None,
    }
}

/// Optional `before` cursor `{occurredAt, messageId}` (absent or `null`: `(-1, -1)`); anything
/// else that is not a cursor with a non-negative id is a sticky `-100`.
fn cursor(f: &mut Fb<'_>, rt: &Rt, obj: V) -> R<(V, V)> {
    let b = key(f, rt, obj, "before")?;
    let at = f.vark(-1)?;
    let id = f.vark(-1)?;
    let has = f.gek(b, 0);
    f.if_(has, |f| {
        let s = req_s(f, rt, b, "occurredAt")?;
        let i = req_i(f, rt, b, "messageId")?;
        bail_on_err(f)?;
        let neg = f.ltk(i, 0);
        require_not(f, rt, neg)?;
        f.set(at, s);
        f.set(id, i);
        Ok(())
    })?;
    Ok((f.get(at), f.get(id)))
}

/// Number text of `limit` (`-1` when absent or `null`); a present non-number is `-100`.
fn limit_text(f: &mut Fb<'_>, rt: &Rt, obj: V) -> R<V> {
    let n = key(f, rt, obj, "limit")?;
    let out = f.vark(-1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        require(f, rt, is_num)?;
        let s = f.call(rt.val_str, &[n])?;
        f.set(out, s);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// One 0/1 flag per [`CHANNELS`] entry for the `channels` array (absent or `null` is none, like
/// native `args`); a non-array or an unknown channel is a sticky `-100`.
fn channel_flags(f: &mut Fb<'_>, rt: &Rt, obj: V) -> R<Vec<V>> {
    let arr = key(f, rt, obj, "channels")?;
    let mut flags = Vec::new();
    for _ in CHANNELS {
        flags.push(f.vark(0)?);
    }
    let known = f.vark(0)?;
    let has = f.gek(arr, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, arr)?;
        let is_arr = f.eqk(k, 6);
        require(f, rt, is_arr)
    })?;
    let fl = flags.clone();
    for_each(f, rt, arr, |f, _i, e| {
        f.setk(known, 0);
        let s = str_of(f, rt, e)?;
        let bad = f.ltk(s, 0);
        require_not(f, rt, bad)?;
        for (flag, name) in fl.iter().zip(CHANNELS) {
            let hit = eq_lit(f, rt, s, name)?;
            let flag = *flag;
            f.if_(hit, |f| {
                f.setk(flag, 1);
                f.setk(known, 1);
                Ok(())
            })?;
        }
        let kv = f.get(known);
        let ok = f.truthy(kv);
        require(f, rt, ok)
    })?;
    Ok(flags.into_iter().map(|v| f.get(v)).collect())
}

/// Body of one timeline: `{h, <id_key>, before?, limit?[, channels?]}` -> `{ok:TimelinePage}`.
fn define_timeline(
    m: &mut Module,
    d: &Db,
    fid: Fid,
    sql: &str,
    id_key: &'static str,
    channels: bool,
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, id_key)?;
        bail_on_err(f)?;
        let neg = f.ltk(id, 0);
        require_not(f, &rt, neg)?;
        let (at, before_id) = cursor(f, &rt, z)?;
        let lim = limit_text(f, &rt, z)?;
        let flags = if channels {
            channel_flags(f, &rt, z)?
        } else {
            Vec::new()
        };
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, sql)?;
        bi(f, &d, stmt, 1, id)?;
        bt_opt(f, &d, stmt, 2, at)?;
        bopt(f, &d, stmt, 3, before_id)?;
        bt_opt(f, &d, stmt, 4, lim)?;
        for (i, v) in (5..).zip(flags) {
            bi(f, &d, stmt, i, v)?;
        }
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })
}

pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    let page = "{ok:{items:[ConversationMessage without reactions/actions],nextCursor:{occurredAt,messageId}|null,snapshotSequence}}";
    for (name, id_key, channels, sql) in [
        (
            "conversations.timeline",
            "conversationId",
            false,
            sql_conversation(),
        ),
        (
            "conversationActions.contactTimeline",
            "leadId",
            true,
            sql_contact(),
        ),
        (
            "conversationActions.identityTimeline",
            "identityId",
            false,
            sql_identity(),
        ),
    ] {
        let extra = if channels { ",channels?" } else { "" };
        let doc = format!(
            "{{h,{id_key},before?:{{occurredAt,messageId}}|null,limit?{extra}}} -> {page} (RS-V4 #172 PR 1 subset)"
        );
        let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, &doc);
        define_timeline(m, d, fid, &sql, id_key, channels)?;
        ops.push((name, fid));
    }
    Ok(ops)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The statements only use numbered parameters the op binds.
    #[test]
    fn params_are_bound() {
        for (sql, max) in [
            (sql_conversation(), 4),
            (sql_identity(), 4),
            (sql_contact(), 8),
        ] {
            for n in 1..=9 {
                assert_eq!(sql.contains(&format!("?{n}")), n <= max, "?{n} in {sql}");
            }
        }
    }
}
