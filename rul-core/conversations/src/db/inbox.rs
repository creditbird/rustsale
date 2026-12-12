//! RS-V4 #172 (W2-rul), PR 2: `conversations.markRead` and `conversationActions.deleteConversation`
//! on top of the `db` module.
//!
//! The SQL is the v3 one (`conversation::repository`: `mark_conversation_read_with_ids`,
//! `delete_conversation_tx`, `delete_single_conv_tx`, `collect_conversation_files`). Both writers
//! run in one transaction and are replay-safe (a second call finds nothing left to change), so a
//! call rejected with `WORKER_EXITED` can simply be sent again (P2-6, `docs/v4/rul-core-db.md`).
//!
//! The worker has no event bus and no file access, so both answer with what the TSX host needs:
//! the ids of the conversations whose state changed (for `ConversationInvalidatedEvent`) and, for
//! a delete, the spool files that were behind the conversation (for the host to unlink).

use super::conv::{abort, rollback};
use super::crm::{bi, opt_nat};
use super::*;

/// v3 `utc_now()`: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/// Scratch tables of the connection: the conversations an operation touches and the spool files
/// behind them. Emptied at the start and at the end of every call.
const TEMP_DDL: &str = "CREATE TEMP TABLE IF NOT EXISTS _rs_ids (id INTEGER PRIMARY KEY); CREATE TEMP TABLE IF NOT EXISTS _rs_paths (p TEXT PRIMARY KEY); DELETE FROM _rs_ids; DELETE FROM _rs_paths";
const TEMP_CLEAR: &str = "DELETE FROM _rs_ids; DELETE FROM _rs_paths";

/// The conversation set of a delete / mark-read as a `messages.conversation_id` condition (`?1`).
const COND_LEAD: &str = "conversation_id IN (SELECT cc.id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id WHERE ci.lead_id = ?1)";
const COND_IDENTITY: &str = "conversation_id IN (SELECT cc.id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id WHERE cp.identity_id = ?1)";
const COND_CONVERSATION: &str = "conversation_id = ?1";

/// At most this many ids / paths go into one reply (the rest stays in the database).
const MAX_IDS: u32 = 1000;
const MAX_PATHS: u32 = 200;

fn sql_collect_unread(cond: &str) -> String {
    format!(
        "INSERT OR IGNORE INTO _rs_ids (id) SELECT DISTINCT conversation_id FROM messages WHERE direction = 'inbound' AND status != 'read' AND {cond}"
    )
}

fn sql_mark_read(cond: &str) -> String {
    format!("UPDATE messages SET status = 'read' WHERE direction = 'inbound' AND status != 'read' AND {cond}")
}

fn sql_ids_json() -> String {
    format!("SELECT json_group_array(id) FROM (SELECT id FROM _rs_ids ORDER BY id LIMIT {MAX_IDS})")
}

/// v3 `delete_conversation_tx`, priority 1: the conversation itself (any kind).
const FILL_CONVERSATION: &str =
    "INSERT OR IGNORE INTO _rs_ids (id) SELECT id FROM channel_conversations WHERE id = ?1";
/// Priority 2: the direct / e-mail conversations of an identity.
const FILL_IDENTITY: &str = "INSERT OR IGNORE INTO _rs_ids (id) SELECT DISTINCT cc.id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id WHERE cp.identity_id = ?1 AND cc.kind IN ('direct', 'email_thread')";
/// Priority 3: the direct / e-mail conversations of a lead.
const FILL_LEAD: &str = "INSERT OR IGNORE INTO _rs_ids (id) SELECT DISTINCT cc.id FROM channel_conversations cc JOIN conversation_participants cp ON cp.conversation_id = cc.id JOIN channel_identities ci ON ci.id = cp.identity_id WHERE ci.lead_id = ?1 AND cc.kind IN ('direct', 'email_thread')";

