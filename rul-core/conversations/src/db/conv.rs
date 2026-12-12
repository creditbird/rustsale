//! RS-V4 #172 (W2-rul), batch A: identity / lead links, pinned messages and the direct-chat
//! accounts on top of the `db` module.
//!
//! The SQL and the error text are the v3 ones (`conversation::repository` / `service`). The link
//! writers answer `{"ok":<conversationId>}` (`0` when the identity or lead has no direct
//! conversation): in v3 the service layer publishes the `ConversationInvalidatedEvent` for that
//! conversation, and the worker has no event bus, so the host emits it from this id. See
//! `docs/v4/rul-core-db.md`.

use super::crm::{bi, bt, not_found, opt_str, prep_with, stream_rows};
use super::*;

/// v3 `utc_now()`: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/// Latest direct / e-mail conversation of an identity (`?1`), `0` when there is none.
const CONV_OF_IDENTITY: &str = "COALESCE((SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_conversations cc ON cc.id = cp.conversation_id WHERE cp.identity_id = ?1 AND cc.kind IN ('direct', 'email_thread') ORDER BY cc.last_message_at DESC, cc.id DESC LIMIT 1), 0)";

/// Latest direct / e-mail conversation of a lead (`?1`), `0` when there is none.
const CONV_OF_LEAD: &str = "COALESCE((SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_conversations cc ON cc.id = cp.conversation_id JOIN channel_identities ci ON ci.id = cp.identity_id WHERE ci.lead_id = ?1 AND cc.kind IN ('direct', 'email_thread') ORDER BY cc.last_message_at DESC, cc.id DESC LIMIT 1), 0)";

const PIN_OBJ: &str = "json_object('id',cpm.id,'conversationId',cpm.conversation_id,'messageId',cpm.message_id,'pinnedBy',cpm.pinned_by,'pinnedAt',cpm.pinned_at,'messageText',m.text_content,'senderName',ci.display_name)";

const ACCOUNT_OBJ: &str = "json_object('id',id,'channel',channel,'displayName',display_name,'connectionStatus',connection_status)";

fn sql_link_identity_sel() -> String {
    format!(
        "SELECT {CONV_OF_IDENTITY}, EXISTS(SELECT 1 FROM channel_identities WHERE id = ?1), EXISTS(SELECT 1 FROM leads WHERE id = ?2)"
    )
}

fn sql_conv_of_identity() -> String {
    format!("SELECT {CONV_OF_IDENTITY}")
}

fn sql_conv_of_lead() -> String {
    format!("SELECT {CONV_OF_LEAD}")
}

fn sql_link_identity_upd() -> String {
    format!(
        "UPDATE channel_identities SET lead_id = ?1, link_source = 'manual', link_confidence = 1.0, verified_at = {NOW}, updated_at = {NOW} WHERE id = ?2"
    )
}

fn sql_unlink_identity_upd() -> String {
    format!(
        "UPDATE channel_identities SET lead_id = NULL, link_source = 'unlinked', link_confidence = 0.0, verified_at = NULL, updated_at = {NOW} WHERE id = ?1"
    )
}

fn sql_unlink_lead_upd() -> String {
    format!(
        "UPDATE channel_identities SET lead_id = NULL, link_source = 'unlinked', link_confidence = 0.0, verified_at = NULL, updated_at = {NOW} WHERE lead_id = ?1"
    )
}

fn sql_relink_lead_upd() -> String {
    format!(
        "UPDATE channel_identities SET lead_id = ?1, link_source = 'manual', link_confidence = 1.0, verified_at = {NOW}, updated_at = {NOW} WHERE lead_id = ?2"
    )
}

fn sql_pin_insert() -> String {
    format!(
        "INSERT OR REPLACE INTO conversation_pinned_messages (conversation_id, message_id, pinned_by, pinned_at) VALUES (?1, ?2, ?3, {NOW})"
    )
}

fn sql_pin_get() -> String {
    format!(
        "SELECT {PIN_OBJ} FROM conversation_pinned_messages cpm LEFT JOIN messages m ON cpm.message_id = m.id LEFT JOIN channel_identities ci ON m.sender_identity_id = ci.id WHERE cpm.id = ?1"
    )
}

