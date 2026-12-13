//! RS-V4 #174 (W3-rul), second slice: the state side of the group and account operations —
//! `conversationNetwork.groupMembers`, `conversationNetwork.whatsappAccounts` and `zalo.accounts`.
//!
//! Each operation is one SQL statement that answers the whole v3 result as JSON text, with the
//! v3 key names (`GroupMemberDetail` and `ConnectedWhatsAppAccount` are snake_case,
//! `ManagedZaloAccount` is camelCase). Nothing here talks to a network: the runtime status of an
//! account is the `connection_status` column the channel supervisors keep up to date.
//!
//! * `groupMembers`: v3 `fetch_group_members_impl` over `collect_group_member_local_evidence`
//!   (the UIDs seen in a conversation as participants, senders, mentions, reactions and quote
//!   owners, resolved to one identity per UID).
//! * `whatsappAccounts`: v3 `WhatsAppSupervisor::get_connected_accounts`.
//! * `zalo.accounts`: v3 `get_managed_zalo_accounts_internal`.
//!
//! The differences from v3 are listed in `docs/v4/rul-core-db.md` §14.

use super::crm::{bi, one_json_row, prep_with};
use super::*;

/// Whitespace of Rust `trim()` (Unicode White_Space) for `TRIM(x, WS)`.
const WS: &str = "' ' || char(9, 10, 11, 12, 13, 133, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288)";

/// `conversationNetwork.groupMembers`: `?1` is the conversation id.
///
/// `ids` is v3 `collect_group_member_local_evidence` (`normalized_group_member_uid`: trimmed, not
/// empty, not `0` / `-1` / `null` / `undefined` in any ASCII case); `ranked` and `mem` are the v3
/// statement, except that the role of a member is computed once per external id (`rl`, window
/// function) instead of by a correlated subquery per member (QA C2 on #274: 5.4 s -> 0.2 s on 3k).
/// v3 does not order the categories of a lead nor the members that tie on role and
/// name: here they are ordered by category id and by external id.
fn sql_group_members() -> String {
    format!(
        "WITH \
         ch AS (SELECT COALESCE((SELECT ca.channel FROM channel_conversations cc \
                 JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE cc.id = ?1), 'zalo') AS c), \
         ch2 AS (SELECT c, CASE c WHEN 'whatsapp' THEN 'WhatsApp Member' WHEN 'zalo' THEN 'Zalo Member' ELSE 'Member' END AS dn FROM ch), \
         raw(ext) AS ( \
           SELECT ci.external_id FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id \
             WHERE cp.conversation_id = ?1 AND cp.left_at IS NULL \
           UNION ALL SELECT ci.external_id FROM messages m JOIN channel_identities ci ON ci.id = m.sender_identity_id \
             WHERE m.conversation_id = ?1 AND m.sender_identity_id IS NOT NULL \
           UNION ALL SELECT COALESCE(ci.external_id, mm.external_id) FROM message_mentions mm \
             JOIN messages m ON m.id = mm.message_id LEFT JOIN channel_identities ci ON ci.id = mm.identity_id \
             WHERE m.conversation_id = ?1 \
           UNION ALL SELECT mr.actor_external_id FROM message_reactions mr JOIN messages m ON m.id = mr.message_id \
             WHERE m.conversation_id = ?1 AND mr.removed_at IS NULL \
           UNION ALL SELECT ci.external_id FROM messages m JOIN channel_identities ci ON ci.id = m.reply_sender_identity_id \
             WHERE m.conversation_id = ?1 AND m.reply_sender_identity_id IS NOT NULL), \
         ids AS (SELECT DISTINCT TRIM(ext, {WS}) AS e FROM raw \
                 WHERE ext IS NOT NULL AND TRIM(ext, {WS}) <> '' AND lower(TRIM(ext, {WS})) NOT IN ('0', '-1', 'null', 'undefined')), \
         ranked AS (SELECT ci.id, ci.external_id, ci.display_name, ci.avatar_url, ci.lead_id, \
                 ROW_NUMBER() OVER (PARTITION BY ci.external_id ORDER BY \
                   CASE ci.identity_namespace WHEN 'zalo_uid' THEN 0 WHEN 'phone' THEN 0 WHEN 'user' THEN 1 ELSE 2 END, \
                   CASE WHEN ci.display_name IS NOT NULL AND TRIM(ci.display_name) <> '' THEN 0 ELSE 1 END, ci.id) AS rk \
               FROM channel_identities ci \
               WHERE ci.channel = (SELECT c FROM ch2) AND ci.external_id IN (SELECT e FROM ids)), \
         rl AS MATERIALIZED (SELECT ri.external_id AS ext, cp.participant_role AS role, \
                 ROW_NUMBER() OVER (PARTITION BY ri.external_id ORDER BY \
                   CASE WHEN cp.left_at IS NULL THEN 0 ELSE 1 END, \
                   CASE cp.participant_role WHEN 'admin' THEN 0 WHEN 'deputy' THEN 1 ELSE 2 END) AS rn \
               FROM conversation_participants cp JOIN channel_identities ri ON ri.id = cp.identity_id \
               WHERE cp.conversation_id = ?1), \
         mem AS MATERIALIZED (SELECT r.id AS id, r.external_id AS ext, COALESCE(NULLIF(TRIM(r.display_name), ''), (SELECT dn FROM ch2)) AS name, \
                 r.avatar_url AS avatar, COALESCE(rl.role, 'member') AS role, \
                 l.id AS lid, l.name AS lname \
               FROM ranked r LEFT JOIN rl ON rl.ext = r.external_id AND rl.rn = 1 \
               LEFT JOIN leads l ON l.id = r.lead_id WHERE r.rk = 1) \
         SELECT COALESCE(json_group_array(json(j)), '[]') FROM ( \
           SELECT json_object('identity_id', mem.id, 'external_id', mem.ext, 'display_name', mem.name, 'avatar_url', mem.avatar, \
               'participant_role', mem.role, 'lead_id', mem.lid, 'lead_name', mem.lname, \
               'categories', json((SELECT COALESCE(json_group_array(json(cj)), '[]') FROM ( \
                   SELECT json_object('id', c.id, 'name', c.name) AS cj FROM lead_categories lc \
                   JOIN categories c ON c.id = lc.category_id WHERE lc.lead_id = mem.lid ORDER BY c.id)))) AS j \
           FROM mem ORDER BY CASE mem.role WHEN 'admin' THEN 1 WHEN 'deputy' THEN 2 ELSE 3 END, mem.name ASC, mem.ext)"
    )
}