/// An unlinked identity that no longer belongs to any conversation goes with its chats.
const DROP_ORPHAN_IDENTITY: &str = "DELETE FROM channel_identities WHERE id = ?1 AND lead_id IS NULL AND NOT EXISTS (SELECT 1 FROM conversation_participants WHERE identity_id = ?1)";

/// Spool files, tombstones, then the rows, for every conversation in `_rs_ids`.
fn sql_delete_script() -> String {
    format!(
        "INSERT OR IGNORE INTO _rs_paths (p) SELECT p FROM (\
            SELECT ma.local_path AS p FROM message_attachments ma JOIN messages m ON m.id = ma.message_id WHERE m.conversation_id IN (SELECT id FROM _rs_ids) \
            UNION SELECT local_path FROM conversation_staged_attachments WHERE conversation_id IN (SELECT id FROM _rs_ids) \
            UNION SELECT thumbnail_path FROM conversation_staged_attachments WHERE conversation_id IN (SELECT id FROM _rs_ids)\
         ) WHERE p IS NOT NULL AND TRIM(p) != '';\
         INSERT OR IGNORE INTO pending_spool_cleanups (local_path, created_at) SELECT p, {NOW} FROM _rs_paths;\
         INSERT INTO deleted_conversations (channel_account_id, external_thread_id, kind, deleted_at) \
            SELECT channel_account_id, external_thread_id, kind, {NOW} FROM channel_conversations WHERE id IN (SELECT id FROM _rs_ids) \
            ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET deleted_at = excluded.deleted_at;\
         DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE conversation_id IN (SELECT id FROM _rs_ids));\
         DELETE FROM messages WHERE conversation_id IN (SELECT id FROM _rs_ids);\
         DELETE FROM conversation_participants WHERE conversation_id IN (SELECT id FROM _rs_ids);\
         DELETE FROM conversation_staged_attachments WHERE conversation_id IN (SELECT id FROM _rs_ids);\
         DELETE FROM channel_conversations WHERE id IN (SELECT id FROM _rs_ids)"
    )
}

/// What a delete hands back: the conversations that went, the spool files behind them (first
/// `MAX_PATHS`) and how many files there were in all.
fn sql_delete_reply() -> String {
    format!(
        "SELECT json_object('conversationIds', json((SELECT json_group_array(id) FROM (SELECT id FROM _rs_ids ORDER BY id LIMIT {MAX_IDS}))), 'paths', json((SELECT json_group_array(p) FROM (SELECT p FROM _rs_paths ORDER BY p LIMIT {MAX_PATHS}))), 'pathsTotal', (SELECT COUNT(*) FROM _rs_paths))"
    )
}

/// Runs `sql` (possibly several statements, no parameters) in the open transaction; a failure
/// rolls back and ends the operation.
fn exec_in_tx(f: &mut Fb<'_>, d: &Db, db: V, sql: &str) -> R<()> {
    let s = sql_s(f, &d.rt, sql)?;
    let rc = f.call(d.d_exec, &[db, s])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| abort(f, d, db, None))
}

/// `BEGIN IMMEDIATE`; a failure ends the operation. Both ops read before they write, so the write
/// lock is taken up front: a second writer makes `BEGIN` wait in the busy handler instead of the
/// read-to-write upgrade failing with `SQLITE_BUSY_SNAPSHOT` (no busy wait on an upgrade).
fn begin(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let s = sql_s(f, &d.rt, "BEGIN IMMEDIATE")?;
    let rc = f.call(d.d_exec, &[db, s])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.retk(0);
        Ok(())
    })
}

/// A step function returned `0` (it has written the error and rolled back): ends the operation.
fn step_failed(f: &mut Fb<'_>, r: V) -> R<()> {
    let bad = f.eqk(r, 0);
    f.if_(bad, |f| {
        f.retk(0);
        Ok(())
    })
}

