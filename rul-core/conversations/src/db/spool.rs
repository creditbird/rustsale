//! RS-V4 #261: the two `db` ops behind the host's spool sweeper — `spool.pending` and `spool.done`.
//!
//! `conversationActions.deleteConversation` queues every spool file behind the deleted conversations
//! in `pending_spool_cleanups` (as v3 does) but answers only the first 200 paths, and a delete replayed
//! after `WORKER_EXITED` answers none. The worker has no file access, so the TSX host drains the queue:
//! `spool.pending` reads a batch of queued paths (oldest first; a path an attachment still names is
//! answered apart, in `shared`, and is never unlinked), the host unlinks the files, then
//! `spool.done` removes the rows of the paths it handled. A file that is already gone counts as
//! handled; a row the host could not handle stays for the next sweep. v3 drains the same table in
//! `conversation::repository` (`drain_pending_spool_cleanups`). See `docs/v4/rul-core-db.md` §10.

use super::crm::{done_or_fail, opt_nat, prep_with};
use super::*;
use crate::rt::{for_each, key, kind, str_of};

/// Paths per `spool.pending` reply and per `spool.done` request (the delete reply cap too).
pub const SPOOL_BATCH: i64 = 200;

/// The oldest queued paths (`?1` = limit, `-1` when absent) and the queue size.
///
/// A queued path that an attachment still names (a file shared by two messages, or one staged for a
/// send) goes in `shared`, not `paths`: the host must not unlink it, only drop its row (v3 skips it the
/// same way). The check compares trimmed paths as stored; v3 compares canonical paths, which a worker
/// without file access cannot compute. Both lists keep queue order.
fn sql_pending() -> String {
    format!(
        "WITH b AS MATERIALIZED (SELECT id, local_path AS p, (trim(local_path) IN (\
SELECT trim(local_path) FROM message_attachments WHERE local_path IS NOT NULL \
UNION SELECT trim(local_path) FROM conversation_staged_attachments \
UNION SELECT trim(thumbnail_path) FROM conversation_staged_attachments WHERE thumbnail_path IS NOT NULL\
)) AS shared FROM pending_spool_cleanups ORDER BY id \
LIMIT CASE WHEN ?1 < 0 THEN {SPOOL_BATCH} ELSE max(1, min(?1, {SPOOL_BATCH})) END) \
SELECT json_object(\
'paths', json((SELECT json_group_array(p) FROM (SELECT p FROM b WHERE NOT shared ORDER BY id))), \
'shared', json((SELECT json_group_array(p) FROM (SELECT p FROM b WHERE shared ORDER BY id))), \
'total', (SELECT count(*) FROM pending_spool_cleanups))"
    )
}

const SQL_DONE: &str = "DELETE FROM pending_spool_cleanups WHERE local_path = ?1";

/// Defines `spool.pending` and `spool.done`; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let d = *d;
    let rt = d.rt;
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();

    let o = m.declare(
        "op_spool_pending",
        0,
        "{h,limit?(200, clamped 1..=200)} -> {ok:{paths:[unlink],shared:[keep file],total}} (queue order)",
    );
    ops.push(("spool.pending", o));
    let pending = sql_pending();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &pending)?;
        let i = f.c(1);
        f.ffi_call(d.f_bint, &[stmt, i, limit])?;
        super::crm::one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;

    let o = m.declare(
        "op_spool_done",
        0,
        "{h,paths:[string] (at most 200)} -> {ok:{removed}}; one auto-commit delete per path (replay-safe)",
    );
    ops.push(("spool.done", o));
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        // `paths` is a required array of at most `SPOOL_BATCH` strings; anything else is `-100`.
        let arr = key(f, &rt, z, "paths")?;
        let has = f.gek(arr, 0);
        require(f, &rt, has)?;
        bail_on_err(f)?;
        let k = kind(f, &rt, arr)?;
        let is_arr = f.eqk(k, 6);
        require(f, &rt, is_arr)?;
        bail_on_err(f)?;
        let n = f.call(rt.j.size, &[arr])?;
        let many = f.gtk(n, SPOOL_BATCH);
        require_not(f, &rt, many)?;
        for_each(f, &rt, arr, |f, _i, e| {
            let s = str_of(f, &rt, e)?;
            let bad = f.ltk(s, 0);
            require_not(f, &rt, bad)
        })?;
        bail_on_err(f)?;
        // Each delete is its own auto-commit: deleting a row twice is a no-op, so a call that fails
        // half-way (or is replayed after `WORKER_EXITED`) is simply sent again.
        let stmt = prep_with(f, &d, d.e_db, db, SQL_DONE)?;
        let removed = f.vark(0)?;
        for_each(f, &rt, arr, |f, _i, e| {
            let s = str_of(f, &rt, e)?;
            let i = f.c(1);
            f.call(d.b_text, &[stmt, i, s])?;
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            done_or_fail(f, &d, d.e_db, db, stmt, rc)?;
            let c = f.ffi_call(d.f_changes, &[db])?;
            let r = f.get(removed);
            let r = f.add(r, c);
            f.set(removed, r);
            f.ffi_call(d.f_reset, &[stmt])?;
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":{\"removed\":")?;
        let r = f.get(removed);
        oi64(f, &rt, r)?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    Ok(ops)
}