/// `conversationNetwork.whatsappAccounts`: no parameters.
const SQL_WHATSAPP_ACCOUNTS: &str = "SELECT COALESCE(json_group_array(json(j)), '[]') FROM ( \
    SELECT json_object('id', ca.id, 'provider_account_key', ca.provider_account_key, \
        'display_name', ca.display_name, 'phone_number', ws.phone_number) AS j \
    FROM channel_accounts ca LEFT JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id \
    WHERE ca.channel = 'whatsapp' AND ca.enabled = 1 \
      AND (ca.connection_status = 'connected' OR ca.connection_status = 'synced') \
    ORDER BY ca.id ASC)";

/// `zalo.accounts`: no parameters. The v3 statement, one JSON object per row.
const SQL_ZALO_ACCOUNTS: &str = "SELECT COALESCE(json_group_array(json(j)), '[]') FROM ( \
    SELECT json_object( \
        'accountKey', COALESCE(NULLIF(TRIM(zs.zalo_uid), ''), ca.provider_account_key, zs.imei), \
        'displayName', COALESCE(zs.display_name, ca.display_name), \
        'avatar', COALESCE(zs.avatar, ca.avatar_url), \
        'authStatus', COALESCE(zs.auth_status, 'unknown'), \
        'authCheckedAt', zs.auth_checked_at, \
        'authError', zs.auth_error, \
        'runtimeStatus', COALESCE(ca.connection_status, 'disconnected'), \
        'lastConnectedAt', ca.last_connected_at, \
        'lastError', ca.last_error) AS j \
    FROM zalo_sessions zs \
    INNER JOIN ( \
        SELECT COALESCE(NULLIF(TRIM(zalo_uid), ''), imei) AS account_id, MAX(rowid) AS max_rowid \
        FROM zalo_sessions GROUP BY COALESCE(NULLIF(TRIM(zalo_uid), ''), imei) \
    ) latest ON zs.rowid = latest.max_rowid \
    LEFT JOIN channel_accounts ca ON ca.id = ( \
        SELECT ca_sub.id FROM channel_accounts ca_sub \
        WHERE ca_sub.channel = 'zalo' AND ( \
            (zs.channel_account_id IS NOT NULL AND ca_sub.id = zs.channel_account_id) \
            OR (NULLIF(TRIM(zs.zalo_uid), '') IS NOT NULL AND (ca_sub.provider_account_key = zs.zalo_uid OR ca_sub.self_external_id = zs.zalo_uid)) \
            OR (ca_sub.provider_account_key = zs.imei AND NOT EXISTS ( \
                SELECT 1 FROM channel_accounts ca_better \
                WHERE ca_better.channel = 'zalo' \
                  AND NULLIF(TRIM(zs.zalo_uid), '') IS NOT NULL \
                  AND (ca_better.provider_account_key = zs.zalo_uid OR ca_better.self_external_id = zs.zalo_uid)))) \
        ORDER BY ca_sub.rowid DESC LIMIT 1) \
    ORDER BY lower(COALESCE(zs.display_name, ca.display_name, zs.imei)), zs.imei)";