/// One parameterised statement of a transaction as an IR function `(db, id) -> changes + 1`, or
/// `0` after it has written the error and rolled back.
fn step_fn(m: &mut Module, d: &Db, name: &str, sql: &str) -> R<Fid> {
    let fid = m.declare(
        name,
        2,
        "(db, id) -> changes + 1 | 0 (error written, rolled back)",
    );
    let d = *d;
    m.define(fid, |f| {
        let db = arg(f, 0);
        let id = arg(f, 1);
        let s = sql_s(f, &d.rt, sql)?;
        let st = f.call(d.d_prep, &[db, s])?;
        let none = f.eqk(st, 0);
        f.if_(none, |f| abort(f, &d, db, None))?;
        bi(f, &d, st, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[st])?;
        let bad = f.nek(rc, SQLITE_DONE);
        f.if_(bad, |f| abort(f, &d, db, Some(st)))?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[st])?;
        Ok(f.addk(n, 1))
    })?;
    Ok(fid)
}

/// The single text column of the first row of `sql` (no parameters), read inside the open
/// transaction; a failure rolls back and ends the operation, so nothing is committed without
/// its reply.
fn read_text_in_tx(f: &mut Fb<'_>, d: &Db, db: V, sql: &str) -> R<V> {
    let s = sql_s(f, &d.rt, sql)?;
    let st = f.call(d.d_prep, &[db, s])?;
    let none = f.eqk(st, 0);
    f.if_(none, |f| abort(f, d, db, None))?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let s = f.call(d.c_text, &[st, z])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(s)
}

/// `COMMIT`; a failure rolls back and ends the operation.
fn commit(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let s = sql_s(f, &d.rt, "COMMIT")?;
    let rc = f.call(d.d_exec, &[db, s])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        rollback(f, d, db)?;
        f.retk(0);
        Ok(())
    })
}

/// Reads the optional `leadId` / `identityId` / `conversationId` members: returns the number
/// present, which one it was (`1`, `2`, `3`) and its value.
fn target(f: &mut Fb<'_>, d: &Db, names: [&str; 3]) -> R<(V, V, V)> {
    let rt = d.rt;
    let z = f.c(0);
    let count = f.vark(0)?;
    let kind = f.vark(0)?;
    let id = f.vark(0)?;
    for (k, name) in (1..).zip(names) {
        let v = opt_nat(f, &rt, z, name)?;
        let has = f.gek(v, 0);
        f.if_(has, |f| {
            let c = f.get(count);
            let n = f.addk(c, 1);
            f.set(count, n);
            f.setk(kind, k);
            f.set(id, v);
            Ok(())
        })?;
    }
    bail_on_err(f)?;
    Ok((f.get(count), f.get(kind), f.get(id)))
}

