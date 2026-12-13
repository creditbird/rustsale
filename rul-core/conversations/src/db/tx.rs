//! Transaction helpers shared by the write operations that run in one `BEGIN IMMEDIATE`
//! transaction (RS-V4 #176): argument binding, `begin` / `commit` / `rollback`, single-row
//! `SELECT`s and writes inside the transaction, and the early answers (`reject`, `miss_if_zero`).
//!
//! Every helper ends the operation (`retk(0)`) after writing the database error when a statement
//! fails, so a failed write never leaves the transaction open.

use super::crm::{bi, bopt, bt, bt_opt, not_found, opt_str};
use super::*;
use crate::rt::mval;

/// A bound statement argument.
#[derive(Clone, Copy)]
pub(super) enum Arg {
    /// Integer.
    Int(V),
    /// Integer, or NULL when the value is `< 0` (absent member).
    IntOpt(V),
    /// Text.
    Text(V),
    /// Text, or NULL when the string is `< 0` (absent member).
    TextOpt(V),
}

/// Binds `args` to `?1..?n`.
pub(super) fn bind_all(f: &mut Fb<'_>, d: &Db, stmt: V, args: &[Arg]) -> R<()> {
    for (i, a) in (1..).zip(args) {
        match *a {
            Arg::Int(v) => bi(f, d, stmt, i, v)?,
            Arg::IntOpt(v) => bopt(f, d, stmt, i, v)?,
            Arg::Text(s) => bt(f, d, stmt, i, s)?,
            Arg::TextOpt(s) => bt_opt(f, d, stmt, i, s)?,
        }
    }
    Ok(())
}

/// Ends the open transaction with a rollback (`ROLLBACK TO rs_op` inside a keyed write, #168).
pub(super) fn rollback(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    f.call(d.tx_rollback, &[db])?;
    Ok(())
}

/// Database failure inside the transaction: writes the error, finalizes `stmt`, rolls back and
/// ends the operation.
fn abort(f: &mut Fb<'_>, d: &Db, db: V, stmt: Option<V>) -> R<()> {
    f.call(d.e_db, &[db])?;
    if let Some(s) = stmt {
        f.ffi_call(d.f_fin, &[s])?;
    }
    rollback(f, d, db)?;
    f.retk(0);
    Ok(())
}

/// `BEGIN IMMEDIATE` (the savepoint `rs_op` inside a keyed write, #168).
pub(super) fn begin(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let imm = f.c(1);
    let rc = f.call(d.tx_begin, &[db, imm])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.retk(0);
        Ok(())
    })
}

/// `COMMIT` (`RELEASE rs_op` inside a keyed write, #168); a failure rolls back and ends the
/// operation.
pub(super) fn commit(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let rc = f.call(d.tx_commit, &[db])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| abort(f, d, db, None))
}

/// Prepares `sql` inside the transaction; a failure aborts it.
fn tx_prep(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let s = sql_s(f, &d.rt, sql)?;
    let st = f.call(d.d_prep, &[db, s])?;
    let none = f.eqk(st, 0);
    f.if_(none, |f| abort(f, d, db, None))?;
    bind_all(f, d, st, args)?;
    Ok(st)
}

/// Runs a `SELECT` that returns one row with one integer, inside the transaction.
pub(super) fn tx_int(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let v = f.ffi_call(d.f_cint, &[st, z])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(v)
}

/// Runs a `SELECT` of one text value inside the transaction and writes that text raw to the
/// reply (the statement builds the whole JSON reply itself).
pub(super) fn tx_emit(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<()> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let s = f.call(d.c_text, &[st, z])?;
    f.call(d.rt.os, &[s])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(())
}

/// Runs a write statement inside the transaction; returns the number of rows it changed.
pub(super) fn tx_exec(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let n = f.ffi_call(d.f_changes, &[db])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(n)
}

/// When `code` is one of the listed codes: rolls back and answers `{"err":"<message>"}`.
pub(super) fn reject(f: &mut Fb<'_>, d: &Db, db: V, code: V, table: &[(i64, &str)]) -> R<()> {
    for (c, msg) in table {
        let hit = f.eqk(code, *c);
        f.if_(hit, |f| {
            rollback(f, d, db)?;
            lit(f, &d.rt, &format!("{{\"err\":\"{msg}\"}}"))?;
            f.retk(0);
            Ok(())
        })?;
    }
    Ok(())
}

/// When `n` (rows changed) is `0`: rolls back and answers `{"err":"<what> <id> not found"}`.
pub(super) fn miss_if_zero(f: &mut Fb<'_>, d: &Db, db: V, n: V, what: &str, id: V) -> R<()> {
    let none = f.eqk(n, 0);
    f.if_(none, |f| {
        rollback(f, d, db)?;
        not_found(f, &d.rt, what, id)?;
        f.retk(0);
        Ok(())
    })
}

/// The optional string `name` trimmed (`-1` when absent).
pub(super) fn opt_trimmed(f: &mut Fb<'_>, d: &Db, obj: V, name: &str) -> R<V> {
    let s = opt_str(f, &d.rt, obj, name)?;
    let out = f.vark(-1)?;
    let some = f.gek(s, 0);
    f.if_(some, |f| {
        let t = f.call(d.rt.trim, &[s])?;
        f.set(out, t);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Optional boolean as `-1` (absent), `0` or `1`; a present non-boolean is a sticky `-100`.
pub(super) fn opt_tri(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let t = f.eqk(k, 3);
        let fl = f.eqk(k, 2);
        let ok = f.mor(t, fl);
        require(f, rt, ok)?;
        let v = mval(f, t)?;
        f.set(out, v);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Optional signed integer as `(present, value)`; a present non-number is a sticky `-100`.
pub(super) fn opt_signed(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<(V, V)> {
    let n = key(f, rt, obj, name)?;
    let val = f.vark(0)?;
    let present = f.vark(0)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        require(f, rt, is_num)?;
        let v = f.call(rt.j.read_i64, &[n])?;
        f.set(val, v);
        f.setk(present, 1);
        Ok(())
    })?;
    Ok((f.get(present), f.get(val)))
}

/// Binds `(present, value)` of [`opt_signed`]: the integer, or NULL when absent.
pub(super) fn bind_signed(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, present: V, val: V) -> R<()> {
    let some = f.eqk(present, 1);
    f.if_else(
        some,
        |f| bi(f, d, stmt, idx, val),
        |f| {
            let i = f.c(idx);
            f.ffi_call(d.f_bnull, &[stmt, i])?;
            Ok(())
        },
    )
}
