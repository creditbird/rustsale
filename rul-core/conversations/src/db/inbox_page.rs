//! RS-V4 #173 (W2-tsx), PR 3 & #221 (PERF-1 B2): `conversations.inboxPage` and
//! `conversations.inboxTop` — the raw inbox rows of v3 `ConversationRepository::list_inbox`.
//!
//! v3 builds the inbox from three groups and then filters, sorts and pages the whole list in Rust
//! (`paging::inbox::page_inbox`). The worker answers one JSON value per call and a reply is capped
//! at 1 MB:
//!
//! * `conversations.inboxPage`: `{h, offset?, limit?}` -> `{ok:[InboxItem]}`, in a fixed order
//!   (customers, then unknown identities, then groups; inside a group by the v3 group order). The
//!   TSX host reads the slices until a short one, then filters, sorts and pages them with the port
//!   of `page_inbox` (`app/stores/inboxPage.ts`). A slice that does not fit in one reply is `-102`;
//!   the host halves it and asks again.
//! * `conversations.inboxTop`: `{h, limit?}` -> `{ok:{items:[InboxItem], total:N}}`, the default
//!   first page (`sort: "recent", reverse: false`, no filter/search) in one round-trip. Computes
//!   the same 500-per-group universe `K` (so `total` is `0..=1500`), ranks `K` by the exact shown
//!   `lastMessageAt` (`COALESCE(shown_at, '') DESC, key DESC`), and builds full `InboxItem` JSON
//!   only for the winning `<= limit` rows (`0`/absent -> 50, clamped to `1..=200`).
//!
//! Each group is limited to 500 rows like v3 (`LIMIT 500`), so the list has at most 1,500 rows.
//! Field by field this is the v3 SQL; the differences are listed in `docs/v4/rul-core-db.md` §12
//! (Unicode `trim()` is the [`WS`] set, a non-text `dName` is skipped instead of failing the whole
//! list, broken UTF-8 previews are not repaired, ties inside a group are broken by id).

use super::crm::{bopt, one_json_row, opt_nat, prep_with};
use super::*;

/// Whitespace of Rust `trim()` (Unicode White_Space) for `TRIM(x, WS)`.
const WS: &str = "' ' || char(9, 10, 11, 12, 13, 133, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288)";

/// v3 `Channel::from_str(..).unwrap_or(Channel::Zalo)` of a column.
fn chan(col: &str) -> String {
    format!(
        "CASE WHEN {col} IN ('zalo', 'whatsapp', 'messenger', 'email') THEN {col} ELSE 'zalo' END"
    )
}

/// v3 `ConversationKind` of `channel_conversations.kind`.
fn conv_kind(col: &str) -> String {
    format!("CASE {col} WHEN 'group' THEN 'group' WHEN 'email_thread' THEN 'email_thread' ELSE 'direct' END")
}

/// v3 `unread_count` of one conversation `cc`: inbound, not read, ingested after the last
/// outbound message.
const LAST_OUTBOUND: &str = "(SELECT MAX(o.ingested_at) FROM messages o WHERE o.conversation_id = c.id AND o.direction = 'outbound')";

/// Slice size: `?1` absent is [`DEFAULT_SLICE`], otherwise clamped to `1..=1500`; `?2` is the
/// offset (absent is 0).
const DEFAULT_SLICE: i64 = 250;

/// `InboxReplyTarget` of a conversation `cc` joined to its account `ca`.
fn reply_target() -> String {
    format!(
        "json_object('conversationId', cc.id, 'channelAccountId', cc.channel_account_id, 'channel', {}, \
         'accountDisplayName', ca.display_name, 'conversationKind', {}, \
         'lastInboundAt', (SELECT MAX(COALESCE(m.provider_timestamp, m.ingested_at)) FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound'), \
         'lastMessageAt', cc.last_message_at)",
        chan("ca.channel"),
        conv_kind("cc.kind")
    )
}

/// The direct / e-mail conversations of a row (`who` is the participant condition on `ci`, for
/// example `ci.lead_id = s.id`), once each (v3 `SELECT DISTINCT`).
///
/// Uses `cc.id IN (...)` rather than `EXISTS (... WHERE cp.conversation_id = cc.id AND {who})` so
/// SQLite drives from `idx_channel_identities_lead` / `idx_participants_identity` into the PK of
/// `channel_conversations` instead of scanning `channel_conversations` per row of the slice
/// (RS-V4 #221 / #136 B1).
fn direct_convs(who: &str) -> String {
    format!(
        "SELECT cc.* FROM channel_conversations cc WHERE cc.kind IN ('direct', 'email_thread') AND cc.id IN \
         (SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE {who})"
    )
}