/// Body of an operation without parameters: `{h}` -> `{ok:[...]}`.
fn define_list(m: &mut Module, d: &Db, fid: Fid, sql: &'static str) -> R<()> {
    let d = *d;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, sql)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })
}

pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();

    let name = "conversationNetwork.groupMembers";
    let fid = m.declare(
        "op_conversationNetwork_groupMembers",
        0,
        "{h,conversationId} -> {ok:[GroupMemberDetail]} (snake_case keys; every UID seen in the conversation, one identity per UID, admins first) (RS-V4 #174)",
    );
    let sql = sql_group_members();
    let dd = *d;
    let rt = dd.rt;
    m.define(fid, |f| {
        let db = get_db(f, &dd)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "conversationId")?;
        bail_on_err(f)?;
        let neg = f.ltk(id, 0);
        require_not(f, &rt, neg)?;
        let stmt = prep_with(f, &dd, dd.e_db, db, &sql)?;
        bi(f, &dd, stmt, 1, id)?;
        one_json_row(f, &dd, db, stmt)?;
        Ok(f.c(0))
    })?;
    ops.push((name, fid));

    let name = "conversationNetwork.whatsappAccounts";
    let fid = m.declare(
        "op_conversationNetwork_whatsappAccounts",
        0,
        "{h} -> {ok:[{id,provider_account_key,display_name,phone_number}]} enabled WhatsApp accounts that are connected or synced (RS-V4 #174)",
    );
    define_list(m, d, fid, SQL_WHATSAPP_ACCOUNTS)?;
    ops.push((name, fid));

    let name = "zalo.accounts";
    let fid = m.declare(
        "op_zalo_accounts",
        0,
        "{h} -> {ok:[ManagedZaloAccount]} (camelCase keys) one row per Zalo account with its auth status and the channel account's runtime status (RS-V4 #174)",
    );
    define_list(m, d, fid, SQL_ZALO_ACCOUNTS)?;
    ops.push((name, fid));

    Ok(ops)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `groupMembers` binds only `?1`; the other two statements bind nothing.
    #[test]
    fn params_are_bound() {
        let sql = sql_group_members();
        for n in 1..=9 {
            assert_eq!(sql.contains(&format!("?{n}")), n == 1, "?{n}");
        }
        for sql in [SQL_WHATSAPP_ACCOUNTS, SQL_ZALO_ACCOUNTS] {
            assert!(!sql.contains('?'));
        }
    }
}