/// A conversation holds a handful of pins; the list is capped so the reply stays bounded. Inner
/// `JOIN` on `messages` (v3): a pin whose message is gone is not listed, while `pinMessage`
/// (`sql_pin_get`, `LEFT JOIN`) still returns it with null message fields.
fn sql_pins() -> String {
    format!(
        "SELECT {PIN_OBJ} FROM conversation_pinned_messages cpm JOIN messages m ON cpm.message_id = m.id LEFT JOIN channel_identities ci ON m.sender_identity_id = ci.id WHERE cpm.conversation_id = ?1 ORDER BY cpm.pinned_at DESC, cpm.id DESC LIMIT 1000"
    )
}

fn sql_accounts() -> String {
    format!(
        "SELECT {ACCOUNT_OBJ} FROM channel_accounts WHERE channel IN ('zalo', 'whatsapp') AND enabled = 1 ORDER BY id"
    )
}

/// Ends the open transaction with a rollback.
pub(super) fn rollback(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let r = sql_s(f, &d.rt, "ROLLBACK")?;
    f.call(d.d_exec, &[db, r])?;
    Ok(())
}

/// Database failure inside the transaction: writes the error, finalizes `stmt`, rolls back and
/// ends the operation.
pub(super) fn abort(f: &mut Fb<'_>, d: &Db, db: V, stmt: Option<V>) -> R<()> {
    f.call(d.e_db, &[db])?;
    if let Some(s) = stmt {
        f.ffi_call(d.f_fin, &[s])?;
    }
    rollback(f, d, db)?;
    f.retk(0);
    Ok(())
}

/// One link write, in a single transaction: reads the conversation of the subject (and, for
/// `checks`, the `EXISTS` columns `1..`), fails with `<what> <id> not found` when a check is `0`,
/// then runs the `UPDATE`. Returns the conversation id read before the write.
#[allow(clippy::too_many_arguments)]
fn tx_conv(
    f: &mut Fb<'_>,
    d: &Db,
    db: V,
    sel: &str,
    sel_args: &[V],
    checks: &[(i64, &str, V)],
    upd: &str,
    upd_args: &[V],
) -> R<V> {
    let rt = d.rt;
    // IMMEDIATE: the write lock is taken up front, so a concurrent writer makes this wait in the
    // busy handler instead of failing the read-then-write upgrade with SQLITE_BUSY.
    let begin = sql_s(f, &rt, "BEGIN IMMEDIATE")?;
    let rc = f.call(d.d_exec, &[db, begin])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.retk(0);
        Ok(())
    })?;
    // Read.
    let s = sql_s(f, &rt, sel)?;
    let st = f.call(d.d_prep, &[db, s])?;
    let none = f.eqk(st, 0);
    f.if_(none, |f| abort(f, d, db, None))?;
    for (i, v) in (1..).zip(sel_args) {
        bi(f, d, st, i, *v)?;
    }
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let conv = f.ffi_call(d.f_cint, &[st, z])?;
    let conv_v = f.vark(0)?;
    f.set(conv_v, conv);
    for (col, what, id) in checks {
        let c = f.c(*col);
        let has = f.ffi_call(d.f_cint, &[st, c])?;
        let missing = f.eqk(has, 0);
        f.if_(missing, |f| {
            f.ffi_call(d.f_fin, &[st])?;
            rollback(f, d, db)?;
            not_found(f, &rt, what, *id)?;
            f.retk(0);
            Ok(())
        })?;
    }
    f.ffi_call(d.f_fin, &[st])?;
    // Write.
    let u = sql_s(f, &rt, upd)?;
    let us = f.call(d.d_prep, &[db, u])?;
    let none = f.eqk(us, 0);
    f.if_(none, |f| abort(f, d, db, None))?;
    for (i, v) in (1..).zip(upd_args) {
        bi(f, d, us, i, *v)?;
    }
    let rc = f.ffi_call(d.f_step, &[us])?;
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| abort(f, d, db, Some(us)))?;
    f.ffi_call(d.f_fin, &[us])?;
    let commit = sql_s(f, &rt, "COMMIT")?;
    let rc = f.call(d.d_exec, &[db, commit])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| abort(f, d, db, None))?;
    Ok(f.get(conv_v))
}

/// `{"ok":<conversation id>}`.
fn ok_id(f: &mut Fb<'_>, rt: &Rt, id: V) -> R<()> {
    lit(f, rt, "{\"ok\":")?;
    oi64(f, rt, id)?;
    lit(f, rt, "}")
}