/// Columns shared by customers and unknown identities: reply targets, the first target's
/// `last_message_at`, the last message (`[text, occurredAt]` or NULL) and the channel badges.
/// The joins are the v3 ones (a conversation reached through two identities of a lead counts
/// its messages twice in the badges, like v3).
fn person_cols(who: &str) -> String {
    let convs = direct_convs(who);
    let target = reply_target();
    let ch = chan("ca.channel");
    format!(
        "(SELECT COALESCE(json_group_array(json(t)), '[]') FROM (SELECT {target} AS t FROM ({convs}) cc JOIN channel_accounts ca ON ca.id = cc.channel_account_id ORDER BY cc.last_message_at DESC, cc.id)) AS targets, \
         (SELECT cc.last_message_at FROM ({convs}) cc JOIN channel_accounts ca ON ca.id = cc.channel_account_id ORDER BY cc.last_message_at DESC, cc.id LIMIT 1) AS first_at, \
         (SELECT json_array(m.text_content, COALESCE(m.provider_timestamp, m.ingested_at)) FROM messages m \
            JOIN channel_conversations cc ON cc.id = m.conversation_id \
            JOIN conversation_participants cp ON cp.conversation_id = cc.id \
            JOIN channel_identities ci ON ci.id = cp.identity_id \
            WHERE {who} AND cc.kind IN ('direct', 'email_thread') \
            ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1) AS lm, \
         (SELECT COALESCE(json_group_array(json(b)), '[]') FROM (SELECT json_object('channel', {ch}, 'messageCount', COUNT(m.id), \
              'unreadCount', COALESCE(SUM(CASE WHEN m.direction = 'inbound' AND m.status != 'read' AND m.ingested_at > COALESCE(c.mo, '') THEN 1 ELSE 0 END), 0)) AS b \
            FROM (SELECT cc.id, cc.channel_account_id, {mo} AS mo FROM channel_conversations cc \
                    JOIN conversation_participants cp ON cp.conversation_id = cc.id \
                    JOIN channel_identities ci ON ci.id = cp.identity_id \
                    WHERE {who} AND cc.kind IN ('direct', 'email_thread')) c \
            JOIN channel_accounts ca ON ca.id = c.channel_account_id \
            LEFT JOIN messages m ON m.conversation_id = c.id \
            GROUP BY ca.channel ORDER BY ca.channel)) AS badges",
        mo = LAST_OUTBOUND.replace("c.id", "cc.id"),
    )
}

/// `lastMessagePreview`, `lastMessageAt`, `unreadCount`, `channels`, `replyTargets` of a
/// customer / unknown row `t` (columns of [`person_cols`]).
const PERSON_JSON: &str = "'lastMessagePreview', CASE WHEN t.lm IS NULL THEN NULL ELSE json_extract(t.lm, '$[0]') END, \
 'lastMessageAt', CASE WHEN t.lm IS NULL THEN t.first_at ELSE json_extract(t.lm, '$[1]') END, \
 'unreadCount', (SELECT COALESCE(SUM(json_extract(value, '$.unreadCount')), 0) FROM json_each(t.badges)), \
 'channels', json(t.badges), 'replyTargets', json(t.targets), 'participantCount', 0, 'participants', json('[]')";

/// The three 500-row group CTEs (`L`, `U`, `G`) defining the v3 `list_inbox` universe.
const GROUP_CTES: &str = "\
         L AS (SELECT ci.lead_id AS id, ROW_NUMBER() OVER (ORDER BY MAX(COALESCE(cc.last_message_at, cc.created_at)) DESC, ci.lead_id) AS rk \
               FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id \
               JOIN channel_identities ci ON ci.id = cp.identity_id \
               WHERE ci.lead_id IS NOT NULL AND cc.kind IN ('direct', 'email_thread') \
               GROUP BY ci.lead_id ORDER BY rk LIMIT 500), \
         U AS (SELECT ci.id AS id, ROW_NUMBER() OVER (ORDER BY MAX(COALESCE(cc.last_message_at, cc.created_at)) DESC, ci.id) AS rk \
               FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id \
               JOIN channel_identities ci ON ci.id = cp.identity_id \
               WHERE ci.lead_id IS NULL AND cc.kind IN ('direct', 'email_thread') \
               GROUP BY ci.id ORDER BY rk LIMIT 500), \
         G AS (SELECT g.id, g.rk, g.last_message_at FROM (SELECT id, channel_account_id, last_message_at, ROW_NUMBER() OVER (ORDER BY COALESCE(last_message_at, created_at) DESC, id) AS rk \
               FROM channel_conversations WHERE kind = 'group' ORDER BY rk LIMIT 500) g \
               WHERE EXISTS (SELECT 1 FROM channel_accounts ca WHERE ca.id = g.channel_account_id))";