/// Defines `conversations.markRead` and `conversationActions.deleteConversation`; returns them
/// for the entry dispatch.
///
/// # Errors
/// Builder errors.
#[allow(clippy::too_many_lines)]
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let d = *d;
    let rt = d.rt;
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();

    // ---- conversations.markRead ------------------------------------------------------------
    let collect = [
        step_fn(m, &d, "mr_collect_lead", &sql_collect_unread(COND_LEAD))?,
        step_fn(
            m,
            &d,
            "mr_collect_identity",
            &sql_collect_unread(COND_IDENTITY),
        )?,
        step_fn(
            m,
            &d,
            "mr_collect_conversation",
            &sql_collect_unread(COND_CONVERSATION),
        )?,
    ];
    let update = [
        step_fn(m, &d, "mr_update_lead", &sql_mark_read(COND_LEAD))?,
        step_fn(m, &d, "mr_update_identity", &sql_mark_read(COND_IDENTITY))?,
        step_fn(
            m,
            &d,
            "mr_update_conversation",
            &sql_mark_read(COND_CONVERSATION),
        )?,
    ];
    let o = m.declare(
        "op_conversations_markRead",
        0,
        "{h,leadId|identityId|conversationId} -> {ok:{changed,conversationIds}} (nothing given: 0 changed)",
    );
    ops.push(("conversations.markRead", o));
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let (count, kind, id) = target(f, &d, ["leadId", "identityId", "conversationId"])?;
        let many = f.gtk(count, 1);
        require_not(f, &rt, many)?;
        let none = f.eqk(kind, 0);
        f.if_(none, |f| {
            lit(f, &rt, "{\"ok\":{\"changed\":0,\"conversationIds\":[]}}")?;
            f.retk(0);
            Ok(())
        })?;
        begin(f, &d, db)?;
        exec_in_tx(f, &d, db, TEMP_DDL)?;
        let changed = f.vark(0)?;
        for (k, (c, u)) in (1..).zip(collect.into_iter().zip(update)) {
            let is_k = f.eqk(kind, k);
            f.if_(is_k, |f| {
                let r = f.call(c, &[db, id])?;
                step_failed(f, r)?;
                let r = f.call(u, &[db, id])?;
                step_failed(f, r)?;
                let n = f.addk(r, -1);
                f.set(changed, n);
                Ok(())
            })?;
        }
        // Reply first, then commit: a failed read rolls back instead of losing a committed change.
        let ids = read_text_in_tx(f, &d, db, &sql_ids_json())?;
        exec_in_tx(f, &d, db, TEMP_CLEAR)?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":{\"changed\":")?;
        let n = f.get(changed);
        oi64(f, &rt, n)?;
        lit(f, &rt, ",\"conversationIds\":")?;
        f.call(rt.os, &[ids])?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    // ---- conversationActions.deleteConversation --------------------------------------------
    let fill = [
        step_fn(m, &d, "dc_fill_lead", FILL_LEAD)?,
        step_fn(m, &d, "dc_fill_identity", FILL_IDENTITY)?,
        step_fn(m, &d, "dc_fill_conversation", FILL_CONVERSATION)?,
    ];
    let orphan = step_fn(m, &d, "dc_drop_orphan_identity", DROP_ORPHAN_IDENTITY)?;
    let o = m.declare(
        "op_conversationActions_deleteConversation",
        0,
        "{h,conversationId|identityId|leadId (exactly one)} -> {ok:{conversationIds,paths,pathsTotal}}",
    );
    ops.push(("conversationActions.deleteConversation", o));
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let (count, kind, id) = target(f, &d, ["leadId", "identityId", "conversationId"])?;
        // v3 `DeleteConversationRequest::validate`: exactly one target, and it is positive.
        let not_one = f.nek(count, 1);
        let zero_id = f.lek(id, 0);
        let bad = f.mor(not_one, zero_id);
        f.if_(bad, |f| {
            lit(
                f,
                &rt,
                "{\"err\":\"Database query error: Wrong number of parameters passed to query. Got ",
            )?;
            // One target with a non-positive id reports `Got 0`.
            let shown = f.vark(0)?;
            f.if_(not_one, |f| {
                f.set(shown, count);
                Ok(())
            })?;
            let n = f.get(shown);
            oi64(f, &rt, n)?;
            lit(f, &rt, ", needed 1\"}")?;
            f.retk(0);
            Ok(())
        })?;
        begin(f, &d, db)?;
        exec_in_tx(f, &d, db, TEMP_DDL)?;
        for (k, step) in (1..).zip(fill) {
            let is_k = f.eqk(kind, k);
            f.if_(is_k, |f| {
                let r = f.call(step, &[db, id])?;
                step_failed(f, r)
            })?;
        }
        exec_in_tx(f, &d, db, &sql_delete_script())?;
        let is_identity = f.eqk(kind, 2);
        f.if_(is_identity, |f| {
            let r = f.call(orphan, &[db, id])?;
            step_failed(f, r)
        })?;
        let reply = read_text_in_tx(f, &d, db, &sql_delete_reply())?;
        exec_in_tx(f, &d, db, TEMP_CLEAR)?;
        commit(f, &d, db)?;
        ok_raw(f, &rt, reply)?;
        Ok(f.c(0))
    })?;

    Ok(ops)
}