/// Defines the batch-A operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
#[allow(clippy::too_many_lines)]
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let d = *d;
    let rt = d.rt;
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    let mut op = |m: &mut Module, name: &'static str, doc: &str| -> Fid {
        let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
        ops.push((name, fid));
        fid
    };

    // ---- identity / lead links --------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.linkIdentity",
        "{h,identityId,leadId} -> {ok:conversationId} | {err:\"identity N not found\"|\"lead N not found\"}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let ident = req_i(f, &rt, z, "identityId")?;
        let lead = req_i(f, &rt, z, "leadId")?;
        bail_on_err(f)?;
        let conv = tx_conv(
            f,
            &d,
            db,
            &sql_link_identity_sel(),
            &[ident, lead],
            &[(1, "identity", ident), (2, "lead", lead)],
            &sql_link_identity_upd(),
            &[lead, ident],
        )?;
        ok_id(f, &rt, conv)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "conversationActions.unlinkIdentity",
        "{h,identityId} -> {ok:conversationId}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let ident = req_i(f, &rt, z, "identityId")?;
        bail_on_err(f)?;
        let conv = tx_conv(
            f,
            &d,
            db,
            &sql_conv_of_identity(),
            &[ident],
            &[],
            &sql_unlink_identity_upd(),
            &[ident],
        )?;
        ok_id(f, &rt, conv)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "conversationActions.unlinkLead",
        "{h,leadId} -> {ok:conversationId}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let lead = req_i(f, &rt, z, "leadId")?;
        bail_on_err(f)?;
        let conv = tx_conv(
            f,
            &d,
            db,
            &sql_conv_of_lead(),
            &[lead],
            &[],
            &sql_unlink_lead_upd(),
            &[lead],
        )?;
        ok_id(f, &rt, conv)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "conversationActions.relinkLead",
        "{h,sourceLeadId,targetLeadId} -> {ok:conversationId}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let src = req_i(f, &rt, z, "sourceLeadId")?;
        let dst = req_i(f, &rt, z, "targetLeadId")?;
        bail_on_err(f)?;
        let conv = tx_conv(
            f,
            &d,
            db,
            &sql_conv_of_lead(),
            &[src],
            &[],
            &sql_relink_lead_upd(),
            &[dst, src],
        )?;
        ok_id(f, &rt, conv)?;
        Ok(f.c(0))
    })?;

    // ---- pinned messages --------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.pinMessage",
        "{h,conversationId,messageId,pinnedBy?} -> {ok:PinnedMessage}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let conv = req_i(f, &rt, z, "conversationId")?;
        let msg = req_i(f, &rt, z, "messageId")?;
        let by = opt_str(f, &rt, z, "pinnedBy")?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(f, &d, db, &sql_pin_insert())?;
        bi(f, &d, stmt, 1, conv)?;
        bi(f, &d, stmt, 2, msg)?;
        bt(f, &d, stmt, 3, by)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        let sel = prep_or_fail(f, &d, db, &sql_pin_get())?;
        bi(f, &d, sel, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[sel])?;
        let bad = f.nek(rc, SQLITE_ROW);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[sel])?;
            f.retk(0);
            Ok(())
        })?;
        let z0 = f.c(0);
        let s = f.call(d.c_text, &[sel, z0])?;
        f.ffi_call(d.f_fin, &[sel])?;
        ok_raw(f, &rt, s)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "conversationActions.unpinMessage",
        "{h,conversationId,messageId} -> {ok:true} (a message that is not pinned is not an error)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let conv = req_i(f, &rt, z, "conversationId")?;
        let msg = req_i(f, &rt, z, "messageId")?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(
            f,
            &d,
            db,
            "DELETE FROM conversation_pinned_messages WHERE conversation_id = ?1 AND message_id = ?2",
        )?;
        bi(f, &d, stmt, 1, conv)?;
        bi(f, &d, stmt, 2, msg)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "conversationActions.pinnedMessages",
        "{h,conversationId} -> {ok:[PinnedMessage]} newest first (at most 1000; pins whose message is gone are left out)",
    );
    let e_q = d.e_db;
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let conv = req_i(f, &rt, z, "conversationId")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, e_q, db, &sql_pins())?;
        bi(f, &d, stmt, 1, conv)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    // ---- direct chat accounts ---------------------------------------------------------------
    let o = op(
        m,
        "conversations.directChatAccounts",
        "{h} -> {ok:[DirectChatAccount]} enabled Zalo / WhatsApp accounts, by id",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let stmt = prep_with(f, &d, e_q, db, &sql_accounts())?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    Ok(ops)
}