/// Lightweight `lastMessageAt` expression matching [`PERSON_JSON`] for a lead (`L`) or unknown
/// identity (`U`), evaluated only on the <= 500 keys of that group. Uses `idx_messages_conv_occurred`
/// per conversation and PK seeks on `channel_conversations` (no full scans); `COALESCE` skips the
/// `first_at` fallback whenever any message exists.
fn shown_at_person(conv_ids: &str) -> String {
    format!(
        "COALESCE(\
           (SELECT MAX((SELECT COALESCE(m.provider_timestamp, m.ingested_at) FROM messages m \
                        WHERE m.conversation_id = cc.id \
                        ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1)) \
            FROM channel_conversations cc \
            WHERE cc.kind IN ('direct', 'email_thread') AND cc.id IN ({conv_ids})), \
           (SELECT MAX(cc.last_message_at) \
            FROM channel_conversations cc JOIN channel_accounts ca ON ca.id = cc.channel_account_id \
            WHERE cc.kind IN ('direct', 'email_thread') AND cc.id IN ({conv_ids})))"
    )
}

/// Shared `C`, `N`, `N2` CTEs and final `InboxItem` JSON array `SELECT`, parameterized over the
/// materialized slice `S(grp, id, o1, o2)` and its `ORDER BY` clause.
fn items_ctes_and_select(order_by: &str) -> (String, String) {
    let lead_cols = person_cols("ci.lead_id = s.id");
    let unknown_cols = person_cols("cp.identity_id = s.id");
    let target = reply_target();
    let ch = chan("ca.channel");
    let ctes = format!(
        "C AS MATERIALIZED (SELECT s.o1, s.o2, s.id, \
               (SELECT name FROM leads WHERE id = s.id) AS ln, \
               (SELECT display_name FROM channel_identities WHERE lead_id = s.id AND display_name IS NOT NULL AND TRIM(display_name, {WS}) != '' ORDER BY id LIMIT 1) AS iname, \
               (SELECT avatar_url FROM channel_identities WHERE lead_id = s.id AND avatar_url IS NOT NULL ORDER BY id LIMIT 1) AS av, \
               {lead_cols} \
             FROM S s WHERE s.grp = 0), \
         N AS MATERIALIZED (SELECT s.o1, s.o2, s.id, ci.display_name AS dn, ci.avatar_url AS av, ci.external_id AS ext, \
               EXISTS (SELECT 1 FROM conversation_participants cp3 JOIN channel_conversations cc3 ON cc3.id = cp3.conversation_id \
                       JOIN channel_accounts ca3 ON ca3.id = cc3.channel_account_id \
                       WHERE cp3.identity_id = ci.id AND ci.display_name IS NOT NULL AND TRIM(ci.display_name) = TRIM(ca3.display_name)) AS acc, \
               {unknown_cols} \
             FROM S s JOIN channel_identities ci ON ci.id = s.id WHERE s.grp = 1), \
         N2 AS MATERIALIZED (SELECT n.*, CASE WHEN n.acc OR n.dn IS NULL OR TRIM(n.dn, {WS}) = '' THEN \
               (SELECT x FROM (SELECT CASE WHEN json_valid(m.raw_payload_json) THEN json_extract(m.raw_payload_json, '$.dName') ELSE NULL END AS x, \
                       COALESCE(m.provider_timestamp, m.ingested_at) AS occ, m.id AS mid \
                  FROM conversation_participants cp \
                  JOIN messages m ON m.conversation_id = cp.conversation_id AND m.sender_identity_id = cp.identity_id \
                  WHERE cp.identity_id = n.id AND m.direction = 'inbound') \
                WHERE typeof(x) = 'text' AND NULLIF(TRIM(x), '') IS NOT NULL ORDER BY occ DESC, mid DESC LIMIT 1) END AS raw_name \
             FROM N n)"
    );
    let select = format!(
        "SELECT COALESCE(json_group_array(json(item)), '[]') FROM ( \
           SELECT t.o1, t.o2, json_object('key', 'lead:' || t.id, 'kind', 'customer', 'leadId', t.id, 'conversationId', NULL, 'identityId', NULL, \
               'title', CASE \
                  WHEN t.ln IS NOT NULL AND (t.ln = 'Hello World' OR substr(t.ln, 1, 5) = 'Lead ') AND t.iname IS NOT NULL THEN t.iname \
                  WHEN t.ln IS NOT NULL AND TRIM(t.ln, {WS}) != '' THEN t.ln \
                  WHEN t.iname IS NOT NULL THEN t.iname \
                  ELSE 'Lead ' || t.id END, \
               'avatarUrl', t.av, {PERSON_JSON}) AS item FROM C t \
           UNION ALL \
           SELECT t.o1, t.o2, json_object('key', 'identity:' || t.id, 'kind', 'unknown', 'leadId', NULL, 'conversationId', NULL, 'identityId', t.id, \
               'title', CASE \
                  WHEN t.raw_name IS NOT NULL AND TRIM(t.raw_name, {WS}) != '' THEN t.raw_name \
                  WHEN NOT t.acc AND t.dn IS NOT NULL AND TRIM(t.dn, {WS}) != '' THEN t.dn \
                  ELSE 'Unknown (' || t.ext || ')' END, \
               'avatarUrl', t.av, {PERSON_JSON}) AS item FROM N2 t \
           UNION ALL \
           SELECT s.o1, s.o2, json_object('key', 'conversation:' || cc.id, 'kind', 'group', 'leadId', NULL, 'conversationId', cc.id, 'identityId', NULL, \
               'title', CASE WHEN cc.title IS NOT NULL AND TRIM(cc.title, {WS}) != '' THEN cc.title ELSE 'Group Conversation' END, \
               'avatarUrl', cc.avatar_url, \
               'lastMessagePreview', (SELECT m.text_content FROM messages m WHERE m.conversation_id = cc.id ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1), \
               'lastMessageAt', COALESCE((SELECT COALESCE(m.provider_timestamp, m.ingested_at) FROM messages m WHERE m.conversation_id = cc.id ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1), cc.last_message_at), \
               'unreadCount', (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound' AND m.status != 'read' \
                   AND m.ingested_at > COALESCE((SELECT MAX(o.ingested_at) FROM messages o WHERE o.conversation_id = cc.id AND o.direction = 'outbound'), '')), \
               'channels', json_array(json_object('channel', {ch}, 'messageCount', (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id), \
                   'unreadCount', (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound' AND m.status != 'read' \
                   AND m.ingested_at > COALESCE((SELECT MAX(o.ingested_at) FROM messages o WHERE o.conversation_id = cc.id AND o.direction = 'outbound'), '')))), \
               'replyTargets', json_array(json({target})), \
               'participantCount', (SELECT COUNT(*) FROM conversation_participants p WHERE p.conversation_id = cc.id AND p.left_at IS NULL), \
               'participants', json((SELECT COALESCE(json_group_array(json(p)), '[]') FROM (SELECT json_object('identityId', cp.identity_id, 'externalId', ci.external_id, \
                   'displayName', ci.display_name, 'avatarUrl', ci.avatar_url, 'participantRole', cp.participant_role) AS p \
                 FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id \
                 WHERE cp.conversation_id = cc.id AND cp.left_at IS NULL \
                 ORDER BY CASE WHEN cp.participant_role IN ('admin', 'owner') THEN 0 ELSE 1 END, ci.display_name ASC, cp.identity_id LIMIT 5)))) AS item \
             FROM S s JOIN channel_conversations cc ON cc.id = s.id JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE s.grp = 2 \
           ORDER BY {order_by})"
    );
    (ctes, select)
}

/// The whole statement: the keys of the three groups (v3 order, 500 each), the slice `?1`/`?2`
/// of them, and one JSON array of the slice's `InboxItem`s.
pub(super) fn sql_inbox_page() -> String {
    let (item_ctes, item_select) = items_ctes_and_select("1, 2");
    format!(
        "WITH \
         {GROUP_CTES}, \
         K AS (SELECT 0 AS grp, id, rk FROM L UNION ALL SELECT 1, id, rk FROM U UNION ALL SELECT 2, id, rk FROM G), \
         S AS MATERIALIZED (SELECT grp, id, grp AS o1, rk AS o2 FROM K ORDER BY grp, rk LIMIT max(1, min(1500, COALESCE(?1, {DEFAULT_SLICE}))) OFFSET COALESCE(?2, 0)), \
         {item_ctes} \
         {item_select}"
    )
}

/// RS-V4 #221 (PERF-1 B2): default first page (`sort: "recent", reverse: false`, unfiltered) in one
/// statement. `?1` is `limit` (NULL or `<= 0` -> [`DEFAULT_PAGE`] = 50; `> 200` -> [`MAX_PAGE`] = 200).
///
/// Keeps the exact v3 universe `K` (top 500 of each of `L`, `U`, `G` by `COALESCE(last_message_at,
/// created_at)`), computes each key's lightweight `shown_at` (= displayed `lastMessageAt`), cuts the
/// top `limit` rows by `COALESCE(shown_at, '') DESC, key DESC` (SQLite `BINARY` = code-point order,
/// matching `app/stores/inboxPage.ts`), and builds full `InboxItem` JSON only for those winners.
pub(super) fn sql_inbox_top() -> String {
    let lead_shown = shown_at_person(
        "SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE ci.lead_id = L.id",
    );
    let unknown_shown = shown_at_person(
        "SELECT cp.conversation_id FROM conversation_participants cp WHERE cp.identity_id = U.id",
    );
    let (item_ctes, item_select) = items_ctes_and_select("1 DESC, 2 DESC");
    format!(
        "WITH \
         {GROUP_CTES}, \
         K AS MATERIALIZED (\
           SELECT 0 AS grp, L.id AS id, {lead_shown} AS shown_at, 'lead:' || L.id AS item_key FROM L \
           UNION ALL \
           SELECT 1, U.id, {unknown_shown}, 'identity:' || U.id FROM U \
           UNION ALL \
           SELECT 2, G.id, \
             COALESCE((SELECT COALESCE(m.provider_timestamp, m.ingested_at) FROM messages m WHERE m.conversation_id = G.id ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1), G.last_message_at), \
             'conversation:' || G.id FROM G), \
         S AS MATERIALIZED (\
           SELECT grp, id, COALESCE(shown_at, '') AS o1, item_key AS o2 \
           FROM K \
           ORDER BY COALESCE(shown_at, '') DESC, item_key DESC \
           LIMIT CASE WHEN ?1 IS NULL OR ?1 <= 0 THEN {DEFAULT_PAGE} ELSE min({MAX_PAGE}, ?1) END), \
         {item_ctes} \
         SELECT json_object('items', json(({item_select})), 'total', (SELECT COUNT(*) FROM K))"
    )
}

pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let page_name = "conversations.inboxPage";
    let page_fid = m.declare(
        "op_conversations_inboxPage",
        0,
        "{h,offset?,limit?} -> {ok:[InboxItem]} raw v3 list_inbox rows (customers, unknown identities, groups; 500 each), a slice of at most 1500 (default 250); -102 when the slice does not fit in one reply",
    );
    let top_name = "conversations.inboxTop";
    let top_fid = m.declare(
        "op_conversations_inboxTop",
        0,
        "{h,limit?} -> {ok:{items:[InboxItem],total:N}} default first inbox page in one call (sort recent desc, key desc; limit absent/0 -> 50, max 200); -102 when the page does not fit in one reply",
    );
    let d = *d;
    let rt = d.rt;
    let page_sql = sql_inbox_page();
    m.define(page_fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &page_sql)?;
        bopt(f, &d, stmt, 1, limit)?;
        bopt(f, &d, stmt, 2, offset)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;
    let top_sql = sql_inbox_top();
    m.define(top_fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &top_sql)?;
        bopt(f, &d, stmt, 1, limit)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;
    Ok(vec![(page_name, page_fid), (top_name, top_fid)])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The statement only uses the two parameters the op binds.
    #[test]
    fn params_are_bound() {
        let sql = sql_inbox_page();
        for n in 1..=9 {
            assert_eq!(sql.contains(&format!("?{n}")), n <= 2, "?{n}");
        }
    }

    /// `conversations.inboxTop` only uses `?1` (`limit`).
    #[test]
    fn top_params_are_bound() {
        let sql = sql_inbox_top();
        for n in 1..=9 {
            assert_eq!(sql.contains(&format!("?{n}")), n <= 1, "?{n}");
        }
    }
}
